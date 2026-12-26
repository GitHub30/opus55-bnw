/**
 * Aircraft activity drone: two slowly beating, slightly drifting saw tones panned apart + a sub,
 * through a lowpass that opens with the level, plus a band-passed jet roar and a little turbine hiss.
 * Built lazily when the level rises above zero and torn down after 4 s of silence.
 */
import { clamp, kRate, type Synth } from './synth';

interface DroneNodes {
  out: GainNode;
  lp: BiquadFilterNode;
  jet: GainNode;
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
}

export class EngineDrone {
  private n: DroneNodes | null = null;
  private level = 0;
  private applied = -1;
  private quietSince = 0;

  constructor(
    private readonly s: Synth,
    private readonly dest: AudioNode,
  ) {}

  set(level: number): void {
    this.level = clamp(Number.isFinite(level) ? level : 0, 0, 1);
  }

  get active(): boolean {
    return this.n !== null;
  }

  /** Apply the (smoothed) level; call ~10 Hz. */
  tick(now: number): void {
    const lv = this.level;
    if (lv > 0.005) {
      if (!this.n) this.n = this.build(now);
      this.quietSince = now;
    } else if (this.n && now - this.quietSince > 4) {
      this.teardown(now);
      return;
    }
    const n = this.n;
    if (!n || Math.abs(lv - this.applied) < 0.01) return;
    this.applied = lv;
    n.out.gain.setTargetAtTime(0.3 * Math.pow(lv, 0.8), now, 0.7);
    n.lp.frequency.setTargetAtTime(240 + 560 * lv, now, 0.7);
    n.jet.gain.setTargetAtTime(0.3 + 0.55 * lv, now, 0.7);
  }

  dispose(): void {
    if (this.n) this.teardown(this.s.ctx.currentTime, true);
  }

  private build(now: number): DroneNodes {
    const ctx = this.s.ctx;
    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [];
    const node = <T extends AudioNode>(x: T): T => {
      nodes.push(x);
      return x;
    };
    const out = node(ctx.createGain());
    out.gain.value = 0;
    out.connect(this.dest);
    const lp = node(kRate(ctx.createBiquadFilter()));
    lp.type = 'lowpass';
    lp.frequency.value = 300;
    lp.Q.value = 0.9;
    const tone = node(ctx.createGain());
    tone.gain.value = 0.32;
    lp.connect(tone);
    tone.connect(out);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.13;
    const lfoG = node(ctx.createGain());
    lfoG.gain.value = 2.4;
    lfo.connect(lfoG);
    sources.push(lfo);
    for (const [f, pan, type] of [
      [72, -0.35, 'sawtooth'],
      [72 * 1.014, 0.35, 'sawtooth'],
      [36, 0, 'triangle'],
    ] as const) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      if (type === 'sawtooth') lfoG.connect(o.frequency);
      const p = node(ctx.createStereoPanner());
      p.pan.value = pan;
      o.connect(p);
      p.connect(lp);
      sources.push(o);
    }
    const jet = node(ctx.createGain());
    jet.gain.value = 0.3;
    const bp = node(kRate(ctx.createBiquadFilter()));
    bp.type = 'bandpass';
    bp.frequency.value = 850;
    bp.Q.value = 0.6;
    const pink = ctx.createBufferSource();
    pink.buffer = this.s.bank.get('pink');
    pink.loop = true;
    pink.connect(bp);
    bp.connect(jet);
    jet.connect(out);
    sources.push(pink);
    const hiss = ctx.createBufferSource();
    hiss.buffer = this.s.bank.get('white');
    hiss.loop = true;
    hiss.playbackRate.value = 0.93;
    const hp = node(kRate(ctx.createBiquadFilter()));
    hp.type = 'highpass';
    hp.frequency.value = 3200;
    const hg = node(ctx.createGain());
    hg.gain.value = 0.05;
    hiss.connect(hp);
    hp.connect(hg);
    hg.connect(out);
    sources.push(hiss);
    for (const src of sources) {
      src.start(now);
      nodes.push(src);
    }
    this.applied = -1;
    return { out, lp, jet, sources, nodes };
  }

  private teardown(now: number, immediate = false): void {
    const n = this.n;
    if (!n) return;
    this.n = null;
    this.applied = -1;
    const fadeDur = immediate ? 0.02 : 0.045;
    const stopAt = now + fadeDur + 0.02;
    const p = n.out.gain;
    const cur = Math.max(0, p.value);
    p.cancelScheduledValues(now);
    p.setValueAtTime(cur, now);
    p.linearRampToValueAtTime(0, now + fadeDur);
    for (const src of n.sources) {
      try {
        src.stop(stopAt);
      } catch {
        /* ignore */
      }
    }
    // disconnect after the sources have stopped (they must keep being pulled until then)
    const last = n.sources[0];
    const cleanup = () => {
      for (const x of n.nodes) {
        try {
          x.disconnect();
        } catch {
          /* ignore */
        }
      }
    };
    if (last) last.onended = cleanup;
    else cleanup();
  }
}
