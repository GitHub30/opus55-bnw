/**
 * Keyboard, mouse, touch and pen input for the battle view.
 *  - drag / swipe pans along the lane (with inertia), wheel / pinch zooms, shift+wheel or trackpad pans
 *  - hotkeys from HOTKEYS (src/game/ids.ts)
 *  - targeting mode for specials: pointer hover moves the reticle, click / tap confirms, Esc / right-click cancels
 */
import { HOTKEYS, SPECIAL_IDS, UPGRADE_IDS, type SpecialId, type UnitTypeId, type UpgradeId } from '../game/ids';
import { WORLD } from '../game/world';
import type { CameraRig } from './camera';

export interface InputActions {
  /** False while a menu/dialog owns the input. */
  enabled(): boolean;
  build(unit: UnitTypeId): void;
  upgrade(id: UpgradeId): void;
  special(id: SpecialId): void;
  togglePause(): void;
  cycleSpeed(): void;
  /** Escape outside targeting. */
  menu(): void;
  isTargeting(): boolean;
  targetMove(x: number | null): void;
  targetConfirm(x: number): void;
  targetCancel(): void;
  /** Any user gesture (unlocks audio). */
  gesture(): void;
  /** The player panned the camera themselves (ends the automatic follow of the battle; zooming does not). */
  camera?(): void;
}

interface PointerInfo {
  id: number;
  x: number;
  y: number;
  sx: number;
  sy: number;
  t: number;
  type: string;
  button: number;
}

const unitByCode = new Map<string, UnitTypeId>();
for (const [u, code] of Object.entries(HOTKEYS.units)) if (code) unitByCode.set(code, u as UnitTypeId);
const upgradeByCode = new Map<string, UpgradeId>();
for (const id of UPGRADE_IDS) upgradeByCode.set(HOTKEYS.upgrades[id], id);
const specialByCode = new Map<string, SpecialId>();
for (const id of SPECIAL_IDS) specialByCode.set(HOTKEYS.specials[id], id);
const has = (list: readonly string[], code: string) => list.includes(code);

export class InputController {
  private pointers = new Map<number, PointerInfo>();
  private dragging = false;
  private pinchDist = 0;
  private pinchMid = 0;
  private velSamples: { t: number; x: number }[] = [];
  private held = new Set<string>();
  private lastHover: { x: number; y: number } | null = null;
  private disposers: (() => void)[] = [];

  constructor(
    private readonly surface: HTMLElement,
    private readonly rig: CameraRig,
    private readonly toLocal: (cx: number, cy: number) => { x: number; y: number },
    private readonly actions: InputActions,
  ) {}

  attach(): void {
    const s = this.surface;
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement | Window | Document,
      type: K | string,
      fn: (e: never) => void,
      opts?: AddEventListenerOptions,
    ) => {
      el.addEventListener(type, fn as EventListener, opts);
      this.disposers.push(() => el.removeEventListener(type, fn as EventListener, opts));
    };
    on(s, 'pointerdown', (e: PointerEvent) => this.down(e));
    on(s, 'pointermove', (e: PointerEvent) => this.move(e));
    on(s, 'pointerup', (e: PointerEvent) => this.up(e));
    on(s, 'pointercancel', (e: PointerEvent) => this.cancel(e));
    on(s, 'pointerleave', () => {
      this.lastHover = null;
      if (this.actions.isTargeting()) this.actions.targetMove(null);
    });
    on(s, 'wheel', (e: WheelEvent) => this.wheel(e), { passive: false });
    on(s, 'contextmenu', (e: MouseEvent) => {
      e.preventDefault();
      if (this.actions.isTargeting()) this.actions.targetCancel();
    });
    // iOS Safari page pinch-zoom
    on(s, 'gesturestart', (e: Event) => e.preventDefault());
    on(window, 'keydown', (e: KeyboardEvent) => this.keydown(e));
    on(window, 'keyup', (e: KeyboardEvent) => this.held.delete(e.code));
    on(window, 'blur', () => this.held.clear());
  }

  detach(): void {
    for (const d of this.disposers.splice(0)) d();
    this.pointers.clear();
    this.held.clear();
  }

  /** Continuous keyboard panning. */
  update(dt: number): void {
    if (!this.actions.enabled()) return;
    let dir = 0;
    for (const c of HOTKEYS.panLeft) if (this.held.has(c)) dir -= 1;
    for (const c of HOTKEYS.panRight) if (this.held.has(c)) dir += 1;
    if (dir) {
      this.actions.camera?.();
      const fast = this.held.has('ShiftLeft') || this.held.has('ShiftRight');
      this.rig.panBy(dir * dt * this.rig.viewWidth * (fast ? 1.6 : 0.75));
    }
    // The reticle is re-projected every frame: the camera may move under a still pointer (auto-follow,
    // fling, keyboard pan), and a confirm must land where the ring is drawn.
    if (this.actions.isTargeting()) this.refreshTarget();
  }

  /** Point the reticle at the lane under the hovering pointer (or the view centre without one). */
  private refreshTarget(): void {
    if (this.lastHover) {
      const lane = this.rig.screenToLane(this.lastHover.x, this.lastHover.y);
      this.actions.targetMove(lane ? lane.x : null);
    } else this.actions.targetMove(this.rig.x);
  }

  private local(e: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } {
    const p = this.toLocal(e.clientX, e.clientY);
    const r = this.surface.getBoundingClientRect();
    const o = this.toLocal(r.left, r.top);
    // toLocal maps into the (possibly rotated) game root; the surface fills it.
    return { x: p.x - Math.min(o.x, 0), y: p.y - Math.min(o.y, 0) };
  }

  private down(e: PointerEvent): void {
    this.actions.gesture();
    if (!this.actions.enabled()) return;
    const p = this.local(e);
    this.surface.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { id: e.pointerId, x: p.x, y: p.y, sx: p.x, sy: p.y, t: performance.now(), type: e.pointerType, button: e.button });
    this.velSamples.length = 0;
    this.rig.fling(0);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      this.pinchMid = (a.x + b.x) / 2;
    }
  }

  private move(e: PointerEvent): void {
    const p = this.local(e);
    const info = this.pointers.get(e.pointerId);
    if (!info) {
      // hover (mouse / pen)
      this.lastHover = p;
      if (this.actions.isTargeting()) {
        const lane = this.rig.screenToLane(p.x, p.y);
        this.actions.targetMove(lane ? lane.x : null);
      }
      return;
    }
    if (!this.actions.enabled()) return;
    const upp = this.rig.unitsPerPixel();
    if (this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      if (info.id === a.id || info.id === b.id) {
        info.x = p.x;
        info.y = p.y;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = (a.x + b.x) / 2;
        if (this.pinchDist > 0 && d > 0) this.rig.zoomBy(this.pinchDist / d);
        this.rig.panBy(-(mid - this.pinchMid) * upp);
        this.actions.camera?.();
        this.pinchDist = d;
        this.pinchMid = mid;
        this.dragging = true;
      }
      return;
    }
    const dx = p.x - info.x;
    const dy = p.y - info.y;
    info.x = p.x;
    info.y = p.y;
    const moved = Math.hypot(p.x - info.sx, p.y - info.sy);
    if (!this.dragging && moved > (info.type === 'mouse' ? 4 : 9)) {
      this.dragging = true;
      this.actions.camera?.();
    }
    if (this.dragging) {
      this.rig.panBy(-dx * upp);
      this.rig.panY(dy * upp);
      const now = performance.now();
      this.velSamples.push({ t: now, x: this.rig.targetX });
      while (this.velSamples.length > 6) this.velSamples.shift();
    }
    if (this.actions.isTargeting()) {
      const lane = this.rig.screenToLane(p.x, p.y);
      this.actions.targetMove(lane ? lane.x : null);
    }
  }

  private up(e: PointerEvent): void {
    const info = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (!info) return;
    const wasDragging = this.dragging;
    if (this.pointers.size === 0) this.dragging = false;
    if (!this.actions.enabled()) return;
    if (!wasDragging && info.button === 0) {
      if (this.actions.isTargeting()) {
        const lane = this.rig.screenToLane(info.x, info.y);
        if (lane) this.actions.targetConfirm(lane.x);
      }
      return;
    }
    if (wasDragging && this.velSamples.length >= 2 && this.pointers.size === 0) {
      const a = this.velSamples[0];
      const b = this.velSamples[this.velSamples.length - 1];
      const dt = (b.t - a.t) / 1000;
      if (dt > 0.005 && performance.now() - b.t < 80) this.rig.fling((b.x - a.x) / dt);
    }
  }

  private cancel(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) this.dragging = false;
  }

  private wheel(e: WheelEvent): void {
    if (!this.actions.enabled()) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dx = e.deltaX * scale;
    const dy = e.deltaY * scale;
    if (e.shiftKey || Math.abs(dx) > Math.abs(dy)) {
      this.actions.camera?.();
      this.rig.panBy((e.shiftKey ? dy : dx) * this.rig.unitsPerPixel());
    } else if (e.ctrlKey) {
      this.rig.zoomBy(Math.exp(dy * 0.01)); // trackpad pinch
    } else {
      this.rig.zoomBy(Math.exp(dy * 0.0012));
    }
  }

  private keydown(e: KeyboardEvent): void {
    this.actions.gesture();
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName))) return;
    const code = e.code;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!this.actions.enabled()) {
      // P also resumes: the pause dialog owns the input while paused (Space stays with its focused button;
      // togglePause() is a no-op outside a battle)
      if (code === 'KeyP' && has(HOTKEYS.pause, code) && !e.repeat) {
        e.preventDefault();
        this.actions.togglePause();
      }
      return;
    }
    this.held.add(code);
    const onButton = !!t && t.tagName === 'BUTTON';

    if (has(HOTKEYS.menu, code)) {
      e.preventDefault();
      if (this.actions.isTargeting()) this.actions.targetCancel();
      else this.actions.menu();
      return;
    }
    if (has(HOTKEYS.panLeft, code) || has(HOTKEYS.panRight, code)) {
      e.preventDefault();
      return;
    }
    if (e.repeat) return;
    if (has(HOTKEYS.pause, code)) {
      if (code === 'Space' && onButton) return; // let Space activate the focused button
      e.preventDefault();
      this.actions.togglePause();
      return;
    }
    if (has(HOTKEYS.speed, code)) return void this.actions.cycleSpeed();
    if (has(HOTKEYS.zoomIn, code)) return void this.rig.zoomBy(0.85);
    if (has(HOTKEYS.zoomOut, code)) return void this.rig.zoomBy(1 / 0.85);
    if (has(HOTKEYS.homeFortress, code)) {
      this.actions.camera?.();
      return void this.rig.panTo(-WORLD.fortressFrontX - 25);
    }
    if (has(HOTKEYS.enemyFortress, code)) {
      this.actions.camera?.();
      return void this.rig.panTo(WORLD.fortressFrontX + 25);
    }
    const u = unitByCode.get(code);
    if (u) return void this.actions.build(u);
    const up = upgradeByCode.get(code);
    if (up) return void this.actions.upgrade(up);
    const sp = specialByCode.get(code);
    if (sp) {
      // Same as the HUD buttons: the hotkey of the special being aimed fires it at the reticle (brought up to
      // date first), another special's hotkey switches the aim to that special.
      if (this.actions.isTargeting()) this.refreshTarget();
      this.actions.special(sp);
    }
  }
}
