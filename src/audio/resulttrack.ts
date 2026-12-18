/**
 * Result tracks: the recorded pieces of the result screen, public/audio/win.m4a or win2.m4a (50 % each) on a
 * victory and public/audio/lose.m4a on a defeat (the only sample files in the engine; everything else is
 * procedural).
 *
 *   <audio preload=auto> ─► MediaElementAudioSourceNode ─► fade gain (track level) ─► mixer.stream
 *                                                     ─► music volume ─► soft limiter ─► master volume · mute
 *
 * The tracks are streamed, never decoded whole (7 min of stereo PCM would be ~150 MB). Routing the element
 * through the graph means the master / music volume and mute settings apply everywhere, also on iOS where
 * HTMLMediaElement.volume is read-only. Every element call is guarded: nothing here throws, and no play()
 * promise is left unhandled.
 *
 * Lifecycle
 *   prepare()     creates both elements so they buffer in the background. The engine calls it a few seconds
 *                 after a battle starts, never on the landing page or while the game loads. Idempotent; an
 *                 element that failed to load (offline, 404 — Chromium reports both as "not supported") is
 *                 recreated on the next call / start, up to MAX_FAILURES times per session.
 *   prime()       from a user gesture: a muted play()+pause() once per element, so WebKit allows the later,
 *                 gesture-less play() at the result (Chromium / Gecko only need the page's sticky activation).
 *   start(kind)   rewinds and plays the track once (no loop), with a FADE_IN fade-in that starts when the
 *                 audio actually flows. The procedural score is held silent meanwhile. If the file cannot
 *                 play (decode / network error, autoplay refusal, no AAC support) the procedural stinger
 *                 plays instead; if it is only slow, the stinger plays after STINGER_AFTER_MS and the track
 *                 still fades in when it arrives (it is abandoned after GIVE_UP_MS).
 *   stop(fade)    fades out (default FADE_OUT), then pauses and rewinds the element; the score resumes.
 *                 Also done when the track ends by itself.
 *   setRunning()  pauses / resumes the element with the AudioContext (tab hidden, game paused, OS interruption).
 */

export type ResultKind = 'victory' | 'defeat';
export const RESULT_KINDS: readonly ResultKind[] = ['victory', 'defeat'];

/**
 * Files (under the site base) and playback levels. Integrated loudness measured with ffmpeg ebur128:
 * win.m4a −8.3 LUFS (true peak +1.3 dBTP), win2.m4a −7.5 LUFS, lose.m4a −12.2 LUFS (−1.2 dBTP). All are
 * played at ≈ −13 LUFS, about the loudness of the battle score at mid intensity, with their peaks below the
 * soft limiter's knee. A kind with several files plays one of them, picked with equal odds for each battle
 * ({@link ResultTracks.shuffle}).
 */
export const RESULT_TRACKS: Record<ResultKind, readonly { file: string; level: number }[]> = {
  victory: [
    { file: 'audio/win.m4a', level: 0.58 },
    { file: 'audio/win2.m4a', level: 0.53 },
  ],
  defeat: [{ file: 'audio/lose.m4a', level: 0.91 }],
};

/** Fade-in once the audio flows (s). */
export const FADE_IN = 0.4;
/** Default fade-out when the result screen is left (s). */
export const FADE_OUT = 0.6;
/** Play the procedural stinger if the track has not started this long after the result (ms of running time). */
const STINGER_AFTER_MS = 1200;
/** Abandon a track that still has not started (stalled network) and give the score back (ms of running time). */
const GIVE_UP_MS = 10000;
/** Failed loads per track before it is given up for the session (the stinger then plays at once). */
const MAX_FAILURES = 3;

type SlotState = 'idle' | 'starting' | 'playing' | 'stopping';
type Timer = ReturnType<typeof setTimeout> | 0;
type NavigatorWithActivation = Navigator & { userActivation?: { hasBeenActive: boolean; isActive: boolean } };

interface Slot {
  readonly kind: ResultKind;
  /** Index into RESULT_TRACKS[kind]. */
  readonly variant: number;
  readonly el: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  state: SlotState;
  /** Muted play()+pause() done inside a user gesture. */
  primed: boolean;
  /** MediaError code (1 aborted, 2 network, 3 decode, 4 not supported) or -1 for a refused play(). */
  error: number;
  stingerPlayed: boolean;
  /** Context time the fade-in started (the gain is derived from it, see fadeOut). */
  fadeInAt: number;
  stingerTimer: Timer;
  giveUpTimer: Timer;
  stopTimer: Timer;
  readonly off: () => void;
}

export interface ResultTrackHooks {
  /** The procedural victory / defeat stinger (fallback). */
  stinger(kind: ResultKind): void;
  /** A track took over: silence the procedural score. */
  hold(): void;
  /** No track holds the music any more: the procedural score resumes. */
  release(): void;
}

export interface ResultTrackInfo {
  state: SlotState | 'none';
  readyState: number;
  currentTime: number;
  duration: number;
  paused: boolean;
  primed: boolean;
  /** MediaError code, -1 for a refused play(), 0 for none. */
  error: number;
  /** Current fade gain (0..level). */
  gain: number;
}

export interface ResultTrackStats {
  supported: boolean;
  /** Track holding the music (starting or playing). */
  active: ResultKind | null;
  running: boolean;
  /** Fallback stingers played so far. */
  stingers: number;
  /** Failed loads per track (MAX_FAILURES gives the track up for the session). */
  failures: Record<ResultKind, number>;
  tracks: Record<ResultKind, ResultTrackInfo>;
}

const noop = (): void => {};

/** True when this browser can play the AAC tracks through an <audio> element. */
function canPlayAac(): boolean {
  try {
    if (typeof document === 'undefined' || typeof Audio === 'undefined') return false;
    const a = document.createElement('audio');
    return a.canPlayType('audio/mp4; codecs="mp4a.40.2"') !== '' || a.canPlayType('audio/mp4') !== '';
  } catch {
    return false;
  }
}

/** Inside a user gesture (transient activation), or unknown (older engines without navigator.userActivation). */
function inGesture(): boolean {
  const ua = typeof navigator !== 'undefined' ? (navigator as NavigatorWithActivation).userActivation : undefined;
  return ua ? ua.isActive : true;
}

function clearTimer(t: Timer): Timer {
  if (t) clearTimeout(t);
  return 0;
}

export class ResultTracks {
  readonly supported: boolean;
  private readonly slots = new Map<ResultKind, Slot>();
  private ctx: BaseAudioContext | null = null;
  private dest: AudioNode | null = null;
  private active: Slot | null = null;
  private running = false;
  private disposed = false;
  private stingers = 0;
  private readonly failures: Record<ResultKind, number> = { victory: 0, defeat: 0 };
  /** File picked per kind for the coming result (see shuffle). */
  private readonly variant: Record<ResultKind, number> = { victory: 0, defeat: 0 };

  constructor(
    private readonly hooks: ResultTrackHooks,
    private readonly base = '/',
  ) {
    this.supported = canPlayAac();
  }

  /** Graph to play into (call once the AudioContext exists). */
  attach(ctx: BaseAudioContext, dest: AudioNode): void {
    this.ctx = ctx;
    this.dest = dest;
  }

  /** A track is starting or playing (it holds the music). */
  get busy(): boolean {
    return this.active !== null;
  }

  /** Something may still be audible (also during a fade-out). */
  get audible(): boolean {
    for (const s of this.slots.values()) if (s.state !== 'idle' && !s.el.paused) return true;
    return false;
  }

  /** Both elements exist and none has failed (or a failed one is given up for good): nothing left to prepare. */
  get ready(): boolean {
    if (!this.supported) return true;
    return RESULT_KINDS.every((k) => {
      const s = this.slots.get(k);
      return !!s && (!s.error || this.permanent(s));
    });
  }

  /**
   * Pick the file of each kind for the coming battle (equal odds). An idle element holding another file is
   * dropped; prepare() then buffers the new pick.
   */
  shuffle(random: () => number = Math.random): void {
    if (this.disposed) return;
    for (const k of RESULT_KINDS) {
      const n = RESULT_TRACKS[k].length;
      const v = n > 1 ? Math.min(n - 1, Math.floor(random() * n)) : 0;
      this.variant[k] = v;
      const s = this.slots.get(k);
      if (s && s.variant !== v && s.state === 'idle') {
        this.slots.delete(k);
        this.destroy(s);
      }
    }
  }

  /** Create both elements and let them buffer (idempotent; recreates elements that failed to load). */
  prepare(): void {
    if (!this.supported || this.disposed) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return; // nothing to fetch; retried next battle
    for (const k of RESULT_KINDS) this.slot(k);
  }

  /** From a user gesture: unlock gesture-less playback for WebKit (muted play + pause, once per element). */
  prime(): void {
    if (!this.supported || this.disposed || !this.ctx || !inGesture()) return;
    for (const s of this.slots.values()) {
      if (s.primed || s.state !== 'idle' || !s.el.paused || s.error) continue;
      if (!this.connect(s)) continue;
      const el = s.el;
      try {
        el.muted = true;
        const p = el.play() as Promise<void> | undefined;
        el.pause();
        el.muted = false;
        if (p) p.catch(noop);
        s.primed = true;
      } catch {
        el.muted = false;
      }
    }
  }

  /** Play the result track once (stops another one); falls back to the procedural stinger when it cannot play. */
  start(kind: ResultKind): void {
    if (this.disposed) return;
    if (!this.supported || !this.ctx || !this.dest) {
      this.fallback(kind);
      return;
    }
    for (const s of this.slots.values()) if (s.kind !== kind && (s.state === 'starting' || s.state === 'playing')) this.fadeOut(s, FADE_OUT);
    const s = this.slot(kind);
    if (!s || s.error > 0 || !this.connect(s)) {
      this.fallback(kind);
      return;
    }
    if (s.state === 'starting' || s.state === 'playing') return; // already on
    s.stopTimer = clearTimer(s.stopTimer);
    s.stingerPlayed = false;
    const g = s.gain!.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(0);
    g.setValueAtTime(0, now);
    try {
      // still fading out from a previous start: restart from a paused element so 'playing' fires again
      if (!s.el.paused) s.el.pause();
      if (s.el.currentTime !== 0) s.el.currentTime = 0;
    } catch {
      /* not seekable yet: it starts at 0 anyway */
    }
    s.state = 'starting';
    this.setActive(s);
    this.sync();
  }

  /** Fade the playing track out (s) and release it; the procedural score resumes. */
  stop(fade = FADE_OUT): void {
    for (const s of this.slots.values()) if (s.state === 'starting' || s.state === 'playing') this.fadeOut(s, fade);
  }

  /** AudioContext running and not paused / hidden: the element plays only then. */
  setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    this.sync();
  }

  stats(): ResultTrackStats {
    const info = (k: ResultKind): ResultTrackInfo => {
      const s = this.slots.get(k);
      if (!s) return { state: 'none', readyState: 0, currentTime: 0, duration: 0, paused: true, primed: false, error: 0, gain: 0 };
      const d = s.el.duration;
      return {
        state: s.state,
        readyState: s.el.readyState,
        currentTime: s.el.currentTime,
        duration: Number.isFinite(d) ? d : 0,
        paused: s.el.paused,
        primed: s.primed,
        error: s.error,
        gain: s.gain ? s.gain.gain.value : 0,
      };
    };
    return {
      supported: this.supported,
      active: this.active?.kind ?? null,
      running: this.running,
      stingers: this.stingers,
      failures: { ...this.failures },
      tracks: { victory: info('victory'), defeat: info('defeat') },
    };
  }

  /**
   * Release everything. With `fade` > 0 the elements keep playing that long (the caller fades the master)
   * and are released afterwards. The hooks are not called any more.
   */
  dispose(fade = 0): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = null;
    const slots = [...this.slots.values()];
    this.slots.clear();
    for (const s of slots) {
      s.stingerTimer = clearTimer(s.stingerTimer);
      s.giveUpTimer = clearTimer(s.giveUpTimer);
      s.stopTimer = clearTimer(s.stopTimer);
    }
    const release = () => {
      for (const s of slots) this.destroy(s);
    };
    if (fade > 0) setTimeout(release, fade * 1000 + 80);
    else release();
  }

  // ───────────────────────────────────────────────────────────── internals

  /** A decode error in the middle of the stream, or MAX_FAILURES failed loads: the stinger plays from now on. */
  private permanent(s: Slot): boolean {
    return s.error === 3 || this.failures[s.kind] >= MAX_FAILURES;
  }

  /**
   * The slot of `kind`, created (and buffering) on first use. A refused play() is forgotten (the element is
   * fine, it only needs a gesture); an element that failed to load is rebuilt unless the failure is permanent.
   */
  private slot(kind: ResultKind): Slot | null {
    const old = this.slots.get(kind);
    if (old && old.error === -1 && old.state === 'idle') old.error = 0;
    if (old && (old.error === 0 || old.state !== 'idle' || this.permanent(old))) return old;
    if (old) {
      // aborted / offline / missing / stalled: try a fresh element
      this.slots.delete(kind);
      this.destroy(old);
    }
    try {
      const s = this.create(kind);
      this.slots.set(kind, s);
      return s;
    } catch {
      return null;
    }
  }

  private create(kind: ResultKind): Slot {
    const el = new Audio();
    el.preload = 'auto';
    el.loop = false;
    try {
      el.disableRemotePlayback = true;
    } catch {
      /* optional */
    }
    const evs: [string, () => void][] = [];
    const on = (ev: string, fn: () => void) => {
      el.addEventListener(ev, fn);
      evs.push([ev, fn]);
    };
    const variant = this.variant[kind];
    const s: Slot = {
      kind,
      variant,
      el,
      source: null,
      gain: null,
      state: 'idle',
      primed: false,
      error: 0,
      stingerPlayed: false,
      fadeInAt: 0,
      stingerTimer: 0,
      giveUpTimer: 0,
      stopTimer: 0,
      off: () => {
        for (const [ev, fn] of evs) el.removeEventListener(ev, fn);
      },
    };
    on('playing', () => this.onPlaying(s));
    on('ended', () => this.onEnded(s));
    on('error', () => this.onError(s, el.error?.code ?? 2));
    el.src = `${this.base}${RESULT_TRACKS[kind][variant].file}`;
    return s;
  }

  /** Route the element into the graph (once per element). */
  private connect(s: Slot): boolean {
    if (s.source && s.gain) return true;
    const ctx = this.ctx;
    const dest = this.dest;
    if (!ctx || !dest || !('createMediaElementSource' in ctx)) return false;
    try {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(dest);
      const source = (ctx as AudioContext).createMediaElementSource(s.el);
      source.connect(gain);
      s.gain = gain;
      s.source = source;
      return true;
    } catch {
      return false;
    }
  }

  private destroy(s: Slot): void {
    s.off();
    s.stingerTimer = clearTimer(s.stingerTimer);
    s.giveUpTimer = clearTimer(s.giveUpTimer);
    s.stopTimer = clearTimer(s.stopTimer);
    try {
      s.el.pause();
      s.el.removeAttribute('src');
      s.el.load(); // aborts the download and frees the media buffers
    } catch {
      /* ignore */
    }
    for (const n of [s.source, s.gain]) {
      try {
        n?.disconnect();
      } catch {
        /* ignore */
      }
    }
    s.source = null;
    s.gain = null;
  }

  private setActive(s: Slot | null): void {
    const was = this.active;
    this.active = s;
    if (this.disposed) return;
    if (!was && s) this.hooks.hold();
    else if (was && !s) this.hooks.release();
  }

  private fallback(kind: ResultKind): void {
    if (this.disposed) return;
    this.stingers++;
    this.hooks.stinger(kind);
  }

  /** Play / pause every element to match its state and the run state; arm the start timers while running. */
  private sync(): void {
    for (const s of this.slots.values()) {
      const want = this.running && s.state !== 'idle';
      if (want && s.el.paused) this.playEl(s);
      else if (!want && !s.el.paused) {
        try {
          s.el.pause();
        } catch {
          /* ignore */
        }
      }
      if (want && s.state === 'starting') this.armTimers(s);
      else {
        s.stingerTimer = clearTimer(s.stingerTimer);
        s.giveUpTimer = clearTimer(s.giveUpTimer);
      }
    }
  }

  private playEl(s: Slot): void {
    let p: Promise<void> | undefined;
    try {
      p = s.el.play() as Promise<void> | undefined;
    } catch (err) {
      this.onRefused(s, err);
      return;
    }
    if (p) p.catch((err: unknown) => this.onRefused(s, err));
  }

  private armTimers(s: Slot): void {
    if (!s.stingerTimer && !s.stingerPlayed) {
      s.stingerTimer = setTimeout(() => {
        s.stingerTimer = 0;
        if (s.state !== 'starting' || s.stingerPlayed) return;
        s.stingerPlayed = true;
        this.fallback(s.kind);
      }, STINGER_AFTER_MS);
    }
    if (!s.giveUpTimer) {
      s.giveUpTimer = setTimeout(() => {
        s.giveUpTimer = 0;
        if (s.state === 'starting') this.abandon(s);
      }, GIVE_UP_MS);
    }
  }

  private onPlaying(s: Slot): void {
    if (this.disposed || s.state !== 'starting' || !this.ctx || !s.gain) return;
    s.state = 'playing';
    s.stingerTimer = clearTimer(s.stingerTimer);
    s.giveUpTimer = clearTimer(s.giveUpTimer);
    const g = s.gain.gain;
    const now = this.ctx.currentTime;
    s.fadeInAt = now;
    g.cancelScheduledValues(0);
    g.setValueAtTime(0, now);
    g.linearRampToValueAtTime(RESULT_TRACKS[s.kind][s.variant].level, now + FADE_IN);
  }

  private onEnded(s: Slot): void {
    if (this.disposed || (s.state !== 'playing' && s.state !== 'starting')) return;
    this.reset(s);
  }

  private onError(s: Slot, code: number): void {
    if (this.disposed) return;
    s.error = code || 2;
    this.failures[s.kind]++;
    if (s.state === 'starting') {
      if (!s.stingerPlayed) {
        s.stingerPlayed = true;
        this.fallback(s.kind);
      }
      this.reset(s);
    } else if (s.state === 'playing') {
      this.fadeOut(s, 0.25);
    }
  }

  /**
   * play() rejected: our own pause() (AbortError) is fine; anything else means the track cannot play — at
   * the start the stinger replaces it, later (a refused resume) the score simply comes back.
   */
  private onRefused(s: Slot, err: unknown): void {
    const name = err instanceof Error ? err.name : '';
    if (name === 'AbortError' || this.disposed || s.state === 'idle' || s.state === 'stopping') return;
    if (name === 'NotAllowedError') s.primed = false;
    if (!s.error) s.error = name === 'NotSupportedError' ? 4 : -1;
    if (s.state === 'starting' && !s.stingerPlayed) {
      s.stingerPlayed = true;
      this.fallback(s.kind);
    }
    this.reset(s);
  }

  /** Stalled for GIVE_UP_MS: stop waiting and give the music back (the element is rebuilt next time). */
  private abandon(s: Slot): void {
    if (!s.stingerPlayed) {
      s.stingerPlayed = true;
      this.fallback(s.kind);
    }
    if (!s.error) s.error = 2;
    this.failures[s.kind]++;
    this.reset(s);
  }

  private fadeOut(s: Slot, fade: number): void {
    s.stingerTimer = clearTimer(s.stingerTimer);
    s.giveUpTimer = clearTimer(s.giveUpTimer);
    s.stopTimer = clearTimer(s.stopTimer);
    if (this.active === s) this.setActive(null);
    const audible = s.state === 'playing' && !s.el.paused && !!this.ctx && !!s.gain;
    if (!audible || fade <= 0) {
      this.reset(s);
      return;
    }
    s.state = 'stopping';
    const g = s.gain!.gain;
    const now = this.ctx!.currentTime;
    // anchor the current point of the fade-in explicitly: Chromium's cancelAndHoldAtTime() adds no hold event
    // after a finished ramp, so a following ramp would start from that ramp's (long past) end time
    const v = RESULT_TRACKS[s.kind][s.variant].level * Math.min(1, Math.max(0, (now - s.fadeInAt) / FADE_IN));
    g.cancelScheduledValues(0);
    g.setValueAtTime(v, now);
    g.linearRampToValueAtTime(0, now + fade);
    s.stopTimer = setTimeout(() => {
      s.stopTimer = 0;
      if (s.state === 'stopping') this.reset(s);
    }, fade * 1000 + 60);
  }

  /** Back to idle: silent, paused, rewound; releases the music if this slot held it. */
  private reset(s: Slot): void {
    s.stingerTimer = clearTimer(s.stingerTimer);
    s.giveUpTimer = clearTimer(s.giveUpTimer);
    s.stopTimer = clearTimer(s.stopTimer);
    s.state = 'idle';
    if (s.gain && this.ctx) {
      const g = s.gain.gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(0, this.ctx.currentTime);
    }
    try {
      if (!s.el.paused) s.el.pause();
      if (s.el.currentTime !== 0 && !s.error) s.el.currentTime = 0;
    } catch {
      /* ignore */
    }
    if (this.active === s) this.setActive(null);
  }
}
