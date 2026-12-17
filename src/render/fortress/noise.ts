/**
 * Deterministic noise for the fortress generators (CPU side).
 *  - rng(seed): mulberry32 PRNG
 *  - Noise3: improved gradient noise in 3D (+ fbm / ridged helpers), seeded permutation table
 *  - Periodic2: tileable 2D gradient noise (period in lattice cells) for procedural textures
 * Everything is allocation-free in the hot paths.
 */

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}
/** Polynomial smooth minimum (k = blend width). */
export function smin(a: number, b: number, k: number): number {
  const h = clamp01(0.5 + (0.5 * (b - a)) / k);
  return lerp(b, a, h) - k * h * (1 - h);
}
export function smax(a: number, b: number, k: number): number {
  return -smin(-a, -b, k);
}

const GX = new Float32Array([1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0, 1, 0, -1, 0]);
const GY = new Float32Array([1, 1, -1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1]);
const GZ = new Float32Array([0, 0, 0, 0, 1, 1, -1, -1, 1, 1, -1, -1, 0, 1, 0, -1]);

/** Seeded 3D gradient noise (Perlin "improved" style), output ≈ [-1, 1]. */
export class Noise3 {
  private readonly p = new Uint8Array(512);

  constructor(seed: number) {
    const r = rng(seed);
    const perm = new Uint8Array(256);
    for (let i = 0; i < 256; i++) perm[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = perm[i];
      perm[i] = perm[j];
      perm[j] = t;
    }
    for (let i = 0; i < 512; i++) this.p[i] = perm[i & 255];
  }

  noise(x: number, y: number, z: number): number {
    const p = this.p;
    let X = Math.floor(x);
    let Y = Math.floor(y);
    let Z = Math.floor(z);
    x -= X;
    y -= Y;
    z -= Z;
    X &= 255;
    Y &= 255;
    Z &= 255;
    const u = x * x * x * (x * (x * 6 - 15) + 10);
    const v = y * y * y * (y * (y * 6 - 15) + 10);
    const w = z * z * z * (z * (z * 6 - 15) + 10);
    const A = p[X] + Y;
    const AA = p[A] + Z;
    const AB = p[A + 1] + Z;
    const B = p[X + 1] + Y;
    const BA = p[B] + Z;
    const BB = p[B + 1] + Z;
    let h = p[AA] & 15;
    const g000 = GX[h] * x + GY[h] * y + GZ[h] * z;
    h = p[BA] & 15;
    const g100 = GX[h] * (x - 1) + GY[h] * y + GZ[h] * z;
    h = p[AB] & 15;
    const g010 = GX[h] * x + GY[h] * (y - 1) + GZ[h] * z;
    h = p[BB] & 15;
    const g110 = GX[h] * (x - 1) + GY[h] * (y - 1) + GZ[h] * z;
    h = p[AA + 1] & 15;
    const g001 = GX[h] * x + GY[h] * y + GZ[h] * (z - 1);
    h = p[BA + 1] & 15;
    const g101 = GX[h] * (x - 1) + GY[h] * y + GZ[h] * (z - 1);
    h = p[AB + 1] & 15;
    const g011 = GX[h] * x + GY[h] * (y - 1) + GZ[h] * (z - 1);
    h = p[BB + 1] & 15;
    const g111 = GX[h] * (x - 1) + GY[h] * (y - 1) + GZ[h] * (z - 1);
    const x00 = g000 + u * (g100 - g000);
    const x10 = g010 + u * (g110 - g010);
    const x01 = g001 + u * (g101 - g001);
    const x11 = g011 + u * (g111 - g011);
    const y0 = x00 + v * (x10 - x00);
    const y1 = x01 + v * (x11 - x01);
    return y0 + w * (y1 - y0);
  }

  /** 2D slice (z = 0.5 offset keeps it away from lattice planes). */
  noise2(x: number, y: number): number {
    return this.noise(x, y, 0.37);
  }

  fbm(x: number, y: number, z: number, oct: number, lac = 2.03, gain = 0.5): number {
    let s = 0;
    let a = 1;
    let n = 0;
    for (let i = 0; i < oct; i++) {
      s += a * this.noise(x, y, z);
      n += a;
      a *= gain;
      x = x * lac + 19.1;
      y = y * lac - 7.7;
      z = z * lac + 3.3;
    }
    return s / n;
  }

  fbm2(x: number, y: number, oct: number, lac = 2.03, gain = 0.5): number {
    return this.fbm(x, y, 0.37, oct, lac, gain);
  }

  /** Ridged multifractal-ish: sharp crests at 1, valleys at 0. */
  ridged(x: number, y: number, z: number, oct: number, lac = 2.1, gain = 0.5): number {
    let s = 0;
    let a = 1;
    let n = 0;
    for (let i = 0; i < oct; i++) {
      const v = 1 - Math.abs(this.noise(x, y, z));
      s += a * v * v;
      n += a;
      a *= gain;
      x = x * lac + 5.3;
      y = y * lac + 1.9;
      z = z * lac - 8.1;
    }
    return s / n;
  }
}

/**
 * Tileable 2D gradient noise: lattice period `period` cells. Sample with coordinates in lattice units
 * (x in [0, period) maps once over the tile).
 */
export class Periodic2 {
  private readonly gx: Float32Array;
  private readonly gy: Float32Array;
  readonly period: number;

  constructor(seed: number, period: number) {
    this.period = period;
    const r = rng(seed);
    this.gx = new Float32Array(period * period);
    this.gy = new Float32Array(period * period);
    for (let i = 0; i < period * period; i++) {
      const a = r() * Math.PI * 2;
      this.gx[i] = Math.cos(a);
      this.gy[i] = Math.sin(a);
    }
  }

  noise(x: number, y: number): number {
    const P = this.period;
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const x0 = ((xi % P) + P) % P;
    const y0 = ((yi % P) + P) % P;
    const x1 = (x0 + 1) % P;
    const y1 = (y0 + 1) % P;
    const i00 = y0 * P + x0;
    const i10 = y0 * P + x1;
    const i01 = y1 * P + x0;
    const i11 = y1 * P + x1;
    const d00 = this.gx[i00] * fx + this.gy[i00] * fy;
    const d10 = this.gx[i10] * (fx - 1) + this.gy[i10] * fy;
    const d01 = this.gx[i01] * fx + this.gy[i01] * (fy - 1);
    const d11 = this.gx[i11] * (fx - 1) + this.gy[i11] * (fy - 1);
    const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const a = d00 + u * (d10 - d00);
    const b = d01 + u * (d11 - d01);
    return (a + v * (b - a)) * 1.414;
  }
}

/** Tileable fbm: one Periodic2 per octave with doubling period (keeps every octave seamless). */
export class PeriodicFbm {
  private readonly layers: Periodic2[] = [];

  constructor(seed: number, basePeriod: number, octaves: number) {
    let p = basePeriod;
    for (let i = 0; i < octaves; i++) {
      this.layers.push(new Periodic2(seed * 31 + i * 101 + 7, p));
      p *= 2;
    }
  }

  /** u, v in [0, 1) tile space. Returns ≈ [-1, 1]. */
  fbm(u: number, v: number, gain = 0.5, maxOct = 99): number {
    let s = 0;
    let a = 1;
    let n = 0;
    const L = Math.min(this.layers.length, maxOct);
    for (let i = 0; i < L; i++) {
      const layer = this.layers[i];
      s += a * layer.noise(u * layer.period, v * layer.period);
      n += a;
      a *= gain;
    }
    return s / n;
  }

  ridged(u: number, v: number, gain = 0.5, maxOct = 99): number {
    let s = 0;
    let a = 1;
    let n = 0;
    const L = Math.min(this.layers.length, maxOct);
    for (let i = 0; i < L; i++) {
      const layer = this.layers[i];
      const r = 1 - Math.abs(layer.noise(u * layer.period, v * layer.period));
      s += a * r * r;
      n += a;
      a *= gain;
    }
    return s / n;
  }

  octave(i: number, u: number, v: number): number {
    const layer = this.layers[Math.min(i, this.layers.length - 1)];
    return layer.noise(u * layer.period, v * layer.period);
  }
}

/** Tileable Worley (cellular) noise F1/F2 distances in tile space (cells per tile = n). */
export class PeriodicWorley {
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  readonly n: number;

  constructor(seed: number, n: number) {
    this.n = n;
    const r = rng(seed);
    this.px = new Float32Array(n * n);
    this.py = new Float32Array(n * n);
    for (let i = 0; i < n * n; i++) {
      this.px[i] = r();
      this.py[i] = r();
    }
  }

  /** Writes [F1, F2, cellId] for tile coords u, v ∈ [0,1). */
  sample(u: number, v: number, out: Float32Array): void {
    const n = this.n;
    const x = u * n;
    const y = v * n;
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    let f1 = 9;
    let f2 = 9;
    let id = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = xi + dx;
        const cy = yi + dy;
        const wx = ((cx % n) + n) % n;
        const wy = ((cy % n) + n) % n;
        const k = wy * n + wx;
        const ddx = cx + this.px[k] - x;
        const ddy = cy + this.py[k] - y;
        const d = Math.sqrt(ddx * ddx + ddy * ddy);
        if (d < f1) {
          f2 = f1;
          f1 = d;
          id = k;
        } else if (d < f2) f2 = d;
      }
    }
    out[0] = f1;
    out[1] = f2;
    out[2] = id;
  }
}
