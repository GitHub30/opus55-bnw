import { DEG2RAD, RAD2DEG } from '../math/MathUtils';
import { Matrix4 } from '../math/Matrix4';
import { Quaternion } from '../math/Quaternion';
import { Vector2 } from '../math/Vector2';
import { Vector3 } from '../math/Vector3';
import { Object3D } from './Object3D';

/** Sub-rectangle of a larger virtual viewport (tiled / jittered rendering). */
export interface CameraView {
  enabled: boolean;
  fullWidth: number;
  fullHeight: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

/**
 * Camera base. Projection matrices map to WebGPU clip space with REVERSED Z: depth z/w is 1 at the near plane
 * and 0 at the far plane (see Matrix4.makePerspective / makeOrthographic). x/y are identical to three.js.
 * `matrixWorldInverse` (view matrix) is refreshed by updateMatrixWorld / updateWorldMatrix and ignores
 * world scale, like three.
 */
export class Camera extends Object3D {
  declare readonly isCamera: true;
  matrixWorldInverse = new Matrix4();
  projectionMatrix = new Matrix4();
  projectionMatrixInverse = new Matrix4();
  /** Always true for this engine (reversed-Z depth). */
  readonly reversedDepth = true;

  constructor() {
    super();
    this.type = 'Camera';
  }
  override copy(source: Camera, recursive?: boolean): this {
    super.copy(source, recursive);
    this.matrixWorldInverse.copy(source.matrixWorldInverse);
    this.projectionMatrix.copy(source.projectionMatrix);
    this.projectionMatrixInverse.copy(source.projectionMatrixInverse);
    return this;
  }
  /** World-space view direction (-Z). */
  override getWorldDirection(target: Vector3): Vector3 {
    return super.getWorldDirection(target).negate();
  }
  override updateMatrixWorld(force?: boolean): void {
    super.updateMatrixWorld(force);
    this.updateViewMatrix();
  }
  override updateWorldMatrix(updateParents: boolean, updateChildren: boolean, force = false): void {
    super.updateWorldMatrix(updateParents, updateChildren, force);
    this.updateViewMatrix();
  }
  private updateViewMatrix(): void {
    this.matrixWorld.decompose(_position, _quaternion, _scale);
    if (_scale.x === 1 && _scale.y === 1 && _scale.z === 1) this.matrixWorldInverse.copy(this.matrixWorld).invert();
    else this.matrixWorldInverse.compose(_position, _quaternion, _scale.set(1, 1, 1)).invert();
  }
  /** Recompute projectionMatrix (+ inverse) after changing parameters. */
  updateProjectionMatrix(): void {}
  override clone(): this {
    return new (this.constructor as new () => this)().copy(this);
  }
}
(Camera.prototype as { isCamera: boolean }).isCamera = true;

export class PerspectiveCamera extends Camera {
  declare readonly isPerspectiveCamera: true;
  /** Vertical field of view in degrees. */
  declare fov: number;
  zoom = 1;
  declare near: number;
  declare far: number;
  focus = 10;
  declare aspect: number;
  view: CameraView | null = null;
  /** Film height in mm used by the focal-length helpers. */
  filmGauge = 35;
  /** Horizontal film offset in mm. */
  filmOffset = 0;

  constructor(fov = 50, aspect = 1, near = 0.1, far = 2000) {
    super();
    this.type = 'PerspectiveCamera';
    this.fov = fov;
    this.aspect = aspect;
    this.near = near;
    this.far = far;
    this.updateProjectionMatrix();
  }
  override copy(source: PerspectiveCamera, recursive?: boolean): this {
    super.copy(source, recursive);
    this.fov = source.fov;
    this.zoom = source.zoom;
    this.near = source.near;
    this.far = source.far;
    this.focus = source.focus;
    this.aspect = source.aspect;
    this.view = source.view === null ? null : { ...source.view };
    this.filmGauge = source.filmGauge;
    this.filmOffset = source.filmOffset;
    return this;
  }
  /** Sets fov from a focal length in mm (relative to filmGauge). */
  setFocalLength(focalLength: number): void {
    const vExtentSlope = (0.5 * this.getFilmHeight()) / focalLength;
    this.fov = RAD2DEG * 2 * Math.atan(vExtentSlope);
    this.updateProjectionMatrix();
  }
  getFocalLength(): number {
    const vExtentSlope = Math.tan(DEG2RAD * 0.5 * this.fov);
    return (0.5 * this.getFilmHeight()) / vExtentSlope;
  }
  /** Vertical fov in degrees including zoom. */
  getEffectiveFOV(): number {
    return RAD2DEG * 2 * Math.atan(Math.tan(DEG2RAD * 0.5 * this.fov) / this.zoom);
  }
  getFilmWidth(): number {
    return this.filmGauge * Math.min(this.aspect, 1);
  }
  getFilmHeight(): number {
    return this.filmGauge / Math.max(this.aspect, 1);
  }
  /** View-space rectangle (min/max x, y) of the frustum cross-section at `distance` in front of the camera. */
  getViewBounds(distance: number, minTarget: Vector2, maxTarget: Vector2): void {
    _v3.set(-1, -1, 0.5).applyMatrix4(this.projectionMatrixInverse);
    minTarget.set(_v3.x, _v3.y).multiplyScalar(-distance / _v3.z);
    _v3.set(1, 1, 0.5).applyMatrix4(this.projectionMatrixInverse);
    maxTarget.set(_v3.x, _v3.y).multiplyScalar(-distance / _v3.z);
  }
  getViewSize(distance: number, target: Vector2): Vector2 {
    this.getViewBounds(distance, _minTarget, _maxTarget);
    return target.subVectors(_maxTarget, _minTarget);
  }
  /** Render only the (x, y, width, height) part of a fullWidth x fullHeight virtual viewport. */
  setViewOffset(fullWidth: number, fullHeight: number, x: number, y: number, width: number, height: number): void {
    this.aspect = fullWidth / fullHeight;
    if (this.view === null) {
      this.view = { enabled: true, fullWidth: 1, fullHeight: 1, offsetX: 0, offsetY: 0, width: 1, height: 1 };
    }
    const v = this.view;
    v.enabled = true;
    v.fullWidth = fullWidth;
    v.fullHeight = fullHeight;
    v.offsetX = x;
    v.offsetY = y;
    v.width = width;
    v.height = height;
    this.updateProjectionMatrix();
  }
  clearViewOffset(): void {
    if (this.view !== null) this.view.enabled = false;
    this.updateProjectionMatrix();
  }
  override updateProjectionMatrix(): void {
    const near = this.near;
    let top = (near * Math.tan(DEG2RAD * 0.5 * this.fov)) / this.zoom;
    let height = 2 * top;
    let width = this.aspect * height;
    let left = -0.5 * width;
    const view = this.view;
    if (view !== null && view.enabled) {
      left += (view.offsetX * width) / view.fullWidth;
      top -= (view.offsetY * height) / view.fullHeight;
      width *= view.width / view.fullWidth;
      height *= view.height / view.fullHeight;
    }
    const skew = this.filmOffset;
    if (skew !== 0) left += (near * skew) / this.getFilmWidth();
    this.projectionMatrix.makePerspective(left, left + width, top, top - height, near, this.far);
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  }
}
(PerspectiveCamera.prototype as { isPerspectiveCamera: boolean }).isPerspectiveCamera = true;

export class OrthographicCamera extends Camera {
  declare readonly isOrthographicCamera: true;
  zoom = 1;
  view: CameraView | null = null;
  declare left: number;
  declare right: number;
  declare top: number;
  declare bottom: number;
  declare near: number;
  declare far: number;

  constructor(left = -1, right = 1, top = 1, bottom = -1, near = 0.1, far = 2000) {
    super();
    this.type = 'OrthographicCamera';
    this.left = left;
    this.right = right;
    this.top = top;
    this.bottom = bottom;
    this.near = near;
    this.far = far;
    this.updateProjectionMatrix();
  }
  override copy(source: OrthographicCamera, recursive?: boolean): this {
    super.copy(source, recursive);
    this.left = source.left;
    this.right = source.right;
    this.top = source.top;
    this.bottom = source.bottom;
    this.near = source.near;
    this.far = source.far;
    this.zoom = source.zoom;
    this.view = source.view === null ? null : { ...source.view };
    return this;
  }
  setViewOffset(fullWidth: number, fullHeight: number, x: number, y: number, width: number, height: number): void {
    if (this.view === null) {
      this.view = { enabled: true, fullWidth: 1, fullHeight: 1, offsetX: 0, offsetY: 0, width: 1, height: 1 };
    }
    const v = this.view;
    v.enabled = true;
    v.fullWidth = fullWidth;
    v.fullHeight = fullHeight;
    v.offsetX = x;
    v.offsetY = y;
    v.width = width;
    v.height = height;
    this.updateProjectionMatrix();
  }
  clearViewOffset(): void {
    if (this.view !== null) this.view.enabled = false;
    this.updateProjectionMatrix();
  }
  override updateProjectionMatrix(): void {
    const dx = (this.right - this.left) / (2 * this.zoom);
    const dy = (this.top - this.bottom) / (2 * this.zoom);
    const cx = (this.right + this.left) / 2;
    const cy = (this.top + this.bottom) / 2;
    let left = cx - dx;
    let right = cx + dx;
    let top = cy + dy;
    let bottom = cy - dy;
    const view = this.view;
    if (view !== null && view.enabled) {
      const scaleW = (this.right - this.left) / view.fullWidth / this.zoom;
      const scaleH = (this.top - this.bottom) / view.fullHeight / this.zoom;
      left += scaleW * view.offsetX;
      right = left + scaleW * view.width;
      top -= scaleH * view.offsetY;
      bottom = top - scaleH * view.height;
    }
    this.projectionMatrix.makeOrthographic(left, right, top, bottom, this.near, this.far);
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  }
}
(OrthographicCamera.prototype as { isOrthographicCamera: boolean }).isOrthographicCamera = true;

const _position = /*@__PURE__*/ new Vector3();
const _quaternion = /*@__PURE__*/ new Quaternion();
const _scale = /*@__PURE__*/ new Vector3();
const _v3 = /*@__PURE__*/ new Vector3();
const _minTarget = /*@__PURE__*/ new Vector2();
const _maxTarget = /*@__PURE__*/ new Vector2();
