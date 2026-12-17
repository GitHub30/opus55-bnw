/**
 * Small deterministic RNG (mulberry32) used by every effect recipe, so a sequence of fx calls replays
 * identically after reseed() (sandbox captures, tests). No allocations.
 */
export class Rng {
  private s: number;
  constructor(seed = 0x5eed) {
    this.s = seed >>> 0;
  }
  seed(seed: number): void {
    this.s = seed >>> 0;
  }
  /** [0, 1) */
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** [a, b) */
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  /** [-1, 1) */
  signed(): number {
    return this.next() * 2 - 1;
  }
  int(n: number): number {
    return Math.floor(this.next() * n) % n;
  }
  /** Approximately normal (mean 0, sd ~1) — sum of 3 uniforms. */
  gauss(): number {
    return (this.next() + this.next() + this.next() - 1.5) * 2;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}
