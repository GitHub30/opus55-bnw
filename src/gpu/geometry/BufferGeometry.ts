import { EventDispatcher } from '../core/EventDispatcher';
import { generateUUID } from '../math/MathUtils';
import { Box3 } from '../math/Box3';
import { Sphere } from '../math/Sphere';
import { Vector3 } from '../math/Vector3';
import { Matrix3 } from '../math/Matrix3';
import { Matrix4 } from '../math/Matrix4';
import { Quaternion } from '../math/Quaternion';
import {
  BufferAttribute,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  type TypedArray,
} from './BufferAttribute';
import type { InterleavedBufferAttribute } from './InterleavedBufferAttribute';
import type { InterleavedBuffer } from './InterleavedBuffer';

/** Any vertex attribute a geometry can hold. */
export type GeometryAttribute = BufferAttribute | InterleavedBufferAttribute;

/** Index sub-range drawn with materials[materialIndex] when the mesh has a material array. */
export interface GeometryGroup {
  start: number;
  count: number;
  materialIndex?: number;
}

let _geometryId = 0;

function arrayNeedsUint32(array: ArrayLike<number>): boolean {
  // Mirrors three: 65535 is reserved as the primitive-restart value, so it forces 32-bit indices.
  for (let i = array.length - 1; i >= 0; --i) if (array[i] >= 65535) return true;
  return false;
}

/**
 * Indexed or non-indexed triangle geometry (three.js-compatible API). The renderer reads `index`, `attributes`,
 * `groups`, `drawRange` and `boundingSphere`; `dispose()` tells it to free the GPU buffers.
 * Morph targets are not supported.
 */
export class BufferGeometry extends EventDispatcher {
  declare readonly isBufferGeometry: true;
  readonly id = _geometryId++;
  name = '';
  type = 'BufferGeometry';
  index: BufferAttribute | null = null;
  attributes: Record<string, GeometryAttribute> = {};
  groups: GeometryGroup[] = [];
  boundingBox: Box3 | null = null;
  boundingSphere: Sphere | null = null;
  drawRange = { start: 0, count: Infinity };
  userData: Record<string, unknown> = {};
  private _uuid: string | undefined;

  get uuid(): string {
    return (this._uuid ??= generateUUID());
  }
  set uuid(v: string) {
    this._uuid = v;
  }

  getIndex(): BufferAttribute | null {
    return this.index;
  }
  /** Arrays become Uint32 when any index is >= 65535, else Uint16 (as three). */
  setIndex(index: BufferAttribute | ArrayLike<number> | null): this {
    if (index !== null && !(index as BufferAttribute).isBufferAttribute) {
      const arr = index as ArrayLike<number>;
      this.index = arrayNeedsUint32(arr) ? new Uint32BufferAttribute(arr, 1) : new Uint16BufferAttribute(arr, 1);
    } else {
      this.index = index as BufferAttribute | null;
    }
    return this;
  }
  getAttribute(name: string): GeometryAttribute {
    return this.attributes[name];
  }
  setAttribute(name: string, attribute: GeometryAttribute): this {
    this.attributes[name] = attribute;
    return this;
  }
  deleteAttribute(name: string): this {
    delete this.attributes[name];
    return this;
  }
  hasAttribute(name: string): boolean {
    return this.attributes[name] !== undefined;
  }
  addGroup(start: number, count: number, materialIndex = 0): void {
    this.groups.push({ start, count, materialIndex });
  }
  clearGroups(): void {
    this.groups = [];
  }
  setDrawRange(start: number, count: number): void {
    this.drawRange.start = start;
    this.drawRange.count = count;
  }

  /** Transforms positions, normals (normal matrix) and tangents (direction); recomputes existing bounds. */
  applyMatrix4(matrix: Matrix4): this {
    const position = this.attributes.position;
    if (position !== undefined) {
      position.applyMatrix4(matrix);
      position.needsUpdate = true;
    }
    const normal = this.attributes.normal;
    if (normal !== undefined) {
      normal.applyNormalMatrix(_normalMatrix.getNormalMatrix(matrix));
      normal.needsUpdate = true;
    }
    const tangent = this.attributes.tangent;
    if (tangent !== undefined) {
      tangent.transformDirection(matrix);
      tangent.needsUpdate = true;
    }
    if (this.boundingBox !== null) this.computeBoundingBox();
    if (this.boundingSphere !== null) this.computeBoundingSphere();
    return this;
  }
  applyQuaternion(q: Quaternion): this {
    _m1.makeRotationFromQuaternion(q);
    return this.applyMatrix4(_m1);
  }
  rotateX(angle: number): this {
    _m1.makeRotationX(angle);
    return this.applyMatrix4(_m1);
  }
  rotateY(angle: number): this {
    _m1.makeRotationY(angle);
    return this.applyMatrix4(_m1);
  }
  rotateZ(angle: number): this {
    _m1.makeRotationZ(angle);
    return this.applyMatrix4(_m1);
  }
  translate(x: number, y: number, z: number): this {
    _m1.makeTranslation(x, y, z);
    return this.applyMatrix4(_m1);
  }
  scale(x: number, y: number, z: number): this {
    _m1.makeScale(x, y, z);
    return this.applyMatrix4(_m1);
  }
  /** Rotates the geometry so its +Z axis points at `vector` (same as three's Object3D-based lookAt). */
  lookAt(vector: Vector3): this {
    _m1.lookAt(vector, _origin, _up);
    _q.setFromRotationMatrix(_m1);
    _m1.makeRotationFromQuaternion(_q);
    return this.applyMatrix4(_m1);
  }
  /** Translates so the bounding-box center is at the origin. */
  center(): this {
    this.computeBoundingBox();
    this.boundingBox!.getCenter(_offset).negate();
    this.translate(_offset.x, _offset.y, _offset.z);
    return this;
  }
  setFromPoints(points: ReadonlyArray<{ x: number; y: number; z?: number }>): this {
    const position = this.attributes.position;
    if (position === undefined) {
      const arr = new Float32Array(points.length * 3);
      for (let i = 0, j = 0; i < points.length; i++, j += 3) {
        const p = points[i];
        arr[j] = p.x;
        arr[j + 1] = p.y;
        arr[j + 2] = p.z || 0;
      }
      this.setAttribute('position', new BufferAttribute(arr, 3));
    } else {
      const l = Math.min(points.length, position.count);
      for (let i = 0; i < l; i++) {
        const p = points[i];
        position.setXYZ(i, p.x, p.y, p.z || 0);
      }
      position.needsUpdate = true;
    }
    return this;
  }

  computeBoundingBox(): void {
    if (this.boundingBox === null) this.boundingBox = new Box3();
    const position = this.attributes.position;
    if (position === undefined) {
      this.boundingBox.set(_v.set(-Infinity, -Infinity, -Infinity), _offset.set(Infinity, Infinity, Infinity));
      return;
    }
    this.boundingBox.setFromBufferAttribute(position);
  }
  computeBoundingSphere(): void {
    if (this.boundingSphere === null) this.boundingSphere = new Sphere();
    const position = this.attributes.position;
    if (position === undefined) return;
    const center = this.boundingSphere.center;
    _box.setFromBufferAttribute(position);
    _box.getCenter(center);
    let maxSq = 0;
    for (let i = 0, l = position.count; i < l; i++) {
      _v.fromBufferAttribute(position, i);
      const d = center.distanceToSquared(_v);
      if (d > maxSq) maxSq = d;
    }
    this.boundingSphere.radius = Math.sqrt(maxSq);
  }

  /** Area-weighted vertex normals (shared vertices of indexed geometry are smoothed). */
  computeVertexNormals(): void {
    const index = this.index;
    const pos = this.attributes.position;
    if (pos === undefined) return;
    let normal = this.attributes.normal;
    if (normal === undefined) {
      normal = new BufferAttribute(new Float32Array(pos.count * 3), 3);
      this.setAttribute('normal', normal);
    } else {
      for (let i = 0, l = normal.count; i < l; i++) normal.setXYZ(i, 0, 0, 0);
    }
    if (index !== null) {
      for (let i = 0, l = index.count; i < l; i += 3) {
        const a = index.getX(i);
        const b = index.getX(i + 1);
        const c = index.getX(i + 2);
        _pA.fromBufferAttribute(pos, a);
        _pB.fromBufferAttribute(pos, b);
        _pC.fromBufferAttribute(pos, c);
        _cb.subVectors(_pC, _pB);
        _ab.subVectors(_pA, _pB);
        _cb.cross(_ab);
        _nA.fromBufferAttribute(normal, a).add(_cb);
        _nB.fromBufferAttribute(normal, b).add(_cb);
        _nC.fromBufferAttribute(normal, c).add(_cb);
        normal.setXYZ(a, _nA.x, _nA.y, _nA.z);
        normal.setXYZ(b, _nB.x, _nB.y, _nB.z);
        normal.setXYZ(c, _nC.x, _nC.y, _nC.z);
      }
    } else {
      for (let i = 0, l = pos.count; i < l; i += 3) {
        _pA.fromBufferAttribute(pos, i);
        _pB.fromBufferAttribute(pos, i + 1);
        _pC.fromBufferAttribute(pos, i + 2);
        _cb.subVectors(_pC, _pB);
        _ab.subVectors(_pA, _pB);
        _cb.cross(_ab);
        normal.setXYZ(i, _cb.x, _cb.y, _cb.z);
        normal.setXYZ(i + 1, _cb.x, _cb.y, _cb.z);
        normal.setXYZ(i + 2, _cb.x, _cb.y, _cb.z);
      }
    }
    this.normalizeNormals();
    normal.needsUpdate = true;
  }
  normalizeNormals(): void {
    const normals = this.attributes.normal;
    if (normals === undefined) return;
    for (let i = 0, l = normals.count; i < l; i++) {
      _v.fromBufferAttribute(normals, i).normalize();
      normals.setXYZ(i, _v.x, _v.y, _v.z);
    }
  }

  /** Expands the index into a new non-indexed geometry (returns `this` with a warning if not indexed). */
  toNonIndexed(): BufferGeometry {
    if (this.index === null) {
      console.warn('BufferGeometry.toNonIndexed(): geometry is already non-indexed.');
      return this;
    }
    const geometry2 = new BufferGeometry();
    const indices = this.index.array;
    for (const name in this.attributes) {
      geometry2.setAttribute(name, deindex(this.attributes[name], indices));
    }
    for (const g of this.groups) geometry2.addGroup(g.start, g.count, g.materialIndex);
    return geometry2;
  }

  clone(): this {
    return new (this.constructor as new () => this)().copy(this);
  }
  copy(source: BufferGeometry): this {
    this.index = null;
    this.attributes = {};
    this.groups = [];
    this.boundingBox = null;
    this.boundingSphere = null;
    const data = new Map<InterleavedBuffer, InterleavedBuffer>();
    this.name = source.name;
    if (source.index !== null) this.setIndex(source.index.clone());
    for (const name in source.attributes) {
      this.setAttribute(name, cloneAttribute(source.attributes[name], data));
    }
    for (const g of source.groups) this.addGroup(g.start, g.count, g.materialIndex);
    if (source.boundingBox !== null) this.boundingBox = source.boundingBox.clone();
    if (source.boundingSphere !== null) this.boundingSphere = source.boundingSphere.clone();
    this.drawRange.start = source.drawRange.start;
    this.drawRange.count = source.drawRange.count;
    this.userData = source.userData;
    return this;
  }
  /** Tells the renderer to free this geometry's GPU buffers. */
  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}
(BufferGeometry.prototype as { isBufferGeometry: boolean }).isBufferGeometry = true;

function cloneAttribute(attr: GeometryAttribute, data: Map<InterleavedBuffer, InterleavedBuffer>): GeometryAttribute {
  return (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute
    ? (attr as InterleavedBufferAttribute).clone(data)
    : (attr as BufferAttribute).clone();
}

function deindex(attribute: GeometryAttribute, indices: ArrayLike<number>): BufferAttribute {
  const array = attribute.array;
  const itemSize = attribute.itemSize;
  const out = new (array.constructor as new (n: number) => TypedArray)(indices.length * itemSize);
  const interleaved = (attribute as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const stride = interleaved ? (attribute as InterleavedBufferAttribute).data.stride : itemSize;
  const offset = interleaved ? (attribute as InterleavedBufferAttribute).offset : 0;
  let k = 0;
  for (let i = 0, l = indices.length; i < l; i++) {
    let s = indices[i] * stride + offset;
    for (let j = 0; j < itemSize; j++) out[k++] = array[s++];
  }
  return new BufferAttribute(out, itemSize, attribute.normalized);
}

/** Geometry drawn `instanceCount` times; per-instance data lives in Instanced*Attribute / InstancedInterleavedBuffer. */
export class InstancedBufferGeometry extends BufferGeometry {
  declare readonly isInstancedBufferGeometry: true;
  instanceCount = Infinity;

  constructor() {
    super();
    this.type = 'InstancedBufferGeometry';
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.instanceCount = (source as InstancedBufferGeometry).instanceCount ?? Infinity;
    return this;
  }
}
(InstancedBufferGeometry.prototype as { isInstancedBufferGeometry: boolean }).isInstancedBufferGeometry = true;

const _m1 = /*@__PURE__*/ new Matrix4();
const _q = /*@__PURE__*/ new Quaternion();
const _normalMatrix = /*@__PURE__*/ new Matrix3();
const _origin = /*@__PURE__*/ new Vector3();
const _up = /*@__PURE__*/ new Vector3(0, 1, 0);
const _offset = /*@__PURE__*/ new Vector3();
const _v = /*@__PURE__*/ new Vector3();
const _box = /*@__PURE__*/ new Box3();
const _pA = /*@__PURE__*/ new Vector3();
const _pB = /*@__PURE__*/ new Vector3();
const _pC = /*@__PURE__*/ new Vector3();
const _cb = /*@__PURE__*/ new Vector3();
const _ab = /*@__PURE__*/ new Vector3();
const _nA = /*@__PURE__*/ new Vector3();
const _nB = /*@__PURE__*/ new Vector3();
const _nC = /*@__PURE__*/ new Vector3();
