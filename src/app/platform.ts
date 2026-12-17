/**
 * Platform helpers — owned by the shell.
 *
 *  enterGameMode()   fullscreen (navigationUI 'hide', webkit prefixes) + screen.orientation.lock('landscape').
 *                    MUST be called synchronously from a user-gesture handler (click / keydown / pointerup).
 *                    Respects settings.autoFullscreen unless { force: true }.
 *  exitGameMode()    leave fullscreen + unlock the orientation.
 *  toggleFullscreen()  manual toggle (always works, ignores autoFullscreen) — use for HUD buttons.
 *  landscape         LandscapeGuard: rotates the game root 90° with CSS when a touch device is held in
 *                    portrait and the orientation lock did not take effect (iOS Safari, desktop-class
 *                    browsers without lock support) or no longer holds (fullscreen left through the
 *                    system: Android back gesture, Esc). CSS lives in the landing critical CSS
 *                    (html.force-landscape #game-root / .sw-force-landscape).
 */
import type { LandscapeGuard } from './contracts';
import { settings } from './settings';

type FsElement = HTMLElement & {
  webkitRequestFullscreen?: (opts?: FullscreenOptions) => Promise<void> | void;
  webkitRequestFullScreen?: () => void;
};
type FsDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitCurrentFullScreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitCancelFullScreen?: () => void;
  webkitFullscreenEnabled?: boolean;
};
type LockableOrientation = ScreenOrientation & {
  lock?: (o: 'landscape' | 'portrait' | 'any') => Promise<void>;
  unlock?: () => void;
};

const doc = (): FsDocument | null => (typeof document !== 'undefined' ? (document as FsDocument) : null);
const orientation = (): LockableOrientation | null =>
  typeof screen !== 'undefined' && screen.orientation ? (screen.orientation as LockableOrientation) : null;

export function isFullscreen(): boolean {
  const d = doc();
  return !!(d && (d.fullscreenElement || d.webkitFullscreenElement || d.webkitCurrentFullScreenElement));
}

/** True if the Fullscreen API is usable for regular elements (false on iPhone Safari). */
export function fullscreenSupported(): boolean {
  const d = doc();
  if (!d) return false;
  const el = d.documentElement as FsElement;
  return !!(d.fullscreenEnabled || d.webkitFullscreenEnabled) && !!(el.requestFullscreen || el.webkitRequestFullscreen);
}

/** True when running as an installed app (no browser chrome). */
export function isStandalone(): boolean {
  if (typeof matchMedia !== 'function') return false;
  return (
    matchMedia('(display-mode: fullscreen), (display-mode: standalone), (display-mode: minimal-ui)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function requestFs(): Promise<void> {
  const d = doc();
  if (!d || isFullscreen()) return Promise.resolve();
  const el = d.documentElement as FsElement;
  try {
    if (el.requestFullscreen) return el.requestFullscreen({ navigationUI: 'hide' });
    if (el.webkitRequestFullscreen) return Promise.resolve(el.webkitRequestFullscreen());
    if (el.webkitRequestFullScreen) return Promise.resolve(el.webkitRequestFullScreen());
  } catch (err) {
    return Promise.reject(err);
  }
  return Promise.reject(new Error('Fullscreen API unavailable'));
}

function exitFs(): Promise<void> {
  const d = doc();
  if (!d || !isFullscreen()) return Promise.resolve();
  try {
    if (d.exitFullscreen) return d.exitFullscreen();
    if (d.webkitExitFullscreen) return Promise.resolve(d.webkitExitFullscreen());
    if (d.webkitCancelFullScreen) return Promise.resolve(d.webkitCancelFullScreen());
  } catch (err) {
    return Promise.reject(err);
  }
  return Promise.resolve();
}

/**
 * True while our screen.orientation.lock('landscape') is believed to hold. Browsers drop the lock when
 * the document leaves fullscreen (Android back gesture / swipe, Esc, the browser's own UI), so the guard
 * resets it on every fullscreen exit and never trusts it while the screen itself reports portrait.
 */
let lockedLandscape = false;

/** The landscape lock is in effect: we hold it and the screen is not (or no longer) in a portrait orientation. */
function lockHolds(): boolean {
  if (!lockedLandscape) return false;
  const type = orientation()?.type;
  return !type || type.startsWith('landscape');
}

async function lockLandscape(): Promise<void> {
  const o = orientation();
  if (!o || typeof o.lock !== 'function') return;
  try {
    await o.lock('landscape');
    lockedLandscape = true;
  } catch {
    lockedLandscape = false; // not supported / not fullscreen / desktop → the CSS guard takes over
  }
  landscape.refresh();
}

function unlockOrientation(): void {
  const o = orientation();
  lockedLandscape = false;
  try {
    o?.unlock?.();
  } catch {
    /* ignore */
  }
}

/**
 * Fullscreen + landscape lock. Call synchronously inside the user-gesture handler: the fullscreen
 * request is issued before the first await so the transient user activation is still valid.
 * Never rejects.
 */
export async function enterGameMode(opts: { force?: boolean } = {}): Promise<void> {
  if (!opts.force && !settings.get().autoFullscreen) return;
  let fs: Promise<void>;
  try {
    fs = requestFs();
  } catch {
    fs = Promise.resolve();
  }
  try {
    await fs;
  } catch {
    /* denied or unsupported (iPhone) — keep going, the landscape guard still helps */
  }
  await lockLandscape();
}

/** Leave fullscreen and release the orientation lock. Never rejects. */
export async function exitGameMode(): Promise<void> {
  unlockOrientation();
  try {
    await exitFs();
  } catch {
    /* ignore */
  }
  landscape.refresh();
}

/** Manual fullscreen toggle for HUD/menu buttons (ignores settings.autoFullscreen). */
export function toggleFullscreen(): Promise<void> {
  return isFullscreen() ? exitGameMode() : enterGameMode({ force: true });
}

/** Subscribe to fullscreen enter/exit. */
export function onFullscreenChange(cb: (fullscreen: boolean) => void): () => void {
  const d = doc();
  if (!d) return () => {};
  const fn = () => cb(isFullscreen());
  d.addEventListener('fullscreenchange', fn);
  d.addEventListener('webkitfullscreenchange', fn);
  return () => {
    d.removeEventListener('fullscreenchange', fn);
    d.removeEventListener('webkitfullscreenchange', fn);
  };
}

// ───────────────────────────────────────────────────────────── landscape guard

class CssLandscapeGuard implements LandscapeGuard {
  private root: HTMLElement | null = null;
  private isRotated = false;
  private readonly listeners = new Set<() => void>();
  private raf = 0;
  private readonly onResize = () => this.schedule();
  private readonly onFullscreen = () => {
    // leaving fullscreen (also via the system: Android back, Esc) releases the browser's orientation lock
    if (!isFullscreen()) lockedLandscape = false;
    this.schedule();
  };
  private coarse: MediaQueryList | null = null;

  get rotated(): boolean {
    return this.isRotated;
  }

  enable(root: HTMLElement): void {
    if (this.root === root) return void this.refresh();
    if (this.root) this.disable();
    this.root = root;
    root.classList.add('sw-landscape-root');
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.onResize);
      window.addEventListener('orientationchange', this.onResize);
      window.visualViewport?.addEventListener('resize', this.onResize);
      orientation()?.addEventListener?.('change', this.onResize);
      document.addEventListener('fullscreenchange', this.onFullscreen);
      document.addEventListener('webkitfullscreenchange', this.onFullscreen);
      this.coarse = matchMedia('(pointer: coarse)');
      this.coarse.addEventListener?.('change', this.onResize);
    }
    this.refresh();
  }

  disable(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onResize);
      window.removeEventListener('orientationchange', this.onResize);
      window.visualViewport?.removeEventListener('resize', this.onResize);
      orientation()?.removeEventListener?.('change', this.onResize);
      document.removeEventListener('fullscreenchange', this.onFullscreen);
      document.removeEventListener('webkitfullscreenchange', this.onFullscreen);
      this.coarse?.removeEventListener?.('change', this.onResize);
      this.coarse = null;
    }
    cancelAnimationFrame(this.raf);
    this.root?.classList.remove('sw-landscape-root', 'sw-force-landscape');
    this.root = null;
    this.setRotated(false);
  }

  /** Re-evaluate now (called after orientation lock attempts). */
  refresh(): void {
    if (!this.root || typeof window === 'undefined') return;
    const portrait = window.innerHeight > window.innerWidth;
    const touch = (this.coarse ?? matchMedia('(pointer: coarse)')).matches;
    const wantRotate = portrait && touch && !lockHolds();
    this.setRotated(wantRotate);
    this.emit();
  }

  toLocal(clientX: number, clientY: number): { x: number; y: number } {
    const root = this.root;
    if (!root) return { x: clientX, y: clientY };
    const r = root.getBoundingClientRect();
    // Rotated by +90° about the viewport's top-left (see CSS): local x runs down the screen,
    // local y runs from the right edge toward the left.
    return this.isRotated ? { x: clientY - r.top, y: r.right - clientX } : { x: clientX - r.left, y: clientY - r.top };
  }

  size(): { width: number; height: number } {
    const root = this.root;
    if (root && root.clientWidth > 0) return { width: root.clientWidth, height: root.clientHeight };
    if (typeof window === 'undefined') return { width: 1280, height: 720 };
    const w = window.innerWidth;
    const h = window.innerHeight;
    return this.isRotated ? { width: h, height: w } : { width: w, height: h };
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private schedule(): void {
    cancelAnimationFrame(this.raf);
    // Give the browser one frame to settle (iOS reports intermediate sizes while rotating).
    this.raf = requestAnimationFrame(() => this.refresh());
  }

  private setRotated(on: boolean): void {
    this.isRotated = on;
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('force-landscape', on);
    this.root?.classList.toggle('sw-force-landscape', on);
  }

  private emit(): void {
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch (err) {
        console.error(err);
      }
    }
  }
}

export const landscape: LandscapeGuard & { refresh(): void } = new CssLandscapeGuard();
