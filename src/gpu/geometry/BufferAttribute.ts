import { EventDispatcher } from '../core/EventDispatcher';
import { FloatType, StaticDrawUsage, type Usage } from '../constants';
import { denormalize, normalize } from '../math/MathUtils';
import { fromHalfFloat, toHalfFloat } from '../math/DataUtils';
import { Vector2 } from '../math/Vector2';
import { Vector3 } from '../math/Vector3';
import type { Matrix3 } from '../math/Matrix3';
import type { Matrix4 } from '../math/Matrix4';

export type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

/** Element range (in array elements, not items) to re-upload. */
export interface UpdateRange {
  start: number;
  count: number;
}

let _attributeId = 0;

/**
 * Typed-array vertex attribute (three.js-compatible API). The renderer uploads `array` when `version` changes
 * (`needsUpdate = true` bumps it), restricted to `updateRanges` when any are set (then clears them).
 * Normalized integer arrays are converted to/from floats by the get/set accessors.
 */
export class BufferAttribute extends EventDispatcher {
  declare readonly isBufferAttribute: true;
  readonly id = _attributeId++;
  name = '';
  declare array: TypedArray;
  declare itemSize: number;
  declare count: number;
  declare normalized: boolean;
  usage: Usage = StaticDrawUsage;
  updateRanges: UpdateRange[] = [];
  /** Shader-side component type hint for integer arrays (FloatType = convert to float, IntType = keep integer). */
  gpuType: number = FloatType;
  version = 0;

  constructor(array: TypedArray, itemSize: number, normalized = false) {
    super();
    if (Array.isArray(array)) throw new TypeError('BufferAttribute: array should be a typed array.');
    this.array = array;
    this.itemSize = itemSize;
    this.count = array !== undefined ? array.length / itemSize : 0;
    this.normalized = normalized;
  }

  set needsUpdate(value: boolean) {
    if (value === true) this.version++;
  }

  setUsage(value: Usage): this {
    this.usage = value;
    return this;
  }
  /** Mark array elements [start, start + count) for upload. */
  addUpdateRange(start: number, count: number): void {
    this.updateRanges.push({ start, count });
  }
  clearUpdateRanges(): void {
    this.updateRanges.length = 0;
  }
  copy(source: BufferAttribute): this {
    this.name = source.name;
    this.array = new (source.array.constructor as new (a: ArrayLike<number>) => TypedArray)(source.array);
    this.itemSize = source.itemSize;
    this.count = source.count;
    this.normalized = source.normalized;
    this.usage = source.usage;
    this.gpuType = source.gpuType;
    return this;
  }
  /** Copy item index2 of attribute into item index1 of this (raw values). */
  copyAt(index1: number, attribute: BufferAttribute, index2: number): this {
    index1 *= this.itemSize;
    index2 *= attribute.itemSize;
    for (let i = 0, l = this.itemSize; i < l; i++) this.array[index1 + i] = attribute.array[index2 + i];
    return this;
  }
  copyArray(array: ArrayLike<number>): this {
    this.array.set(array);
    return this;
  }
  applyMatrix3(m: Matrix3): this {
    if (this.itemSize === 2) {
      for (let i = 0, l = this.count; i < l; i++) {
        _vector2.fromBufferAttribute(this, i).applyMatrix3(m);
        this.setXY(i, _vector2.x, _vector2.y);
      }
    } else if (this.itemSize === 3) {
      for (let i = 0, l = this.count; i < l; i++) {
        _vector.fromBufferAttribute(this, i).applyMatrix3(m);
        this.setXYZ(i, _vector.x, _vector.y, _vector.z);
      }
    }
    return this;
  }
  applyMatrix4(m: Matrix4): this {
    for (let i = 0, l = this.count; i < l; i++) {
      _vector.fromBufferAttribute(this, i).applyMatrix4(m);
      this.setXYZ(i, _vector.x, _vector.y, _vector.z);
    }
    return this;
  }
  applyNormalMatrix(m: Matrix3): this {
    for (let i = 0, l = this.count; i < l; i++) {
      _vector.fromBufferAttribute(this, i).applyNormalMatrix(m);
      this.setXYZ(i, _vector.x, _vector.y, _vector.z);
    }
    return this;
  }
  transformDirection(m: Matrix4): this {
    for (let i = 0, l = this.count; i < l; i++) {
      _vector.fromBufferAttribute(this, i).transformDirection(m);
      this.setXYZ(i, _vector.x, _vector.y, _vector.z);
    }
    return this;
  }
  /** Write raw values starting at array element `offset`. */
  set(value: ArrayLike<number>, offset = 0): this {
    this.array.set(value, offset);
    return this;
  }
  getComponent(index: number, component: number): number {
    const v = this.array[index * this.itemSize + component];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setComponent(index: number, component: number, value: number): this {
    this.array[index * this.itemSize + component] = this.normalized ? normalize(value, this.array) : value;
    return this;
  }
  getX(index: number): number {
    const v = this.array[index * this.itemSize];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setX(index: number, x: number): this {
    this.array[index * this.itemSize] = this.normalized ? normalize(x, this.array) : x;
    return this;
  }
  getY(index: number): number {
    const v = this.array[index * this.itemSize + 1];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setY(index: number, y: number): this {
    this.array[index * this.itemSize + 1] = this.normalized ? normalize(y, this.array) : y;
    return this;
  }
  getZ(index: number): number {
    const v = this.array[index * this.itemSize + 2];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setZ(index: number, z: number): this {
    this.array[index * this.itemSize + 2] = this.normalized ? normalize(z, this.array) : z;
    return this;
  }
  getW(index: number): number {
    const v = this.array[index * this.itemSize + 3];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setW(index: number, w: number): this {
    this.array[index * this.itemSize + 3] = this.normalized ? normalize(w, this.array) : w;
    return this;
  }
  setXY(index: number, x: number, y: number): this {
    index *= this.itemSize;
    const a = this.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
    }
    a[index] = x;
    a[index + 1] = y;
    return this;
  }
  setXYZ(index: number, x: number, y: number, z: number): this {
    index *= this.itemSize;
    const a = this.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
      z = normalize(z, a);
    }
    a[index] = x;
    a[index + 1] = y;
    a[index + 2] = z;
    return this;
  }
  setXYZW(index: number, x: number, y: number, z: number, w: number): this {
    index *= this.itemSize;
    const a = this.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
      z = normalize(z, a);
      w = normalize(w, a);
    }
    a[index] = x;
    a[index + 1] = y;
    a[index + 2] = z;
    a[index + 3] = w;
    return this;
  }
  /** Same class, copied array. */
  clone(): this {
    const Ctor = this.constructor as new (array: TypedArray, itemSize: number) => this;
    return new Ctor(this.array, this.itemSize).copy(this);
  }
  /** Tells the renderer to free the GPU buffer. */
  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}
(BufferAttribute.prototype as { isBufferAttribute: boolean }).isBufferAttribute = true;

type ArrayInput = ArrayLike<number> | ArrayBuffer | number;

export class Int8BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Int8Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Uint8BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Uint8Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Uint8ClampedBufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Uint8ClampedArray(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Int16BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Int16Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Uint16BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Uint16Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Int32BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Int32Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Uint32BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Uint32Array(array as ArrayLike<number>), itemSize, normalized);
  }
}
export class Float32BufferAttribute extends BufferAttribute {
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Float32Array(array as ArrayLike<number>), itemSize, normalized);
  }
}

/** Half-float storage (Uint16Array of binary16 bits); accessors convert to/from numbers. */
export class Float16BufferAttribute extends BufferAttribute {
  declare readonly isFloat16BufferAttribute: true;
  constructor(array: ArrayInput, itemSize: number, normalized?: boolean) {
    super(new Uint16Array(array as ArrayLike<number>), itemSize, normalized);
  }
  override getComponent(index: number, component: number): number {
    const v = fromHalfFloat(this.array[index * this.itemSize + component]);
    return this.normalized ? denormalize(v, this.array) : v;
  }
  override setComponent(index: number, component: number, value: number): this {
    this.array[index * this.itemSize + component] = toHalfFloat(this.normalized ? normalize(value, this.array) : value);
    return this;
  }
  override getX(index: number): number {
    return this.getComponent(index, 0);
  }
  override setX(index: number, x: number): this {
    return this.setComponent(index, 0, x);
  }
  override getY(index: number): number {
    return this.getComponent(index, 1);
  }
  override setY(index: number, y: number): this {
    return this.setComponent(index, 1, y);
  }
  override getZ(index: number): number {
    return this.getComponent(index, 2);
  }
  override setZ(index: number, z: number): this {
    return this.setComponent(index, 2, z);
  }
  override getW(index: number): number {
    return this.getComponent(index, 3);
  }
  override setW(index: number, w: number): this {
    return this.setComponent(index, 3, w);
  }
  override setXY(index: number, x: number, y: number): this {
    return this.setComponent(index, 0, x).setComponent(index, 1, y);
  }
  override setXYZ(index: number, x: number, y: number, z: number): this {
    return this.setComponent(index, 0, x).setComponent(index, 1, y).setComponent(index, 2, z);
  }
  override setXYZW(index: number, x: number, y: number, z: number, w: number): this {
    return this.setComponent(index, 0, x).setComponent(index, 1, y).setComponent(index, 2, z).setComponent(index, 3, w);
  }
}
(Float16BufferAttribute.prototype as { isFloat16BufferAttribute: boolean }).isFloat16BufferAttribute = true;

/** Per-instance attribute: advances once every `meshPerAttribute` instances (WebGPU stepMode 'instance'). */
export class InstancedBufferAttribute extends BufferAttribute {
  declare readonly isInstancedBufferAttribute: true;
  declare meshPerAttribute: number;

  constructor(array: TypedArray, itemSize: number, normalized?: boolean, meshPerAttribute = 1) {
    super(array, itemSize, normalized);
    this.meshPerAttribute = meshPerAttribute;
  }
  override copy(source: BufferAttribute): this {
    super.copy(source);
    this.meshPerAttribute = (source as InstancedBufferAttribute).meshPerAttribute ?? 1;
    return this;
  }
}
(InstancedBufferAttribute.prototype as { isInstancedBufferAttribute: boolean }).isInstancedBufferAttribute = true;

const _vector = /*@__PURE__*/ new Vector3();
const _vector2 = /*@__PURE__*/ new Vector2();
