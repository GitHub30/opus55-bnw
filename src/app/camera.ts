/**
 * Side-view camera rig: pans along the lane, zooms, keeps the battle band (aircraft → submarines)
 * framed inside the area not covered by HUD chrome (off-axis lens shift), adds subtle handheld motion
 * and impact shake.
 */
import * as THREE from 'three';
import { WORLD } from '../game/world';

export interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const _ray = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const _hit = new THREE.Vector3();
const _target = new THREE.Vector3();

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  /** Current / desired lane x of the camera target. */
  x = -240;
  private tx = -240;
  private vx = 0;
  /** Zoom factor: 1 = fit the whole battle band; < 1 closer; > 1 wider. */
  zoom = 1;
  private tzoom = 1;
  /** Vertical offset (world units) of the target when zoomed in. */
  private yOff = 0;
  private tyOff = 0;
  /** Elevation angle of the camera above the target (radians). */
  elevation = THREE.MathUtils.degToRad(3.2);
  minZoom = 0.42;
  maxZoom = 1.3;
  shakeEnabled = true;
  /** Visible lane width at z = 0 (world units), updated every frame. */
  viewWidth = 120;
  /** Visible band height at z = 0. */
  viewHeight = 60;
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

  constructor(camera: THREE.PerspectiveCamera) {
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
    const frac = clearH / this.h;
    const band = WORLD.frameMaxY - WORLD.frameMinY;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2);
    // Fit the band into the clear region with a small margin; on very wide screens also limit how much
    // horizontal span we show so ships do not become tiny.
    let d = band / (2 * tanHalf * frac * 0.94);
    const aspect = this.w / this.h;
    const maxSpan = 260; // world units across at zoom 1
    const span = 2 * d * tanHalf * aspect;
    if (span > maxSpan) d *= maxSpan / span;
    this.fitDist = d;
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
    this.vx = THREE.MathUtils.clamp(vx, -900, 900);
  }

  zoomBy(factor: number): void {
    this.tzoom = THREE.MathUtils.clamp(this.tzoom * factor, this.minZoom, this.maxZoom);
  }

  setZoom(z: number, immediate = false): void {
    this.tzoom = THREE.MathUtils.clamp(z, this.minZoom, this.maxZoom);
    if (immediate) this.zoom = this.tzoom;
  }

  /** Vertical pan (only meaningful while zoomed in). */
  panY(dy: number): void {
    this.tyOff += dy;
  }

  /** Absolute vertical pan offset (clamped to the zoom slack on the next update). */
  setYOffset(y: number, immediate = false): void {
    this.tyOff = y;
    if (immediate) this.yOff = y;
  }

  addShake(amount: number): void {
    if (!this.shakeEnabled) return;
    this.shake = Math.min(1.5, this.shake + amount);
  }

  get targetX(): number {
    return this.tx;
  }

  private clampX(x: number): number {
    return THREE.MathUtils.clamp(x, this.minX, this.maxX);
  }

  update(dt: number): void {
    this.time += dt;
    if (this.autopilot) {
      this.tx = this.clampX(THREE.MathUtils.damp(this.tx, this.autopilot.x, 0.35, dt));
      this.tzoom = THREE.MathUtils.damp(this.tzoom, this.autopilot.zoom, 0.4, dt);
    }
    // inertia
    if (Math.abs(this.vx) > 0.5) {
      this.tx = this.clampX(this.tx + this.vx * dt);
      this.vx *= Math.exp(-4.5 * dt);
    } else this.vx = 0;

    this.x = THREE.MathUtils.damp(this.x, this.tx, 9, dt);
    this.zoom = THREE.MathUtils.damp(this.zoom, this.tzoom, 8, dt);

    const dist = this.fitDist * this.zoom;
    const cam = this.camera;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2);
    const clearH = Math.max(80, this.h - this.insets.top - this.insets.bottom);
    this.viewHeight = 2 * dist * tanHalf * (clearH / this.h);
    this.viewWidth = 2 * dist * tanHalf * (this.w / this.h);

    // vertical: band centre, plus clamped offset when zoomed in
    const bandMid = (WORLD.frameMinY + WORLD.frameMaxY) / 2;
    const bandHalf = (WORLD.frameMaxY - WORLD.frameMinY) / 2;
    const slack = Math.max(0, bandHalf - this.viewHeight / 2);
    this.tyOff = THREE.MathUtils.clamp(this.tyOff, -slack, slack);
    this.yOff = THREE.MathUtils.damp(this.yOff, this.tyOff, 8, dt);

    // handheld micro-motion + shake
    this.shake = Math.max(0, this.shake - dt * 1.8);
    const s = this.shake * this.shake;
    const t = this.time;
    const hx = Math.sin(t * 0.37) * 0.12 + Math.sin(t * 0.91 + 1.3) * 0.05;
    const hy = Math.sin(t * 0.29 + 0.7) * 0.08 + Math.sin(t * 0.83) * 0.04;
    this.shakeSeed += dt * 60;
    const sx = s * (Math.sin(this.shakeSeed * 1.7) * 0.9 + Math.sin(this.shakeSeed * 3.1) * 0.5);
    const sy = s * (Math.sin(this.shakeSeed * 2.3 + 1) * 0.8 + Math.sin(this.shakeSeed * 4.7) * 0.4);

    _target.set(this.x, bandMid + this.yOff, 0);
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
