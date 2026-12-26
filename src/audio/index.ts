/**
 * STEELWAKE audio engine — procedural Web Audio, original sounds and music, plus the two recorded result
 * tracks (public/audio/win.m4a or win2.m4a, lose.m4a — see resulttrack.ts).
 *
 *   import { createAudio } from '../audio';
 *   const audio = createAudio(settings);   // creates NO AudioContext yet
 *   audio.unlock();                         // from a pointer/key handler (also self-unlocks on the first gesture)
 *   audio.setAmbience('storm'); audio.setMusic(0.4); audio.play('gunHeavy', x, y, 1);
 *
 * Lifecycle: the AudioContext is created on the first user activation only (never earlier, so no autoplay
 * warnings). It is suspended while the tab is hidden or while suspend(true) is in force, and resumed after.
 * All state set before unlock (listener, ambience, music, engine level, volumes) is applied on unlock.
 *
 * Result tracks: play('victory') / play('defeat') (or playResultTrack) play win.m4a or win2.m4a (random) / lose.m4a once, fading
 * in, while the procedural score is held silent; the procedural stinger is only the fallback when the file
 * cannot play. They are driven by the calls the game already makes:
 *   - buffering starts PREPARE_DELAY_MS after a battle starts (setMusic rising to battle level ≥ BATTLE_MUSIC),
 *     never on the landing page or during loading (prepareResultTracks() does it at once);
 *   - the track fades out over 0.6 s and the score resumes when the result screen is left: setAmbience()
 *     (menu / new stage), setMusic(null), setMusic rising to battle level (a new battle), stopResultTrack(),
 *     or dispose() (which fades the whole output over 0.6 s before closing the context);
 *   - it pauses with the AudioContext (suspend(true), hidden tab, OS interruption) and resumes with it.
 */
import type { AudioEngine, Settings, SettingsStore } from '../app/contracts';
import type { EnvPresetId } from '../game/ids';
import { createCore, type AudioCore } from './core';
import type { MusicStats } from './music';
import { FADE_OUT, ResultTracks, type ResultKind, type ResultTrackStats } from './resulttrack';
import type { SoundId } from './sfx';
import type { VoiceStats } from './voices';

export type { SoundId } from './sfx';
export { SOUND_IDS } from './sfx';
export type { ResultKind, ResultTrackStats } from './resulttrack';

export interface AudioOptions {
  /** Seed for the generative score / randomisation (default: random). */
  seed?: number;
  /** Install window listeners that unlock on the first user gesture (default true). */
  autoUnlock?: boolean;
  /**
   * Voice budget: 'full' (48 voices), 'lite' (~31 world voices, for phones / ≤ 4-core devices) or
   * 'auto' (default: lite on coarse-pointer or low-core devices).
   */
  profile?: 'auto' | 'full' | 'lite';
}

export interface AudioDebugInfo {
  state: AudioContextState | 'none';
  sampleRate: number;
  baseLatency: number;
  time: number;
  voices: VoiceStats | null;
  profile: 'full' | 'lite';
  /** Global simultaneous-voice budget (after the profile's scaling). */
  voiceCap: number;
  music: MusicStats | null;
  ambience: EnvPresetId | null;
  droneActive: boolean;
  noiseBytes: number;
  /** Result tracks (win.m4a / lose.m4a): element state, position, fade gain, fallback count. */
  resultTrack: ResultTrackStats;
  /** The procedural score is held silent by a result track. */
  musicHeld: boolean;
  /** Current dynamic load-shedding pressure (0..1). */
  load: number;
}

/** AudioEngine + result-track control + diagnostics (sandbox dev/audio.html). */
export interface AudioEngineExt extends AudioEngine {
  readonly unlocked: boolean;
  /**
   * Play win.m4a ('victory') / lose.m4a ('defeat') once with a short fade-in, holding the procedural score
   * silent; the procedural stinger plays instead when the file cannot play. Same as play('victory' | 'defeat').
   */
  playResultTrack(kind: ResultKind): void;
  /** Fade the result track out (default 0.6 s) and release it; the procedural score resumes. No-op when idle. */
  stopResultTrack(fade?: number): void;
  /** Start buffering both result tracks now (otherwise done automatically a few seconds into a battle). */
  prepareResultTracks(): void;
  /** The procedural victory / defeat stinger alone (the fallback; for auditioning). */
  playStinger(kind: ResultKind): void;
  /**
   * Analyser on the master output ('master', default: after volume and mute) or on the streamed-music bus
   * ('stream': result tracks after the music volume). Created on demand; null before unlock.
   */
  analyser(tap?: 'master' | 'stream'): AnalyserNode | null;
  debug(): AudioDebugInfo;
}

const TICK_MS = 100;
/** Music intensity the game uses while a battle runs (menu 0, result 0.05, paused 0.1, battle 0.15..1). */
const BATTLE_MUSIC = 0.12;
/** Result tracks start buffering this long after a battle starts (keeps the network free for its first frames). */
const PREPARE_DELAY_MS = 3000;
/** If the context is still not running this long after a resume request, one-shots are dropped (no burst later). */
const RESUME_GRACE_MS = 1200;
const LITE_CAP_SCALE = 0.65;

type NavigatorWithActivation = Navigator & { userActivation?: { hasBeenActive: boolean; isActive: boolean } };
type WindowWithWebkitAudio = Window & { webkitAudioContext?: typeof AudioContext };

/** Lite voice budget on phones / tablets and low-core machines (the audio thread shares a weak CPU). */
function detectLite(): boolean {
  try {
    const cores = navigator.hardwareConcurrency || 4;
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    return coarse || cores <= 4;
  } catch {
    return false;
  }
}

/** True when the page has (or may have) received a user activation that allows audio to start. */
function activationAllowed(): boolean {
  const ua = (navigator as NavigatorWithActivation).userActivation;
  return ua ? ua.hasBeenActive || ua.isActive : true;
}

class WebAudioEngine implements AudioEngineExt {
  private ctx: AudioContext | null = null;
  private core: AudioCore | null = null;
  private listenerX = 0;
  private viewWidth = 120;
  private ambiencePreset: EnvPresetId | null = null;
  private musicLevel: number | null = null;
  private engineLevel = 0;
  private load = 0;
  private stallLoad = 0;
  private lastTickWall = 0;
  private userSuspended = false;
  private hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | 0 = 0;
  private lastTick = -1;
  private resumeRequested = 0;
  private readonly profile: 'full' | 'lite';
  private readonly offSettings: () => void;
  private readonly cleanups: (() => void)[] = [];
  private readonly tracks: ResultTracks;
  /** A result track holds the procedural score silent. */
  private musicHeld = false;
  private prepareTimer: ReturnType<typeof setTimeout> | 0 = 0;

  constructor(
    private readonly settings: SettingsStore,
    private readonly opts: AudioOptions,
  ) {
    const pr = opts.profile ?? 'auto';
    this.profile = pr === 'auto' ? (typeof navigator !== 'undefined' && detectLite() ? 'lite' : 'full') : pr;
    this.offSettings = settings.subscribe((s, changed) => {
      if (changed.some((k) => k === 'masterVolume' || k === 'musicVolume' || k === 'sfxVolume' || k === 'muted')) this.applyVolumes(s, false);
    });
    const base = import.meta.env?.BASE_URL || '/';
    this.tracks = new ResultTracks(
      {
        stinger: (kind) => this.playVoice(kind),
        hold: () => {
          this.musicHeld = true;
          this.core?.music.setIntensity(null);
        },
        release: () => {
          this.musicHeld = false;
          if (this.musicLevel !== null) this.core?.music.setIntensity(this.musicLevel);
        },
      },
      base,
    );
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onVis = () => {
      this.hidden = document.visibilityState === 'hidden';
      this.applyRunState();
    };
    document.addEventListener('visibilitychange', onVis);
    this.cleanups.push(() => document.removeEventListener('visibilitychange', onVis));
    window.addEventListener('pagehide', onVis);
    this.cleanups.push(() => window.removeEventListener('pagehide', onVis));
    if (opts.autoUnlock !== false) {
      // Self-unlock on the first real gesture anywhere (iOS needs the resume inside touchend/click),
      // and re-resume after OS interruptions (phone call, audio session taken by another app).
      const onGesture = () => {
        if (!this.ctx) this.unlock();
        else {
          this.applyRunState();
          this.tracks.prime();
        }
      };
      const evs = ['pointerup', 'touchend', 'click', 'keydown'] as const;
      for (const ev of evs) window.addEventListener(ev, onGesture, { capture: true, passive: true });
      this.cleanups.push(() => {
        for (const ev of evs) window.removeEventListener(ev, onGesture, { capture: true });
      });
      // the user may already have interacted (e.g. pressed "Play" on the landing page)
      const ua = (navigator as NavigatorWithActivation).userActivation;
      if (ua?.hasBeenActive) queueMicrotask(() => this.unlock());
    }
  }

  get unlocked(): boolean {
    return this.ctx !== null;
  }

  unlock(): void {
    if (this.disposed) return;
    if (!this.ctx) {
      if (!activationAllowed()) return;
      const AC = window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;
      if (!AC) return;
      let ctx: AudioContext;
      try {
        // 'playback' requests a larger OS hardware buffer (~15–30 ms vs 3–5 ms for 'interactive'),
        // preventing audio-thread buffer underrun crackles when WebGPU/WebGL battles load the CPU/GPU.
        ctx = new AC({ latencyHint: 'playback' });
      } catch {
        try {
          ctx = new AC();
        } catch {
          return;
        }
      }
      this.ctx = ctx;
      try {
        this.core = createCore(ctx, { seed: this.opts.seed });
      } catch (err) {
        console.error(err);
        void ctx.close().catch(() => {});
        this.ctx = null;
        return;
      }
      if (this.profile === 'lite') this.core.voices.setCapScale(LITE_CAP_SCALE);
      this.core.setLoad(this.effectiveLoad());
      this.applyVolumes(this.settings.get(), true);
      this.core.voices.setListener(this.listenerX, this.viewWidth);
      this.core.drone.set(this.engineLevel);
      if (this.ambiencePreset) this.core.ambience.set(this.ambiencePreset, 2.5);
      if (this.musicLevel !== null && !this.musicHeld) this.core.music.setIntensity(this.musicLevel);
      this.tracks.attach(ctx, this.core.mixer.stream);
      // a 1-sample silent buffer started inside the gesture fully unlocks older iOS WebKit
      try {
        const src = ctx.createBufferSource();
        src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        src.connect(ctx.destination);
        src.start();
      } catch {
        /* ignore */
      }
      ctx.addEventListener('statechange', () => {
        this.syncTimer();
        this.syncTracks();
      });
      // generate the remaining noise buffers off the gesture's critical path
      const warm = () => this.core?.bank.warm();
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(warm, { timeout: 1500 });
      else setTimeout(warm, 50);
    }
    this.applyRunState();
    this.tracks.prime();
  }

  setListener(x: number, viewWidth: number): void {
    if (Number.isFinite(x)) this.listenerX = x;
    if (Number.isFinite(viewWidth) && viewWidth > 0) this.viewWidth = viewWidth;
    const core = this.core;
    if (!core) return;
    core.voices.setListener(this.listenerX, this.viewWidth);
    // second scheduling clock: the game calls this every animation frame, so a throttled or delayed
    // timer (busy main thread, background-throttled iframe) never starves the lookahead scheduler
    if (this.timer && core.ctx.currentTime - this.lastTick > (TICK_MS * 1.6) / 1000) this.tick();
  }

  play(sound: SoundId, x?: number, y?: number, gain?: number): void {
    if (sound === 'victory' || sound === 'defeat') this.playResultTrack(sound);
    else this.playVoice(sound, x, y, gain);
  }

  playResultTrack(kind: ResultKind): void {
    const ctx = this.ctx;
    if (!this.core || !ctx || this.disposed || ctx.state === 'closed') return;
    this.cancelPrepare();
    // the result screen comes up in a hidden tab only in edge cases: the track then waits for the tab
    this.tracks.start(kind);
  }

  stopResultTrack(fade = FADE_OUT): void {
    this.tracks.stop(Number.isFinite(fade) ? Math.max(0, fade) : FADE_OUT);
  }

  prepareResultTracks(): void {
    this.cancelPrepare();
    if (this.disposed) return;
    this.tracks.shuffle();
    this.tracks.prepare();
  }

  playStinger(kind: ResultKind): void {
    this.playVoice(kind);
  }

  private playVoice(sound: SoundId, x?: number, y?: number, gain?: number): void {
    const core = this.core;
    const ctx = this.ctx;
    if (!core || !ctx || this.disposed) return;
    // while deliberately paused/hidden, drop sounds instead of queueing a burst for later
    if (this.userSuspended || this.hidden || ctx.state === 'closed') return;
    // a context that stays suspended (blocked autoplay, iOS interruption) would otherwise release every
    // queued one-shot at once when it finally resumes
    if (ctx.state !== 'running' && performance.now() - this.resumeRequested > RESUME_GRACE_MS) return;
    try {
      core.voices.play(sound, x, y, gain ?? 1);
    } catch (err) {
      // never let an audio failure (old engine missing a node type…) escape into the game loop
      this.fail(err);
    }
  }

  setAmbience(env: EnvPresetId | null): void {
    // the game changes the ambience only when the scene changes (menu, new stage): the result screen is left
    this.tracks.stop();
    this.ambiencePreset = env;
    if (!this.core) return;
    try {
      this.core.ambience.set(env, env ? 3 : 2);
      this.core.ambience.tick(this.core.ctx.currentTime);
    } catch (err) {
      this.fail(err);
    }
  }

  setMusic(intensity: number | null): void {
    const v = intensity === null || !Number.isFinite(intensity) ? null : Math.min(1, Math.max(0, intensity));
    if (v === this.musicLevel) return;
    const battle = v !== null && v >= BATTLE_MUSIC;
    const wasBattle = this.musicLevel !== null && this.musicLevel >= BATTLE_MUSIC;
    if (v === null || (battle && !wasBattle)) this.tracks.stop(); // music off, or a new battle: result screen left
    if (battle && !wasBattle) this.schedulePrepare();
    this.musicLevel = v;
    if (!this.musicHeld) this.core?.music.setIntensity(v);
  }

  setEngineLevel(level: number): void {
    this.engineLevel = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
    this.core?.drone.set(this.engineLevel);
  }

  setLoad(pressure: number): void {
    const target = Number.isFinite(pressure) ? Math.min(1, Math.max(0, pressure)) : 0;
    // Fast attack when frames bog down, slow release when FPS recovers so caps/reverb never chatter.
    const alpha = target > this.load ? 0.25 : 0.04;
    this.load += (target - this.load) * alpha;
    if (this.load < 0.005) this.load = 0;
    this.core?.setLoad(this.effectiveLoad());
  }

  suspend(s: boolean): void {
    this.userSuspended = s;
    this.applyRunState();
  }

  analyser(tap: 'master' | 'stream' = 'master'): AnalyserNode | null {
    if (!this.core) return null;
    return tap === 'stream' ? this.core.mixer.streamAnalyser() : this.core.mixer.analyser();
  }

  debug(): AudioDebugInfo {
    const core = this.core;
    const ctx = this.ctx;
    return {
      state: ctx ? ctx.state : 'none',
      sampleRate: ctx?.sampleRate ?? 0,
      baseLatency: ctx?.baseLatency ?? 0,
      time: ctx?.currentTime ?? 0,
      voices: core ? core.voices.snapshot() : null,
      profile: this.profile,
      voiceCap: core ? core.voices.limits().global : 0,
      music: core ? core.music.stats() : null,
      ambience: core ? core.ambience.preset : null,
      droneActive: core ? core.drone.active : false,
      noiseBytes: core ? core.bank.bytes() : 0,
      resultTrack: this.tracks.stats(),
      musicHeld: this.musicHeld,
      load: this.effectiveLoad(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offSettings();
    for (const c of this.cleanups.splice(0)) c();
    this.cancelPrepare();
    if (this.timer) clearInterval(this.timer);
    this.timer = 0;
    const core = this.core;
    const ctx = this.ctx;
    this.core = null;
    this.ctx = null;
    // a result track still playing: fade the whole output out over FADE_OUT instead of cutting it
    const fade = core && ctx && ctx.state === 'running' && this.tracks.audible ? FADE_OUT : 0;
    this.tracks.dispose(fade);
    const teardown = () => {
      try {
        core?.dispose();
      } catch {
        /* ignore */
      }
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
    };
    if (fade && core && ctx) {
      try {
        const g = core.mixer.master.gain;
        const now = ctx.currentTime;
        const v = g.value; // computed value (no cancelAndHoldAtTime: Chromium anchors it at the last event, not now)
        g.cancelScheduledValues(0);
        g.setValueAtTime(v, now);
        g.linearRampToValueAtTime(0, now + fade);
      } catch {
        /* teardown below cuts it anyway */
      }
      setTimeout(teardown, fade * 1000 + 80);
    } else teardown();
  }

  // ───────────────────────────────────────────────────────────── internals

  private effectiveLoad(): number {
    return Math.max(this.load, this.stallLoad);
  }

  private applyVolumes(s: Readonly<Settings>, immediate: boolean): void {
    this.core?.mixer.setVolumes({ master: s.masterVolume, music: s.musicVolume, sfx: s.sfxVolume, muted: s.muted }, immediate);
  }

  private applyRunState(): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed || ctx.state === 'closed') return;
    const want = !this.userSuspended && !this.hidden;
    if (want && ctx.state !== 'running') {
      this.resumeRequested = performance.now();
      ctx.resume().then(
        () => this.settled(true),
        () => {},
      );
    } else if (!want && ctx.state === 'running') {
      ctx.suspend().then(
        () => this.settled(false),
        () => {},
      );
    }
    this.syncTimer();
    this.syncTracks();
  }

  /**
   * A resume / suspend finished. The wanted state may have flipped meanwhile (tab shown again before the
   * suspend resolved): apply it again, otherwise the context would stay suspended until the next gesture.
   */
  private settled(requestedRun: boolean): void {
    this.syncTimer();
    this.syncTracks();
    const ctx = this.ctx;
    if (!ctx || this.disposed || ctx.state === 'closed') return;
    // only when the wish changed since the request (no retry loop on an OS-interrupted context)
    const want = !this.userSuspended && !this.hidden;
    if (want !== requestedRun) this.applyRunState();
  }

  /** Result-track elements play only while the context runs and the engine is neither paused nor hidden. */
  private syncTracks(): void {
    const ctx = this.ctx;
    this.tracks.setRunning(!!ctx && !this.disposed && ctx.state === 'running' && !this.userSuspended && !this.hidden);
  }

  private schedulePrepare(): void {
    if (this.prepareTimer || this.disposed || this.tracks.ready) return;
    this.prepareTimer = setTimeout(() => {
      this.prepareTimer = 0;
      if (!this.disposed) this.tracks.prepare();
    }, PREPARE_DELAY_MS);
  }

  private cancelPrepare(): void {
    if (this.prepareTimer) clearTimeout(this.prepareTimer);
    this.prepareTimer = 0;
  }

  /** Run the lookahead scheduler only while the context is running. */
  private syncTimer(): void {
    const running = !!this.ctx && this.ctx.state === 'running' && !this.disposed;
    if (running && !this.timer) {
      this.lastTickWall = 0;
      this.tick();
      this.timer = setInterval(() => this.tick(), TICK_MS);
    } else if (!running && this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
      this.lastTickWall = 0;
    }
  }

  private tick(): void {
    const core = this.core;
    if (!core) return;
    const wall = performance.now();
    if (this.lastTickWall > 0) {
      const gap = wall - this.lastTickWall;
      if (gap > 220) this.stallLoad = Math.max(this.stallLoad, Math.min(1, (gap - 180) / 320));
      else this.stallLoad = this.stallLoad > 0.01 ? this.stallLoad * 0.92 : 0;
    }
    this.lastTickWall = wall;
    const eff = this.effectiveLoad();
    core.setLoad(eff);
    this.lastTick = core.ctx.currentTime;
    try {
      core.tick(core.ctx.currentTime, 0.6 + eff * 0.35);
    } catch (err) {
      this.fail(err);
    }
  }

  private failures = 0;
  /** Log the first few audio errors only (a broken node type would otherwise spam every frame). */
  private fail(err: unknown): void {
    if (this.failures++ < 3) console.error('[audio]', err);
  }
}

export function createAudio(settings: SettingsStore, opts: AudioOptions = {}): AudioEngineExt {
  return new WebAudioEngine(settings, opts);
}
