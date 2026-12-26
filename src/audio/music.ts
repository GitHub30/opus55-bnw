/**
 * Adaptive generative score — original music for STEELWAKE.
 *
 * 98 BPM, D tonal centre in modal minor colours (aeolian / dorian / phrygian, chosen per 16-bar section).
 * Harmony comes from a seeded Markov chain over modal chords (no fixed loop): a phrase is 4 chords, one per
 * bar in battle and one per two bars when calm; consecutive phrases never repeat the same progression.
 *
 * Layers (each on its own bus, cross-faded by the smoothed intensity):
 *   pad      sustained, voice-led detuned string pads (always; darker and softer when calm)
 *   calm     glassy FM-bell arpeggios + a soft horn motif (menu / low intensity only)
 *   sub      sine sub under each chord
 *   strings  pulsing low-string ostinato from rhythm cells (mid intensity →)
 *   perc     synthesised taiko / toms / rim patterns + fills at phrase ends
 *   brass    brass swells on chord changes (high intensity)
 *
 * Scheduling: `scheduleUntil(t)` renders the score up to context time t (pure → also used offline).
 * In real time a timer calls it with ~0.4 s lookahead. If the timer stalls (busy main thread, throttled
 * tab) the engine silently skips to the present instead of firing a burst of late notes.
 */
import { bell, brass, horn, lowString, pad, rim, sub, taiko, tom } from './instruments';
import { mulberry32, pick, range, weighted, type Rng } from './rng';
import { clamp, smoothstep, type Synth } from './synth';

export const BPM = 98;
const BEAT = 60 / BPM;
const STEP = BEAT / 4;
const TONIC = 62; // D4

type Mode = 'aeolian' | 'dorian' | 'phrygian';
const SCALES: Record<Mode, readonly number[]> = {
  aeolian: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
};

type ChordId = 'i' | 'isus' | 'III' | 'iv' | 'IV' | 'v' | 'V' | 'VI' | 'VII' | 'bII';
interface ChordDef {
  root: number;
  tones: readonly number[];
  maj: boolean;
}
const CHORDS: Record<ChordId, ChordDef> = {
  i: { root: 0, tones: [0, 3, 7], maj: false },
  isus: { root: 0, tones: [0, 5, 7], maj: false },
  III: { root: 3, tones: [0, 4, 7], maj: true },
  iv: { root: 5, tones: [0, 3, 7], maj: false },
  IV: { root: 5, tones: [0, 4, 7], maj: true },
  v: { root: 7, tones: [0, 3, 7], maj: false },
  V: { root: 7, tones: [0, 4, 7], maj: true },
  VI: { root: 8, tones: [0, 4, 7], maj: true },
  VII: { root: 10, tones: [0, 4, 7], maj: true },
  bII: { root: 1, tones: [0, 4, 7], maj: true },
};

/** Chord-to-chord transition weights (our own table). */
const NEXT: Record<ChordId, readonly (readonly [ChordId, number])[]> = {
  i: [['VI', 3], ['VII', 2], ['iv', 2], ['III', 1.5], ['v', 1], ['isus', 0.6], ['IV', 1.2], ['bII', 1]],
  isus: [['i', 3], ['VI', 1]],
  III: [['VI', 2], ['VII', 2], ['iv', 1.5], ['i', 1]],
  iv: [['i', 2], ['VI', 1.5], ['v', 1.5], ['VII', 1.5], ['V', 0.8]],
  IV: [['i', 3], ['VII', 1.2]],
  v: [['i', 2.5], ['VI', 2], ['iv', 1]],
  V: [['i', 4], ['VI', 1]],
  VI: [['VII', 3], ['III', 2], ['iv', 1.5], ['i', 1.5], ['v', 0.6]],
  VII: [['i', 3], ['III', 2], ['VI', 1], ['v', 0.5]],
  bII: [['i', 3], ['VII', 1]],
};
/** Chords that lead well back to the tonic (favoured at phrase ends). */
const LEADING: ReadonlySet<ChordId> = new Set(['v', 'V', 'VII', 'iv', 'bII', 'IV']);

/** Low-string rhythm cells over 16 sixteenths: R root, 5 fifth, O octave, . rest. */
const BASS_CELLS: readonly { min: number; steps: string }[] = [
  { min: 0.15, steps: 'R.......R.......' },
  { min: 0.22, steps: 'R...R...R...R...' },
  { min: 0.3, steps: 'R.R.R.R.R.R.R.R.' },
  { min: 0.4, steps: 'R..R..R.R..R..R.' },
  { min: 0.52, steps: 'R.RR.RR.R.RR.RO.' },
  { min: 0.66, steps: 'RRR.RRR.RRRRR.5O' },
  { min: 0.78, steps: 'R.RRR.RRR.RRR.5O' },
];
/** Percussion over 16 sixteenths: T taiko, t soft taiko, L low tom, H high tom, r rim. */
const DRUMS: readonly { min: number; steps: string }[] = [
  { min: 0.3, steps: 'T.......T.......' },
  { min: 0.38, steps: 'T.....t.T.....L.' },
  { min: 0.48, steps: 'T..t..T.T...L.H.' },
  { min: 0.58, steps: 'T.r.t.r.T.r.L.rH' },
  { min: 0.68, steps: 'T.rtT.r.T.rtL.HH' },
  { min: 0.8, steps: 'T.rTt.rTT.rtLLHH' },
];
const FILLS: readonly string[] = ['T...T...L.L.HHHH', 'T.T.L.L.HHLLHHLL', 'T..T..T.LLHHLLHH', 'T...L.L.H.H.HHHH'];
/** Calm-layer arpeggio rhythms (x = note). */
const ARPS: readonly string[] = ['x...x...x...x...', 'x..x..x.x..x..x.', 'x.x...x.x.x...x.', 'x...x.x...x.x...', 'x.......x...x...', 'x..x....x.x.....'];
/** Motif rhythms in eighth notes (each sums to 16 = two bars). */
const MOTIF_RHYTHMS: readonly (readonly number[])[] = [
  [3, 1, 2, 2, 4, 4],
  [2, 2, 4, 2, 2, 4],
  [4, 2, 2, 8],
  [1, 1, 2, 4, 4, 4],
  [2, 1, 1, 4, 2, 6],
  [6, 2, 4, 4],
  [3, 3, 2, 8],
];

type Layer = 'pad' | 'calm' | 'sub' | 'strings' | 'perc' | 'brass';
const LAYERS: readonly Layer[] = ['pad', 'calm', 'sub', 'strings', 'perc', 'brass'];
/** Static layer trims (calibrated by scripts/audiotest.ts). */
const LAYER_LEVEL: Record<Layer, number> = { pad: 1, calm: 0.9, sub: 0.6, strings: 0.85, perc: 0.8, brass: 0.75 };

export function layerGains(i: number): Record<Layer, number> {
  return {
    pad: 1 - 0.3 * i,
    calm: 1 - smoothstep(0.35, 0.75, i),
    sub: smoothstep(0.1, 0.45, i),
    strings: smoothstep(0.18, 0.5, i),
    perc: smoothstep(0.32, 0.62, i),
    brass: smoothstep(0.62, 0.9, i),
  };
}

interface MotifNote {
  step: number;
  deg: number;
  len: number;
}

export interface MusicStats {
  running: boolean;
  intensity: number;
  target: number;
  mode: Mode;
  chord: ChordId;
  progression: string;
  bar: number;
  phrase: number;
  notes: Record<Layer, number>;
}

export class Music {
  readonly out: GainNode;
  private readonly bus: Record<Layer, GainNode>;
  private readonly r: Rng;
  private running = false;
  private stopping = false;
  private stopAt = 0;
  private target = 0;
  private cur = 0;
  private nextT = 0;
  private stepInBar = 0;
  private barInPhrase = 0;
  private phraseNo = 0;
  private chordBars = 2;
  private mode: Mode = 'aeolian';
  private prog: ChordId[] = ['i', 'VI', 'III', 'VII'];
  private lastProg = '';
  private chord: ChordId = 'i';
  private voicing: number[] = [50, 57, 62, 65];
  private bassCell = BASS_CELLS[0].steps;
  private drumCell = DRUMS[0].steps;
  private arpCell = ARPS[0];
  private arpIdx = 0;
  private motif: MotifNote[] = [];
  private motifOn = false;
  private lastGains: Record<Layer, number> = { pad: -1, calm: -1, sub: -1, strings: -1, perc: -1, brass: -1 };
  private readonly notes: Record<Layer, number> = { pad: 0, calm: 0, sub: 0, strings: 0, perc: 0, brass: 0 };
  private load = 0;

  constructor(
    private readonly s: Synth,
    dest: AudioNode,
    seed = 0x5713e1,
  ) {
    const ctx = s.ctx;
    this.r = mulberry32(seed);
    this.out = ctx.createGain();
    this.out.gain.value = 0;
    this.out.connect(dest);
    const bus = {} as Record<Layer, GainNode>;
    for (const l of LAYERS) {
      bus[l] = ctx.createGain();
      bus[l].gain.value = 0;
      bus[l].connect(this.out);
    }
    this.bus = bus;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Dynamic CPU/GPU load pressure (0..1): switches instruments to single-osc LOD and trims dense fills. */
  setLoad(load: number): void {
    this.load = clamp(Number.isFinite(load) ? load : 0, 0, 1);
  }

  /** Target intensity 0..1; null fades out and stops. `immediate` skips smoothing (offline tests). */
  setIntensity(i: number | null, immediate = false): void {
    const now = this.s.ctx.currentTime;
    const p = this.out.gain;
    if (i === null || !Number.isFinite(i)) {
      if (!this.running || this.stopping) return;
      this.stopping = true;
      this.stopAt = now + 2.6;
      const cur = Math.max(0, p.value);
      p.cancelScheduledValues(now);
      p.setValueAtTime(cur, now);
      p.setTargetAtTime(0, now, 0.6);
      return;
    }
    this.target = clamp(i, 0, 1);
    if (immediate) this.cur = this.target;
    if (!this.running) {
      this.running = true;
      this.stopping = false;
      this.resetPosition(now + 0.08);
      p.cancelScheduledValues(now);
      p.setValueAtTime(0, now);
      p.setTargetAtTime(1, now, immediate ? 0.002 : 0.6);
      this.updateLayers(now, true);
    } else if (this.stopping) {
      this.stopping = false;
      const cur = Math.max(0, p.value);
      p.cancelScheduledValues(now);
      p.setValueAtTime(cur, now);
      p.setTargetAtTime(1, now, 0.5);
    }
    if (immediate) this.updateLayers(now, true);
  }

  /** Render the score up to context time `until`. */
  scheduleUntil(until: number): void {
    if (!this.running) return;
    const now = this.s.ctx.currentTime;
    if (!Number.isFinite(now) || !Number.isFinite(until)) return;
    if (!Number.isFinite(this.nextT)) this.resetPosition(now + 0.05);
    if (this.stopping && now >= this.stopAt) {
      this.running = false;
      this.stopping = false;
      return;
    }
    if (this.nextT < now - 0.05) {
      // we fell behind: advance the musical position silently (no burst of late notes)
      let guard = 0;
      while (this.nextT < now + 0.03 && guard++ < 2048) this.advance(true);
      if (guard >= 2048) this.resetPosition(now + 0.05);
    }
    const capUntil = Math.min(until, now + 4);
    let steps = 0;
    while (this.nextT < capUntil && steps++ < 256) this.advance(false);
    this.updateLayers(now);
  }

  stats(): MusicStats {
    return {
      running: this.running,
      intensity: this.cur,
      target: this.target,
      mode: this.mode,
      chord: this.chord,
      progression: this.prog.join(' '),
      bar: this.barInPhrase,
      phrase: this.phraseNo,
      notes: { ...this.notes },
    };
  }

  dispose(): void {
    const now = this.s.ctx.currentTime;
    this.running = false;
    const p = this.out.gain;
    const cur = Math.max(0, p.value);
    p.cancelScheduledValues(now);
    p.setValueAtTime(cur, now);
    p.setTargetAtTime(0, now, 0.02);
    setTimeout(() => {
      try {
        this.out.disconnect();
      } catch {
        /* ignore */
      }
    }, 200);
  }

  // ───────────────────────────────────────────────────────────── sequencing

  private resetPosition(t: number): void {
    this.nextT = t;
    this.stepInBar = 0;
    this.barInPhrase = 0;
  }

  private advance(silent: boolean): void {
    const t = this.nextT;
    // smooth intensity on the musical clock (τ ≈ 2.5 s)
    this.cur += (this.target - this.cur) * (1 - Math.exp(-STEP / 2.5));
    this.step(t, silent);
    this.nextT += STEP;
    if (++this.stepInBar === 16) {
      this.stepInBar = 0;
      if (++this.barInPhrase >= 4 * this.chordBars) {
        this.barInPhrase = 0;
        this.phraseNo++;
      }
    }
  }

  private step(t: number, silent: boolean): void {
    const sib = this.stepInBar;
    if (sib === 0) {
      if (this.barInPhrase === 0) this.newPhrase();
      if (this.barInPhrase % this.chordBars === 0) {
        this.chord = this.prog[Math.floor(this.barInPhrase / this.chordBars)] ?? 'i';
        if (!silent) this.onChord(t, this.chordBars * 16 * STEP);
      }
    }
    if (silent) return;
    const g = layerGains(this.cur);
    if (g.strings > 0.01) this.bassStep(t, sib);
    if (g.perc > 0.01) this.drumStep(t, sib);
    if (g.calm > 0.01) this.calmStep(t, sib);
  }

  private newPhrase(): void {
    const r = this.r;
    const I = this.cur;
    if (this.phraseNo % 4 === 0) {
      this.mode = weighted(r, [
        ['aeolian', 0.55],
        ['dorian', 0.27],
        ['phrygian', 0.18],
      ]);
      this.motif = this.makeMotif();
    }
    this.chordBars = I < 0.45 ? 2 : 1;
    let prog: ChordId[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      prog = [this.phraseNo % 2 === 0 ? 'i' : weighted(r, [['i', 2], ['VI', 1], ['iv', 0.7]] as const)];
      for (let k = 1; k < 4; k++) prog.push(this.nextChord(prog[k - 1], k === 3));
      if (prog.join() !== this.lastProg) break;
    }
    this.lastProg = prog.join();
    this.prog = prog;
    this.bassCell = this.pickCell(BASS_CELLS, I);
    this.drumCell = this.pickCell(DRUMS, I);
    this.arpCell = pick(r, ARPS);
    this.motifOn = I < 0.75 && (this.phraseNo % 4 === 0 || this.phraseNo % 4 === 2 || r() < 0.2);
  }

  private nextChord(c: ChordId, cadence: boolean): ChordId {
    const opts = NEXT[c].filter(([id]) => {
      if (id === 'IV') return this.mode === 'dorian';
      if (id === 'bII') return this.mode === 'phrygian';
      if (id === 'V') return this.cur >= 0.5;
      return true;
    });
    const w = opts.map(([id, wt]) => [id, cadence && LEADING.has(id) ? wt * 2.2 : wt] as const);
    return w.length ? weighted(this.r, w) : 'i';
  }

  private pickCell(cells: readonly { min: number; steps: string }[], I: number): string {
    const ok = cells.filter((c) => c.min <= I + 0.02);
    if (!ok.length) return cells[0].steps;
    // favour the busiest allowed cells, but keep some variety
    const w = ok.map((c, i) => [c.steps, 1 + i * i * 0.6] as const);
    return weighted(this.r, w);
  }

  // ───────────────────────────────────────────────────────────── harmony

  private chordPcs(c: ChordId, ext: boolean): number[] {
    const def = CHORDS[c];
    const pcs = def.tones.map((x) => (def.root + x) % 12);
    if (ext) {
      const r = this.r();
      if (r < 0.35) pcs.push((def.root + 2) % 12); // add9
      else if (r < 0.55) pcs.push((def.root + (def.maj ? 11 : 10)) % 12); // 7th colour
    }
    return pcs;
  }

  /** Greedy nearest-note voice leading of the 4-voice pad into the new chord. */
  private voiceLead(pcs: number[]): number[] {
    const prev = [...this.voicing].sort((a, b) => a - b);
    const used = new Map<number, number>();
    const out: number[] = [];
    for (const pv of prev) {
      let best = pv;
      let bestCost = Infinity;
      for (const pc of pcs) {
        // candidate: the note of pitch class pc (relative to D) nearest to pv, kept in range
        const base = TONIC - 12 + pc; // D3 + pc
        for (let o = -1; o <= 2; o++) {
          const m = base + 12 * o;
          if (m < 48 || m > 76) continue;
          const cost = Math.abs(m - pv) + (used.get(pc) ?? 0) * 5;
          if (cost < bestCost) {
            bestCost = cost;
            best = m;
          }
        }
      }
      const pc = (best - (TONIC - 12) + 120) % 12;
      used.set(pc, (used.get(pc) ?? 0) + 1);
      out.push(best);
    }
    // make sure every triad tone is present (replace a doubled voice)
    for (const pc of pcs.slice(0, 3)) {
      if (used.has(pc)) continue;
      const dupIdx = out.findIndex((m) => (used.get((m - (TONIC - 12) + 120) % 12) ?? 0) > 1);
      if (dupIdx < 0) break;
      const old = (out[dupIdx] - (TONIC - 12) + 120) % 12;
      used.set(old, (used.get(old) ?? 1) - 1);
      let m = TONIC - 12 + pc;
      while (m < out[dupIdx] - 6) m += 12;
      while (m > out[dupIdx] + 6) m -= 12;
      out[dupIdx] = clamp(m, 48, 76);
      used.set(pc, 1);
    }
    return out.sort((a, b) => a - b);
  }

  private rootMidi(base: number): number {
    // chord root nearest above `base` (pitch class relative to D)
    const pc = CHORDS[this.chord].root;
    let m = base + ((pc + 2 - (base % 12) + 120) % 12); // D = pitch class 2
    if (m - base > 7) m -= 12;
    return m;
  }

  private onChord(t: number, dur: number): void {
    const s = this.s;
    const I = this.cur;
    const g = layerGains(I);
    const lod = this.load > 0.45;
    const pcs = this.chordPcs(this.chord, true);
    this.voicing = this.voiceLead(pcs);
    if (g.pad > 0.01) {
      pad(s, this.bus.pad, t, this.voicing, dur, 1, 650 + 1700 * I, 1.2 + (1 - I) * 0.8, 1.4, lod);
      this.notes.pad++;
    }
    if (g.sub > 0.01) {
      sub(s, this.bus.sub, t, this.rootMidi(26), dur, 1);
      this.notes.sub++;
    }
    if (g.brass > 0.01 && (this.r() < 0.8 || this.barInPhrase === 0)) {
      const root = this.rootMidi(45);
      const third = root + (CHORDS[this.chord].maj ? 4 : 3);
      const notes = this.r() < 0.5 ? [root, root + 7, root + 12] : [root, root + 7, third + 12];
      brass(s, this.bus.brass, t, notes, dur * 0.92, 0.75 + 0.25 * I, BEAT * range(this.r, 0.8, 1.7), 0.9 + 0.3 * I, lod);
      this.notes.brass++;
    }
  }

  private bassStep(t: number, sib: number): void {
    const ch = this.bassCell[sib];
    if (ch === '.' || ch === undefined) return;
    // Under severe CPU load, drop off-beat sixteenth subdivisions (keep the eighth-note groove clean).
    if (this.load > 0.75 && (sib & 1) === 1) return;
    let len = 1;
    while (sib + len < 16 && this.bassCell[sib + len] === '.') len++;
    const root = this.rootMidi(38);
    const midi = ch === '5' ? root + 7 : ch === 'O' ? root + 12 : root;
    const accent = sib === 0 || sib === 8 ? 1 : sib % 4 === 0 ? 0.85 : 0.72;
    const vel = accent * range(this.r, 0.92, 1.05);
    const dur = Math.min(0.55, len * STEP * 0.86);
    const bright = 0.85 + this.cur * 0.4;
    const lod = this.load > 0.45;
    lowString(this.s, this.bus.strings, t, midi, dur, vel, bright, lod);
    if (this.cur > 0.62 && !lod) lowString(this.s, this.bus.strings, t, midi + 12, dur, vel * 0.45, bright, false);
    this.notes.strings++;
  }

  private drumStep(t: number, sib: number): void {
    const fill = this.cur > 0.5 && this.barInPhrase === 4 * this.chordBars - 1;
    const cell = fill ? FILLS[this.phraseNo % FILLS.length] : this.drumCell;
    const ch = cell[sib];
    if (!ch || ch === '.') return;
    // Under heavy CPU load, drop soft ghost/rim hits while keeping primary taiko & tom pulse intact.
    if (this.load > 0.65 && (ch === 'r' || ch === 't')) return;
    const v = (0.75 + 0.25 * this.cur) * range(this.r, 0.88, 1.05) * (fill ? 0.7 + (sib / 16) * 0.5 : 1);
    const s = this.s;
    const b = this.bus.perc;
    switch (ch) {
      case 'T':
        taiko(s, b, t, v);
        break;
      case 't':
        taiko(s, b, t, v * 0.55, 1.08);
        break;
      case 'L':
        tom(s, b, t, v * 0.85, 118);
        break;
      case 'H':
        tom(s, b, t, v * 0.75, 168);
        break;
      case 'r':
        rim(s, b, t, v * 0.6);
        break;
    }
    this.notes.perc++;
  }

  private calmStep(t: number, sib: number): void {
    const r = this.r;
    // motif (soft horn) on the first two bars of the phrase
    if (this.motifOn && this.barInPhrase < 2) {
      const at = this.barInPhrase * 16 + sib;
      for (const n of this.motif) if (n.step === at) this.playMotifNote(t, n, at);
    }
    if (this.arpCell[sib] !== 'x' || r() > 0.78) return;
    const pcs = this.chordPcs(this.chord, false);
    // ascending/descending walk over chord tones in the D5–A6 register
    const tones: number[] = [];
    for (let o = 0; o < 2; o++) for (const pc of pcs) tones.push(TONIC + 12 * o + ((pc + 120) % 12));
    tones.sort((a, b) => a - b);
    this.arpIdx = (this.arpIdx + (r() < 0.7 ? 1 : tones.length - 1)) % tones.length;
    const m = tones[this.arpIdx] + (r() < 0.15 ? 12 : 0);
    const pan = range(r, -0.55, 0.55);
    bell(this.s, this.bus.calm, t, Math.min(m, 93), range(r, 0.45, 0.8), pan, range(r, 0.6, 1.2));
    this.notes.calm++;
  }

  private makeMotif(): MotifNote[] {
    const r = this.r;
    const rh = pick(r, MOTIF_RHYTHMS);
    const contour = pick(r, ['arch', 'fall', 'rise', 'wave'] as const);
    let deg = pick(r, [4, 7, 2, 9]);
    const out: MotifNote[] = [];
    let pos = 0;
    rh.forEach((len8, i) => {
      out.push({ step: pos * 2, deg, len: len8 * 2 });
      pos += len8;
      const half = i < rh.length / 2;
      const stepSize = r() < 0.75 ? 1 : 2;
      let dir = 0;
      if (contour === 'arch') dir = half ? 1 : -1;
      else if (contour === 'fall') dir = -1;
      else if (contour === 'rise') dir = i < rh.length - 2 ? 1 : -1;
      else dir = i % 2 ? -1 : 1;
      deg = clamp(deg + dir * stepSize, 0, 11);
    });
    return out;
  }

  private playMotifNote(t: number, n: MotifNote, at: number): void {
    const scale = SCALES[this.mode];
    const degMidi = (d: number) => TONIC + 12 * Math.floor(d / 7) + scale[((d % 7) + 7) % 7];
    let m = degMidi(n.deg);
    // strong beats and the last note land on chord tones
    const isLast = this.motif[this.motif.length - 1] === n;
    if (at % 4 === 0 || isLast) {
      const pcs = this.chordPcs(this.chord, false);
      let best = m;
      let bd = 99;
      for (let k = -4; k <= 4; k++) {
        const pc = (m + k - (TONIC - 12) + 120) % 12;
        if (pcs.includes(pc) && Math.abs(k) < bd) {
          bd = Math.abs(k);
          best = m + k;
        }
      }
      m = best;
    }
    horn(this.s, this.bus.calm, t, m, n.len * STEP * 0.92, 0.85, 0.8);
    this.notes.calm++;
  }

  private updateLayers(now: number, immediate = false): void {
    const g = layerGains(this.cur);
    for (const l of LAYERS) {
      const v = g[l] * LAYER_LEVEL[l];
      if (!immediate && Math.abs(v - this.lastGains[l]) < 0.01) continue;
      this.lastGains[l] = v;
      const p = this.bus[l].gain;
      if (immediate) {
        p.cancelScheduledValues(now);
        p.setValueAtTime(v, now);
      } else {
        p.setTargetAtTime(v, now, 0.9);
      }
    }
  }
}
