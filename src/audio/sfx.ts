/**
 * SFX catalogue: one synthesis function per sound of AudioEngine.play plus voice-management metadata.
 * Every sound is layered synthesis from the shared noise bank + oscillators, randomised per play
 * (pitch, filter, decay), and returns its end time so the voice can be cleaned up exactly.
 * All sounds — including the victory/defeat stingers — are original designs.
 */
import type { AudioEngine } from '../app/contracts';
import { bell, brass, cymbalSwell, horn, pad, taiko, tom } from './instruments';
import { int, jitter, range } from './rng';
import { ad, ahr, amp, chain, clamp, filter, glide, hit, lerp, noise, osc, rollCurve, shaper, T60, type Synth } from './synth';

export type SoundId = Parameters<AudioEngine['play']>[0];
export type Category = 'gun' | 'launch' | 'explosion' | 'water' | 'impact' | 'sonar' | 'ui' | 'alert' | 'stinger';

export interface PlayVariant {
  /** The gain passed to play() (0..1+): some sounds use it as a size hint (splash). */
  gain: number;
  /**
   * Reduced level of detail: distant voices, a busy voice budget or the lite profile. Secondary layers
   * that would be masked anyway (debris crackle, extra partials, bubbles…) are skipped to save CPU.
   */
  lod?: boolean;
}
/** Schedules a sound on `out` starting at `t`; returns the absolute end time. */
export type SfxFn = (s: Synth, out: AudioNode, t: number, v: PlayVariant) => number;

export interface SoundDef {
  cat: Category;
  /** Output level of the voice (calibrated so single sounds peak where intended). */
  level: number;
  /** Nominal loudness 0..1 (priority when voices must be stolen). */
  loud: number;
  /** Decay time constant (s) used to age a voice's loudness for priority decisions. */
  tau: number;
  /** Minimum interval between two triggers of this sound (s). */
  minGap: number;
  /** Max simultaneous voices of this exact sound. */
  maxVoices?: number;
  spatial: boolean;
  bus: 'sfx' | 'ui';
  /** Reverb send level (0..1) — sea reverb above water, underwater reverb below. */
  verb: number;
  /** Lowpass cutoff (Hz) when submerged (default 600). */
  uwCut?: number;
  /** Distant instances arrive slightly later (heavy guns, huge blasts). */
  distDelay?: boolean;
  /** Music ducking: [dB, hold s, release s] (scaled by loudness). */
  duck?: readonly [number, number, number];
  synth: SfxFn;
}

// ───────────────────────────────────────────────────────────── guns

/** Naval gun of calibre c (0 small … 1 heavy): crack + body + pitched thump + rolling tail. */
function gun(c: number): SfxFn {
  return (s, out, t, v) => {
    const r = s.r;
    const p = jitter(r, 0.07);
    const d = jitter(r, 0.1);
    // crack: band-passed noise, very fast
    const crackF = filter(s, 'bandpass', lerp(3300, 1350, c) * p, 0.75);
    const crackG = amp(s);
    let end = ad(crackG.gain, t, lerp(1.0, 0.85, c), 0.0007, lerp(0.009, 0.03, c) * d);
    // body: low-passed noise with a closing filter
    const bodyF = filter(s, 'lowpass', lerp(1800, 800, c) * p, 0.8);
    bodyF.frequency.setValueAtTime(lerp(1800, 800, c) * p, t);
    bodyF.frequency.setTargetAtTime(lerp(420, 130, c) * p, t + 0.004, lerp(0.03, 0.12, c));
    const bodyG = amp(s);
    end = Math.max(end, ad(bodyG.gain, t, lerp(0.8, 1.0, c), 0.0015, lerp(0.045, 0.2, c) * d));
    const wn = noise(s, 'white', t, end - t + 0.01);
    chain(wn, crackF, crackG, out);
    if (c > 0.6 && !v.lod) chain(wn, bodyF, amp(s, 1.8), shaper(s, 1.4), bodyG, out);
    else chain(wn, bodyF, bodyG, out);
    // pitched thump (the "boom" you feel)
    const thG = amp(s);
    const thEnd = ad(thG.gain, t, lerp(0.6, 1.0, c), 0.002, lerp(0.05, 0.24, c) * d);
    const th = osc(s, 'sine', lerp(170, 70, c) * p, t, thEnd - t);
    glide(th.frequency, t, lerp(170, 70, c) * p, lerp(62, 29, c) * p, lerp(0.07, 0.3, c));
    chain(th, thG, out);
    end = Math.max(end, thEnd);
    // rolling tail for medium and heavy calibres
    if (c >= 0.4) {
      const tailDur = lerp(0.9, 3.8, c) * d;
      const t1 = t + 0.012;
      const tf = filter(s, 'lowpass', lerp(650, 280, c) * p, 0.6);
      const tg = amp(s);
      tg.gain.setValueCurveAtTime(rollCurve(r, Math.round(24 * tailDur) + 8, 0.05, 3.0, 0.45, lerp(0.45, 0.8, c), lerp(4, 9, c)), t1, tailDur);
      chain(noise(s, 'brown', t1, tailDur + 0.01), tf, tg, out);
      end = Math.max(end, t1 + tailDur);
    }
    return end;
  };
}

/** Autocannon / CIWS burst: 4–6 rounds on shared sources, per-round re-triggered envelopes. */
const autocannon: SfxFn = (s, out, t) => {
  const r = s.r;
  const n = int(r, 4, 6);
  const iv = range(r, 0.06, 0.072);
  const p = jitter(r, 0.06);
  const crackF = filter(s, 'bandpass', 2700 * p, 0.9);
  const crackG = amp(s);
  const bodyF = filter(s, 'lowpass', 1100 * p, 0.9);
  const bodyG = amp(s);
  const mechF = filter(s, 'bandpass', 520 * p, 4);
  const mechG = amp(s);
  const thG = amp(s);
  for (const g of [crackG, bodyG, mechG, thG]) g.gain.setValueAtTime(0, t);
  const thF0 = 150 * p;
  const th = osc(s, 'sine', thF0, t, n * iv + 0.25);
  let last = t;
  for (let k = 0; k < n; k++) {
    const tk = t + k * iv + (k ? range(r, -0.004, 0.004) : 0);
    const a = range(r, 0.78, 1);
    hit(crackG.gain, tk, 1.0 * a, 0.009, 0.00025);
    hit(bodyG.gain, tk, 0.7 * a, 0.024, 0.0004);
    hit(mechG.gain, tk + 0.012, 0.35 * a, 0.016, 0.0005);
    hit(thG.gain, tk, 0.55 * a, 0.026, 0.0005);
    th.frequency.setValueAtTime(thF0 * range(r, 0.96, 1.04), tk);
    th.frequency.exponentialRampToValueAtTime(70 * p, tk + 0.035);
    last = tk;
  }
  const end = last + 0.004 + T60(0.026);
  const wn = noise(s, 'white', t, end - t);
  chain(wn, crackF, crackG, out);
  chain(wn, bodyF, bodyG, out);
  chain(wn, mechF, mechG, out);
  chain(th, thG, out);
  // short low tail behind the burst
  const tailDur = n * iv + 0.45;
  const tf = filter(s, 'lowpass', 520, 0.7);
  const tg = amp(s);
  tg.gain.setValueCurveAtTime(rollCurve(r, 32, 0.12, 2.5, 0.3, 0.32, 3), t + 0.01, tailDur);
  chain(noise(s, 'brown', t + 0.01, tailDur + 0.01), tf, tg, out);
  return Math.max(end, t + 0.01 + tailDur);
};

// ───────────────────────────────────────────────────────────── launches

interface LaunchSpec {
  /** Whoosh band-pass sweep: start → peak over `wT` s. */
  w0: number;
  w1: number;
  wT: number;
  roarCut: number;
  roarDur: number;
  th0: number;
  th1: number;
  crackle: number;
  roar: number;
}

function launch(o: LaunchSpec): SfxFn {
  return (s, out, t, v) => {
    const r = s.r;
    const p = jitter(r, 0.08);
    const d = jitter(r, 0.1);
    const roarDur = o.roarDur * d;
    // ignition pop
    const popF = filter(s, 'lowpass', 1600 * p, 0.7);
    const popG = amp(s);
    let end = ad(popG.gain, t, 0.75, 0.001, 0.045);
    // rising whoosh
    const wF = filter(s, 'bandpass', o.w0 * p, 1.3);
    wF.frequency.setValueAtTime(o.w0 * p, t);
    wF.frequency.exponentialRampToValueAtTime(o.w1 * p, t + o.wT);
    wF.frequency.exponentialRampToValueAtTime(o.w1 * p * 0.45, t + o.wT + roarDur);
    const wG = amp(s);
    wG.gain.setValueAtTime(0, t);
    wG.gain.linearRampToValueAtTime(0.85, t + 0.06);
    wG.gain.setTargetAtTime(0.6, t + 0.06, o.wT * 0.5);
    wG.gain.setTargetAtTime(0, t + o.wT, roarDur * 0.25);
    end = Math.max(end, t + o.wT + roarDur * 0.25 * 5.5);
    const wn = noise(s, 'white', t, end - t);
    chain(wn, popF, popG, out);
    chain(wn, wF, wG, out);
    // rocket roar with flutter
    const roF = filter(s, 'lowpass', o.roarCut * p, 0.8);
    const roG = amp(s);
    roG.gain.setValueCurveAtTime(rollCurve(r, Math.round(roarDur * 70) + 8, 0.03, 2.4, 0.28, o.roar, roarDur * 28), t + 0.01, roarDur);
    chain(noise(s, 'brown', t + 0.01, roarDur + 0.01), roF, roG, out);
    // motor crackle
    let cEnd = t;
    if (!v.lod) {
      const cF = filter(s, 'highpass', 1700, 0.7);
      const cG = amp(s);
      cEnd = ad(cG.gain, t + 0.03, o.crackle, 0.03, roarDur * 0.3);
      chain(noise(s, 'crackle', t + 0.03, cEnd - t - 0.03, range(r, 0.9, 1.3)), cF, cG, out);
    }
    // launch thump
    const thG = amp(s);
    const thEnd = ad(thG.gain, t, 0.55, 0.002, 0.07);
    const th = osc(s, 'sine', o.th0 * p, t, thEnd - t);
    glide(th.frequency, t, o.th0 * p, o.th1 * p, 0.1);
    chain(th, thG, out);
    return Math.max(end, t + 0.01 + roarDur, cEnd, thEnd);
  };
}

/** Torpedo: pneumatic thump + air slug + bubbles + propeller whir. */
const torpedoLaunch: SfxFn = (s, out, t) => {
  const r = s.r;
  const p = jitter(r, 0.08);
  const thG = amp(s);
  let end = ad(thG.gain, t, 0.95, 0.004, 0.09);
  const th = osc(s, 'sine', 88 * p, t, end - t);
  glide(th.frequency, t, 88 * p, 36 * p, 0.14);
  chain(th, thG, out);
  const aF = filter(s, 'bandpass', 360 * p, 0.9);
  const aG = amp(s);
  const aEnd = ad(aG.gain, t + 0.004, 1.0, 0.01, 0.08);
  const hF = filter(s, 'bandpass', 1900 * p, 0.8);
  const hG = amp(s);
  const hEnd = ad(hG.gain, t + 0.01, 0.35, 0.008, 0.11);
  const wn = noise(s, 'white', t, Math.max(aEnd, hEnd) - t);
  chain(wn, aF, aG, out);
  chain(wn, hF, hG, out);
  end = Math.max(end, aEnd, hEnd);
  // bubbles
  const bF = filter(s, 'lowpass', 2400, 0.6);
  const bG = amp(s);
  bG.gain.setValueAtTime(0, t);
  bG.gain.linearRampToValueAtTime(0.9, t + 0.08);
  bG.gain.setTargetAtTime(0, t + 0.15, 0.4);
  const bEnd = t + 0.15 + T60(0.4) * 0.85;
  chain(noise(s, 'bubbles', t, bEnd - t, range(r, 0.7, 1.0)), bF, bG, out);
  // propeller whir rising away
  const t2 = t + 0.15;
  const wDur = 1.6;
  const wG = amp(s);
  wG.gain.setValueAtTime(0, t2);
  wG.gain.linearRampToValueAtTime(0.16, t2 + 0.35);
  wG.gain.setTargetAtTime(0, t2 + 0.75, 0.28);
  const curve = new Float32Array(64);
  for (let i = 0; i < curve.length; i++) {
    const u = i / (curve.length - 1);
    curve[i] = 170 * p * (1 + 0.5 * u) * (1 + 0.02 * Math.sin(2 * Math.PI * 9 * u * wDur));
  }
  const wh = osc(s, 'triangle', 170 * p, t2, wDur);
  wh.frequency.setValueCurveAtTime(curve, t2, wDur);
  chain(wh, filter(s, 'lowpass', 650, 0.7), wG, out);
  return Math.max(end, bEnd, t2 + wDur);
};

/** Falling bomb: descending whistle with vibrato + matching air noise, growing as it approaches. */
const bombDrop: SfxFn = (s, out, t) => {
  const r = s.r;
  const D = range(r, 1.5, 1.9);
  const f0 = range(r, 1850, 2250);
  const f1 = range(r, 480, 620);
  const curve = new Float32Array(96);
  for (let i = 0; i < curve.length; i++) {
    const u = i / (curve.length - 1);
    curve[i] = f0 * Math.pow(f1 / f0, Math.pow(u, 1.25)) * (1 + 0.006 * Math.sin(2 * Math.PI * 6.3 * u * D));
  }
  const env = (g: GainNode, k: number) => {
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.06 * k, t + 0.12);
    g.gain.exponentialRampToValueAtTime(0.34 * k, t + D - 0.06);
    g.gain.linearRampToValueAtTime(0, t + D);
  };
  const o = osc(s, 'sine', f0, t, D + 0.01);
  o.frequency.setValueCurveAtTime(curve, t, D);
  const g = amp(s);
  env(g, 1);
  chain(o, g, out);
  const nf = filter(s, 'bandpass', f0, 5);
  nf.frequency.setValueCurveAtTime(curve, t, D);
  const ng = amp(s);
  env(ng, 1.6);
  const wn = noise(s, 'white', t, D + 0.01);
  chain(wn, nf, ng, out);
  const lf = filter(s, 'lowpass', 600, 0.7);
  const lg = amp(s);
  env(lg, 0.8);
  chain(wn, lf, lg, out);
  return t + D;
};

// ───────────────────────────────────────────────────────────── explosions

interface ExpSpec {
  crack: number;
  crackTau: number;
  body: number;
  bodyTau: number;
  cut0: number;
  cut1: number;
  cutTau: number;
  brown: number;
  brownTau: number;
  sub0: number;
  sub1: number;
  subGlide: number;
  sub: number;
  subTau: number;
  debris: number;
  debrisTau: number;
  rumble: number;
  rumbleDur: number;
  secondaries: number;
  sat: boolean;
}

const EXPLOSIONS: Record<'small' | 'medium' | 'large' | 'huge', ExpSpec> = {
  small: {
    crack: 0.8, crackTau: 0.012, body: 0.9, bodyTau: 0.08, cut0: 4200, cut1: 520, cutTau: 0.07, brown: 0.55, brownTau: 0.1,
    sub0: 150, sub1: 55, subGlide: 0.12, sub: 0.55, subTau: 0.07, debris: 0.25, debrisTau: 0.09, rumble: 0, rumbleDur: 0, secondaries: 0, sat: false,
  },
  medium: {
    crack: 0.85, crackTau: 0.018, body: 0.95, bodyTau: 0.17, cut0: 3400, cut1: 380, cutTau: 0.12, brown: 0.75, brownTau: 0.24,
    sub0: 110, sub1: 40, subGlide: 0.2, sub: 0.8, subTau: 0.15, debris: 0.32, debrisTau: 0.22, rumble: 0.35, rumbleDur: 1.5, secondaries: 0, sat: false,
  },
  large: {
    crack: 0.9, crackTau: 0.024, body: 1.0, bodyTau: 0.3, cut0: 2800, cut1: 260, cutTau: 0.2, brown: 0.9, brownTau: 0.42,
    sub0: 85, sub1: 32, subGlide: 0.35, sub: 0.95, subTau: 0.28, debris: 0.38, debrisTau: 0.38, rumble: 0.55, rumbleDur: 3.0, secondaries: 1, sat: true,
  },
  huge: {
    crack: 0.95, crackTau: 0.032, body: 1.0, bodyTau: 0.48, cut0: 2300, cut1: 180, cutTau: 0.34, brown: 1.0, brownTau: 0.68,
    sub0: 70, sub1: 26, subGlide: 0.55, sub: 1.0, subTau: 0.48, debris: 0.42, debrisTau: 0.6, rumble: 0.7, rumbleDur: 5.5, secondaries: 3, sat: true,
  },
};

function explosion(e: ExpSpec): SfxFn {
  return (s, out, t, v) => {
    const r = s.r;
    const p = jitter(r, 0.08);
    const d = jitter(r, 0.12);
    const cF = filter(s, 'highpass', 900 * p, 0.6);
    const cG = amp(s);
    let crackEnd = ad(cG.gain, t, e.crack, 0.0006, e.crackTau * d);
    const bF = filter(s, 'lowpass', e.cut0 * p, 0.7);
    bF.frequency.setValueAtTime(e.cut0 * p, t);
    bF.frequency.setTargetAtTime(e.cut1 * p, t + 0.005, e.cutTau * d);
    const bG = amp(s);
    let bodyEnd = ad(bG.gain, t, e.body, 0.002, e.bodyTau * d);
    const wF = filter(s, 'lowpass', 420 * p, 0.7);
    const wG = amp(s);
    let brownEnd = ad(wG.gain, t, e.brown, 0.004, e.brownTau * d);
    // secondary detonations (sorted times)
    const secs: number[] = [];
    for (let i = 0; i < e.secondaries; i++) secs.push(t + range(r, 0.22, 0.4) + i * range(r, 0.28, 0.5));
    secs.sort((a, b) => a - b);
    for (const t2 of secs) {
      const k = range(r, 0.35, 0.65);
      bF.frequency.setTargetAtTime(e.cut0 * 0.7 * p, t2, 0.004);
      bF.frequency.setTargetAtTime(e.cut1 * p, t2 + 0.02, e.cutTau * 0.6);
      crackEnd = Math.max(crackEnd, hit(cG.gain, t2, e.crack * k * 0.6, e.crackTau));
      bodyEnd = Math.max(bodyEnd, hit(bG.gain, t2, e.body * k, e.bodyTau * 0.6));
      brownEnd = Math.max(brownEnd, hit(wG.gain, t2, e.brown * k, e.brownTau * 0.6));
    }
    const wn = noise(s, 'white', t, Math.max(crackEnd, bodyEnd) - t);
    chain(wn, cF, cG, out);
    if (e.sat && !v.lod) chain(wn, bF, amp(s, 2.2), shaper(s, 1.6), bG, out);
    else chain(wn, bF, bG, out);
    chain(noise(s, 'brown', t, brownEnd - t), wF, wG, out);
    // sub-bass drop
    const sG = amp(s);
    const subEnd = ad(sG.gain, t, e.sub, 0.004, e.subTau * d);
    const so = osc(s, 'sine', e.sub0 * p, t, subEnd - t);
    glide(so.frequency, t, e.sub0 * p, e.sub1 * p, e.subGlide);
    chain(so, sG, out);
    let end = Math.max(crackEnd, bodyEnd, brownEnd, subEnd);
    // crackling debris
    if (e.debris > 0 && !v.lod) {
      const t0 = t + range(r, 0.03, 0.1);
      const dF = filter(s, 'bandpass', range(r, 2600, 4200), 0.5);
      const dG = amp(s);
      const dEnd = ad(dG.gain, t0, e.debris, 0.04, e.debrisTau * d);
      chain(noise(s, 'crackle', t0, dEnd - t0, range(r, 0.8, 1.25)), dF, dG, out);
      end = Math.max(end, dEnd);
    }
    // long rumble tail
    if (e.rumble > 0) {
      const t0 = t + 0.03;
      const rd = e.rumbleDur * d;
      const rF = filter(s, 'lowpass', range(r, 150, 230), 0.6);
      const rG = amp(s);
      rG.gain.setValueCurveAtTime(rollCurve(r, Math.round(16 * rd) + 8, 0.08, 2.6, 0.5, e.rumble, rd * 2.2), t0, rd);
      chain(noise(s, 'brown', t0, rd + 0.01), rF, rG, out);
      end = Math.max(end, t0 + rd);
    }
    return end;
  };
}

// ───────────────────────────────────────────────────────────── water

/** Water impact: plop + spray burst + water column + falling patter + a few bubbles. Size from play gain. */
const splash: SfxFn = (s, out, t, v) => {
  const r = s.r;
  const big = clamp((v.gain - 0.5) / 0.5, 0, 1);
  const p = jitter(r, 0.08);
  const plG = amp(s);
  const plEnd = ad(plG.gain, t, 0.45, 0.002, 0.05);
  const pl = osc(s, 'sine', (300 - 120 * big) * p, t, plEnd - t);
  glide(pl.frequency, t, (300 - 120 * big) * p, (120 - 40 * big) * p, 0.06);
  chain(pl, plG, out);
  const bF = filter(s, 'bandpass', (1500 - 500 * big) * p, 0.7);
  const bG = amp(s);
  const bEnd = ad(bG.gain, t, 0.9, 0.008, 0.16 + 0.12 * big);
  chain(noise(s, 'white', t, bEnd - t), bF, bG, out);
  const cF = filter(s, 'lowpass', (900 - 300 * big) * p, 0.7);
  const cG = amp(s);
  const cEnd = ad(cG.gain, t, 0.7 + 0.4 * big, 0.02, 0.22 + 0.2 * big);
  chain(noise(s, 'pink', t, cEnd - t), cF, cG, out);
  const t2 = t + 0.2;
  const peakT = t + 0.45 + 0.2 * big;
  const dF = filter(s, 'highpass', 2200, 0.6);
  const dG = amp(s);
  dG.gain.setValueAtTime(0, t2);
  dG.gain.linearRampToValueAtTime(1.4, peakT);
  dG.gain.setTargetAtTime(0, peakT, 0.3 + 0.2 * big);
  const dEnd = peakT + T60(0.3 + 0.2 * big) * 0.8;
  chain(noise(s, 'drops', t2, dEnd - t2, range(r, 0.85, 1.15)), dF, dG, out);
  if (v.lod) return Math.max(plEnd, bEnd, cEnd, dEnd);
  const uF = filter(s, 'lowpass', 2500, 0.6);
  const uG = amp(s);
  const uEnd = ad(uG.gain, t, 0.25, 0.02, 0.25);
  chain(noise(s, 'bubbles', t, uEnd - t), uF, uG, out);
  return Math.max(plEnd, bEnd, cEnd, dEnd, uEnd);
};

/** Underwater detonation: heavily low-passed thud + pressure + muffled crump + bubble tail + churn. */
const underwaterBoom: SfxFn = (s, out, t) => {
  const r = s.r;
  const p = jitter(r, 0.1);
  const d = jitter(r, 0.12);
  const tG = amp(s);
  const tEnd = ad(tG.gain, t, 1.0, 0.006, 0.36 * d);
  const to = osc(s, 'sine', 66 * p, t, tEnd - t);
  glide(to.frequency, t, 66 * p, 27 * p, 0.45);
  chain(to, tG, out);
  const pF = filter(s, 'lowpass', 240 * p, 0.9);
  const pG = amp(s);
  const pEnd = ad(pG.gain, t, 1.0, 0.012, 0.42 * d);
  chain(noise(s, 'brown', t, pEnd - t), pF, pG, out);
  const cF = filter(s, 'lowpass', 650, 0.8);
  const cG = amp(s);
  const cEnd = ad(cG.gain, t, 0.6, 0.003, 0.05);
  chain(noise(s, 'white', t, cEnd - t), cF, cG, out);
  const bt = t + 0.12;
  const bF = filter(s, 'lowpass', 1000, 0.7);
  const bG = amp(s);
  bG.gain.setValueAtTime(0, bt);
  bG.gain.linearRampToValueAtTime(0.9, bt + 0.25);
  bG.gain.setTargetAtTime(0, bt + 0.4, 0.75 * d);
  const bEnd = bt + 0.4 + T60(0.75 * d) * 0.8;
  chain(noise(s, 'bubbles', bt, bEnd - bt, range(r, 0.42, 0.58)), bF, bG, out);
  const chDur = 2.2 * d;
  const chF = filter(s, 'bandpass', 95, 1.6);
  const chG = amp(s);
  chG.gain.setValueCurveAtTime(rollCurve(r, 40, 0.1, 2.2, 0.55, 0.9, 5), t + 0.08, chDur);
  chain(noise(s, 'brown', t + 0.08, chDur + 0.01), chF, chG, out);
  return Math.max(tEnd, pEnd, cEnd, bEnd, t + 0.08 + chDur);
};

/** Active sonar: pure tone with a slow downward drift, beating partner, faint harmonic + two returns. */
const sonarPing: SfxFn = (s, out, t) => {
  const r = s.r;
  const f = 1180 * jitter(r, 0.03);
  const g1 = amp(s);
  g1.gain.setValueAtTime(0, t);
  g1.gain.linearRampToValueAtTime(0.5, t + 0.004);
  g1.gain.setValueAtTime(0.5, t + 0.07);
  g1.gain.setTargetAtTime(0, t + 0.07, 0.2);
  const e1 = t + 0.62;
  const e2 = t + 1.3;
  hit(g1.gain, e1, 0.13, 0.18, 0.012);
  const end1 = hit(g1.gain, e2, 0.045, 0.18, 0.012);
  const o1 = osc(s, 'sine', f, t, end1 - t);
  o1.frequency.setValueAtTime(f, t);
  o1.frequency.linearRampToValueAtTime(f * 0.993, t + 0.5);
  o1.frequency.setValueAtTime(f * 0.997, e1);
  o1.frequency.linearRampToValueAtTime(f * 0.991, e1 + 0.5);
  o1.frequency.setValueAtTime(f * 0.996, e2);
  o1.frequency.linearRampToValueAtTime(f * 0.99, e2 + 0.5);
  chain(o1, g1, out);
  const g2 = amp(s);
  const end2 = ad(g2.gain, t, 0.22, 0.006, 0.32);
  chain(osc(s, 'sine', f * 1.0035, t, end2 - t), g2, out);
  const g3 = amp(s);
  const end3 = ad(g3.gain, t, 0.05, 0.003, 0.07);
  chain(osc(s, 'sine', f * 2.002, t, end3 - t), g3, out);
  return Math.max(end1, end2, end3);
};

/** Shell on armour: inharmonic bar partials + click + thunk. */
const hitMetal: SfxFn = (s, out, t, v) => {
  const r = s.r;
  const f0 = range(r, 420, 860);
  const ratios = [1, 2.756, 5.404, 8.933, 13.345];
  const amps = [1, 0.62, 0.38, 0.22, 0.12];
  const taus = [0.32, 0.2, 0.11, 0.07, 0.045];
  let end = t;
  const partials = v.lod ? 3 : ratios.length;
  for (let i = 0; i < partials; i++) {
    const f = f0 * ratios[i] * jitter(r, 0.015);
    if (f > 15000) continue;
    const g = amp(s);
    const e = ad(g.gain, t, 0.3 * amps[i] * range(r, 0.8, 1.1), 0.0008, taus[i] * jitter(r, 0.2));
    chain(osc(s, 'sine', f, t, e - t), g, out);
    end = Math.max(end, e);
  }
  const cF = filter(s, 'highpass', 3800, 0.7);
  const cG = amp(s);
  const ce = ad(cG.gain, t, 0.7, 0.0004, 0.004);
  const kF = filter(s, 'bandpass', 900 * jitter(r, 0.1), 1.2);
  const kG = amp(s);
  const ke = ad(kG.gain, t, 0.8, 0.001, 0.022);
  const wn = noise(s, 'white', t, Math.max(ce, ke) - t);
  chain(wn, cF, cG, out);
  chain(wn, kF, kG, out);
  return Math.max(end, ce, ke);
};

// ───────────────────────────────────────────────────────────── UI

const uiClick: SfxFn = (s, out, t) => {
  const f = 1650 * jitter(s.r, 0.03);
  const g = amp(s);
  const e = ad(g.gain, t, 0.3, 0.001, 0.014);
  const o = osc(s, 'sine', f, t, e - t);
  glide(o.frequency, t, f, f * 0.68, 0.03);
  chain(o, g, out);
  const nF = filter(s, 'highpass', 4500, 0.7);
  const nG = amp(s);
  const ne = ad(nG.gain, t, 0.35, 0.0004, 0.0025);
  chain(noise(s, 'white', t, ne - t), nF, nG, out);
  return Math.max(e, ne);
};

const uiHover: SfxFn = (s, out, t) => {
  const f = 2350 * jitter(s.r, 0.02);
  const g = amp(s);
  const e = ad(g.gain, t, 0.12, 0.0025, 0.012);
  chain(osc(s, 'sine', f, t, e - t), g, out);
  return e;
};

const uiDenied: SfxFn = (s, out, t) => {
  const lp = filter(s, 'lowpass', 1300, 0.9);
  lp.connect(out);
  let end = t;
  for (const [dt, f] of [
    [0, 311.13],
    [0.095, 233.08],
  ] as const) {
    const g = amp(s);
    const e = ahr(g.gain, t + dt, 0.42, 0.004, 0.045, 0.025);
    chain(osc(s, 'triangle', f, t + dt, e - t - dt), g, lp);
    chain(osc(s, 'square', f * 0.5, t + dt, e - t - dt), amp(s, 0.18), g);
    end = Math.max(end, e);
  }
  return end;
};

const uiBuild: SfxFn = (s, out, t) => {
  const kF = filter(s, 'bandpass', 1900, 1.4);
  const kG = amp(s);
  const ke = ad(kG.gain, t, 0.6, 0.0005, 0.008);
  chain(noise(s, 'white', t, ke - t), kF, kG, out);
  const g1 = amp(s);
  const e1 = ad(g1.gain, t + 0.01, 0.26, 0.004, 0.06);
  const o1 = osc(s, 'triangle', 523.25, t + 0.01, e1 - t - 0.01);
  glide(o1.frequency, t + 0.01, 523.25, 783.99, 0.045);
  chain(o1, g1, out);
  const g2 = amp(s);
  const e2 = ad(g2.gain, t + 0.075, 0.16, 0.004, 0.09);
  chain(osc(s, 'sine', 1046.5, t + 0.075, e2 - t - 0.075), g2, out);
  return Math.max(ke, e1, e2);
};

const uiUpgrade: SfxFn = (s, out, t) => {
  const notes = [74, 81, 86, 90]; // rising open fifths → bright third on top
  let end = t;
  notes.forEach((m, i) => {
    end = Math.max(end, bell(s, out, t + i * 0.07, m, 0.85 - i * 0.08, (i - 1.5) * 0.25, 0.32));
  });
  const sF = filter(s, 'highpass', 6500, 0.7);
  const sG = amp(s);
  const se = ahr(sG.gain, t + 0.05, 0.12, 0.15, 0.1, 0.12);
  chain(noise(s, 'white', t + 0.05, se - t - 0.05), sF, sG, out);
  return Math.max(end, se);
};

/** Fortress critical: three two-tone warbles. */
const alarm: SfxFn = (s, out, t) => {
  const dur = 1.32;
  const o1 = osc(s, 'sawtooth', 540, t, dur);
  const o2 = osc(s, 'square', 540, t, dur, 7);
  const lp = filter(s, 'lowpass', 1900, 2.2);
  const g = amp(s);
  g.gain.setValueAtTime(0, t);
  for (let k = 0; k < 3; k++) {
    const tk = t + k * 0.43;
    for (const o of [o1, o2]) {
      o.frequency.setValueAtTime(540, tk);
      o.frequency.linearRampToValueAtTime(740, tk + 0.21);
      o.frequency.linearRampToValueAtTime(540, tk + 0.42);
    }
    g.gain.setValueAtTime(0, tk);
    g.gain.linearRampToValueAtTime(0.3, tk + 0.025);
    g.gain.setValueAtTime(0.3, tk + 0.36);
    g.gain.linearRampToValueAtTime(0, tk + 0.42);
  }
  chain(o1, lp);
  chain(o2, amp(s, 0.35), lp);
  chain(lp, g, out);
  return t + dur;
};

// ───────────────────────────────────────────────────────────── stingers (original short phrases)

/** Victory: drum lift into a bright ♭VI – ♭VII – I brass cadence with a rising horn line. */
const victory: SfxFn = (s, out, t) => {
  let end = t;
  for (let i = 0; i < 8; i++) tom(s, out, t + i * 0.068, 0.12 + i * 0.06, 96 + (i % 2) * 10);
  const t1 = t + 0.55;
  const t2 = t + 1.1;
  const t3 = t + 1.65;
  for (const [tt, v] of [
    [t1, 0.75],
    [t2, 0.8],
    [t3, 1.0],
  ] as const)
    end = Math.max(end, taiko(s, out, tt, v));
  end = Math.max(end, brass(s, out, t1, [46, 53, 58, 62], 0.5, 0.85, 0.12));
  end = Math.max(end, brass(s, out, t2, [48, 55, 60, 64], 0.5, 0.9, 0.12));
  end = Math.max(end, brass(s, out, t3, [50, 57, 62, 66, 69], 2.3, 1.0, 0.25));
  const line: [number, number, number][] = [
    [t1, 65, 0.26],
    [t1 + 0.275, 70, 0.26],
    [t2, 72, 0.26],
    [t2 + 0.275, 76, 0.26],
    [t3, 78, 2.0],
  ];
  for (const [tt, m, dd] of line) end = Math.max(end, horn(s, out, tt, m, dd, 1.0, 1.3));
  end = Math.max(end, cymbalSwell(s, out, t2 - 0.2, 1.8, 0.6));
  [74, 78, 81, 86].forEach((m, i) => {
    end = Math.max(end, bell(s, out, t3 + 0.1 + i * 0.08, m, 0.7, (i - 1.5) * 0.3, 0.9));
  });
  return end;
};

/** Defeat: dark D-minor pads (i – iv – ♭VI – i) under a slow falling horn line ending on the tonic. */
const defeat: SfxFn = (s, out, t) => {
  let end = taiko(s, out, t, 0.95, 0.82);
  end = Math.max(end, pad(s, out, t, [38, 45, 50, 53], 1.3, 1.6, 700, 0.25, 0.5));
  end = Math.max(end, pad(s, out, t + 1.2, [43, 50, 55, 58], 0.7, 1.5, 700, 0.2, 0.5));
  end = Math.max(end, pad(s, out, t + 1.8, [46, 53, 58, 62], 0.95, 1.5, 750, 0.2, 0.6));
  end = Math.max(end, pad(s, out, t + 2.7, [38, 45, 50, 53, 57], 1.6, 1.7, 650, 0.2, 1.4));
  const line: [number, number, number][] = [
    [0, 69, 0.55],
    [0.6, 67, 0.55],
    [1.2, 65, 0.55],
    [1.8, 64, 0.8],
    [2.7, 62, 1.7],
  ];
  for (const [dt, m, dd] of line) end = Math.max(end, horn(s, out, t + dt, m, dd, 0.9, 0.6));
  end = Math.max(end, taiko(s, out, t + 2.7, 0.75, 0.78));
  end = Math.max(end, tom(s, out, t + 3.5, 0.35, 70));
  end = Math.max(end, brass(s, out, t + 1.8, [45, 52], 0.9, 0.55, 0.45, 0.6));
  return end;
};

// ───────────────────────────────────────────────────────────── catalogue

const W = { spatial: true, bus: 'sfx' } as const;
const U = { spatial: false, bus: 'ui' } as const;

export const SOUNDS: Record<SoundId, SoundDef> = {
  gunSmall: { ...W, cat: 'gun', level: 0.5, loud: 0.45, tau: 0.08, minGap: 0.035, verb: 0.25, synth: gun(0.15) },
  gunMedium: { ...W, cat: 'gun', level: 0.55, loud: 0.65, tau: 0.3, minGap: 0.05, verb: 0.35, synth: gun(0.55) },
  gunHeavy: { ...W, cat: 'gun', level: 0.55, loud: 1.0, tau: 0.9, minGap: 0.07, verb: 0.5, distDelay: true, duck: [3, 0.4, 0.8], synth: gun(1) },
  autocannon: { ...W, cat: 'gun', level: 0.45, loud: 0.5, tau: 0.25, minGap: 0.09, verb: 0.2, synth: autocannon },
  missileLaunch: {
    ...W, cat: 'launch', level: 0.5, loud: 0.6, tau: 0.9, minGap: 0.06, verb: 0.35,
    synth: launch({ w0: 320, w1: 2600, wT: 0.75, roarCut: 750, roarDur: 2.0, th0: 130, th1: 48, crackle: 0.35, roar: 0.9 }),
  },
  samLaunch: {
    ...W, cat: 'launch', level: 0.45, loud: 0.5, tau: 0.5, minGap: 0.05, verb: 0.3,
    synth: launch({ w0: 650, w1: 5200, wT: 0.35, roarCut: 1300, roarDur: 1.15, th0: 180, th1: 70, crackle: 0.45, roar: 0.7 }),
  },
  torpedoLaunch: { ...W, cat: 'launch', level: 0.55, loud: 0.45, tau: 0.5, minGap: 0.08, verb: 0.4, uwCut: 900, synth: torpedoLaunch },
  bombDrop: { ...W, cat: 'launch', level: 0.4, loud: 0.35, tau: 1.5, minGap: 0.25, maxVoices: 3, verb: 0.2, synth: bombDrop },
  explosionSmall: { ...W, cat: 'explosion', level: 0.45, loud: 0.45, tau: 0.2, minGap: 0.03, verb: 0.3, synth: explosion(EXPLOSIONS.small) },
  explosionMedium: { ...W, cat: 'explosion', level: 0.45, loud: 0.65, tau: 0.5, minGap: 0.04, verb: 0.4, synth: explosion(EXPLOSIONS.medium) },
  explosionLarge: { ...W, cat: 'explosion', level: 0.45, loud: 0.85, tau: 1.2, minGap: 0.05, verb: 0.45, duck: [2, 0.5, 1.0], synth: explosion(EXPLOSIONS.large) },
  explosionHuge: { ...W, cat: 'explosion', level: 0.45, loud: 1.0, tau: 2.2, minGap: 0.08, verb: 0.55, distDelay: true, duck: [4, 1.0, 1.6], synth: explosion(EXPLOSIONS.huge) },
  splash: { ...W, cat: 'water', level: 0.4, loud: 0.4, tau: 0.4, minGap: 0.05, verb: 0.2, synth: splash },
  underwaterBoom: { ...W, cat: 'explosion', level: 0.55, loud: 0.8, tau: 1.0, minGap: 0.06, verb: 0.6, uwCut: 900, synth: underwaterBoom },
  sonarPing: { ...W, cat: 'sonar', level: 0.5, loud: 0.5, tau: 1.0, minGap: 0.4, maxVoices: 2, verb: 0.9, uwCut: 2600, synth: sonarPing },
  hitMetal: { ...W, cat: 'impact', level: 0.45, loud: 0.35, tau: 0.25, minGap: 0.03, verb: 0.15, synth: hitMetal },
  uiClick: { ...U, cat: 'ui', level: 0.45, loud: 1, tau: 0.03, minGap: 0.03, verb: 0, synth: uiClick },
  uiHover: { ...U, cat: 'ui', level: 0.45, loud: 0.6, tau: 0.02, minGap: 0.04, verb: 0, synth: uiHover },
  uiDenied: { ...U, cat: 'ui', level: 0.45, loud: 1, tau: 0.1, minGap: 0.12, verb: 0, synth: uiDenied },
  uiBuild: { ...U, cat: 'ui', level: 0.45, loud: 1, tau: 0.1, minGap: 0.05, verb: 0.05, synth: uiBuild },
  uiUpgrade: { ...U, cat: 'ui', level: 0.45, loud: 1, tau: 0.3, minGap: 0.15, verb: 0.15, synth: uiUpgrade },
  alarm: { ...U, cat: 'alert', level: 0.45, loud: 1, tau: 1.0, minGap: 1.2, maxVoices: 1, verb: 0.2, synth: alarm },
  victory: { ...U, cat: 'stinger', level: 0.6, loud: 1, tau: 3, minGap: 2, maxVoices: 1, verb: 0.35, duck: [14, 4.2, 1.5], synth: victory },
  defeat: { ...U, cat: 'stinger', level: 0.6, loud: 1, tau: 3, minGap: 2, maxVoices: 1, verb: 0.35, duck: [14, 4.6, 1.5], synth: defeat },
};

export const SOUND_IDS = Object.keys(SOUNDS) as SoundId[];

/** Per-category simultaneous voice caps and the global cap. */
export const CATEGORY_CAPS: Record<Category, number> = {
  gun: 10,
  launch: 8,
  explosion: 12,
  water: 6,
  impact: 5,
  sonar: 2,
  ui: 4,
  alert: 1,
  stinger: 1,
};
export const GLOBAL_CAP = 48;
