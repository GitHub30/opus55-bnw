/**
 * Small DOM helpers shared by the HUD and the menus: element factory, cached text/attribute writers
 * (so per-frame updates only touch the DOM when a value really changed), number/time formatting,
 * a focus trap for modal dialogs and rotation-aware geometry (the game root may be CSS-rotated 90°
 * on portrait phones, see src/app/platform.ts).
 */

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  attrs?: Record<string, string>,
  html?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (html !== undefined) e.innerHTML = html;
  return e;
}

export function button(cls: string, label?: string, html?: string): HTMLButtonElement {
  const b = el('button', cls, { type: 'button' }, html);
  if (label) b.setAttribute('aria-label', label);
  return b;
}

/** Writes textContent only when it changes. */
export class TextSlot {
  private v: string | null = null;
  constructor(readonly el: HTMLElement) {}
  set(v: string): void {
    if (v !== this.v) {
      this.v = v;
      this.el.textContent = v;
    }
  }
  reset(): void {
    this.v = null;
  }
}

/** Cached attribute / style-property writers keyed per element. */
const attrCache = new WeakMap<Element, Map<string, string | null>>();
export function setAttr(e: Element, name: string, v: string | null): void {
  let m = attrCache.get(e);
  if (!m) attrCache.set(e, (m = new Map()));
  if (m.get(name) === v) return;
  m.set(name, v);
  if (v === null) e.removeAttribute(name);
  else e.setAttribute(name, v);
}
export function setProp(e: HTMLElement, name: string, v: string): void {
  const key = 'style:' + name;
  let m = attrCache.get(e);
  if (!m) attrCache.set(e, (m = new Map()));
  if (m.get(key) === v) return;
  m.set(key, v);
  e.style.setProperty(name, v);
}
export function forgetCache(e: Element): void {
  attrCache.delete(e);
}

// ───────────────────────────────────────────────────────────── formatting

const nfCache = new Map<string, Intl.NumberFormat>();
function nf(digits: number): Intl.NumberFormat {
  const lang = (typeof document !== 'undefined' && document.documentElement.lang) || 'en';
  const key = lang + ':' + digits;
  let f = nfCache.get(key);
  if (!f) {
    try {
      f = new Intl.NumberFormat(lang, { maximumFractionDigits: digits, minimumFractionDigits: digits });
    } catch {
      f = new Intl.NumberFormat('en', { maximumFractionDigits: digits, minimumFractionDigits: digits });
    }
    nfCache.set(key, f);
  }
  return f;
}

/** Integer with locale grouping. */
export function fmtInt(n: number): string {
  return nf(0).format(Math.round(n));
}
/** Fixed decimals with locale separators. */
export function fmtDec(n: number, digits = 1): string {
  return nf(digits).format(n);
}
/** Compact number for tight spaces (12.3k). */
export function fmtCompact(n: number): string {
  const a = Math.abs(n);
  if (a < 10000) return fmtInt(n);
  if (a < 1e6) return fmtDec(n / 1000, a < 100000 ? 1 : 0) + 'k';
  return fmtDec(n / 1e6, 1) + 'M';
}
/** m:ss (or h:mm:ss). */
export function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}

// ───────────────────────────────────────────────────────────── geometry (rotation aware)

/** True while the game root is CSS-rotated (portrait phone without orientation lock). */
export function isRotated(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('force-landscape');
}

export interface LocalRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Element rect in the (unrotated) coordinate space of `root`. */
export function localRect(e: Element, root: Element): LocalRect {
  const r = e.getBoundingClientRect();
  const R = root.getBoundingClientRect();
  if (!isRotated()) return { x: r.left - R.left, y: r.top - R.top, w: r.width, h: r.height };
  // rotated +90° about the top-left: local x runs down the screen, local y from the right edge leftward
  return { x: r.top - R.top, y: R.right - r.right, w: r.height, h: r.width };
}

/** Client point → `root`-local point. */
export function localPoint(clientX: number, clientY: number, root: Element): { x: number; y: number } {
  const R = root.getBoundingClientRect();
  return isRotated() ? { x: clientY - R.top, y: R.right - clientX } : { x: clientX - R.left, y: clientY - R.top };
}

// ───────────────────────────────────────────────────────────── focus management

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (e) => !e.hidden && !e.closest('[hidden],[inert]') && e.getClientRects().length > 0,
  );
}

/**
 * Keeps Tab / Shift+Tab inside a container while active and restores the previously focused element
 * on release. Nested traps stack (the newest one wins).
 */
export class FocusTrap {
  private static stack: FocusTrap[] = [];
  private container: HTMLElement | null = null;
  private restoreTo: HTMLElement | null = null;
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !this.container || FocusTrap.stack[FocusTrap.stack.length - 1] !== this) return;
    const list = focusables(this.container);
    if (!list.length) {
      e.preventDefault();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const inside = !!active && this.container.contains(active);
    if (e.shiftKey && (active === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  };

  get active(): boolean {
    return this.container !== null;
  }

  activate(container: HTMLElement, initial?: HTMLElement | null): void {
    if (this.container === container) {
      if (initial) initial.focus({ preventScroll: true });
      return;
    }
    if (this.container) this.release(false);
    this.container = container;
    const prev = document.activeElement as HTMLElement | null;
    this.restoreTo = prev && prev !== document.body ? prev : null;
    FocusTrap.stack.push(this);
    document.addEventListener('keydown', this.onKey, true);
    const target = initial ?? focusables(container)[0] ?? container;
    if (target === container && !container.hasAttribute('tabindex')) container.tabIndex = -1;
    // focus after the element is displayed
    requestAnimationFrame(() => {
      if (this.container === container) target.focus({ preventScroll: true });
    });
  }

  release(restore = true): void {
    if (!this.container) return;
    const container = this.container;
    this.container = null;
    document.removeEventListener('keydown', this.onKey, true);
    const i = FocusTrap.stack.indexOf(this);
    if (i >= 0) FocusTrap.stack.splice(i, 1);
    const back = this.restoreTo;
    this.restoreTo = null;
    if (restore && back && back.isConnected && !back.closest('[hidden]')) back.focus({ preventScroll: true });
    else if (container.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }
}

/** Visually hidden but announced. */
export const VH = 'sw-vh';

/** Unique id helper. */
let uid = 0;
export function nextId(prefix: string): string {
  return `${prefix}${++uid}`;
}

/** True on touch-first devices (no hover). */
export function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches;
}

export function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}
