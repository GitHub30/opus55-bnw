import { EventDispatcher, type BaseEvent } from '../core/EventDispatcher';
import { generateUUID } from '../math/MathUtils';
import { Vector3 } from '../math/Vector3';
import { Quaternion } from '../math/Quaternion';
import { Euler } from '../math/Euler';
import { Matrix4 } from '../math/Matrix4';
import type { Material } from '../materials/Material';
import type { BufferGeometry, GeometryGroup } from '../geometry/BufferGeometry';
import { Layers } from './Layers';
import type { Scene } from './Scene';
import type { Camera } from './cameras';

let _object3DId = 0;

const _addedEvent: BaseEvent = { type: 'added' };
const _removedEvent: BaseEvent = { type: 'removed' };
const _childaddedEvent: BaseEvent = { type: 'childadded', child: null };
const _childremovedEvent: BaseEvent = { type: 'childremoved', child: null };

/** True when the bottom row is (0, 0, 0, 1). */
function isAffine(e: number[]): boolean {
  return e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1;
}

/**
 * Scene-graph node (three.js-compatible API): local TRS (`position`, `rotation`/`quaternion` kept in sync,
 * `scale`), `matrix` (local) and `matrixWorld`. Events: 'added', 'removed', 'childadded', 'childremoved'.
 * Not implemented: modelViewMatrix/normalMatrix (the renderer computes them), pivot, animations, toJSON.
 */
export class Object3D extends EventDispatcher {
  static DEFAULT_UP = /*@__PURE__*/ new Vector3(0, 1, 0);
  static DEFAULT_MATRIX_AUTO_UPDATE = true;
  static DEFAULT_MATRIX_WORLD_AUTO_UPDATE = true;

  declare readonly isObject3D: true;
  readonly id = _object3DId++;
  name = '';
  type = 'Object3D';
  parent: Object3D | null = null;
  children: Object3D[] = [];
  up = Object3D.DEFAULT_UP.clone();
  readonly position = new Vector3();
  readonly rotation = new Euler();
  readonly quaternion = new Quaternion();
  readonly scale = new Vector3(1, 1, 1);
  matrix = new Matrix4();
  matrixWorld = new Matrix4();
  /** Recompose `matrix` from position/quaternion/scale on every updateMatrixWorld. */
  matrixAutoUpdate = Object3D.DEFAULT_MATRIX_AUTO_UPDATE;
  matrixWorldAutoUpdate = Object3D.DEFAULT_MATRIX_WORLD_AUTO_UPDATE;
  matrixWorldNeedsUpdate = false;
  layers = new Layers();
  visible = true;
  castShadow = false;
  receiveShadow = false;
  frustumCulled = true;
  renderOrder = 0;
  /** Material used for this object's shadow-map pass instead of its own. */
  customDepthMaterial: Material | undefined = undefined;
  customDistanceMaterial: Material | undefined = undefined;
  userData: Record<string, any> = {};
  private _uuid: string | undefined;

  constructor() {
    super();
    const rotation = this.rotation;
    const quaternion = this.quaternion;
    rotation._onChange(() => quaternion.setFromEuler(rotation, false));
    quaternion._onChange(() => rotation.setFromQuaternion(quaternion, undefined, false));
  }

  get uuid(): string {
    return (this._uuid ??= generateUUID());
  }
  set uuid(v: string) {
    this._uuid = v;
  }

  /**
   * Called by the renderer right before this object is drawn (per view). Declared as a method so callbacks with
   * narrower parameter types can be assigned (three.js-compatible signature; `renderer` is the engine Renderer).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onBeforeRender(
    _renderer: any,
    _scene: Scene,
    _camera: Camera,
    _geometry: BufferGeometry,
    _material: Material | Material[],
    _group?: GeometryGroup | null,
  ): void {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onAfterRender(
    _renderer: any,
    _scene: Scene,
    _camera: Camera,
    _geometry: BufferGeometry,
    _material: Material | Material[],
    _group?: GeometryGroup | null,
  ): void {}

  // --- transforms ----------------------------------------------------------------------------------------------

  applyMatrix4(matrix: Matrix4): void {
    if (this.matrixAutoUpdate) this.updateMatrix();
    this.matrix.premultiply(matrix);
    this.matrix.decompose(this.position, this.quaternion, this.scale);
  }
  applyQuaternion(q: Quaternion): this {
    this.quaternion.premultiply(q);
    return this;
  }
  setRotationFromAxisAngle(axis: Vector3, angle: number): void {
    this.quaternion.setFromAxisAngle(axis, angle);
  }
  setRotationFromEuler(euler: Euler): void {
    this.quaternion.setFromEuler(euler, true);
  }
  /** `m` must be a pure rotation (upper 3x3 unscaled). */
  setRotationFromMatrix(m: Matrix4): void {
    this.quaternion.setFromRotationMatrix(m);
  }
  setRotationFromQuaternion(q: Quaternion): void {
    this.quaternion.copy(q);
  }
  /** Rotate around a normalized axis in local space. */
  rotateOnAxis(axis: Vector3, angle: number): this {
    _q1.setFromAxisAngle(axis, angle);
    this.quaternion.multiply(_q1);
    return this;
  }
  /** Rotate around a normalized axis in world space (assumes no rotated parent). */
  rotateOnWorldAxis(axis: Vector3, angle: number): this {
    _q1.setFromAxisAngle(axis, angle);
    this.quaternion.premultiply(_q1);
    return this;
  }
  rotateX(angle: number): this {
    return this.rotateOnAxis(_xAxis, angle);
  }
  rotateY(angle: number): this {
    return this.rotateOnAxis(_yAxis, angle);
  }
  rotateZ(angle: number): this {
    return this.rotateOnAxis(_zAxis, angle);
  }
  /** Move along a normalized local axis. */
  translateOnAxis(axis: Vector3, distance: number): this {
    _v1.copy(axis).applyQuaternion(this.quaternion);
    this.position.add(_v1.multiplyScalar(distance));
    return this;
  }
  translateX(distance: number): this {
    return this.translateOnAxis(_xAxis, distance);
  }
  translateY(distance: number): this {
    return this.translateOnAxis(_yAxis, distance);
  }
  translateZ(distance: number): this {
    return this.translateOnAxis(_zAxis, distance);
  }
  localToWorld(vector: Vector3): Vector3 {
    this.updateWorldMatrix(true, false);
    return vector.applyMatrix4(this.matrixWorld);
  }
  worldToLocal(vector: Vector3): Vector3 {
    this.updateWorldMatrix(true, false);
    return vector.applyMatrix4(_m1.copy(this.matrixWorld).invert());
  }
  /**
   * Rotate so the local +Z axis faces the world-space point (cameras and lights: -Z faces it), honoring `up`
   * and the parent's world rotation.
   */
  lookAt(x: Vector3 | number, y?: number, z?: number): void {
    if (typeof x === 'number') _target.set(x, y!, z!);
    else _target.copy(x);
    const parent = this.parent;
    this.updateWorldMatrix(true, false);
    _position.setFromMatrixPosition(this.matrixWorld);
    const self = this as unknown as { isCamera?: boolean; isLight?: boolean };
    if (self.isCamera || self.isLight) _m1.lookAt(_position, _target, this.up);
    else _m1.lookAt(_target, _position, this.up);
    this.quaternion.setFromRotationMatrix(_m1);
    if (parent) {
      _m1.extractRotation(parent.matrixWorld);
      _q1.setFromRotationMatrix(_m1);
      this.quaternion.premultiply(_q1.invert());
    }
  }

  // --- hierarchy -----------------------------------------------------------------------------------------------

  add(...objects: Object3D[]): this {
    for (const object of objects) {
      if (object === this) {
        console.error('Object3D.add: object can not be added as a child of itself.');
        continue;
      }
      if (!object || !object.isObject3D) {
        console.error('Object3D.add: object is not an Object3D.');
        continue;
      }
      object.removeFromParent();
      object.parent = this;
      this.children.push(object);
      object.dispatchEvent(_addedEvent);
      _childaddedEvent.child = object;
      this.dispatchEvent(_childaddedEvent);
      _childaddedEvent.child = null;
    }
    return this;
  }
  remove(...objects: Object3D[]): this {
    for (const object of objects) {
      const i = this.children.indexOf(object);
      if (i === -1) continue;
      object.parent = null;
      this.children.splice(i, 1);
      object.dispatchEvent(_removedEvent);
      _childremovedEvent.child = object;
      this.dispatchEvent(_childremovedEvent);
      _childremovedEvent.child = null;
    }
    return this;
  }
  removeFromParent(): this {
    if (this.parent !== null) this.parent.remove(this);
    return this;
  }
  clear(): this {
    return this.remove(...this.children);
  }
  /** Re-parent while keeping the world transform. */
  attach(object: Object3D): this {
    this.updateWorldMatrix(true, false);
    _m1.copy(this.matrixWorld).invert();
    if (object.parent !== null) {
      object.parent.updateWorldMatrix(true, false);
      _m1.multiply(object.parent.matrixWorld);
    }
    object.applyMatrix4(_m1);
    object.removeFromParent();
    object.parent = this;
    this.children.push(object);
    object.updateWorldMatrix(false, true);
    object.dispatchEvent(_addedEvent);
    _childaddedEvent.child = object;
    this.dispatchEvent(_childaddedEvent);
    _childaddedEvent.child = null;
    return this;
  }
  getObjectById(id: number): Object3D | undefined {
    return this.getObjectByProperty('id', id);
  }
  getObjectByName(name: string): Object3D | undefined {
    return this.getObjectByProperty('name', name);
  }
  getObjectByProperty(name: string, value: unknown): Object3D | undefined {
    if ((this as unknown as Record<string, unknown>)[name] === value) return this;
    for (const c of this.children) {
      const o = c.getObjectByProperty(name, value);
      if (o !== undefined) return o;
    }
    return undefined;
  }
  getObjectsByProperty(name: string, value: unknown, result: Object3D[] = []): Object3D[] {
    if ((this as unknown as Record<string, unknown>)[name] === value) result.push(this);
    for (const c of this.children) c.getObjectsByProperty(name, value, result);
    return result;
  }
  getWorldPosition(target: Vector3): Vector3 {
    this.updateWorldMatrix(true, false);
    return target.setFromMatrixPosition(this.matrixWorld);
  }
  getWorldQuaternion(target: Quaternion): Quaternion {
    this.updateWorldMatrix(true, false);
    this.matrixWorld.decompose(_position, target, _scale);
    return target;
  }
  getWorldScale(target: Vector3): Vector3 {
    this.updateWorldMatrix(true, false);
    this.matrixWorld.decompose(_position, _quaternion, target);
    return target;
  }
  /** World +Z axis (cameras override with -Z). */
  getWorldDirection(target: Vector3): Vector3 {
    this.updateWorldMatrix(true, false);
    const e = this.matrixWorld.elements;
    return target.set(e[8], e[9], e[10]).normalize();
  }
  traverse(callback: (object: Object3D) => void): void {
    callback(this);
    const children = this.children;
    for (let i = 0, l = children.length; i < l; i++) children[i].traverse(callback);
  }
  /** Like traverse, but skips invisible objects and their subtrees. */
  traverseVisible(callback: (object: Object3D) => void): void {
    if (this.visible === false) return;
    callback(this);
    const children = this.children;
    for (let i = 0, l = children.length; i < l; i++) children[i].traverseVisible(callback);
  }
  traverseAncestors(callback: (object: Object3D) => void): void {
    const parent = this.parent;
    if (parent !== null) {
      callback(parent);
      parent.traverseAncestors(callback);
    }
  }

  // --- matrices ------------------------------------------------------------------------------------------------

  updateMatrix(): void {
    this.matrix.compose(this.position, this.quaternion, this.scale);
    this.matrixWorldNeedsUpdate = true;
  }
  /** Updates this subtree's world matrices (`force` also refreshes clean nodes). */
  updateMatrixWorld(force?: boolean): void {
    if (this.matrixAutoUpdate) this.updateMatrix();
    if (this.matrixWorldNeedsUpdate || force) {
      if (this.matrixWorldAutoUpdate === true) this.composeWorld();
      this.matrixWorldNeedsUpdate = false;
      force = true;
    }
    const children = this.children;
    for (let i = 0, l = children.length; i < l; i++) children[i].updateMatrixWorld(force);
  }
  /** Updates this node's world matrix, optionally its ancestors first and/or its whole subtree after. */
  updateWorldMatrix(updateParents: boolean, updateChildren: boolean, force = false): void {
    const parent = this.parent;
    if (updateParents === true && parent !== null) parent.updateWorldMatrix(true, false);
    if (this.matrixAutoUpdate) this.updateMatrix();
    if (this.matrixWorldNeedsUpdate || force) {
      if (this.matrixWorldAutoUpdate === true) this.composeWorld();
      this.matrixWorldNeedsUpdate = false;
      force = true;
    }
    if (updateChildren === true) {
      const children = this.children;
      for (let i = 0, l = children.length; i < l; i++) children[i].updateWorldMatrix(false, true, force);
    }
  }
  /** matrixWorld = parent.matrixWorld * matrix (affine fast path when both are affine). */
  private composeWorld(): void {
    const parent = this.parent;
    if (parent === null) {
      this.matrixWorld.copy(this.matrix);
      return;
    }
    const pm = parent.matrixWorld;
    // A matrix composed from TRS (matrixAutoUpdate) is affine by construction.
    if (isAffine(pm.elements) && (this.matrixAutoUpdate || isAffine(this.matrix.elements))) {
      this.matrixWorld.multiplyAffine(pm, this.matrix);
    }
    else this.matrixWorld.multiplyMatrices(pm, this.matrix);
  }

  clone(recursive?: boolean): this {
    return new (this.constructor as new () => this)().copy(this, recursive);
  }
  copy(source: Object3D, recursive = true): this {
    this.name = source.name;
    this.up.copy(source.up);
    this.position.copy(source.position);
    this.rotation.order = source.rotation.order;
    this.quaternion.copy(source.quaternion);
    this.scale.copy(source.scale);
    this.matrix.copy(source.matrix);
    this.matrixWorld.copy(source.matrixWorld);
    this.matrixAutoUpdate = source.matrixAutoUpdate;
    this.matrixWorldAutoUpdate = source.matrixWorldAutoUpdate;
    this.matrixWorldNeedsUpdate = source.matrixWorldNeedsUpdate;
    this.layers.mask = source.layers.mask;
    this.visible = source.visible;
    this.castShadow = source.castShadow;
    this.receiveShadow = source.receiveShadow;
    this.frustumCulled = source.frustumCulled;
    this.renderOrder = source.renderOrder;
    this.customDepthMaterial = source.customDepthMaterial;
    this.customDistanceMaterial = source.customDistanceMaterial;
    this.userData = JSON.parse(JSON.stringify(source.userData));
    if (recursive === true) for (const child of source.children) this.add(child.clone());
    return this;
  }
}
(Object3D.prototype as { isObject3D: boolean }).isObject3D = true;

const _v1 = /*@__PURE__*/ new Vector3();
const _q1 = /*@__PURE__*/ new Quaternion();
const _m1 = /*@__PURE__*/ new Matrix4();
const _target = /*@__PURE__*/ new Vector3();
const _position = /*@__PURE__*/ new Vector3();
const _scale = /*@__PURE__*/ new Vector3();
const _quaternion = /*@__PURE__*/ new Quaternion();
const _xAxis = /*@__PURE__*/ new Vector3(1, 0, 0);
const _yAxis = /*@__PURE__*/ new Vector3(0, 1, 0);
const _zAxis = /*@__PURE__*/ new Vector3(0, 0, 1);
