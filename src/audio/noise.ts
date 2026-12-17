/**
 * Pre-rendered procedural noise buffers, generated once per audio context (lazily, on first use)
 * and shared by every voice. All buffers are mono, loop seamlessly (cross-faded ends) and are
 * normalised so synthesis gains are comparable between them.
 */
import { mulberry32, type Rng } from './rng';

export type NoiseKind = 'white' | 'pink' | 'brown' | 'crackle' | 'bubbles' | 'drops';

/** Buffer lengths (s): different, non-harmonic lengths so layered loops never line up. */
const LENGTH: Record<NoiseKind, number> = {
  white: 3.1,
  pink: 4.3,
  brown: 3.7,
  crackle: 2.9,
  bubbles: 3.3,
  drops: 2.3,
};

export class NoiseBank {
  private readonly cache = new Map<NoiseKind, AudioBuffer>();

  constructor(
    readonly ctx: BaseAudioContext,
    private readonly seed = 0x5eed1e55,
  ) {}

  get(kind: NoiseKind): AudioBuffer {
    let b = this.cache.get(kind);
    if (!b) {
      const sr = this.ctx.sampleRate;
      const data = GENERATORS[kind](Math.round(LENGTH[kind] * sr), sr, mulberry32(this.seed ^ hash(kind)));
      b = this.ctx.createBuffer(1, data.length, sr);
      b.copyToChannel(data, 0);
      this.cache.set(kind, b);
    }
    return b;
  }

  /** Generate every buffer now (call from an idle callback after unlock to avoid a hitch later). */
  warm(): void {
    for (const k of Object.keys(LENGTH) as NoiseKind[]) this.get(k);
  }

  /** Total bytes held (diagnostics). */
  bytes(): number {
    let n = 0;
    for (const b of this.cache.values()) n += b.length * b.numberOfChannels * 4;
    return n;
  }
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

// ───────────────────────────────────────────────────────────── generators

type F32 = Float32Array<ArrayBuffer>;
type Gen = (n: number, sr: number, r: Rng) => F32;

const GENERATORS: Record<NoiseKind, Gen> = {
  white(n, _sr, r) {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = r() * 2 - 1;
    return normaliseRms(out, 0.3);
  },

  pink(n, _sr, r) {
    // Paul Kellet's refined pink filter, generated with a crossfade tail for a seamless loop.
    const fade = Math.min(4096, n >> 3);
    const raw = new Float32Array(n + fade);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < raw.length; i++) {
      const w = r() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      raw[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
      b6 = w * 0.115926;
    }
    return normaliseRms(removeDc(loopFold(raw, n, fade)), 0.3);
  },

  brown(n, sr, r) {
    // Leaky integrated white noise (−6 dB/oct) with a gentle DC-blocking leak.
    const fade = Math.min(8192, n >> 2);
    const raw = new Float32Array(n + fade);
    const leak = 1 - (2 * Math.PI * 12) / sr;
    let y = 0;
    for (let i = 0; i < raw.length; i++) {
      y = y * leak + (r() * 2 - 1) * 0.06;
      raw[i] = y;
    }
    return normaliseRms(removeDc(loopFold(raw, n, fade)), 0.3);
  },

  crackle(n, sr, r) {
    // Sparse pops of random size (power-law amplitudes): debris, rocket motor crackle, fire.
    const out = new Float32Array(n);
    let t = 0;
    while (t < n) {
      t += Math.max(1, Math.round((-Math.log(1 - r()) / 140) * sr));
      if (t >= n) break;
      const amp = Math.pow(r(), 2.2) * (r() < 0.5 ? -1 : 1);
      const len = Math.round((0.0004 + r() * 0.0028) * sr);
      const tau = len * 0.35;
      let lp = 0;
      for (let k = 0; k < len; k++) {
        const idx = (t + k) % n;
        lp += ((r() * 2 - 1) - lp) * 0.55;
        out[idx] += amp * lp * Math.exp(-k / tau) * (k === 0 ? 2.2 : 1);
      }
    }
    return normalisePeak(removeDc(out), 0.9);
  },

  bubbles(n, sr, r) {
    // Minnaert-style bubbles: decaying sines whose pitch rises as they shrink / approach the surface.
    const out = new Float32Array(n);
    let t = 0;
    while (t < n) {
      t += Math.max(1, Math.round((-Math.log(1 - r()) / 55) * sr));
      if (t >= n) break;
      const f0 = 250 * Math.pow(9, Math.pow(r(), 1.6)); // skewed: many small (high), few big (low)
      const tau = 18 / (Math.PI * f0) + 0.002;
      const len = Math.min(Math.round(tau * 6 * sr), sr);
      const amp = (0.25 + 0.75 * r()) * Math.sqrt(400 / f0);
      let ph = 0;
      for (let k = 0; k < len; k++) {
        const tt = k / sr;
        const f = f0 * (1 + (0.6 * tt) / tau);
        ph += (2 * Math.PI * f) / sr;
        const env = Math.exp(-tt / tau) * Math.min(1, k / (0.0006 * sr));
        out[(t + k) % n] += amp * env * Math.sin(ph);
      }
    }
    return normalisePeak(removeDc(out), 0.85);
  },

  drops(n, sr, r) {
    // Rain on water: dense tiny clicks + occasional high droplet "plinks".
    const out = new Float32Array(n);
    let t = 0;
    while (t < n) {
      t += Math.max(1, Math.round((-Math.log(1 - r()) / 520) * sr));
      if (t >= n) break;
      const amp = Math.pow(r(), 1.8);
      const len = Math.round((0.0003 + r() * 0.0012) * sr);
      for (let k = 0; k < len; k++) out[(t + k) % n] += amp * (r() * 2 - 1) * Math.exp((-k / len) * 4);
      if (r() < 0.12) {
        const f = 2200 + r() * 3800;
        const tau = 0.002 + r() * 0.004;
        const pl = Math.round(tau * 6 * sr);
        let ph = 0;
        for (let k = 0; k < pl; k++) {
          ph += (2 * Math.PI * f * (1 + (k / sr / tau) * 0.4)) / sr;
          out[(t + k) % n] += amp * 0.6 * Math.exp(-k / sr / tau) * Math.sin(ph);
        }
      }
    }
    return normaliseRms(removeDc(out), 0.12);
  },
};

// ───────────────────────────────────────────────────────────── utilities

/** Fold the `fade` extra samples into the start so the buffer loops without a seam. */
function loopFold(raw: F32, n: number, fade: number): F32 {
  const out = raw.slice(0, n);
  for (let i = 0; i < fade; i++) {
    const a = i / fade; // 0 → 1 over the fade
    // equal-power crossfade between the tail continuation and the original start
    out[i] = raw[n + i] * Math.cos((a * Math.PI) / 2) + raw[i] * Math.sin((a * Math.PI) / 2);
  }
  return out;
}

export function removeDc<T extends Float32Array>(x: T): T {
  let m = 0;
  for (let i = 0; i < x.length; i++) m += x[i];
  m /= x.length || 1;
  for (let i = 0; i < x.length; i++) x[i] -= m;
  return x;
}

export function normaliseRms<T extends Float32Array>(x: T, target: number): T {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  const rms = Math.sqrt(s / (x.length || 1));
  if (rms > 0) {
    const k = target / rms;
    for (let i = 0; i < x.length; i++) x[i] *= k;
  }
  return x;
}

export function normalisePeak<T extends Float32Array>(x: T, target: number): T {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
  if (p > 0) {
    const k = target / p;
    for (let i = 0; i < x.length; i++) x[i] *= k;
  }
  return x;
}
