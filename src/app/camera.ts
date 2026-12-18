/**
 * Side-view camera rig: pans along the lane, zooms, keeps the battle band (aircraft → submarines)
 * framed inside the area not covered by HUD chrome (off-axis lens shift), adds subtle handheld motion
 * and impact shake.
 *
 * Framing ("zoom 1"): the camera distance is chosen so that the band the units actually use — subs at
 * ≈ -16 up to bombers at ≈ +34 — fills the clear (un-occluded) height, but never at fewer than
 * MIN_PX_PER_UNIT screen pixels per world unit: on short phone screens that would shrink the ships to
 * specks, so there the view shows a slightly shorter band and the vertical framing follows the content
 * (see {@link CameraRig.frameContent}). Zooming in also keeps the action in view vertically; zooming out
 * goes all the way to the whole strait.
 */
import { MathUtils, Plane, PerspectiveCamera, Raycaster, Vector2, Vector3 } from '../gpu';
import { WORLD } from '../game/world';

export interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** What {@link CameraRig.frameContent} needs to know about a unit. */
export interface FramedUnit {
  readonly alive: boolean;
  readonly x: number;
  readonly y: number;
  readonly domain: 'surface' | 'sub' | 'air';
  /** Seconds since death (wrecks are framed only for a while: they sink and then lie on the seabed). */
  readonly dying?: number;
}

/** Vertical band framed at zoom 1 (world y at z = 0): deep subs … bombers, with a little air. */
const FIT_MIN_Y = -17;
const FIT_MAX_Y = 34;
/** Hard limits of the vertical pan (seabed … top of the air band). */
const LIMIT_MIN_Y = WORLD.seabedY - 3;
/** The automatic framing may drop this much below the zoom-1 band to follow a wreck down to the seabed. */
const WRECK_DIP = 13;
/** Framing weight of a sinking wreck (live units weigh 1–1.5: a wreck is followed only when little else is in view). */
const WRECK_WEIGHT = 0.4;
const LIMIT_MAX_Y = WORLD.frameMaxY + 4;
/** At zoom 1 a world unit is never drawn smaller than this (CSS px) — readability on phones. */
const MIN_PX_PER_UNIT = 7;
/** …but the default view always keeps at least this much of the band (world units). */
const MIN_BAND = 36;
/** Widest lane span (world units) shown at zoom 1 on ultra-wide screens. */
const MAX_SPAN = 200;
/** Lane span the camera can zoom out to (the whole strait, fortress to fortress). */
const OVERVIEW_SPAN = 2 * WORLD.fortressFrontX + 90;
/** Seconds a manual vertical drag overrides the automatic vertical framing. */
const MANUAL_HOLD = 6;

const _ray = new Raycaster();
const _ndc = new Vector2();
const _plane = new Plane(new Vector3(0, 0, 1), 0);
const _hit = new Vector3();
const _target = new Vector3();
const _lo: number[] = [];
const _hi: number[] = [];
const _wt: number[] = [];

export class CameraRig {
  readonly camera: PerspectiveCamera;
  /** Current / desired lane x of the camera target. */
  x = -240;
  private tx = -240;
  private vx = 0;
  /** Zoom factor: 1 = default framing; < 1 closer; > 1 wider (up to the whole strait). */
  zoom = 1;
  private tzoom = 1;
  /** World y of the view centre (z = 0) and its target. */
  private cy = (FIT_MIN_Y + FIT_MAX_Y) / 2;
  private tcy = (FIT_MIN_Y + FIT_MAX_Y) / 2;
  /** Centre requested by the automatic content framing (null = band centre). */
  private autoCy: number | null = null;
  /** The automatic framing follows a wreck below the zoom-1 band (see WRECK_DIP). */
  private autoDeep = false;
  private manualHold = 0;
  /** Elevation angle of the camera above the target (radians). */
  elevation = MathUtils.degToRad(3.2);
  minZoom = 0.4;
  maxZoom = 1.6;
  shakeEnabled = true;
  /** Visible lane width at z = 0 (world units), updated every frame. */
  viewWidth = 120;
  /** Visible band height at z = 0 (clear region only). */
  viewHeight = 50;
  /** Automatic cinematic drift (menu attract mode). */
  autopilot: { x: number; zoom: number } | null = null;

  private w = 1;
  private h = 1;
  private insets: Insets = { top: 0, bottom: 0, left: 0, right: 0 };
  private fitDist = 150;
  private shake = 0;
  private shakeSeed = 0;
  private time = 0;
  private minX: number = WORLD.cameraMinX;
  private maxX: number = WORLD.cameraMaxX;

  constructor(camera: PerspectiveCamera) {
    this.camera = camera;
    camera.fov = 30;
    camera.near = 0.5;
    camera.far = 24000;
    camera.updateProjectionMatrix();
  }

  setViewport(width: number, height: number, insets: Insets): void {
    this.w = Math.max(1, width);
    this.h = Math.max(1, height);
    this.insets = { ...insets };
    const clearH = Math.max(80, this.h - insets.top - insets.bottom);
    const tanHalf = Math.tan(MathUtils.degToRad(this.camera.fov) / 2);
    // band (world units) visible in the clear region at zoom 1
    let band = (FIT_MAX_Y - FIT_MIN_Y) / 0.96;
    band = Math.min(band, Math.max(MIN_BAND, clearH / MIN_PX_PER_UNIT));
    // ultra-wide screens: limit the lane span so ships do not become tiny
    const span = (band * this.w) / clearH;
    if (span > MAX_SPAN) band *= MAX_SPAN / span;
    // distance at which `band` world units fill clearH pixels
    this.fitDist = (band * this.h) / (clearH * 2 * tanHalf);
    // zoom out far enough to see the whole strait
    const width1 = (band * this.w) / clearH;
    this.maxZoom = Math.max(1.6, OVERVIEW_SPAN / width1);
    if (this.tzoom > this.maxZoom) this.tzoom = this.maxZoom;
  }

  /** Pan by a world-space delta. */
  panBy(dx: number): void {
    this.tx = this.clampX(this.tx + dx);
  }

  panTo(x: number, immediate = false): void {
    this.tx = this.clampX(x);
    if (immediate) {
      this.x = this.tx;
      this.vx = 0;
    }
  }

  /** Fling velocity (world units / s) after a drag. */
  fling(vx: number): void {
    this.vx = MathUtils.clamp(vx, -900, 900);
  }

  zoomBy(factor: number): void {
    this.tzoom = MathUtils.clamp(this.tzoom * factor, this.minZoom, this.maxZoom);
  }

  setZoom(z: number, immediate = false): void {
    this.tzoom = MathUtils.clamp(z, this.minZoom, this.maxZoom);
    if (immediate) this.zoom = this.tzoom;
  }

  get targetZoom(): number {
    return this.tzoom;
  }

  /** Manual vertical pan (drag); suspends the automatic vertical framing for a few seconds. */
  panY(dy: number): void {
    if (Math.abs(dy) < 1e-4) return;
    this.tcy += dy;
    this.manualHold = MANUAL_HOLD;
  }

  /** Absolute vertical offset from the default band centre (clamped on the next update). */
  setYOffset(y: number, immediate = false): void {
    this.tcy = (FIT_MIN_Y + FIT_MAX_Y) / 2 + y;
    this.manualHold = 1e9;
    if (immediate) this.cy = this.tcy;
  }

  /** Resume automatic vertical framing (e.g. after a capture or a stage restart). */
  resetVertical(immediate = false): void {
    this.manualHold = 0;
    this.autoCy = null;
    this.tcy = (FIT_MIN_Y + FIT_MAX_Y) / 2;
    if (immediate) this.cy = this.tcy;
  }

  /** Jump straight to the current pan / zoom / vertical framing targets (stills, hard cuts). */
  snapVertical(): void {
    this.update(0);
    this.cy = this.tcy;
    this.update(0);
  }

  addShake(amount: number): void {
    if (!this.shakeEnabled) return;
    this.shake = Math.min(1.5, this.shake + amount);
  }

  get targetX(): number {
    return this.tx;
  }

  private clampX(x: number): number {
    return MathUtils.clamp(x, this.minX, this.maxX);
  }

  /** Visible band height (clear region) at a zoom factor. */
  private heightAt(zoom: number): number {
    const tanHalf = Math.tan(MathUtils.degToRad(this.camera.fov) / 2);
    const clearH = Math.max(80, this.h - this.insets.top - this.insets.bottom);
    return 2 * this.fitDist * zoom * tanHalf * (clearH / this.h);
  }

  /**
   * Automatic vertical framing: pick the view centre that shows the most units in the current lane
   * window (surface ships weigh most and the waterline always stays in view). Cheap — call a few
   * times per second, the camera eases toward the result.
   */
  frameContent(units: Iterable<FramedUnit>): void {
    this.autoDeep = false;
    const vh = this.heightAt(this.tzoom);
    const half = (this.viewWidth / Math.max(1e-3, this.zoom)) * this.tzoom * 0.5;
    const x0 = this.tx - half;
    const x1 = this.tx + half;
    _lo.length = _hi.length = _wt.length = 0;
    // the sea surface itself (hull tops / masts and the waterline)
    _lo.push(-3.5);
    _hi.push(7);
    _wt.push(2);
    let deep = false;
    for (const u of units) {
      if (u.x < x0 || u.x > x1) continue;
      if (!u.alive) {
        // a wreck going down (or lying on the bottom): worth following when nothing else needs the frame
        if (u.y < -6 && (u.dying ?? 0) > 1) {
          _lo.push(u.y - 3);
          _hi.push(u.y + 4);
          _wt.push(WRECK_WEIGHT);
          deep = true;
        }
        continue;
      }
      if (u.domain === 'surface') {
        _lo.push(-3.5);
        _hi.push(8);
        _wt.push(1.5);
      } else if (u.domain === 'sub') {
        _lo.push(u.y - 2.6);
        _hi.push(u.y + 2.2);
        _wt.push(1);
      } else {
        _lo.push(u.y - 2.5);
        _hi.push(u.y + 3);
        _wt.push(1);
      }
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < _lo.length; i++) {
      lo = Math.min(lo, _lo[i]);
      hi = Math.max(hi, _hi[i]);
    }
    const room = vh * 0.92;
    if (hi - lo <= room) {
      // everything fits: centre it (biased a little toward the band centre to avoid needless motion)
      const c = (lo + hi) / 2;
      const mid = (FIT_MIN_Y + FIT_MAX_Y) / 2;
      const free = (room - (hi - lo)) / 2;
      this.autoCy = MathUtils.clamp(mid, c - free, c + free);
      this.autoDeep = deep && lo < FIT_MIN_Y;
      return;
    }
    // not everything fits: slide a window of `room` and keep the heaviest set (ties → nearest the surface)
    let best = -1;
    let bestC = (FIT_MIN_Y + FIT_MAX_Y) / 2;
    for (let a = 0; a < _lo.length * 2; a++) {
      const i = a >> 1;
      const bottom = a & 1 ? _hi[i] - room : _lo[i];
      const top = bottom + room;
      let wsum = 0;
      for (let j = 0; j < _lo.length; j++) if (_lo[j] >= bottom - 1e-6 && _hi[j] <= top + 1e-6) wsum += _wt[j];
      const c = bottom + room / 2;
      const score = wsum - Math.abs(c - 6) * 0.01;
      if (score > best) {
        best = score;
        bestC = c;
      }
    }
    this.autoCy = bestC;
    this.autoDeep = deep && bestC - room / 2 < FIT_MIN_Y;
  }

  update(dt: number): void {
    this.time += dt;
    if (this.autopilot) {
      this.tx = this.clampX(MathUtils.damp(this.tx, this.autopilot.x, 0.35, dt));
      this.tzoom = MathUtils.damp(this.tzoom, MathUtils.clamp(this.autopilot.zoom, this.minZoom, this.maxZoom), 0.4, dt);
    }
    // inertia
    if (Math.abs(this.vx) > 0.5) {
      this.tx = this.clampX(this.tx + this.vx * dt);
      this.vx *= Math.exp(-4.5 * dt);
    } else this.vx = 0;

    this.x = MathUtils.damp(this.x, this.tx, 9, dt);
    this.zoom = MathUtils.damp(this.zoom, this.tzoom, 8, dt);

    const dist = this.fitDist * this.zoom;
    const cam = this.camera;
    const tanHalf = Math.tan(MathUtils.degToRad(cam.fov) / 2);
    const clearH = Math.max(80, this.h - this.insets.top - this.insets.bottom);
    this.viewHeight = 2 * dist * tanHalf * (clearH / this.h);
    this.viewWidth = 2 * dist * tanHalf * (this.w / this.h);

    // vertical framing: automatic (content) unless the player dragged vertically a moment ago
    this.manualHold = Math.max(0, this.manualHold - dt);
    const vh = this.viewHeight;
    const fitMid = (FIT_MIN_Y + FIT_MAX_Y) / 2;
    if (this.manualHold <= 0 && this.autoCy !== null) {
      // the automatic framing may leave the zoom-1 band only by a little
      const slack = Math.max(0, (FIT_MAX_Y - FIT_MIN_Y - vh) / 2) + 3;
      this.tcy = MathUtils.clamp(this.autoCy, fitMid - slack - (this.autoDeep ? WRECK_DIP : 0), fitMid + slack);
    }
    const limSlack = (LIMIT_MAX_Y - LIMIT_MIN_Y - vh) / 2;
    const limMid = (LIMIT_MIN_Y + LIMIT_MAX_Y) / 2;
    // zoomed far out (overview of the strait) the view is taller than the whole water column: keep the
    // waterline low in the frame so it shows sky and coast rather than the void under the seabed
    this.tcy = limSlack > 0 ? MathUtils.clamp(this.tcy, limMid - limSlack, limMid + limSlack) : Math.max(fitMid, WORLD.seabedY + 0.38 * vh);
    this.cy = MathUtils.damp(this.cy, this.tcy, this.manualHold > 0 ? 8 : 1.8, dt);

    // handheld micro-motion + shake
    this.shake = Math.max(0, this.shake - dt * 1.8);
    const s = this.shake * this.shake;
    const t = this.time;
    const hx = Math.sin(t * 0.37) * 0.12 + Math.sin(t * 0.91 + 1.3) * 0.05;
    const hy = Math.sin(t * 0.29 + 0.7) * 0.08 + Math.sin(t * 0.83) * 0.04;
    this.shakeSeed += dt * 60;
    const sx = s * (Math.sin(this.shakeSeed * 1.7) * 0.9 + Math.sin(this.shakeSeed * 3.1) * 0.5);
    const sy = s * (Math.sin(this.shakeSeed * 2.3 + 1) * 0.8 + Math.sin(this.shakeSeed * 4.7) * 0.4);

    _target.set(this.x, this.cy, 0);
    cam.position.set(
      this.x + hx + sx,
      _target.y + Math.sin(this.elevation) * dist + hy + sy,
      Math.cos(this.elevation) * dist,
    );
    cam.lookAt(_target.x + hx * 0.5, _target.y + hy * 0.5, 0);

    // Off-axis lens shift: put the target on the centre of the clear (un-occluded) region.
    cam.updateProjectionMatrix();
    const clearCenterPx = this.insets.top + clearH / 2;
    const ndcY = 1 - (2 * clearCenterPx) / this.h;
    const clearCenterXPx = this.insets.left + (this.w - this.insets.left - this.insets.right) / 2;
    const ndcX = (2 * clearCenterXPx) / this.w - 1;
    cam.projectionMatrix.elements[9] = -ndcY;
    cam.projectionMatrix.elements[8] = -ndcX;
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    cam.updateMatrixWorld();
  }

  /** Lane coordinates under a canvas-local pixel (intersection with plane z = 0). */
  screenToLane(px: number, py: number): { x: number; y: number } | null {
    _ndc.set((px / this.w) * 2 - 1, -(py / this.h) * 2 + 1);
    _ray.setFromCamera(_ndc, this.camera);
    const p = _ray.ray.intersectPlane(_plane, _hit);
    if (!p) return null;
    return { x: p.x, y: p.y };
  }

  /** World units per screen pixel at the lane (for drag panning). */
  unitsPerPixel(): number {
    return this.viewWidth / this.w;
  }
}
