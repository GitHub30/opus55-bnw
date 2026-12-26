/**
 * Assembles the audio graph on any BaseAudioContext: mixer + noise bank + voices + ambience + music +
 * aircraft drone. Used by the real-time engine (index.ts) and by the offline renderer in the tests,
 * so both paths run exactly the same code.
 */
import { Ambience } from './ambience';
import { EngineDrone } from './drone';
import { createMixer, type Mixer } from './mixer';
import { Music } from './music';
import { NoiseBank } from './noise';
import { mulberry32 } from './rng';
import type { Synth } from './synth';
import { VoiceManager } from './voices';

export interface CoreOptions {
  /** Seed for noise, impulse responses and the generative score (default: random per session). */
  seed?: number;
  destination?: AudioNode;
}

export interface AudioCore {
  readonly ctx: BaseAudioContext;
  readonly mixer: Mixer;
  readonly bank: NoiseBank;
  readonly synth: Synth;
  readonly voices: VoiceManager;
  readonly ambience: Ambience;
  readonly music: Music;
  readonly drone: EngineDrone;
  /** Lookahead scheduling + housekeeping; call every ~100 ms in real time (or once offline). */
  tick(now: number, musicAhead?: number, ambienceAhead?: number): void;
  /** Propagate real-time CPU/GPU load pressure (0..1) to voices, music, and mixer. */
  setLoad(load: number): void;
  dispose(): void;
}

export function createCore(ctx: BaseAudioContext, opts: CoreOptions = {}): AudioCore {
  const seed = (opts.seed ?? (Math.random() * 2 ** 32) >>> 0) >>> 0;
  const mixer = createMixer(ctx, opts.destination ?? ctx.destination, seed ^ 0x51ee1);
  // the noise bank is deterministic (fixed seed): only per-play offsets/parameters vary
  const bank = new NoiseBank(ctx);
  const synth: Synth = { ctx, bank, r: mulberry32(seed ^ 0x9e3779b9), sources: [] };
  // ambience and music create nodes through their own Synth views so voice bookkeeping stays separate
  const ambSynth: Synth = { ctx, bank, r: mulberry32(seed ^ 0x2545f491), sources: [] };
  const musSynth: Synth = { ctx, bank, r: mulberry32(seed ^ 0x6c8e9cf5), sources: [] };
  const voices = new VoiceManager(ctx, mixer, synth);
  const ambience = new Ambience(ambSynth, mixer.ambience, mixer.seaSend, seed ^ 0xa3b1e);
  const music = new Music(musSynth, mixer.musicIn, seed ^ 0x5713e1);
  const drone = new EngineDrone(synth, mixer.sfx);
  return {
    ctx,
    mixer,
    bank,
    synth,
    voices,
    ambience,
    music,
    drone,
    tick(now, musicAhead = 0.6, ambienceAhead = 2.5) {
      // music/ambience nodes are fire-and-forget (they finish on their own schedule)
      musSynth.sources.length = 0;
      music.scheduleUntil(now + musicAhead);
      musSynth.sources.length = 0;
      ambience.tick(now, ambienceAhead);
      drone.tick(now);
      voices.sweep(now);
    },
    setLoad(load) {
      voices.setLoad(load);
      music.setLoad(load);
      mixer.setLoad(load);
    },
    dispose() {
      voices.stopAll();
      ambience.dispose();
      music.dispose();
      drone.dispose();
      mixer.dispose();
    },
  };
}
