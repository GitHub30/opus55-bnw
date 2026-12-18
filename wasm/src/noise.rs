//! Port of `Noise3` (src/render/fortress/noise.ts): seeded improved-Perlin gradient noise in 3D.
//!
//! Same operations in the same order as the TS code, so results are bit-identical. The lattice work of
//! the x and z axes can be done once per (x, z) column ([`NoiseCol`]) and reused for every y of the
//! column; `noise(x, y, z)` is exactly `noise_col(&col(x, z), y)`.
//! Measured SIMD variants (both bit-identical, neither faster): blending one sample's corner pairs on
//! f64x2 lanes (~15% slower: building lanes from table lookups costs more than it saves) and two samples
//! of a column per f64x2 with pairwise gradient tables (same speed: the cost is the chain of dependent
//! permutation-table loads, which stays scalar). So noise stays scalar.

use crate::math::{floor, to_i32};

// gradient table (GX / GY / GZ in noise.ts)
const GX: [f64; 16] = [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, -1.0, 0.0];
const GY: [f64; 16] = [1.0, 1.0, -1.0, -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0];
const GZ: [f64; 16] = [0.0, 0.0, 0.0, 0.0, 1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0, 0.0, 1.0, 0.0, -1.0];

pub struct Noise3 {
    p: [u8; 512],
}

/// The x / z part of a noise lookup, shared by every y of an (x, z) column.
#[derive(Clone, Copy, Default)]
pub struct NoiseCol {
    /// p[X], p[X + 1]
    a0: usize,
    a1: usize,
    zi: usize,
    x: f64,
    z: f64,
    u: f64,
    w: f64,
}

/// mulberry32 (rng() in noise.ts).
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        (t ^ (t >> 14)) as f64 / 4294967296.0
    }
}

#[inline(always)]
fn fade(t: f64) -> f64 {
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

#[inline(always)]
fn grad(h: usize, x: f64, y: f64, z: f64) -> f64 {
    let h = h & 15;
    GX[h] * x + GY[h] * y + GZ[h] * z
}

impl Noise3 {
    pub fn new(seed: u32) -> Self {
        let mut r = Rng(seed);
        let mut perm = [0u8; 256];
        for (i, v) in perm.iter_mut().enumerate() {
            *v = i as u8;
        }
        let mut i = 255usize;
        while i > 0 {
            let j = floor(r.next() * (i + 1) as f64) as usize;
            perm.swap(i, j & 255);
            i -= 1;
        }
        let mut p = [0u8; 512];
        for (i, v) in p.iter_mut().enumerate() {
            *v = perm[i & 255];
        }
        Noise3 { p }
    }

    #[inline(always)]
    fn h(&self, i: usize) -> usize {
        // every index is < 512 by construction (p[..] <= 255, lattice coords & 255, +1); the mask only
        // lets the compiler drop the bounds check
        self.p[i & 511] as usize
    }

    #[inline(always)]
    pub fn col(&self, x: f64, z: f64) -> NoiseCol {
        let fx = floor(x);
        let fz = floor(z);
        let x = x - fx;
        let z = z - fz;
        let xi = (to_i32(fx) & 255) as usize;
        let zi = (to_i32(fz) & 255) as usize;
        NoiseCol { a0: self.h(xi), a1: self.h(xi + 1), zi, x, z, u: fade(x), w: fade(z) }
    }

    /// Gradient noise at (column, y), output ≈ [-1, 1].
    #[inline(always)]
    pub fn noise_col(&self, c: &NoiseCol, y: f64) -> f64 {
        let fy = floor(y);
        let y = y - fy;
        let yi = (to_i32(fy) & 255) as usize;
        let v = fade(y);
        let (x, z, u, w, zi) = (c.x, c.z, c.u, c.w, c.zi);
        let a = c.a0 + yi;
        let aa = self.h(a) + zi;
        let ab = self.h(a + 1) + zi;
        let b = c.a1 + yi;
        let ba = self.h(b) + zi;
        let bb = self.h(b + 1) + zi;
        let g000 = grad(self.h(aa), x, y, z);
        let g100 = grad(self.h(ba), x - 1.0, y, z);
        let g010 = grad(self.h(ab), x, y - 1.0, z);
        let g110 = grad(self.h(bb), x - 1.0, y - 1.0, z);
        let g001 = grad(self.h(aa + 1), x, y, z - 1.0);
        let g101 = grad(self.h(ba + 1), x - 1.0, y, z - 1.0);
        let g011 = grad(self.h(ab + 1), x, y - 1.0, z - 1.0);
        let g111 = grad(self.h(bb + 1), x - 1.0, y - 1.0, z - 1.0);
        let x00 = g000 + u * (g100 - g000);
        let x10 = g010 + u * (g110 - g010);
        let x01 = g001 + u * (g101 - g001);
        let x11 = g011 + u * (g111 - g011);
        let y0 = x00 + v * (x10 - x00);
        let y1 = x01 + v * (x11 - x01);
        y0 + w * (y1 - y0)
    }

    /// Gradient noise, output ≈ [-1, 1].
    #[inline]
    pub fn noise(&self, x: f64, y: f64, z: f64) -> f64 {
        let c = self.col(x, z);
        self.noise_col(&c, y)
    }

    /// 2D slice (z = 0.37).
    #[inline]
    pub fn noise2(&self, x: f64, y: f64) -> f64 {
        self.noise(x, y, 0.37)
    }

    /// fbm with lacunarity 2.03 and gain 0.5 (the defaults the headland uses).
    pub fn fbm(&self, mut x: f64, mut y: f64, mut z: f64, oct: u32) -> f64 {
        let lac = 2.03;
        let gain = 0.5;
        let mut s = 0.0;
        let mut a = 1.0;
        let mut n = 0.0;
        for _ in 0..oct {
            s += a * self.noise(x, y, z);
            n += a;
            a *= gain;
            x = x * lac + 19.1;
            y = y * lac - 7.7;
            z = z * lac + 3.3;
        }
        s / n
    }

    #[inline]
    pub fn fbm2(&self, x: f64, y: f64, oct: u32) -> f64 {
        self.fbm(x, y, 0.37, oct)
    }
}
