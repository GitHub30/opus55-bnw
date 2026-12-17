/**
 * Small deterministic PRNG helpers (mulberry32). Used for per-play randomisation of SFX, the
 * procedural noise / impulse-response buffers and the generative score. Deterministic for a seed so
 * the offline tests (scripts/audiotest.ts) are reproducible.
 */
export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Uniform float in [a, b). */
export function range(r: Rng, a: number, b: number): number {
  return a + (b - a) * r();
}

/** Integer in [a, b] inclusive. */
export function int(r: Rng, a: number, b: number): number {
  return a + Math.floor(r() * (b - a + 1));
}

export function chance(r: Rng, p: number): boolean {
  return r() < p;
}

export function pick<T>(r: Rng, arr: readonly T[]): T {
  return arr[Math.min(arr.length - 1, Math.floor(r() * arr.length))];
}

/** Pick from [value, weight] pairs (weights need not be normalised; non-positive weights are skipped). */
export function weighted<T>(r: Rng, entries: readonly (readonly [T, number])[]): T {
  let total = 0;
  for (const [, w] of entries) if (w > 0) total += w;
  let x = r() * total;
  for (const [v, w] of entries) {
    if (w <= 0) continue;
    x -= w;
    if (x <= 0) return v;
  }
  return entries[entries.length - 1][0];
}

/** Approximately normal (sum of 3 uniforms), mean 0, sd ≈ 0.5. */
export function gauss(r: Rng): number {
  return r() + r() + r() - 1.5;
}

/** Random multiplicative jitter: 1 ± amount. */
export function jitter(r: Rng, amount: number): number {
  return 1 + (r() * 2 - 1) * amount;
}
