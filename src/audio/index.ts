/**
 * STEELWAKE audio engine — 100 % procedural Web Audio (no sample files), original sounds and music.
 *
 *   import { createAudio } from '../audio';
 *   const audio = createAudio(settings);   // creates NO AudioContext yet
 *   audio.unlock();                         // from a pointer/key handler (also self-unlocks on the first gesture)
 *   audio.setAmbience('storm'); audio.setMusic(0.4); audio.play('gunHeavy', x, y, 1);
 *
 * Lifecycle: the AudioContext is created on the first user activation only (never earlier, so no autoplay
 * warnings). It is suspended while the tab is hidden or while suspend(true) is in force, and resumed after.
 * All state set before unlock (listener, ambience, music, engine level, volumes) is applied on unlock.
 */
import type { AudioEngine, Settings, SettingsStore } from '../app/contracts';
import type { EnvPresetId } from '../game/ids';
import { createCore, type AudioCore } from './core';
import type { MusicStats } from './music';
import type { SoundId } from './sfx';
import type { VoiceStats } from './voices';

export type { SoundId } from './sfx';
export { SOUND_IDS } from './sfx';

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
}

/** AudioEngine + diagnostics used by the sandbox (dev/audio.html). */
export interface AudioEngineExt extends AudioEngine {
  readonly unlocked: boolean;
  /** Analyser on the master output (created on demand; null before unlock). */
  analyser(): AnalyserNode | null;
  debug(): AudioDebugInfo;
}

const TICK_MS = 100;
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
  private userSuspended = false;
  private hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | 0 = 0;
  private lastTick = -1;
  private resumeRequested = 0;
  private readonly profile: 'full' | 'lite';
  private readonly offSettings: () => void;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly settings: SettingsStore,
    private readonly opts: AudioOptions,
  ) {
    const pr = opts.profile ?? 'auto';
    this.profile = pr === 'auto' ? (typeof navigator !== 'undefined' && detectLite() ? 'lite' : 'full') : pr;
    this.offSettings = settings.subscribe((s, changed) => {
      if (changed.some((k) => k === 'masterVolume' || k === 'musicVolume' || k === 'sfxVolume' || k === 'muted')) this.applyVolumes(s, false);
    });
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
        else this.applyRunState();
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
        ctx = new AC({ latencyHint: 'interactive' });
      } catch {
        return;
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
      this.applyVolumes(this.settings.get(), true);
      this.core.voices.setListener(this.listenerX, this.viewWidth);
      this.core.drone.set(this.engineLevel);
      if (this.ambiencePreset) this.core.ambience.set(this.ambiencePreset, 2.5);
      if (this.musicLevel !== null) this.core.music.setIntensity(this.musicLevel);
      // a 1-sample silent buffer started inside the gesture fully unlocks older iOS WebKit
      try {
        const src = ctx.createBufferSource();
        src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        src.connect(ctx.destination);
        src.start();
      } catch {
        /* ignore */
      }
      ctx.addEventListener('statechange', () => this.syncTimer());
      // generate the remaining noise buffers off the gesture's critical path
      const warm = () => this.core?.bank.warm();
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(warm, { timeout: 1500 });
      else setTimeout(warm, 50);
    }
    this.applyRunState();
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
    this.musicLevel = v;
    this.core?.music.setIntensity(v);
  }

  setEngineLevel(level: number): void {
    this.engineLevel = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
    this.core?.drone.set(this.engineLevel);
  }

  suspend(s: boolean): void {
    this.userSuspended = s;
    this.applyRunState();
  }

  analyser(): AnalyserNode | null {
    return this.core ? this.core.mixer.analyser() : null;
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
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offSettings();
    for (const c of this.cleanups.splice(0)) c();
    if (this.timer) clearInterval(this.timer);
    this.timer = 0;
    try {
      this.core?.dispose();
    } catch {
      /* ignore */
    }
    this.core = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
  }

  // ───────────────────────────────────────────────────────────── internals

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
        () => this.syncTimer(),
        () => {},
      );
    } else if (!want && ctx.state === 'running') {
      ctx.suspend().then(
        () => this.syncTimer(),
        () => {},
      );
    }
    this.syncTimer();
  }

  /** Run the lookahead scheduler only while the context is running. */
  private syncTimer(): void {
    const running = !!this.ctx && this.ctx.state === 'running' && !this.disposed;
    if (running && !this.timer) {
      this.tick();
      this.timer = setInterval(() => this.tick(), TICK_MS);
    } else if (!running && this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
    }
  }

  private tick(): void {
    const core = this.core;
    if (!core) return;
    this.lastTick = core.ctx.currentTime;
    try {
      core.tick(core.ctx.currentTime);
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
