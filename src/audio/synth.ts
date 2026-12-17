/**
 * Low-level synthesis helpers shared by SFX, ambience and music. Every helper works on any
 * BaseAudioContext (real-time or offline). Source nodes created through a Synth are registered in
 * `s.sources` so a voice can stop them early when it is stolen.
 */
import type { NoiseBank, NoiseKind } from './noise';
import type { Rng } from './rng';

export interface Synth {
  readonly ctx: BaseAudioContext;
  readonly bank: NoiseBank;
  r: Rng;
  /** Sources created since the last reset (filled by noise() / osc()). */
  sources: AudioScheduledSourceNode[];
}

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const midiHz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);
export const dbToGain = (db: number): number => Math.pow(10, db / 20);

/** −60 dB point of an exponential decay with time constant tau. */
export const T60 = (tau: number): number => tau * 6.91;

/** Looping noise source starting at a random offset; stops at t + dur. */
export function noise(s: Synth, kind: NoiseKind, t: number, dur: number, rate = 1): AudioBufferSourceNode {
  const src = s.ctx.createBufferSource();
  const buf = s.bank.get(kind);
  src.buffer = buf;
  src.loop = true;
  if (rate !== 1) src.playbackRate.value = rate;
  src.start(t, s.r() * buf.duration * 0.95);
  src.stop(t + Math.max(0.01, dur));
  s.sources.push(src);
  return src;
}

/**
 * Oscillator with k-rate frequency/detune (pitch glides are evaluated once per render quantum: an
 * a-rate exponential glide costs ~4× a plain oscillator in Chromium). Pass `audioRate` for oscillators
 * whose frequency is modulated by another node (FM, vibrato).
 */
export function osc(s: Synth, type: OscillatorType | PeriodicWave, freq: number, t: number, dur: number, detune = 0, audioRate = false): OscillatorNode {
  const o = s.ctx.createOscillator();
  if (!audioRate) {
    try {
      o.frequency.automationRate = 'k-rate';
      o.detune.automationRate = 'k-rate';
    } catch {
      /* a-rate only */
    }
  }
  if (typeof type === 'string') o.type = type as OscillatorType;
  else o.setPeriodicWave(type);
  o.frequency.value = freq;
  if (detune) o.detune.value = detune;
  o.start(t);
  o.stop(t + Math.max(0.01, dur));
  s.sources.push(o);
  return o;
}

/**
 * Biquad with k-rate parameters: an automated a-rate biquad recomputes its coefficients for every sample
 * (Chromium), which made filter sweeps the single biggest CPU cost of the mix. One update per 128-frame
 * render quantum (2.7 ms) is inaudible for our sweeps and several times cheaper.
 */
export function kRate(f: BiquadFilterNode): BiquadFilterNode {
  for (const p of [f.frequency, f.Q, f.gain, f.detune]) {
    try {
      p.automationRate = 'k-rate';
    } catch {
      /* older engines: a-rate only */
    }
  }
  return f;
}

export function filter(s: Synth, type: BiquadFilterType, freq: number, q = 0.707): BiquadFilterNode {
  const f = kRate(s.ctx.createBiquadFilter());
  f.type = type;
  f.frequency.value = clamp(freq, 10, s.ctx.sampleRate * 0.45);
  f.Q.value = q;
  return f;
}

export function amp(s: Synth, v = 0): GainNode {
  const g = s.ctx.createGain();
  g.gain.value = v;
  return g;
}

export function panner(s: Synth, pan: number): StereoPannerNode {
  const p = s.ctx.createStereoPanner();
  p.pan.value = clamp(pan, -1, 1);
  return p;
}

/** Chain nodes left to right; returns the last. */
export function chain(...nodes: AudioNode[]): AudioNode {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes[nodes.length - 1];
}

/**
 * Attack / exponential-decay envelope on a gain param: 0 → peak (linear, `attack` s) → decays with
 * time constant `tau`. Returns the absolute time at which it is ~−60 dB.
 */
export function ad(p: AudioParam, t: number, peak: number, attack: number, tau: number): number {
  p.setValueAtTime(0, t);
  p.linearRampToValueAtTime(peak, t + attack);
  p.setTargetAtTime(0, t + attack, tau);
  return t + attack + T60(tau);
}

/** Additional hit on an envelope that already has events (fast re-attack, then decay). */
export function hit(p: AudioParam, t: number, peak: number, tau: number, attackTau = 0.002): number {
  p.setTargetAtTime(peak, t, attackTau);
  p.setTargetAtTime(0, t + attackTau * 4, tau);
  return t + attackTau * 4 + T60(tau);
}

/** Attack / hold / release envelope. */
export function ahr(p: AudioParam, t: number, peak: number, attack: number, hold: number, releaseTau: number): number {
  p.setValueAtTime(0, t);
  p.linearRampToValueAtTime(peak, t + attack);
  p.setValueAtTime(peak, t + attack + hold);
  p.setTargetAtTime(0, t + attack + hold, releaseTau);
  return t + attack + hold + T60(releaseTau);
}

/** Exponential pitch glide f0 → f1 over `dur` seconds. */
export function glide(p: AudioParam, t: number, f0: number, f1: number, dur: number): void {
  p.setValueAtTime(Math.max(1, f0), t);
  p.exponentialRampToValueAtTime(Math.max(1, f1), t + Math.max(0.001, dur));
}

/**
 * Random "rolling" envelope curve for rumbles / thunder / rocket roar: attack over `attackFrac` of the
 * duration, exponential-ish decay (`decay` = number of time constants over the curve), smooth random
 * amplitude modulation of `depth`, ending exactly at 0. `bumps` ≈ number of modulation maxima.
 */
export function rollCurve(r: Rng, points: number, attackFrac: number, decay: number, depth: number, peak: number, bumps = 8): Float32Array<ArrayBuffer> {
  const n = Math.max(4, points);
  const c = new Float32Array(n);
  const knots = Math.max(2, Math.round(bumps * 2) + 2);
  const kv = new Float32Array(knots);
  for (let i = 0; i < knots; i++) kv[i] = r();
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const a = attackFrac > 0 ? Math.min(1, u / attackFrac) : 1;
    const atk = a * a * (3 - 2 * a);
    const dec = Math.exp(-decay * Math.max(0, u - attackFrac));
    const kp = u * (knots - 1);
    const ki = Math.min(knots - 2, Math.floor(kp));
    const kf = kp - ki;
    const m = kv[ki] + (kv[ki + 1] - kv[ki]) * (0.5 - 0.5 * Math.cos(Math.PI * kf));
    const tailFade = u > 0.9 ? (1 - u) / 0.1 : 1;
    c[i] = peak * atk * dec * (1 - depth + depth * 2 * m) * tailFade;
  }
  c[n - 1] = 0;
  return c;
}

const satCurves = new Map<number, Float32Array<ArrayBuffer>>();
/** tanh saturation curve (shared; WaveShaper copies it). */
export function satCurve(drive: number): Float32Array<ArrayBuffer> {
  let c = satCurves.get(drive);
  if (!c) {
    const n = 2048;
    c = new Float32Array(n);
    const k = Math.tanh(drive);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      c[i] = Math.tanh(drive * x) / k;
    }
    satCurves.set(drive, c);
  }
  return c;
}

export function shaper(s: Synth, drive: number): WaveShaperNode {
  const w = s.ctx.createWaveShaper();
  w.curve = satCurve(drive);
  w.oversample = 'none';
  return w;
}

// ───────────────────────────────────────────────────────────── periodic waves (per context)

export interface Waves {
  /** Warm string-ensemble-like spectrum (1/n^1.25, odd partials slightly favoured). */
  soft: PeriodicWave;
  /** Bright brass-like spectrum with a formant bump around partials 4–7. */
  brass: PeriodicWave;
  /** Hollow, reedy (mostly odd partials). */
  reed: PeriodicWave;
}

const waveCache = new WeakMap<BaseAudioContext, Waves>();

export function waves(ctx: BaseAudioContext): Waves {
  let w = waveCache.get(ctx);
  if (!w) {
    const build = (n: number, amp: (k: number) => number) => {
      const real = new Float32Array(n + 1);
      const imag = new Float32Array(n + 1);
      for (let k = 1; k <= n; k++) imag[k] = amp(k);
      return ctx.createPeriodicWave(real, imag);
    };
    w = {
      soft: build(40, (k) => (1 / Math.pow(k, 1.25)) * (k % 2 ? 1 : 0.78)),
      brass: build(48, (k) => (1 / k) * (1 + 1.4 * Math.exp(-((k - 5.5) ** 2) / 6))),
      reed: build(32, (k) => (k % 2 ? 1 / k : 0.08 / k)),
    };
    waveCache.set(ctx, w);
  }
  return w;
}
