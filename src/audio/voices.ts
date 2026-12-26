/**
 * Voice management for one-shot SFX.
 *
 *   voice chain:  synth layers ─► head (gain: play gain · level · distance · crowd)
 *                                   └► [lowpass: air absorption / underwater] ─► [StereoPanner] ─► bus
 *                                   └► send (gain) ─► sea or underwater reverb
 *
 * - per-category caps + a global cap (~48); when full, the quietest *current* voice (nominal loudness
 *   aged by its decay) is stolen with a 15 ms fade — or the new sound is dropped if it is the quietest;
 * - minimum retrigger interval per sound, and per-sound caps (bomb whistles, sonar, stingers);
 * - crowd normalisation: each extra voice in a category trims new voices a little, so 30 simultaneous
 *   explosions sum to a dense roar instead of a wall of clipping;
 * - virtual-voice culling: under load, decayed tails below an audibility floor fade out early (CPU);
 * - cleanup: every node of a voice is disconnected right after its scheduled end (sweep), and stolen
 *   voices stop their sources early so nothing keeps running inaudibly.
 */
import type { Mixer } from './mixer';
import { CATEGORY_CAPS, GLOBAL_CAP, SOUNDS, type Category, type SoundId } from './sfx';
import { spatialise, type Spatial } from './spatial';
import { kRate, type Synth } from './synth';

interface Voice {
  id: SoundId;
  cat: Category;
  start: number;
  end: number;
  loud: number;
  tau: number;
  head: GainNode;
  lp: BiquadFilterNode | null;
  pan: StereoPannerNode | null;
  send: GainNode | null;
  sources: AudioScheduledSourceNode[];
  x: number;
  y: number;
  baseGain: number;
  spatial: boolean;
  stolen: boolean;
  uwCut: number;
}

export interface VoiceStats {
  active: number;
  peak: number;
  played: number;
  dropped: number;
  gated: number;
  stolen: number;
  /** Quiet tails faded out early because the voice budget was busy. */
  culled: number;
  byCat: Partial<Record<Category, number>>;
}

/** Scheduling lead so attack transients are never cut by the current render quantum or main-thread jitter. */
const LEAD = 0.014;

export class VoiceManager {
  private readonly voices: Voice[] = [];
  private readonly lastPlay = new Map<SoundId, number>();
  private listenerX = 0;
  private viewWidth = 120;
  private panX = 0;
  private panW = 120;
  private lastPanUpdate = 0;
  private readonly sp: Spatial = { pan: 0, gain: 1, cutoff: 0, underwater: false, send: 0.3, delay: 0, dist: 0 };
  readonly stats: VoiceStats = { active: 0, peak: 0, played: 0, dropped: 0, gated: 0, stolen: 0, culled: 0, byCat: {} };
  private lastCull = -1;
  /** Scheduled start/end (context time) of the most recently started voice (tests / diagnostics). */
  lastStart = 0;
  lastEnd = 0;
  private baseCapScale = 1;
  private load = 0;
  private globalCap = GLOBAL_CAP;
  private lite = false;
  private readonly caps: Record<Category, number> = { ...CATEGORY_CAPS };

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly mixer: Mixer,
    private readonly synth: Synth,
  ) {}

  /**
   * Scale the world-sound caps (lite profile for phones / low-core devices: 0.65 → global 31 voices).
   * UI, alert, stinger and sonar caps are never reduced.
   */
  setCapScale(scale: number): void {
    this.baseCapScale = Math.min(1, Math.max(0.3, Number.isFinite(scale) ? scale : 1));
    this.recomputeCaps();
  }

  /**
   * Dynamic CPU/GPU load pressure (0 = smooth, 1 = heavy): tightens simultaneous voice caps, widens
   * scheduling lead so main-thread stalls never clip attacks, and switches earlier to lean LOD synths.
   */
  setLoad(load: number): void {
    const next = Math.min(1, Math.max(0, Number.isFinite(load) ? load : 0));
    if (Math.abs(next - this.load) < 0.03) return;
    this.load = next;
    this.recomputeCaps();
  }

  private recomputeCaps(): void {
    // Under heavy load shed down to 45 % of the base profile budget (min 12 voices) so the audio thread never underruns.
    const k = Math.max(0.28, this.baseCapScale * (1 - 0.55 * this.load));
    for (const c of Object.keys(CATEGORY_CAPS) as Category[]) {
      const base = CATEGORY_CAPS[c];
      this.caps[c] = c === 'ui' || c === 'alert' || c === 'stinger' || c === 'sonar' ? base : Math.max(2, Math.round(base * k));
    }
    this.globalCap = Math.max(12, Math.round(GLOBAL_CAP * k));
    this.lite = this.baseCapScale < 0.999 || this.load > 0.35;
  }

  /** Current caps (after scaling). */
  limits(): { global: number; categories: Readonly<Record<Category, number>> } {
    return { global: this.globalCap, categories: this.caps };
  }

  setListener(x: number, viewWidth: number): void {
    if (Number.isFinite(x)) this.listenerX = x;
    if (Number.isFinite(viewWidth) && viewWidth > 0) this.viewWidth = viewWidth;
    const now = this.ctx.currentTime;
    if (!this.voices.length || now - this.lastPanUpdate < 0.1) return;
    const moved = Math.abs(this.listenerX - this.panX) > this.viewWidth * 0.03 || Math.abs(this.viewWidth - this.panW) > this.panW * 0.05;
    if (!moved) return;
    this.lastPanUpdate = now;
    this.panX = this.listenerX;
    this.panW = this.viewWidth;
    // re-spatialise long-lived voices (rumble tails, whistles) as the camera pans
    for (const v of this.voices) {
      if (!v.spatial || v.stolen || v.end - now < 0.25) continue;
      const sp = spatialise(v.x, v.y, this.listenerX, this.viewWidth, v.uwCut, this.sp);
      v.head.gain.setTargetAtTime(v.baseGain * sp.gain, now, 0.06);
      v.pan?.pan.setTargetAtTime(sp.pan, now, 0.06);
      if (v.lp && sp.cutoff > 0) v.lp.frequency.setTargetAtTime(Math.min(16000, sp.cutoff), now, 0.06);
    }
  }

  /** Returns true if the sound was scheduled. */
  play(id: SoundId, x?: number, y?: number, gain = 1, when?: number): boolean {
    const def = SOUNDS[id];
    if (!def) return false;
    const g0 = Number.isFinite(gain) ? Math.max(0, Math.min(gain, 4)) : 1;
    const now = this.ctx.currentTime;
    this.sweep(now);
    const lead = LEAD + this.load * 0.022;
    const t0 = Math.max(now, when ?? now) + lead;
    const minGap = def.bus === 'ui' ? def.minGap : def.minGap * (1 + this.load * 0.8);
    const last = this.lastPlay.get(id);
    if (last !== undefined && t0 - last < minGap && t0 >= last) {
      this.stats.gated++;
      return false;
    }
    const spatial = def.spatial && x !== undefined && Number.isFinite(x);
    const sp = spatial ? spatialise(x, y ?? 0, this.listenerX, this.viewWidth, def.uwCut ?? 600, this.sp) : null;
    const distGain = sp ? sp.gain : 1;
    const loud = def.loud * g0 * distGain;
    if (loud < 0.002) {
      this.stats.dropped++;
      return false;
    }

    // ── caps
    let catCount = 0;
    let sameCount = 0;
    let total = 0;
    for (const v of this.voices) {
      if (v.stolen || v.end <= now) continue;
      total++;
      if (v.cat === def.cat) catCount++;
      if (v.id === id) sameCount++;
    }
    let pool: ((v: Voice) => boolean) | null = null;
    if (def.maxVoices !== undefined && sameCount >= def.maxVoices) pool = (v) => v.id === id;
    else if (catCount >= this.caps[def.cat]) pool = (v) => v.cat === def.cat;
    else if (total >= this.globalCap) pool = def.bus === 'ui' ? (v) => v.cat !== 'ui' && v.cat !== 'stinger' : (v) => v.cat !== 'ui' && v.cat !== 'stinger' && v.cat !== 'alert';
    if (pool) {
      const victim = this.quietest(pool, now);
      // stingers / alerts / UI always replace their predecessor; world sounds must be louder than the victim
      const replace = def.bus === 'ui' || (victim !== null && this.loudNow(victim, now) < loud);
      if (!victim || !replace) {
        this.stats.dropped++;
        return false;
      }
      this.steal(victim, now);
      if (victim.cat === def.cat) catCount--;
    }

    // ── chain
    // Normalise against both category density and global battle density so dense mixed barrages never overdrive the limiter.
    const crowd = def.bus === 'ui' ? 1 : 1 / Math.sqrt(1 + 0.14 * catCount + 0.055 * Math.max(0, total - 4));
    const baseGain = g0 * def.level * crowd;
    const ctx = this.ctx;
    const head = ctx.createGain();
    head.gain.value = baseGain * distGain;
    const bus = def.bus === 'ui' ? this.mixer.ui : this.mixer.sfx;
    let tail: AudioNode = head;
    let lp: BiquadFilterNode | null = null;
    if (sp && sp.cutoff > 0 && sp.cutoff < 14000) {
      lp = kRate(ctx.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.value = sp.cutoff;
      lp.Q.value = 0.6;
      head.connect(lp);
      tail = lp;
    }
    let pan: StereoPannerNode | null = null;
    if (sp && Math.abs(sp.pan) > 0.02) {
      pan = ctx.createStereoPanner();
      pan.pan.value = sp.pan;
      tail.connect(pan);
      pan.connect(bus);
    } else {
      tail.connect(bus);
    }
    let send: GainNode | null = null;
    const sendLevel = def.verb * (sp ? sp.send : 0.45);
    const skipSend = def.bus !== 'ui' && this.load > 0.55 && loud < 0.35;
    if (!skipSend && sendLevel > 0.005) {
      send = ctx.createGain();
      send.gain.value = sendLevel;
      tail.connect(send);
      send.connect(sp?.underwater ? this.mixer.uwSend : this.mixer.seaSend);
    }

    const delay = def.distDelay && sp ? sp.delay : 0;
    const start = t0 + delay;
    this.synth.sources = [];
    let end: number;
    try {
      // level of detail: secondary layers are skipped for distant voices, under load and in the lite profile
      const lod = def.bus !== 'ui' && (this.lite || distGain < 0.5 || total >= this.globalCap * 0.45);
      end = def.synth(this.synth, head, start, { gain: g0, lod });
    } catch (err) {
      // never let a synthesis error escape into the game loop
      console.error(err);
      for (const n of [head, lp, pan, send]) n?.disconnect();
      return false;
    }
    const voice: Voice = {
      id,
      cat: def.cat,
      start,
      end: end + 0.05,
      loud,
      tau: def.tau,
      head,
      lp,
      pan,
      send,
      sources: this.synth.sources,
      x: spatial ? (x as number) : 0,
      y: y ?? 0,
      baseGain,
      spatial,
      stolen: false,
      uwCut: def.uwCut ?? 600,
    };
    this.synth.sources = [];
    this.voices.push(voice);
    this.lastStart = start;
    this.lastEnd = end;
    this.lastPlay.set(id, t0);
    this.stats.played++;
    if (def.duck) this.mixer.duckMusic(def.duck[0] * Math.min(1, loud), def.duck[1], def.duck[2]);
    return true;
  }

  /** Disconnect finished voices. Cheap; call often (each play + a periodic timer). */
  sweep(now = this.ctx.currentTime): void {
    let w = 0;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (v.end <= now) this.release(v);
      else this.voices[w++] = v;
    }
    this.voices.length = w;
    this.stats.active = w;
    if (w > this.stats.peak) this.stats.peak = w;
    this.cull(now, w);
  }

  /** Fade everything out quickly (dispose / hard stop). */
  stopAll(): void {
    const now = this.ctx.currentTime;
    for (const v of this.voices) this.steal(v, now);
  }

  activeCount(now = this.ctx.currentTime): number {
    let n = 0;
    for (const v of this.voices) if (!v.stolen && v.end > now) n++;
    return n;
  }

  snapshot(): VoiceStats {
    const now = this.ctx.currentTime;
    const byCat: Partial<Record<Category, number>> = {};
    let active = 0;
    for (const v of this.voices) {
      if (v.stolen || v.end <= now) continue;
      active++;
      byCat[v.cat] = (byCat[v.cat] ?? 0) + 1;
    }
    return { ...this.stats, active, byCat };
  }

  private loudNow(v: Voice, now: number): number {
    const age = Math.max(0, now - v.start);
    return v.loud * Math.exp(-age / Math.max(0.01, v.tau));
  }

  private quietest(pred: (v: Voice) => boolean, now: number): Voice | null {
    let best: Voice | null = null;
    let bestL = Infinity;
    for (const v of this.voices) {
      if (v.stolen || v.end <= now || !pred(v)) continue;
      const l = this.loudNow(v, now);
      if (l < bestL) {
        bestL = l;
        best = v;
      }
    }
    return best;
  }

  private steal(v: Voice, now: number, fadeTau = 0.015, counter: 'stolen' | 'culled' = 'stolen'): void {
    if (v.stolen) return;
    v.stolen = true;
    this.stats[counter]++;
    const p = v.head.gain;
    const fadeDur = Math.max(0.025, fadeTau * 2.5);
    let stopAt: number;
    if (v.start > now + 0.002) {
      // Voice has not begun rendering yet: mute before its scheduled start so it never pops.
      p.cancelScheduledValues(now);
      p.setValueAtTime(0, now);
      stopAt = v.start + 0.005;
    } else {
      // Anchor current computed gain before linear ramp to exact 0 so Chromium/Safari never click on steal.
      const cur = Math.max(0, p.value);
      p.cancelScheduledValues(now);
      p.setValueAtTime(cur, now);
      p.linearRampToValueAtTime(0, now + fadeDur);
      stopAt = now + fadeDur + 0.03;
    }
    for (const src of v.sources) {
      try {
        src.stop(stopAt);
      } catch {
        /* already stopped */
      }
    }
    v.end = Math.min(v.end, stopAt + 0.025);
  }

  /**
   * Virtual-voice culling under load: when more than ~40 % of the voice budget is busy (or earlier under
   * CPU/GPU load), tails that have decayed below an audibility floor fade out cleanly to keep the audio
   * thread's node count bounded.
   */
  private cull(now: number, active: number): void {
    if (now - this.lastCull < 0.1) return;
    this.lastCull = now;
    const startFrac = 0.4 - 0.15 * this.load;
    const busy = (active - this.globalCap * startFrac) / Math.max(1, this.globalCap * (1 - startFrac));
    const pressure = Math.max(busy, this.load * 0.85);
    if (pressure <= 0) return;
    const floor = 0.015 + 0.07 * Math.min(1, pressure);
    const minAge = 0.35 - 0.15 * this.load;
    for (const v of this.voices) {
      if (v.stolen || v.end <= now || now - v.start < minAge) continue;
      if (v.cat === 'ui' || v.cat === 'alert' || v.cat === 'stinger' || v.cat === 'sonar') continue;
      if (this.loudNow(v, now) < floor) this.steal(v, now, 0.06, 'culled');
    }
  }

  private release(v: Voice): void {
    for (const n of [v.head, v.lp, v.pan, v.send]) {
      try {
        n?.disconnect();
      } catch {
        /* ignore */
      }
    }
    v.sources.length = 0;
  }
}
