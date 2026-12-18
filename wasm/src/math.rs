//! Scalar f64 math with the semantics the TypeScript generator gets from JavaScript.
//!
//! Every helper evaluates the same operations in the same order as its TS counterpart, so results are
//! bit-identical wherever JS itself is deterministic (+, −, ×, ÷, sqrt, floor are IEEE-exact; `hypot`
//! reproduces V8's algorithm). `sin` / `exp` are fdlibm ports — the library V8 (and Firefox) use — so they
//! agree with `Math.sin` / `Math.exp` to the last bit in practice; browsers differ among themselves here
//! anyway (the spec leaves these "implementation-approximated").

use core::arch::wasm32 as w;

// core has no floor / ceil / sqrt without std; the SIMD forms are IEEE-exact and LLVM lowers the
// splat/extract pair to the scalar f64.floor / f64.sqrt instructions where it can.
#[inline(always)]
pub fn floor(x: f64) -> f64 {
    w::f64x2_extract_lane::<0>(w::f64x2_floor(w::f64x2_splat(x)))
}

#[inline(always)]
pub fn ceil(x: f64) -> f64 {
    w::f64x2_extract_lane::<0>(w::f64x2_ceil(w::f64x2_splat(x)))
}

#[inline(always)]
pub fn sqrt(x: f64) -> f64 {
    w::f64x2_extract_lane::<0>(w::f64x2_sqrt(w::f64x2_splat(x)))
}

#[inline(always)]
pub fn abs(x: f64) -> f64 {
    x.abs()
}

/// `Math.max(a, b)` for non-NaN inputs (the sign of a zero result may differ; nothing here depends on it).
#[inline(always)]
pub fn max(a: f64, b: f64) -> f64 {
    if b > a {
        b
    } else {
        a
    }
}

/// `Math.min(a, b)` for non-NaN inputs.
#[inline(always)]
pub fn min(a: f64, b: f64) -> f64 {
    if b < a {
        b
    } else {
        a
    }
}

/// ECMAScript ToInt32 for finite values below 2^63 (`v | 0`).
#[inline(always)]
pub fn to_i32(v: f64) -> i32 {
    v as i64 as i32
}

/// ECMAScript ToUint32 (`v >>> 0`).
pub fn to_u32(v: f64) -> u32 {
    if v.is_finite() {
        v as i64 as u32
    } else {
        0
    }
}

#[inline(always)]
pub fn clamp01(v: f64) -> f64 {
    if v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

#[inline(always)]
pub fn smoothstep(e0: f64, e1: f64, x: f64) -> f64 {
    let t = clamp01((x - e0) / (e1 - e0));
    t * t * (3.0 - 2.0 * t)
}

/// Polynomial smooth minimum (k = blend width > 0): `lerp(b, a, h) - k*h*(1-h)` with
/// `h = clamp01(0.5 + 0.5*(b - a)/k)`. Outside the blend zone the division is skipped: if
/// 0.5·(b − a) ≥ k/2 the rounded quotient is ≥ 0.5 (rounding is monotonic and k/2 is exact), so h clamps to
/// exactly 1 (likewise to 0 below −k/2) — the same h, bit for bit, without the long-latency divide.
#[inline(always)]
pub fn smin(a: f64, b: f64, k: f64) -> f64 {
    let diff = 0.5 * (b - a);
    let c = 0.5 * k;
    let h = if diff >= c {
        1.0
    } else if diff <= -c {
        0.0
    } else {
        clamp01(0.5 + diff / k)
    };
    b + (a - b) * h - k * h * (1.0 - h)
}

#[inline(always)]
pub fn smax(a: f64, b: f64, k: f64) -> f64 {
    -smin(-a, -b, k)
}

/// V8's `Math.hypot`: scale by the largest magnitude, Kahan-compensated sum of squares.
#[inline]
fn hypot_n<const N: usize>(v: [f64; N]) -> f64 {
    let mut m = 0.0f64;
    let mut nan = false;
    let mut a = [0.0f64; N];
    for i in 0..N {
        if v[i].is_nan() {
            nan = true;
        } else {
            a[i] = v[i].abs();
            if a[i] > m {
                m = a[i];
            }
        }
    }
    if m == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if m == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    let mut comp = 0.0f64;
    for i in 0..N {
        let n = a[i] / m;
        let summand = n * n - comp;
        let prelim = sum + summand;
        comp = (prelim - sum) - summand;
        sum = prelim;
    }
    sqrt(sum) * m
}

#[inline]
pub fn hypot2(a: f64, b: f64) -> f64 {
    hypot_n([a, b])
}

#[inline]
pub fn hypot3(a: f64, b: f64, c: f64) -> f64 {
    hypot_n([a, b, c])
}

// ───────────────────────────────────────────────────────────── fdlibm exp

#[inline(always)]
fn hi(x: f64) -> u32 {
    (x.to_bits() >> 32) as u32
}

#[inline(always)]
fn lo(x: f64) -> u32 {
    x.to_bits() as u32
}

#[inline(always)]
fn from_words(h: u32, l: u32) -> f64 {
    f64::from_bits(((h as u64) << 32) | l as u64)
}

const HALF: [f64; 2] = [0.5, -0.5];
const O_THRESHOLD: f64 = 7.09782712893383973096e+02; // 0x40862E42 FEFA39EF
const U_THRESHOLD: f64 = -7.45133219101941108420e+02; // 0xc0874910 D52D3051
const LN2_HI: [f64; 2] = [6.93147180369123816490e-01, -6.93147180369123816490e-01];
const LN2_LO: [f64; 2] = [1.90821492927058770002e-10, -1.90821492927058770002e-10];
const INV_LN2: f64 = 1.44269504088896338700e+00;
const P1: f64 = 1.66666666666666019037e-01;
const P2: f64 = -2.77777777770155933842e-03;
const P3: f64 = 6.61375632143793436117e-05;
const P4: f64 = -1.65339022054652515390e-06;
const P5: f64 = 4.13813679705723846039e-08;
const TWOM1000: f64 = 9.33263618503218878990e-302;

/// fdlibm `__ieee754_exp` (e_exp.c).
pub fn exp(x0: f64) -> f64 {
    let mut x = x0;
    let mut hx = hi(x);
    let xsb = ((hx >> 31) & 1) as usize;
    hx &= 0x7fff_ffff;
    if hx >= 0x4086_2E42 {
        // |x| >= 709.78...
        if hx >= 0x7ff0_0000 {
            if ((hx & 0xfffff) | lo(x)) != 0 {
                return x + x; // NaN
            }
            return if xsb == 0 { x } else { 0.0 };
        }
        if x > O_THRESHOLD {
            return f64::INFINITY;
        }
        if x < U_THRESHOLD {
            return 0.0;
        }
    }
    let k: i32;
    let mut hi_part = 0.0;
    let mut lo_part = 0.0;
    if hx > 0x3fd6_2e42 {
        // |x| > 0.5 ln2
        if hx < 0x3FF0_A2B2 {
            // and |x| < 1.5 ln2
            hi_part = x - LN2_HI[xsb];
            lo_part = LN2_LO[xsb];
            k = 1 - xsb as i32 - xsb as i32;
        } else {
            k = (INV_LN2 * x + HALF[xsb]) as i32;
            let t = k as f64;
            hi_part = x - t * LN2_HI[0];
            lo_part = t * LN2_LO[0];
        }
        x = hi_part - lo_part;
    } else if hx < 0x3e30_0000 {
        // |x| < 2^-28
        return 1.0 + x;
    } else {
        k = 0;
    }
    let t = x * x;
    let c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    if k == 0 {
        return 1.0 - ((x * c) / (c - 2.0) - x);
    }
    let y = 1.0 - ((lo_part - (x * c) / (2.0 - c)) - hi_part);
    if k >= -1021 {
        f64::from_bits(y.to_bits().wrapping_add(((k as i64) << 52) as u64))
    } else {
        f64::from_bits(y.to_bits().wrapping_add((((k + 1000) as i64) << 52) as u64)) * TWOM1000
    }
}

// ───────────────────────────────────────────────────────────── fdlibm sin

const S1: f64 = -1.66666666666666324348e-01;
const S2: f64 = 8.33333333332248946124e-03;
const S3: f64 = -1.98412698298579493134e-04;
const S4: f64 = 2.75573137070700676789e-06;
const S5: f64 = -2.50507602534068634195e-08;
const S6: f64 = 1.58969099521155010221e-10;

const C1: f64 = 4.16666666666666019037e-02;
const C2: f64 = -1.38888888888741095749e-03;
const C3: f64 = 2.48015872894767294178e-05;
const C4: f64 = -2.75573143513906633035e-07;
const C5: f64 = 2.08757232129817482790e-09;
const C6: f64 = -1.13596475577881948265e-11;

/// fdlibm `__kernel_sin` (k_sin.c).
#[inline]
fn k_sin(x: f64, y: f64, iy: bool) -> f64 {
    let ix = hi(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && (x as i32) == 0 {
        return x; // |x| < 2^-27
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if !iy {
        x + v * (S1 + z * r)
    } else {
        x - ((z * (0.5 * y - v * r) - y) - v * S1)
    }
}

/// fdlibm `__kernel_cos` (k_cos.c).
#[inline]
fn k_cos(x: f64, y: f64) -> f64 {
    let ix = hi(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && (x as i32) == 0 {
        return 1.0;
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3FD3_3333 {
        1.0 - (0.5 * z - (z * r - x * y))
    } else {
        let qx = if ix > 0x3fe9_0000 { 0.28125 } else { from_words(ix - 0x0020_0000, 0) };
        let hz = 0.5 * z - qx;
        let a = 1.0 - qx;
        a - (hz - (z * r - x * y))
    }
}

const INV_PIO2: f64 = 6.36619772367581382433e-01;
const PIO2_1: f64 = 1.57079632673412561417e+00;
const PIO2_1T: f64 = 6.07710050650619224932e-11;
const PIO2_2: f64 = 6.07710050630396597660e-11;
const PIO2_2T: f64 = 2.02226624879595063154e-21;
const PIO2_3: f64 = 2.02226624871116645580e-21;
const PIO2_3T: f64 = 8.47842766036889956997e-32;
/// High words of n·π/2, n = 1..32.
const NPIO2_HW: [u32; 32] = [
    0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C, 0x4025FDBB, 0x402921FB, 0x402C463A,
    0x402F6A7A, 0x4031475C, 0x4032D97C, 0x40346B9C, 0x4035FDBB, 0x40378FDB, 0x403921FB, 0x403AB41B, 0x403C463A,
    0x403DD85A, 0x403F6A7A, 0x40407E4C, 0x4041475C, 0x4042106C, 0x4042D97C, 0x4043A28C, 0x40446B9C, 0x404534AC,
    0x4045FDBB, 0x4046C6CB, 0x40478FDB, 0x404858EB, 0x404921FB,
];

/// fdlibm `__ieee754_rem_pio2` for |x| < 2^19·π/2 (Cody–Waite with up to three steps). Larger arguments
/// (never produced by the generator) use the same reduction, which is less precise there but finite.
fn rem_pio2(x: f64) -> (i32, f64, f64) {
    let hx = hi(x) as i32;
    let ix = (hx & 0x7fff_ffff) as u32;
    if ix < 0x4002_d97c {
        // |x| < 3π/4, n = ±1
        return if hx > 0 {
            let mut z = x - PIO2_1;
            if ix != 0x3ff9_21fb {
                let y0 = z - PIO2_1T;
                (1, y0, (z - y0) - PIO2_1T)
            } else {
                z -= PIO2_2;
                let y0 = z - PIO2_2T;
                (1, y0, (z - y0) - PIO2_2T)
            }
        } else {
            let mut z = x + PIO2_1;
            if ix != 0x3ff9_21fb {
                let y0 = z + PIO2_1T;
                (-1, y0, (z - y0) + PIO2_1T)
            } else {
                z += PIO2_2;
                let y0 = z + PIO2_2T;
                (-1, y0, (z - y0) + PIO2_2T)
            }
        };
    }
    let t0 = x.abs();
    let nf = floor(t0 * INV_PIO2 + 0.5);
    let n = nf as i64 as i32;
    let mut r = t0 - nf * PIO2_1;
    let mut w = nf * PIO2_1T;
    let y0;
    if n >= 1 && n < 32 && ix != NPIO2_HW[(n - 1) as usize] {
        y0 = r - w;
    } else {
        let j = (ix >> 20) as i32;
        let mut yy = r - w;
        let i = j - ((hi(yy) >> 20) & 0x7ff) as i32;
        if i > 16 {
            let t = r;
            w = nf * PIO2_2;
            r = t - w;
            w = nf * PIO2_2T - ((t - r) - w);
            yy = r - w;
            let i = j - ((hi(yy) >> 20) & 0x7ff) as i32;
            if i > 49 {
                let t = r;
                w = nf * PIO2_3;
                r = t - w;
                w = nf * PIO2_3T - ((t - r) - w);
                yy = r - w;
            }
        }
        y0 = yy;
    }
    let y1 = (r - y0) - w;
    if hx < 0 {
        (-n, -y0, -y1)
    } else {
        (n, y0, y1)
    }
}

/// fdlibm `sin` (s_sin.c).
pub fn sin(x: f64) -> f64 {
    let ix = hi(x) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return k_sin(x, 0.0, false);
    }
    if ix >= 0x7ff0_0000 {
        return x - x;
    }
    let (n, y0, y1) = rem_pio2(x);
    match n & 3 {
        0 => k_sin(y0, y1, true),
        1 => k_cos(y0, y1),
        2 => -k_sin(y0, y1, true),
        _ => -k_cos(y0, y1),
    }
}
