//! Port of `HeadlandField` (headland.ts): the 3D signed distance field (negative = rock).
//!
//! base   = smax((y − H)·G, wall(y) − D) behind a soft cutaway plane
//! detail = dipping strata, lumps, joints / gullies, finer lumps (faded on flats), sea caves, cut boxes.
//! `column(x, z)` caches the per-(x, z) data; `value(y)` evaluates the current column.

use crate::fields::Fields2D;
use crate::math::*;
use crate::noise::{Noise3, NoiseCol};
use alloc::vec::Vec;

#[derive(Clone, Copy)]
pub struct Cut {
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub r: f64,
    /// (min + max) / 2
    c: [f64; 3],
    /// (max − min) / 2
    half: [f64; 3],
}

impl Cut {
    pub fn new(min: [f64; 3], max: [f64; 3], r: f64) -> Self {
        let mut c = [0.0; 3];
        let mut half = [0.0; 3];
        for a in 0..3 {
            c[a] = (min[a] + max[a]) / 2.0;
            half[a] = (max[a] - min[a]) / 2.0;
        }
        Cut { min, max, r, c, half }
    }

    /// Rounded-box SDF of the cut (positive outside).
    #[inline]
    fn sd(&self, x: f64, y: f64, z: f64) -> f64 {
        let qx = abs(x - self.c[0]) - self.half[0] + self.r;
        let qy = abs(y - self.c[1]) - self.half[1] + self.r;
        let qz = abs(z - self.c[2]) - self.half[2] + self.r;
        let outside = hypot3(max(qx, 0.0), max(qy, 0.0), max(qz, 0.0));
        let inside = min(max(max(qx, qy), qz), 0.0);
        outside + inside - self.r
    }
}

/// x, y, z, rx, ry, rz
const CAVES: [[f64; 6]; 4] = [
    [-366.0, 1.2, 9.0, 2.6, 2.6, 4.2],
    [-404.0, 0.8, 9.1, 3.3, 3.1, 5.0],
    [-437.0, 1.6, 9.0, 2.2, 2.6, 3.8],
    [-339.5, 0.6, 9.0, 1.7, 1.6, 2.8],
];

/// Interior of the fine box during the coarse pass: only the cheap base field is needed there.
#[derive(Clone, Copy)]
pub struct Skip {
    pub x0: f64,
    pub x1: f64,
    pub y0: f64,
    pub y1: f64,
    pub z0: f64,
}

/// Cliff-face inset as a function of height (wave-cut notch, slight underwater flare).
fn wall_inset(y: f64) -> f64 {
    let notch = exp(-((y - 0.9) * (y - 0.9)) / 1.6) * 1.15;
    let flare = -0.55 * smoothstep(-2.0, -16.0, y);
    0.15 + notch + flare
}

const BAND: f64 = 3.1;
const WY0: f64 = -60.0;
const WYS: f64 = 0.05;

pub struct HeadlandField {
    pub f2: Fields2D,
    pub n: Noise3,
    pub cuts: Vec<Cut>,
    pub skip: Option<Skip>,
    wcache: Vec<f32>,
    // current column
    h: f64,
    g: f64,
    d: f64,
    f: f64,
    w: f64,
    x: f64,
    z: f64,
    band_lo: f64,
    band_hi: f64,
    near_cave: bool,
    near_cut: bool,
    in_skip: bool,
    /// x·0.045, z·0.03 (strata plane) of the current column
    sx: f64,
    sz: f64,
    /// Lattice data of the four detail noise octaves for the current column, filled on first use.
    ncol: [NoiseCol; 4],
    ncol_ok: u32,
}

impl HeadlandField {
    pub fn new(f2: Fields2D, n: Noise3, cuts: Vec<Cut>) -> Self {
        let len = ceil(140.0 / WYS) as usize + 2;
        let mut wcache = Vec::with_capacity(len);
        for i in 0..len {
            wcache.push(wall_inset(WY0 + i as f64 * WYS) as f32);
        }
        HeadlandField {
            f2,
            n,
            cuts,
            skip: None,
            wcache,
            h: 0.0,
            g: 1.0,
            d: 0.0,
            f: 0.0,
            w: 0.0,
            x: 0.0,
            z: 0.0,
            band_lo: 0.0,
            band_hi: 0.0,
            near_cave: false,
            near_cut: false,
            in_skip: false,
            sx: 0.0,
            sz: 0.0,
            ncol: [NoiseCol::default(); 4],
            ncol_ok: 0,
        }
    }

    /// Noise column of detail octave `k` for the current column (computed once per column).
    #[inline(always)]
    fn nc(&mut self, k: usize) -> NoiseCol {
        if self.ncol_ok & (1 << k) == 0 {
            let (x, z) = (self.x, self.z);
            self.ncol[k] = match k {
                0 => self.n.col(x * 0.05, z * 0.05),
                1 => self.n.col(x * 0.11 + 31.7, z * 0.11 - 12.9),
                2 => self.n.col(x * 0.17 + 5.5, z * 0.17 - 3.3),
                _ => self.n.col(x * 0.45 - 2.1, z * 0.45 + 1.3),
            };
            self.ncol_ok |= 1 << k;
        }
        self.ncol[k]
    }

    #[inline(always)]
    fn wall(&self, y: f64) -> f64 {
        let f = (y - WY0) / WYS;
        let i = max(0.0, min((self.wcache.len() - 2) as f64, floor(f)));
        let t = f - i;
        let i = i as usize;
        let a = self.wcache[i] as f64;
        let b = self.wcache[i + 1] as f64;
        a + (b - a) * t
    }

    /// Prepares the cached data for the column at (x, z).
    pub fn column(&mut self, x: f64, z: f64) {
        let s = self.f2.sample(x, z);
        self.h = s[0];
        self.g = s[1];
        self.d = s[2];
        self.f = s[3];
        self.w = s[4];
        self.x = x;
        self.z = z;
        self.sx = x * 0.045;
        self.sz = z * 0.03;
        self.ncol_ok = 0;
        self.in_skip = match self.skip {
            Some(sk) => x > sk.x0 && x < sk.x1 && z > sk.z0,
            None => false,
        };
        self.near_cave = false;
        for c in CAVES.iter() {
            if abs(x - c[0]) < c[3] * 1.7 + 1.0 && abs(z - c[2]) < c[5] * 1.7 + 1.0 {
                self.near_cave = true;
            }
        }
        self.near_cut = false;
        for c in self.cuts.iter() {
            if x > c.min[0] - 2.0 && x < c.max[0] + 2.0 && z > c.min[2] - 2.0 && z < c.max[2] + 2.0 {
                self.near_cut = true;
            }
        }
        // y-range where |base| can be within the detail band
        let b = BAND / max(0.2, self.g);
        if self.d > 2.2 + BAND {
            self.band_lo = self.h - b;
            self.band_hi = self.h + b;
        } else {
            self.band_lo = -1e9;
            self.band_hi = self.h + b;
        }
    }

    #[inline(always)]
    fn base(&self, y: f64) -> f64 {
        let fh = (y - self.h) * self.g;
        let fw = self.wall(y) - self.d;
        let f = smax(fh, fw, 0.9);
        // keep everything behind the cutaway plane (soft cut)
        smax(f, self.z - 11.4, 0.35)
    }

    /// Field value at height y for the current column.
    #[inline]
    pub fn value(&mut self, y: f64) -> f64 {
        let f = self.base(y);
        self.finish(f, y)
    }

    /// Cliff-face inset at height y (wall(y) is a pure function of y: the meshing passes tabulate it
    /// once per region for their y grid instead of once per sample).
    pub fn wall_at(&self, y: f64) -> f64 {
        self.wall(y)
    }

    /// Evaluates the current column at y = y0 + j·s, j < walls.len(), into out[o + j·stride] (f32);
    /// `walls[j]` must be `wall_at(y0 + j·s)`. Same values as `value(y)`.
    pub fn fill_column(&mut self, walls: &[f64], y0: f64, s: f64, out: &mut [f32], o: usize, stride: usize) {
        let zc = self.z - 11.4;
        for (j, &wall) in walls.iter().enumerate() {
            let y = y0 + j as f64 * s;
            let f = smax(smax((y - self.h) * self.g, wall - self.d, 0.9), zc, 0.35);
            out[o + j * stride] = self.finish(f, y) as f32;
        }
    }

    /// The part of `value` after the base field.
    #[inline(always)]
    fn finish(&mut self, f: f64, y: f64) -> f64 {
        if self.in_skip {
            if let Some(sk) = self.skip {
                if y > sk.y0 && y < sk.y1 {
                    return f;
                }
            }
        }
        if y < self.band_lo || y > self.band_hi || f > BAND || f < -BAND {
            if self.near_cut || self.near_cave {
                return self.detail_carve_only(f, self.x, y, self.z);
            }
            return f;
        }
        self.detail(f, self.x, y, self.z)
    }

    fn detail(&mut self, mut f: f64, x: f64, y: f64, z: f64) -> f64 {
        let fade = 1.0 - self.f;
        if fade > 0.001 {
            // strata: dipping layers, alternating hardness → protruding ledges and recessed soft bands
            let yl0 = y + self.sx - self.sz + self.w;
            // irregular layer thickness (monotonic warp of the layer coordinate)
            let yl = yl0 + 1.2 * sin(yl0 * 0.37 + 1.3) + 0.6 * sin(yl0 * 0.83);
            let t = yl / 2.3;
            let li = floor(t);
            let fr = t - li;
            let mut hsh = (to_i32(li) as u32).wrapping_mul(374761393) ^ 0x9e37_79b9;
            hsh = (hsh ^ (hsh >> 13)).wrapping_mul(1274126177);
            let hard = (hsh ^ (hsh >> 16)) as f64 / 4294967296.0;
            let bump = smoothstep(0.0, 0.18, fr) * smoothstep(1.0, 0.8, fr);
            let mut d = -(hard - 0.42) * 1.1 * bump;
            // big lumps / buttresses
            let c0 = self.nc(0);
            d += self.n.noise_col(&c0, y * 0.065 + 4.1) * 1.7;
            let f1 = f + d * fade;
            if f1 > 2.1 || f1 < -2.1 {
                f = f1;
            } else {
                // vertical joints and gullies, finer lumps
                let c1 = self.nc(1);
                let j = self.n.noise_col(&c1, y * 0.022);
                let jj = 1.0 - abs(j);
                d += jj * jj * jj * 1.5 - 0.36;
                let c2 = self.nc(2);
                d += self.n.noise_col(&c2, y * 0.19) * 0.6;
                if f1 > -0.9 && f1 < 0.9 {
                    let c3 = self.nc(3);
                    d += self.n.noise_col(&c3, y * 0.45 + 9.7) * 0.2;
                }
                f += d * fade;
            }
        }
        if self.near_cave {
            for c in CAVES.iter() {
                let dx = (x - c[0]) / c[3];
                let dy = (y - c[1]) / c[4];
                let dz = (z - c[2]) / c[5];
                let q = sqrt(dx * dx + dy * dy + dz * dz);
                if q < 1.6 {
                    f = smax(f, (1.0 - q) * min(c[3], c[4]), 0.6);
                }
            }
        }
        if self.near_cut {
            for c in self.cuts.iter() {
                f = smax(f, -c.sd(x, y, z), 0.5);
            }
        }
        f
    }

    fn detail_carve_only(&self, mut f: f64, x: f64, y: f64, z: f64) -> f64 {
        if f > 0.0 {
            return f;
        }
        // carving can open cavities deep inside the base solid
        for c in self.cuts.iter() {
            if x < c.min[0] - 1.0
                || x > c.max[0] + 1.0
                || y < c.min[1] - 1.0
                || y > c.max[1] + 1.0
                || z < c.min[2] - 1.0
                || z > c.max[2] + 1.0
            {
                continue;
            }
            f = smax(f, -c.sd(x, y, z), 0.5);
        }
        f
    }

    /// Full evaluation at an arbitrary point (AO / placement queries).
    pub fn at(&mut self, x: f64, y: f64, z: f64) -> f64 {
        self.column(x, z);
        self.value(y)
    }
}
