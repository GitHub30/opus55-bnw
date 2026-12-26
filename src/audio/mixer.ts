/**
 * Master graph (works on any BaseAudioContext, so the offline tests render through the exact same chain):
 *
 *   sfx ─────┐
 *   ui ──────┤
 *   ambience ┼─► trim ─► DC blocker ─► compressor ─► drive ─► soft limiter (WaveShaper, ceiling 0.98) ─► master ─► out
 *   music ───┤                                                                                  (volume·mute)
 *   reverbs ─┘
 *
 *   seaSend (gain = sfx volume) ──► sea convolver ──────────────► seaReturn ─► trim
 *   music bus ─► musicVerb ─────────┘
 *   uwSend  (gain = sfx volume) ──► lowpass ─► underwater convolver ─► uwReturn ─► trim
 *
 *   stream ─► streamVol (music volume) ─► drive   (streamed, already mastered music — the result tracks:
 *                                                   no trim / compressor / reverb, but the soft limiter,
 *                                                   master volume and mute still apply)
 *
 * The DC blocker (1st-order IIR high-pass, fc ≈ 10 Hz) removes the slow offset that decaying sub-bass
 * drops and asymmetric transients leave behind, so the limiter's headroom is never wasted on DC.
 * Master volume is applied AFTER the limiter, so whatever the mix does the output peak stays ≤ 0.98·volume.
 * The limiter runs without oversampling on purpose: the curve output is then a hard bound (an oversampling
 * reconstruction filter could overshoot it).
 */
import { createImpulse } from './impulse';

export interface Volumes {
  master: number;
  music: number;
  sfx: number;
  muted: boolean;
}

export const LIMIT_CEILING = 0.98;
/** Input range mapped onto the limiter curve (signals up to ±DRIVE_RANGE are shaped smoothly). */
const DRIVE_RANGE = 2.5;
/** Ambience sits under the effects (scaled by the sfx volume). */
const AMBIENCE_SCALE = 0.8;

/** Perceptual taper for 0..1 sliders. */
export function sliderGain(v: number): number {
  const x = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
  return x * x;
}

export interface Mixer {
  readonly ctx: BaseAudioContext;
  /** World SFX (dry, panned voices). */
  readonly sfx: GainNode;
  /** Non-spatial UI sounds and stingers. */
  readonly ui: GainNode;
  readonly ambience: GainNode;
  /** Music engine output goes here (ducking stage → music volume bus). */
  readonly musicIn: GainNode;
  /**
   * Streamed, already mastered music (result tracks): scaled by the music volume, then straight into the
   * soft limiter (unity below its 0.7 knee), so master volume and mute apply but the compressor does not.
   */
  readonly stream: GainNode;
  /** Reverb sends (pre-scaled by the sfx volume). */
  readonly seaSend: GainNode;
  readonly uwSend: GainNode;
  readonly compressor: DynamicsCompressorNode;
  readonly master: GainNode;
  setVolumes(v: Volumes, immediate?: boolean): void;
  /** Momentarily lower the music (big explosions, stingers). */
  duckMusic(db: number, hold: number, release: number): void;
  /** Trim reverb wash slightly under heavy CPU/GPU load (0..1) so dense mixes stay clean. */
  setLoad(load: number): void;
  /** Attach an analyser after the master (sandbox meters). */
  analyser(): AnalyserNode;
  /** Analyser on the streamed-music bus after the music volume (diagnostics). */
  streamAnalyser(): AnalyserNode;
  dispose(): void;
}

export function createMixer(ctx: BaseAudioContext, out: AudioNode = ctx.destination, seed = 0x51ee1): Mixer {
  const g = (v = 1) => {
    const n = ctx.createGain();
    n.gain.value = v;
    return n;
  };

  const trim = g(0.72);
  // y[n] = x[n] − x[n−1] + R·y[n−1]  (zero at DC, −3 dB at ~10 Hz, flat above ~40 Hz)
  const R = Math.exp((-2 * Math.PI * 10) / ctx.sampleRate);
  const dcBlock = ctx.createIIRFilter([1, -1], [1, -R]);
  const compressor = ctx.createDynamicsCompressor();
  // Catch dense multi-explosion peaks transparently before they overdrive the non-oversampled WaveShaper limiter.
  compressor.threshold.value = -12;
  compressor.knee.value = 12;
  compressor.ratio.value = 6;
  compressor.attack.value = 0.002;
  compressor.release.value = 0.18;
  const drive = g(1 / DRIVE_RANGE);
  const limiter = ctx.createWaveShaper();
  limiter.curve = limiterCurve();
  limiter.oversample = 'none';
  const master = g(0);
  trim.connect(dcBlock);
  dcBlock.connect(compressor);
  compressor.connect(drive);
  drive.connect(limiter);
  limiter.connect(master);
  master.connect(out);

  const sfx = g(1);
  const ui = g(1);
  const ambience = g(AMBIENCE_SCALE);
  const musicIn = g(1);
  const musicDuck = g(1);
  const music = g(1);
  sfx.connect(trim);
  ui.connect(trim);
  ambience.connect(trim);
  musicIn.connect(musicDuck);
  musicDuck.connect(music);
  music.connect(trim);
  const stream = g(1);
  const streamVol = g(1);
  stream.connect(streamVol);
  streamVol.connect(drive);

  // shared outdoor reverb (sfx + music)
  const seaVerb = ctx.createConvolver();
  seaVerb.normalize = false;
  seaVerb.buffer = createImpulse(ctx, 'sea', seed);
  const seaSend = g(1);
  const musicVerb = g(0.3);
  const SEA_RETURN = 0.42;
  const seaReturn = g(SEA_RETURN);
  seaSend.connect(seaVerb);
  music.connect(musicVerb);
  musicVerb.connect(seaVerb);
  seaVerb.connect(seaReturn);
  seaReturn.connect(trim);

  // underwater reverb
  const uwSend = g(1);
  const uwLp = ctx.createBiquadFilter();
  uwLp.type = 'lowpass';
  uwLp.frequency.value = 1100;
  uwLp.Q.value = 0.5;
  const uwVerb = ctx.createConvolver();
  uwVerb.normalize = false;
  uwVerb.buffer = createImpulse(ctx, 'underwater', seed + 1);
  const UW_RETURN = 0.55;
  const uwReturn = g(UW_RETURN);
  uwSend.connect(uwLp);
  uwLp.connect(uwVerb);
  uwVerb.connect(uwReturn);
  uwReturn.connect(trim);

  let meter: AnalyserNode | null = null;
  let streamMeter: AnalyserNode | null = null;
  let duckLevel = 1;
  let duckUntil = 0;
  let appliedLoad = 0;

  const ramp = (p: AudioParam, v: number, immediate: boolean, tau = 0.04) => {
    if (immediate) {
      p.cancelScheduledValues(0);
      p.value = v;
    } else {
      p.setTargetAtTime(v, ctx.currentTime, tau);
    }
  };

  const mixer: Mixer = {
    ctx,
    sfx,
    ui,
    ambience,
    musicIn,
    stream,
    seaSend,
    uwSend,
    compressor,
    master,
    setVolumes(v, immediate = false) {
      const sfxG = sliderGain(v.sfx);
      ramp(master.gain, v.muted ? 0 : sliderGain(v.master), immediate);
      ramp(music.gain, sliderGain(v.music), immediate);
      ramp(streamVol.gain, sliderGain(v.music), immediate);
      ramp(sfx.gain, sfxG, immediate);
      ramp(ui.gain, sfxG, immediate);
      ramp(ambience.gain, sfxG * AMBIENCE_SCALE, immediate);
      ramp(seaSend.gain, sfxG, immediate);
      ramp(uwSend.gain, sfxG, immediate);
    },
    duckMusic(db, hold, release) {
      const now = ctx.currentTime;
      const level = Math.pow(10, -Math.abs(db) / 20);
      const target = now < duckUntil ? Math.min(level, duckLevel) : level;
      const nextUntil = Math.max(duckUntil, now + hold);
      // Avoid spamming cancelScheduledValues on rapid back-to-back blasts when already ducked deeply enough.
      if (now < duckUntil && target >= duckLevel - 0.015 && nextUntil <= duckUntil + 0.08) return;
      const p = musicDuck.gain;
      const cur = Math.min(1, Math.max(0, p.value));
      duckLevel = target;
      duckUntil = nextUntil;
      p.cancelScheduledValues(now);
      p.setValueAtTime(cur, now);
      p.setTargetAtTime(target, now, 0.04);
      p.setTargetAtTime(1, duckUntil, Math.max(0.05, release / 3));
    },
    setLoad(load) {
      const l = Math.min(1, Math.max(0, Number.isFinite(load) ? load : 0));
      if (Math.abs(l - appliedLoad) < 0.04) return;
      appliedLoad = l;
      const now = ctx.currentTime;
      const k = 1 - 0.42 * l;
      seaReturn.gain.setTargetAtTime(SEA_RETURN * k, now, 0.25);
      uwReturn.gain.setTargetAtTime(UW_RETURN * k, now, 0.25);
    },
    analyser() {
      if (!meter) {
        meter = ctx.createAnalyser();
        meter.fftSize = 2048;
        meter.smoothingTimeConstant = 0.6;
        master.connect(meter);
      }
      return meter;
    },
    streamAnalyser() {
      if (!streamMeter) {
        streamMeter = ctx.createAnalyser();
        streamMeter.fftSize = 2048;
        streamMeter.smoothingTimeConstant = 0.6;
        streamVol.connect(streamMeter);
      }
      return streamMeter;
    },
    dispose() {
      for (const n of [trim, dcBlock, compressor, drive, limiter, master, sfx, ui, ambience, musicIn, musicDuck, music, stream, streamVol, seaVerb, seaSend, musicVerb, seaReturn, uwSend, uwLp, uwVerb, uwReturn, meter, streamMeter]) {
        try {
          n?.disconnect();
        } catch {
          /* already disconnected */
        }
      }
    },
  };
  return mixer;
}

/** Soft-knee limiter curve over ±DRIVE_RANGE: linear to 0.7, tanh knee into the 0.98 ceiling. */
function limiterCurve(): Float32Array<ArrayBuffer> {
  const n = 8192;
  const curve = new Float32Array(n);
  const T = 0.7;
  const L = LIMIT_CEILING;
  for (let i = 0; i < n; i++) {
    const s = ((i / (n - 1)) * 2 - 1) * DRIVE_RANGE;
    const a = Math.abs(s);
    const f = a <= T ? a : T + (L - T) * Math.tanh((a - T) / (L - T));
    curve[i] = Math.sign(s) * Math.min(f, L - 1e-4);
  }
  return curve;
}
