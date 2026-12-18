//! Port of `Fields2D` (headland.ts): land height H, slope normaliser G, coast distance D, flat mask F
//! and strata warp W on a regular (x, z) grid, stored as f32 (Float32Array in TS) and sampled bilinearly.

use crate::math::*;
use crate::noise::Noise3;
use alloc::vec::Vec;
use core::arch::wasm32::*;

pub const GX0: f64 = -720.0;
pub const GX1: f64 = -288.0;
pub const GZ0: f64 = -170.0;
pub const GZ1: f64 = 16.0;

/// Sea-level coastline (x, z): front edge → tip → +X shore receding to the back.
const COAST: [(f64, f64); 34] = [
    (-700.0, 7.2), (-640.0, 7.4), (-590.0, 7.0), (-545.0, 7.4), (-500.0, 7.1), (-460.0, 7.4), (-420.0, 7.0),
    (-388.0, 7.4), (-362.0, 7.2), (-342.0, 7.6), (-328.0, 7.6), (-318.0, 7.4), (-311.0, 6.6), (-306.2, 4.7),
    (-303.1, 2.0), (-301.4, -1.6), (-300.9, -5.5), (-301.2, -10.0), (-302.4, -15.0), (-304.6, -21.0),
    (-307.6, -28.0), (-312.0, -36.0), (-318.0, -45.0), (-326.0, -55.0), (-336.0, -65.0), (-348.0, -76.0),
    (-362.0, -87.0), (-380.0, -98.0), (-402.0, -110.0), (-430.0, -121.0), (-470.0, -132.0), (-530.0, -142.0),
    (-600.0, -148.0), (-700.0, -152.0),
];
const SEGS: usize = COAST.len() - 1;
const SEG_PAIRS: usize = SEGS.div_ceil(2);

const RAMP_X: [f64; 16] = [
    -292.0, -300.0, -304.0, -309.0, -312.0, -318.0, -331.0, -340.0, -352.0, -362.0, -378.0, -400.0, -430.0, -480.0,
    -560.0, -700.0,
];
const RAMP_Y: [f64; 16] = [-2.0, 2.2, 4.4, 9.3, 12.6, 17.2, 24.2, 29.2, 33.4, 36.0, 37.6, 38.6, 40.2, 41.6, 42.6, 43.0];
const SPINE_X: [f64; 10] = [-292.0, -300.0, -304.0, -312.0, -330.0, -350.0, -362.0, -380.0, -420.0, -700.0];
const SPINE_Y: [f64; 10] = [0.0, 3.0, 5.5, 8.5, 10.5, 9.5, 6.0, 3.0, 2.0, 2.0];
const CLIFF_X: [f64; 11] = [-292.0, -300.0, -306.0, -312.0, -322.0, -334.0, -346.0, -354.0, -362.0, -372.0, -700.0];
const CLIFF_Y: [f64; 11] = [0.6, 1.6, 2.6, 3.6, 4.4, 5.6, 8.0, 13.0, 24.0, 36.0, 43.0];

/// Piecewise smooth interpolation over descending `xs`.
fn interp(xs: &[f64], ys: &[f64], x: f64) -> f64 {
    if x >= xs[0] {
        return ys[0];
    }
    for i in 1..xs.len() {
        if x >= xs[i] {
            let t = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
            let s = t * t * (3.0 - 2.0 * t);
            return ys[i - 1] + (ys[i] - ys[i - 1]) * (0.35 * t + 0.65 * s);
        }
    }
    ys[ys.len() - 1]
}

#[derive(Clone, Copy)]
pub struct Flat {
    pub x: f64,
    pub z: f64,
    pub y: f64,
    pub r: f64,
    pub blend: f64,
    /// Square footprint (half sizes hx, hz) instead of a disc.
    pub boxed: bool,
    pub hx: f64,
    pub hz: f64,
}

/// Coast segments as f64x2 lane pairs (segment 2p in lane 0, 2p+1 in lane 1; the odd tail repeats the
/// last segment, which leaves the minimum unchanged).
struct Segs {
    ax: [v128; SEG_PAIRS],
    az: [v128; SEG_PAIRS],
    dx: [v128; SEG_PAIRS],
    dz: [v128; SEG_PAIRS],
    dd: [v128; SEG_PAIRS],
}

impl Segs {
    fn new() -> Self {
        let z = f64x2_splat(0.0);
        let mut s = Segs { ax: [z; SEG_PAIRS], az: [z; SEG_PAIRS], dx: [z; SEG_PAIRS], dz: [z; SEG_PAIRS], dd: [z; SEG_PAIRS] };
        let seg = |i: usize| {
            let i = if i < SEGS { i } else { SEGS - 1 };
            let (ax, az) = COAST[i];
            let (bx, bz) = COAST[i + 1];
            let dx = bx - ax;
            let dz = bz - az;
            (ax, az, dx, dz, dx * dx + dz * dz)
        };
        for p in 0..SEG_PAIRS {
            let a = seg(2 * p);
            let b = seg(2 * p + 1);
            let mk = |u: f64, v: f64| f64x2_replace_lane::<1>(f64x2_splat(u), v);
            s.ax[p] = mk(a.0, b.0);
            s.az[p] = mk(a.1, b.1);
            s.dx[p] = mk(a.2, b.2);
            s.dz[p] = mk(a.3, b.3);
            s.dd[p] = mk(a.4, b.4);
        }
        s
    }

    /// Squared distance to the nearest coast segment (same per-segment arithmetic as the TS loop).
    #[inline]
    fn min_d2(&self, x: f64, z: f64) -> f64 {
        let xv = f64x2_splat(x);
        let zv = f64x2_splat(z);
        let zero = f64x2_splat(0.0);
        let one = f64x2_splat(1.0);
        let mut best = f64x2_splat(1e9);
        for p in 0..SEG_PAIRS {
            let (ax, az, dx, dz) = (self.ax[p], self.az[p], self.dx[p], self.dz[p]);
            let num = f64x2_add(f64x2_mul(f64x2_sub(xv, ax), dx), f64x2_mul(f64x2_sub(zv, az), dz));
            let t = f64x2_div(num, self.dd[p]);
            // clamp01 (t is never NaN: dd > 0)
            let t = f64x2_pmin(f64x2_pmax(t, zero), one);
            let px = f64x2_sub(f64x2_add(ax, f64x2_mul(dx, t)), xv);
            let pz = f64x2_sub(f64x2_add(az, f64x2_mul(dz, t)), zv);
            let d = f64x2_add(f64x2_mul(px, px), f64x2_mul(pz, pz));
            best = f64x2_pmin(best, d);
        }
        min(f64x2_extract_lane::<0>(best), f64x2_extract_lane::<1>(best))
    }
}

#[inline(always)]
fn crosses(pi: (f64, f64), pj: (f64, f64), x: f64, z: f64) -> bool {
    ((pi.1 > z) != (pj.1 > z)) && x < ((pj.0 - pi.0) * (z - pi.1)) / (pj.1 - pi.1) + pi.0
}

/// Signed distance to the coastline (+ inland), polygon closed through the far inland side (x = −760).
fn coast_distance(segs: &Segs, x: f64, z: f64) -> f64 {
    let best = segs.min_d2(x, z);
    let m = COAST.len();
    let q = (-760.0, -152.0);
    let mut inside = false;
    // for (i = 0, j = m - 1; i <= m; j = i, i++) with index m standing for (-760, -152)
    let mut j = m - 1;
    for i in 0..=m {
        let pi = if i < m { COAST[i] } else { q };
        let pj = COAST[j];
        if crosses(pi, pj, x, z) {
            inside = !inside;
        }
        j = i;
    }
    // closing edges via (-760, 8.6) → start
    let b = (-760.0, 8.6);
    if crosses(q, b, x, z) {
        inside = !inside;
    }
    if crosses(b, COAST[0], x, z) {
        inside = !inside;
    }
    let d = sqrt(best);
    if inside {
        d
    } else {
        -d
    }
}

/// Per-node record: [H, G, D, F, W].
pub const REC: usize = 5;

pub struct Fields2D {
    pub step: f64,
    pub nx: usize,
    pub nz: usize,
    /// Interleaved records (`REC` f32 per node), row-major in (z, x).
    pub data: Vec<f32>,
}

impl Fields2D {
    pub fn new(step: f64, noise: &Noise3, flats: &[Flat]) -> Self {
        let nx = ceil((GX1 - GX0) / step) as usize + 1;
        let nz = ceil((GZ1 - GZ0) / step) as usize + 1;
        let mut f = Fields2D { step, nx, nz, data: alloc::vec![0.0f32; nx * nz * REC] };
        f.build(noise, flats);
        f
    }

    fn build(&mut self, noise: &Noise3, flats: &[Flat]) {
        let (nx, nz, step) = (self.nx, self.nz, self.step);
        let segs = Segs::new();
        for k in 0..nz {
            self.build_row(k, &segs, noise, flats);
        }
        let data = &mut self.data;
        // gradient normaliser
        let hv = |data: &[f32], k: usize, i: usize| data[(k * nx + i) * REC] as f64;
        for k in 0..nz {
            for i in 0..nx {
                let ip = if i + 1 < nx { i + 1 } else { nx - 1 };
                let im = if i > 0 { i - 1 } else { 0 };
                let kp = if k + 1 < nz { k + 1 } else { nz - 1 };
                let km = if k > 0 { k - 1 } else { 0 };
                let hx = (hv(data, k, ip) - hv(data, k, im)) / (2.0 * step);
                let hz = (hv(data, kp, i) - hv(data, km, i)) / (2.0 * step);
                data[(k * nx + i) * REC + 1] = (1.0 / sqrt(1.0 + hx * hx + hz * hz)) as f32;
            }
        }
    }

    /// Row k of H, D, F, W (out of line so V8 tiers it up after the first rows).
    #[inline(never)]
    fn build_row(&mut self, k: usize, segs: &Segs, noise: &Noise3, flats: &[Flat]) {
        let (nx, step) = (self.nx, self.step);
        let data = &mut self.data;
        let z = GZ0 + k as f64 * step;
        {
            for i in 0..nx {
                let x = GX0 + i as f64 * step;
                let o = (k * nx + i) * REC;
                let mut d = coast_distance(segs, x, z);
                // irregular coastline (bays / points), weaker at the tip where the gate complex sits
                let tip = smoothstep(-318.0, -302.0, x) * smoothstep(-22.0, -4.0, z);
                let cove = noise.fbm2(x * 0.021 + 3.1, z * 0.021 - 1.7, 3) * 4.2;
                d += (cove + noise.fbm2(x * 0.06 + 9.3, z * 0.06, 2) * 1.3 + noise.noise2(x * 0.19, z * 0.19) * 0.35)
                    * (1.0 - tip * 0.85);
                data[o + 2] = d as f32;
                let r = interp(&RAMP_X, &RAMP_Y, x);
                let c = min(r, interp(&CLIFF_X, &CLIFF_Y, x));
                let dp = max(1.5, (r - c) * 0.62);
                let dd = max(0.0, d);
                let mut h = c + (r - c) * smoothstep(0.15, dp, dd);
                // spine: the hillside keeps rising behind the emplacement line
                let spine_a = interp(&SPINE_X, &SPINE_Y, x);
                h += spine_a * smoothstep(-2.5, -26.0, z) * smoothstep(dp * 0.6, dp + 6.0, dd);
                // inland undulation and a summit ridge behind the plateau
                let inland = smoothstep(2.0, 14.0, dd);
                h += noise.fbm2(x * 0.018 + 7.7, z * 0.018 + 2.2, 4) * 3.2 * inland;
                let sx = x + 408.0;
                let sz = z + 60.0;
                h += 19.0 * exp(-(sx * sx + sz * sz) / (34.0 * 34.0)) * inland;
                let rx = x + 470.0;
                let rz = z + 78.0;
                h += 12.0 * exp(-(rx * rx * 0.25 + rz * rz) / (40.0 * 40.0)) * inland;
                // shoulder knolls between the emplacements
                let (k1x, k1z) = (x + 326.0, z + 14.0);
                h += 3.2 * exp(-(k1x * k1x + k1z * k1z) / 30.0) * inland;
                let (k2x, k2z) = (x + 346.0, z + 16.0);
                h += 2.8 * exp(-(k2x * k2x + k2z * k2z) / 40.0) * inland;
                let (k3x, k3z) = (x + 314.0, z + 22.0);
                h += 4.0 * exp(-(k3x * k3x + k3z * k3z) / 28.0) * inland;
                // flats / pads
                let mut fm = 0.0;
                for f in flats {
                    // Exact early-out: hypot (V8's algorithm) is never below its largest argument and
                    // rounding is monotonic, so q >= blend here, smoothstep(0, blend, q) = 1 and w = 0.
                    let far = if f.boxed {
                        max(abs(x - f.x) - f.hx, abs(z - f.z) - f.hz)
                    } else {
                        max(abs(x - f.x), abs(z - f.z)) - f.r
                    };
                    if far >= f.blend {
                        continue;
                    }
                    let q = if f.boxed {
                        let ex = max(0.0, abs(x - f.x) - f.hx);
                        let ez = max(0.0, abs(z - f.z) - f.hz);
                        hypot2(ex, ez)
                    } else {
                        max(0.0, hypot2(x - f.x, z - f.z) - f.r)
                    };
                    let w = 1.0 - smoothstep(0.0, f.blend, q);
                    if w > 0.0 {
                        h = h + (f.y - h) * w;
                        fm = max(fm, 1.0 - smoothstep(0.0, f.blend * 0.6 + 0.8, q));
                    }
                }
                data[o] = h as f32;
                data[o + 3] = fm as f32;
                data[o + 4] = (noise.fbm2(x * 0.021 - 4.4, z * 0.021 + 9.1, 3) * 1.6) as f32;
            }
        }
    }

    /// Bilinear sample of all fields: [H, G, D, F, W], rounded to f32 like the Float32Array `out` in TS.
    #[inline]
    pub fn sample(&self, x: f64, z: f64) -> [f64; REC] {
        let fx = min(self.nx as f64 - 1.001, max(0.0, (x - GX0) / self.step));
        let fz = min(self.nz as f64 - 1.001, max(0.0, (z - GZ0) / self.step));
        let fi = floor(fx);
        let fk = floor(fz);
        let tx = fx - fi;
        let tz = fz - fk;
        let o00 = (fk as usize * self.nx + fi as usize) * REC;
        let o01 = o00 + self.nx * REC;
        let o11 = o01 + REC;
        let w00 = (1.0 - tx) * (1.0 - tz);
        let w10 = tx * (1.0 - tz);
        let w01 = (1.0 - tx) * tz;
        let w11 = tx * tz;
        let d = &self.data[o00..o11 + REC];
        let (b10, b01, b11) = (REC, o01 - o00, o11 - o00);
        let mut out = [0.0f64; REC];
        for (c, v) in out.iter_mut().enumerate() {
            let s = d[c] as f64 * w00 + d[b10 + c] as f64 * w10 + d[b01 + c] as f64 * w01 + d[b11 + c] as f64 * w11;
            *v = s as f32 as f64;
        }
        out
    }
}
