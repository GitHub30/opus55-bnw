/**
 * Browser / OS "Back" while the game runs.
 *
 * The game is an overlay on the landing page's own history entry, so on its own a Back press (browser
 * button, mouse back button, Android back gesture, iOS edge swipe) would leave the site — or close the
 * installed app — and silently discard the battle. While armed, the guard keeps ONE extra same-URL
 * entry on top of the landing page's entry. Back pops it and the handler decides:
 *   'stay'  the game handled it (paused the battle, went back one menu level…): the entry is re-added;
 *   'leave' the game exits to the title — we already stand on the landing page's entry.
 * disarm() (leaving through the game's own UI) consumes the extra entry again with history.back(), so
 * after the game the landing page's history is exactly what it was before Play. URL changes made while
 * in game (in-game language switch → history.replaceState) are carried over to the landing entry.
 */
import { onLangChange } from '../i18n';

export type BackResult = 'stay' | 'leave';

const KEY = 'swGame';

export class BackGuard {
  private armed = false;
  private token = 0;
  /** URL of the game entry (kept in sync with in-game language switches). */
  private url = '';
  private handler: (() => BackResult) | null = null;
  private offLang: (() => void) | null = null;

  private readonly onPop = (e: PopStateEvent): void => {
    if (!this.armed) return;
    if (this.isOurs(e.state)) return; // Forward onto our own entry: nothing to do
    const res = this.handler?.() ?? 'leave';
    // the landing entry below may still carry an older URL (language switched in game)
    if (location.href !== this.url) history.replaceState(history.state, '', this.url);
    if (res === 'stay' && this.armed) history.pushState(this.state(), '', this.url);
    else this.release();
  };

  get active(): boolean {
    return this.armed;
  }

  /** Start routing Back into `handler` (idempotent; a later call only swaps the handler). */
  arm(handler: () => BackResult): void {
    this.handler = handler;
    if (this.armed || typeof history === 'undefined' || typeof window === 'undefined') return;
    this.armed = true;
    this.token = (this.token + 1) | 0 || 1;
    this.url = location.href;
    history.pushState(this.state(), '', this.url);
    window.addEventListener('popstate', this.onPop);
    this.offLang = onLangChange(() => {
      if (this.armed && this.isOurs(history.state)) this.url = location.href;
    });
  }

  /** Stop routing Back and remove our history entry (exit through the game's own UI). */
  disarm(): void {
    if (!this.armed) return;
    const ours = this.isOurs(history.state);
    const url = location.href;
    this.release();
    if (!ours) return;
    const fix = (): void => {
      window.removeEventListener('popstate', fix);
      if (location.href !== url) history.replaceState(history.state, '', url);
    };
    window.addEventListener('popstate', fix);
    history.back();
  }

  private release(): void {
    this.armed = false;
    this.handler = null;
    window.removeEventListener('popstate', this.onPop);
    this.offLang?.();
    this.offLang = null;
  }

  private state(): Record<string, unknown> {
    return { [KEY]: this.token };
  }

  private isOurs(state: unknown): boolean {
    return !!state && typeof state === 'object' && (state as Record<string, unknown>)[KEY] === this.token;
  }
}
