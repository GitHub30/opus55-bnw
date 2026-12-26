/**
 * Continuous ambience per environment preset: ocean swells (two independent stereo wave layers of
 * band-limited noise with slow, irregular swells), breaking-wave hiss at some crests, a deep sea
 * rumble, gusting wind, storm-only rain + whistling wind + random thunder (near cracks / distant rolls),
 * and a rare distant buoy bell in calm low-light scenes. Night is calmer. Changing preset crossfades
 * between two scenes; null fades out.
 *
 * Event scheduling is pure (scheduleUntil) so the same code renders offline for the tests.
 */
import type { EnvPresetId } from '../game/ids';
import { mulberry32, range, type Rng } from './rng';
import { ad, amp, chain, clamp, filter, noise, osc, panner, rollCurve, type Synth } from './synth';
import type { NoiseKind } from './noise';

interface AmbParams {
  waves: number;
  waveCut: number;
  /** Swell period multiplier (bigger = slower). */
  period: number;
  breakers: number;
  breakerLevel: number;
  deep: number;
  wind: number;
  windCut: number;
  gust: number;
  whistle: number;
  rain: number;
  thunder: number;
  bell: number;
}

export const AMBIENCE_PRESETS: Record<EnvPresetId, AmbParams> = {
  dawn: { waves: 0.5, waveCut: 620, period: 1.15, breakers: 0.25, breakerLevel: 0.5, deep: 0.35, wind: 0.22, windCut: 520, gust: 0.4, whistle: 0, rain: 0, thunder: 0, bell: 0.35 },
  noon: { waves: 0.6, waveCut: 760, period: 1, breakers: 0.35, breakerLevel: 0.6, deep: 0.35, wind: 0.28, windCut: 600, gust: 0.5, whistle: 0, rain: 0, thunder: 0, bell: 0 },
  overcast: { waves: 0.7, waveCut: 700, period: 0.95, breakers: 0.45, breakerLevel: 0.7, deep: 0.45, wind: 0.45, windCut: 560, gust: 0.65, whistle: 0.08, rain: 0, thunder: 0, bell: 0.2 },
  golden: { waves: 0.5, waveCut: 650, period: 1.1, breakers: 0.3, breakerLevel: 0.5, deep: 0.3, wind: 0.22, windCut: 500, gust: 0.4, whistle: 0, rain: 0, thunder: 0, bell: 0.15 },
  dusk: { waves: 0.5, waveCut: 600, period: 1.15, breakers: 0.25, breakerLevel: 0.5, deep: 0.35, wind: 0.26, windCut: 480, gust: 0.45, whistle: 0, rain: 0, thunder: 0, bell: 0.3 },
  storm: { waves: 1, waveCut: 900, period: 0.8, breakers: 0.75, breakerLevel: 1, deep: 0.7, wind: 0.85, windCut: 700, gust: 0.9, whistle: 0.35, rain: 0.85, thunder: 1, bell: 0 },
  night: { waves: 0.35, waveCut: 480, period: 1.35, breakers: 0.15, breakerLevel: 0.35, deep: 0.3, wind: 0.12, windCut: 420, gust: 0.3, whistle: 0, rain: 0, thunder: 0, bell: 0.5 },
};

/** Output trims per layer (calibrated by scripts/audiotest.ts). */
const LVL = { wave: 0.6, breaker: 0.5, deep: 0.9, wind: 0.55, whistle: 0.7, rain: 0.42, drops: 0.6, thunder: 0.9, bell: 0.09 };

interface WaveLayer {
  g: GainNode;
  lp: BiquadFilterNode;
  pan: number;
  next: number;
}

class AmbienceScene {
  readonly out: GainNode;
  stopAt = Infinity;
  private readonly p: AmbParams;
  private readonly r: Rng;
  private readonly loops: AudioBufferSourceNode[] = [];
  private oneShots: { src: AudioScheduledSourceNode; end: number }[] = [];
  private readonly nodes: AudioNode[] = [];
  private readonly waves: WaveLayer[] = [];
  private readonly breakG: GainNode;
  private readonly breakPan: StereoPannerNode;
  private readonly windG: GainNode;
  private readonly windBp: BiquadFilterNode;
  private readonly whistleG: GainNode | null = null;
  private readonly whistleBp: BiquadFilterNode | null = null;
  private readonly rainG: GainNode | null = null;
  private nextGust: number;
  private nextWhistle: number;
  private nextThunder: number;
  private nextBell: number;
  private nextRain: number;

  constructor(
    private readonly s: Synth,
    dest: AudioNode,
    private readonly send: AudioNode,
    readonly preset: EnvPresetId,
    t0: number,
    fade: number,
    seed: number,
  ) {
    const p = (this.p = AMBIENCE_PRESETS[preset]);
    this.r = mulberry32(seed);
    const ctx = s.ctx;
    this.out = this.node(ctx.createGain());
    this.out.gain.value = 0;
    this.out.gain.setValueAtTime(0, t0);
    this.out.gain.setTargetAtTime(1, t0, Math.max(0.002, fade / 3));
    this.out.connect(dest);

    // two stereo wave layers
    for (const pan of [-0.55, 0.55]) {
      const lp = this.node(filter(s, 'lowpass', p.waveCut * 0.55, 0.35));
      const g = this.node(amp(s, p.waves * 0.22 * LVL.wave));
      chain(this.loop('pink', t0), lp, g, this.node(panner(s, pan)), this.out);
      this.waves.push({ g, lp, pan, next: t0 + this.r() * 2 });
    }
    // breaking-wave hiss (event driven)
    this.breakG = this.node(amp(s, 0));
    this.breakPan = this.node(panner(s, 0));
    chain(this.loop('white', t0), this.node(filter(s, 'highpass', 1400, 0.6)), this.node(filter(s, 'lowpass', 7000, 0.5)), this.breakG, this.breakPan, this.out);
    // deep sea rumble
    chain(this.loop('brown', t0, 0.9), this.node(filter(s, 'lowpass', 130, 0.6)), this.node(amp(s, p.deep * LVL.deep)), this.out);
    // wind
    this.windBp = this.node(filter(s, 'bandpass', p.windCut, 0.8));
    this.windG = this.node(amp(s, p.wind * 0.25 * LVL.wind));
    chain(this.loop('white', t0, 0.97), this.windBp, this.windG, this.out);
    if (p.whistle > 0) {
      this.whistleBp = this.node(filter(s, 'bandpass', 1100, 16));
      this.whistleG = this.node(amp(s, 0));
      chain(this.loop('white', t0, 1.03), this.whistleBp, this.whistleG, this.out);
    }
    if (p.rain > 0) {
      this.rainG = this.node(amp(s, p.rain * 0.22 * LVL.rain));
      chain(this.loop('white', t0, 1.01), this.node(filter(s, 'highpass', 1800, 0.6)), this.node(filter(s, 'lowpass', 9000, 0.5)), this.rainG, this.out);
      chain(this.loop('drops', t0), this.node(filter(s, 'highpass', 1600, 0.6)), this.node(amp(s, p.rain * LVL.drops)), this.out);
    }
    this.nextGust = t0 + range(this.r, 0.5, 3);
    this.nextWhistle = t0 + 1;
    this.nextThunder = t0 + range(this.r, 3, 9);
    this.nextBell = t0 + range(this.r, 6, 16);
    this.nextRain = t0 + 2;
  }

  /** Schedule swells, gusts, thunder… up to `until` (absolute context time). */
  schedule(until: number, now: number): void {
    if (!Number.isFinite(now) || !Number.isFinite(until) || now >= this.stopAt) return;
    const p = this.p;
    const r = this.r;
    const horizon = Math.min(until, this.stopAt, now + 4);
    for (const w of this.waves) {
      if (w.next < now) w.next = now + 0.05;
      while (w.next < horizon) {
        const rise = range(r, 1.6, 3.2) * p.period;
        const fall = range(r, 2.4, 4.6) * p.period;
        const pk = p.waves * range(r, 0.45, 1);
        const base = p.waves * 0.22 * LVL.wave;
        w.g.gain.setTargetAtTime(base + pk * 0.55 * LVL.wave, w.next, rise / 2.5);
        w.g.gain.setTargetAtTime(base, w.next + rise, fall / 3);
        w.lp.frequency.setTargetAtTime(p.waveCut * (1.1 + pk * 0.9), w.next, rise / 2.5);
        w.lp.frequency.setTargetAtTime(p.waveCut * 0.55, w.next + rise, fall / 3);
        if (r() < p.breakers) {
          const tb = w.next + rise * range(r, 0.7, 0.95);
          const lvl = p.breakerLevel * range(r, 0.35, 0.8) * LVL.breaker;
          this.breakG.gain.setTargetAtTime(lvl, tb, 0.18);
          this.breakG.gain.setTargetAtTime(0, tb + range(r, 0.3, 0.6), range(r, 0.5, 1.1));
          this.breakPan.pan.setTargetAtTime(w.pan * range(r, 0.5, 1.1), tb, 0.1);
        }
        w.next += rise + fall * range(r, 0.35, 0.8);
      }
    }
    if (this.nextGust < now) this.nextGust = now + 0.05;
    while (this.nextGust < horizon) {
      const t = this.nextGust;
      const rise = range(r, 1.5, 4);
      const fall = range(r, 2, 6);
      const pk = p.gust * range(r, 0.3, 1);
      this.windG.gain.setTargetAtTime(p.wind * (0.25 + 0.4 * pk) * LVL.wind, t, rise / 3);
      this.windG.gain.setTargetAtTime(p.wind * 0.25 * LVL.wind, t + rise, fall / 3);
      this.windBp.frequency.setTargetAtTime(p.windCut * (1 + 0.7 * pk), t, rise / 3);
      this.windBp.frequency.setTargetAtTime(p.windCut, t + rise, fall / 3);
      this.nextGust += rise + fall * range(r, 0.4, 1);
    }
    if (this.whistleG && this.whistleBp) {
      if (this.nextWhistle < now) this.nextWhistle = now + 0.05;
      while (this.nextWhistle < horizon) {
        const t = this.nextWhistle;
        this.whistleBp.frequency.setTargetAtTime(range(r, 750, 1700), t, 0.9);
        this.whistleG.gain.setTargetAtTime(p.whistle * range(r, 0, 0.09) * LVL.whistle, t, 0.7);
        this.nextWhistle += range(r, 1.8, 4.5);
      }
    }
    if (this.rainG) {
      if (this.nextRain < now) this.nextRain = now + 0.05;
      while (this.nextRain < horizon) {
        this.rainG.gain.setTargetAtTime(p.rain * 0.22 * LVL.rain * range(r, 0.75, 1.2), this.nextRain, 1.5);
        this.nextRain += range(r, 3, 6);
      }
    }
    if (p.thunder > 0) {
      if (this.nextThunder < now) this.nextThunder = now + 0.5;
      while (this.nextThunder < horizon) {
        this.thunder(this.nextThunder);
        this.nextThunder += range(r, 9, 26) / p.thunder;
      }
    }
    if (p.bell > 0) {
      if (this.nextBell < now) this.nextBell = now + 0.5;
      while (this.nextBell < horizon) {
        if (r() < p.bell) this.buoyBell(this.nextBell);
        this.nextBell += range(r, 14, 32);
      }
    }
    // forget finished one-shots
    if (this.oneShots.length > 32) this.oneShots = this.oneShots.filter((o) => o.end > now);
  }

  stop(now: number, fade: number): void {
    if (this.stopAt !== Infinity) return;
    const p = this.out.gain;
    const cur = Math.max(0, p.value);
    p.cancelScheduledValues(now);
    p.setValueAtTime(cur, now);
    p.setTargetAtTime(0, now, Math.max(0.002, fade / 4));
    this.stopAt = now + fade + 0.1;
    for (const src of this.loops) src.stop(this.stopAt);
    for (const o of this.oneShots) {
      try {
        o.src.stop(Math.min(o.end, this.stopAt));
      } catch {
        /* ignore */
      }
    }
  }

  dispose(): void {
    for (const n of this.nodes) {
      try {
        n.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.oneShots.length = 0;
  }

  // ── helpers

  private node<T extends AudioNode>(n: T): T {
    this.nodes.push(n);
    return n;
  }

  private loop(kind: NoiseKind, t: number, rate = 1): AudioBufferSourceNode {
    const src = this.s.ctx.createBufferSource();
    const buf = this.s.bank.get(kind);
    src.buffer = buf;
    src.loop = true;
    if (rate !== 1) src.playbackRate.value = rate;
    src.start(t, this.r() * buf.duration);
    this.loops.push(src);
    this.nodes.push(src);
    return src;
  }

  /** Collect the sources a helper just created so stop() can end them. */
  private adopt(end: number): void {
    for (const src of this.s.sources) this.oneShots.push({ src, end });
    this.s.sources = [];
  }

  private thunder(t: number): void {
    const s = this.s;
    const r = this.r;
    s.sources = [];
    const near = r() < 0.3;
    const dur = range(r, 4, 8);
    const rF = filter(s, 'lowpass', near ? 420 : range(r, 180, 300), 0.6);
    const rG = amp(s);
    rG.gain.setValueCurveAtTime(rollCurve(r, 96, near ? 0.02 : 0.12, 2.0, 0.6, (near ? 0.9 : range(r, 0.4, 0.7)) * LVL.thunder, dur * 1.5), t, dur);
    const pan = panner(s, range(r, -0.6, 0.6));
    chain(noise(s, 'brown', t, dur + 0.01), rF, rG, pan, this.out);
    const sendG = amp(s, 0.5);
    rG.connect(sendG);
    sendG.connect(this.send);
    if (near) {
      const cF = filter(s, 'bandpass', 1600, 0.6);
      const cG = amp(s);
      const e = ad(cG.gain, t, 0.5 * LVL.thunder, 0.002, 0.12);
      chain(noise(s, 'white', t, e - t), cF, cG, pan);
      const tG = amp(s);
      const e2 = ad(tG.gain, t, 0.6 * LVL.thunder, 0.004, 0.3);
      chain(osc(s, 'sine', 58, t, e2 - t), tG, pan);
    }
    this.adopt(t + dur);
  }

  private buoyBell(t: number): void {
    const s = this.s;
    const r = this.r;
    s.sources = [];
    const f0 = range(r, 380, 440);
    const lp = filter(s, 'lowpass', 2200, 0.5);
    const g = amp(s, LVL.bell);
    const pan = panner(s, range(r, -0.7, 0.7));
    chain(lp, g, pan, this.out);
    const sendG = amp(s, 0.6);
    g.connect(sendG);
    sendG.connect(this.send);
    let end = t;
    const ratios = [1, 2.32, 4.25, 6.63];
    const amps = [1, 0.5, 0.3, 0.15];
    const taus = [2.2, 1.2, 0.6, 0.35];
    // two strikes, as the buoy rocks
    for (const [dt, k] of [
      [0, 1],
      [range(r, 0.9, 1.6), 0.6],
    ] as const) {
      for (let i = 0; i < ratios.length; i++) {
        const pg = amp(s);
        const e = ad(pg.gain, t + dt, amps[i] * k, 0.002, taus[i]);
        chain(osc(s, 'sine', f0 * ratios[i], t + dt, e - t - dt), pg, lp);
        end = Math.max(end, e);
      }
    }
    this.adopt(end);
  }
}

export class Ambience {
  private scene: AmbienceScene | null = null;
  private dying: AmbienceScene[] = [];
  private seq = 0;

  constructor(
    private readonly s: Synth,
    private readonly dest: AudioNode,
    private readonly send: AudioNode,
    private readonly seed = 0xa3b1e,
  ) {}

  get preset(): EnvPresetId | null {
    return this.scene?.preset ?? null;
  }

  /** Crossfade to a preset (null = fade out). */
  set(preset: EnvPresetId | null, fade = 3): void {
    if (preset === this.preset) return;
    const now = this.s.ctx.currentTime;
    if (this.scene) {
      this.scene.stop(now, fade);
      this.dying.push(this.scene);
      this.scene = null;
    }
    if (preset) this.scene = new AmbienceScene(this.s, this.dest, this.send, preset, now + 0.02, fade, (this.seed + ++this.seq * 7919) >>> 0);
  }

  /** Schedule events up to now + lookahead and release finished scenes. */
  tick(now: number, lookahead = 2.5): void {
    this.scene?.schedule(now + lookahead, now);
    if (this.dying.length) {
      this.dying = this.dying.filter((d) => {
        if (now < d.stopAt + 0.1) return true;
        d.dispose();
        return false;
      });
    }
  }

  dispose(): void {
    const now = this.s.ctx.currentTime;
    for (const sc of [this.scene, ...this.dying]) {
      if (!sc) continue;
      sc.stop(now, 0.05);
      sc.dispose();
    }
    this.scene = null;
    this.dying = [];
  }
}

export function ambienceLevel(preset: EnvPresetId): number {
  const p = AMBIENCE_PRESETS[preset];
  return clamp(p.waves * 0.5 + p.wind * 0.3 + p.rain * 0.4, 0, 1);
}
