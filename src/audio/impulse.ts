/**
 * Procedurally generated impulse responses for the shared convolution reverbs.
 *
 *  sea        – open water near a rocky harbour: short pre-delay, a handful of discrete cliff/harbour-wall
 *               reflections, then a sparse, "rolling" diffuse tail whose high frequencies die quickly
 *               (air absorption over distance). Gives guns and explosions their outdoor roll.
 *  underwater – dense and dark: almost no pre-delay, quickly lowpassed tail, slow shimmer. Used for
 *               torpedoes, sonar and anything below y = 0.
 *
 * Generated directly in JS (~10 ms) into stereo AudioBuffers, energy-normalised so the wet level is
 * predictable regardless of length.
 */
import { mulberry32, type Rng } from './rng';

export type ImpulseKind = 'sea' | 'underwater';

interface IrSpec {
  seconds: number;
  preDelay: number;
  rt60: number;
  /** Lowpass cutoff (Hz) at the start and the end of the tail (time-varying one-pole, applied twice). */
  cutStart: number;
  cutEnd: number;
  /** Diffuse tail onset fade (s). */
  attack: number;
  /** Discrete early reflections: [time s, gain]. */
  taps: number;
  tapSpan: [number, number];
  /** Slow amplitude "roll" of the tail (0 = steady). */
  roll: number;
  rollRate: number;
}

const SPECS: Record<ImpulseKind, IrSpec> = {
  sea: {
    seconds: 1.9,
    preDelay: 0.014,
    rt60: 1.75,
    cutStart: 6500,
    cutEnd: 420,
    attack: 0.05,
    taps: 11,
    tapSpan: [0.03, 0.42],
    roll: 0.38,
    rollRate: 2.6,
  },
  underwater: {
    seconds: 1.25,
    preDelay: 0.003,
    rt60: 1.1,
    cutStart: 1400,
    cutEnd: 180,
    attack: 0.012,
    taps: 5,
    tapSpan: [0.01, 0.09],
    roll: 0.22,
    rollRate: 1.3,
  },
};

export function createImpulse(ctx: BaseAudioContext, kind: ImpulseKind, seed = 0x1a2b3c): AudioBuffer {
  const sr = ctx.sampleRate;
  const spec = SPECS[kind];
  const n = Math.round(spec.seconds * sr);
  const buf = ctx.createBuffer(2, n, sr);
  const r = mulberry32(seed ^ (kind === 'sea' ? 0x9e3779b9 : 0x7f4a7c15));
  // Shared early-reflection pattern, slightly different per channel (stereo width).
  const taps: { t: number; g: number; w: number }[] = [];
  for (let i = 0; i < spec.taps; i++) {
    const u = Math.pow(r(), 0.8);
    const t = spec.tapSpan[0] + (spec.tapSpan[1] - spec.tapSpan[0]) * u;
    taps.push({ t, g: (0.35 + 0.65 * r()) * Math.exp(-t * 3.2), w: 0.0008 + r() * 0.0025 });
  }
  for (let ch = 0; ch < 2; ch++) {
    const data = new Float32Array(n);
    renderTail(data, sr, spec, r);
    for (const tap of taps) addTap(data, sr, tap.t + (ch ? 0.0017 : 0) + (r() - 0.5) * 0.004, tap.g * (0.8 + 0.4 * r()), tap.w, r);
    // fade the last 60 ms so the IR ends cleanly
    const tail = Math.round(0.06 * sr);
    for (let i = 0; i < tail; i++) data[n - 1 - i] *= i / tail;
    buf.copyToChannel(data, ch);
  }
  normaliseEnergy(buf);
  return buf;
}

function renderTail(out: Float32Array, sr: number, spec: IrSpec, r: Rng): void {
  const n = out.length;
  const tau = spec.rt60 / Math.log(1000);
  const start = Math.round(spec.preDelay * sr);
  // smooth random "roll" (outdoor echoes arrive in waves)
  const rollPts = Math.ceil(spec.seconds * spec.rollRate) + 2;
  const roll = new Float32Array(rollPts);
  for (let i = 0; i < rollPts; i++) roll[i] = r();
  let y1 = 0;
  let y2 = 0;
  for (let i = start; i < n; i++) {
    const t = (i - start) / sr;
    const env = Math.exp(-t / tau) * Math.min(1, t / spec.attack);
    const rp = t * spec.rollRate;
    const ri = Math.floor(rp);
    const rf = rp - ri;
    const rv = roll[ri] + (roll[Math.min(ri + 1, rollPts - 1)] - roll[ri]) * (0.5 - 0.5 * Math.cos(Math.PI * rf));
    const amp = env * (1 - spec.roll + spec.roll * 2 * rv);
    const fc = spec.cutEnd + (spec.cutStart - spec.cutEnd) * Math.exp(-t / (tau * 0.55));
    const a = 1 - Math.exp((-2 * Math.PI * fc) / sr);
    const x = (r() * 2 - 1) * amp;
    y1 += a * (x - y1);
    y2 += a * (y1 - y2);
    out[i] += y2 * (1 + (2 * spec.cutStart) / fc) ** 0.5 * 0.5; // compensate the level lost to the lowpass
  }
}

function addTap(out: Float32Array, sr: number, t: number, g: number, width: number, r: Rng): void {
  const i0 = Math.max(0, Math.round(t * sr));
  const len = Math.max(2, Math.round(width * sr));
  let lp = 0;
  for (let k = 0; k < len && i0 + k < out.length; k++) {
    lp += ((r() * 2 - 1) - lp) * 0.35;
    out[i0 + k] += g * lp * Math.exp((-3 * k) / len) * 2.2;
  }
}

function normaliseEnergy(buf: AudioBuffer): void {
  let e = 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < d.length; i++) e += d[i] * d[i];
  }
  e /= buf.numberOfChannels;
  if (e <= 0) return;
  const k = 1 / Math.sqrt(e);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] *= k;
  }
}
