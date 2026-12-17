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

/** Thumb diameter of the styled range sliders (settings.css .sws-range::-webkit-slider-thumb). */
const RANGE_THUMB = 20;

/**
 * Companion of rotatedRangeDrag(), attached to each slider itself (so only the slider's own box becomes a
 * blocking touch region): while the root is rotated, the browser's own touch handling of the slider is
 * cancelled, because Chromium would otherwise read a drag across the rotated slider as one along it and
 * keep re-setting the value under the finger. rotatedRangeDrag() handles both directions instead.
 */
export function rotatedRangeTouchGuard(input: HTMLInputElement): void {
  input.addEventListener(
    'touchmove',
    (e) => {
      if (isRotated() && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );
}

/** Nearest ancestor of `e` that scrolls vertically (in its own, possibly rotated, axes). */
function scrollerOf(e: Element): HTMLElement | null {
  for (let n = e.parentElement; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return null;
}

/**
 * Touch / pen drags on the <input type="range"> sliders inside `container` while the game root is
 * CSS-rotated. Chromium classifies a touch slide by its SCREEN direction and ignores one that runs across
 * a horizontal slider, so in the rotated root (where the slider runs down the screen) a finger could only
 * tap the track, never drag the thumb; and the slider's internal pan-y, intersected with the swapped
 * pan-x of the rotated sheets, leaves no browser panning at all, so a drag that starts on a slider could
 * not scroll the sheet either. While rotated, the first few pixels of such a drag pick its axis in the
 * root's own coordinates: along the slider it sets the value from the slider-local position (the mapping
 * the native tap uses as well) and fires the usual input / change events; across it, it scrolls the
 * nearest scrolling ancestor and leaves the value where it was. Unrotated, and for the mouse, the
 * browser's own handling is untouched (and when a browser does take the gesture, pointercancel ends it).
 * Returns a disposer.
 */
export function rotatedRangeDrag(container: HTMLElement): () => void {
  type Drag = { input: HTMLInputElement; id: number; from: string; x: number; y: number; mode: '' | 'slide' | 'scroll'; scroller: HTMLElement | null; top: number };
  let drag: Drag | null = null;
  const setValue = (input: HTMLInputElement, s: string): void => {
    if (s === input.value) return;
    input.value = s;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const slide = (d: Drag, e: PointerEvent): void => {
    const { input } = d;
    const len = localRect(input, input).w;
    const pos = localPoint(e.clientX, e.clientY, input).x;
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const step = input.step === 'any' ? 0 : Number(input.step || 1);
    const f = Math.max(0, Math.min(1, (pos - RANGE_THUMB / 2) / Math.max(1, len - RANGE_THUMB)));
    let v = min + f * (max - min);
    if (step > 0) v = min + Math.round((v - min) / step) * step;
    setValue(input, String(Math.max(min, Math.min(max, v))));
  };
  const down = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' || !isRotated()) return;
    const input = (e.target as Element | null)?.closest?.('input[type="range"]');
    if (!(input instanceof HTMLInputElement) || input.disabled) return;
    drag = { input, id: e.pointerId, from: input.value, x: e.clientX, y: e.clientY, mode: '', scroller: null, top: 0 };
  };
  const move = (e: PointerEvent): void => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    // root-local deltas (rotated +90°: local x runs down the screen, local y from right to left)
    const along = e.clientY - d.y;
    const across = d.x - e.clientX;
    if (!d.mode) {
      if (Math.max(Math.abs(along), Math.abs(across)) < 6) return;
      d.mode = Math.abs(along) >= Math.abs(across) ? 'slide' : 'scroll';
      if (d.mode === 'scroll') {
        d.scroller = scrollerOf(d.input);
        d.top = d.scroller?.scrollTop ?? 0;
        setValue(d.input, d.from); // undo the jump the browser made on touch start
      }
    }
    if (d.mode === 'slide') slide(d, e);
    else if (d.scroller) d.scroller.scrollTop = d.top - across;
  };
  const end = (e: PointerEvent): void => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    drag = null;
    if (e.type === 'pointerup' && d.input.value !== d.from) d.input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  container.addEventListener('pointerdown', down);
  container.addEventListener('pointermove', move);
  container.addEventListener('pointerup', end);
  container.addEventListener('pointercancel', end);
  return () => {
    container.removeEventListener('pointerdown', down);
    container.removeEventListener('pointermove', move);
    container.removeEventListener('pointerup', end);
    container.removeEventListener('pointercancel', end);
    drag = null;
  };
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
    // A trap whose container left the document (its owner was torn down without releasing it) must never
    // keep swallowing Tab for the rest of the page: let it go and leave the key alone.
    if (!this.container.isConnected) {
      this.release(false);
      return;
    }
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
