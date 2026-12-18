import { denormalize, normalize } from '../math/MathUtils';
import { Vector3 } from '../math/Vector3';
import type { Matrix3 } from '../math/Matrix3';
import type { Matrix4 } from '../math/Matrix4';
import { BufferAttribute, type TypedArray } from './BufferAttribute';
import type { InterleavedBuffer } from './InterleavedBuffer';

/**
 * A view (`offset`, `itemSize`) into a shared InterleavedBuffer (`data`). Accessor indices are vertex indices;
 * `count`/`array` forward to the buffer, `needsUpdate` bumps the buffer's version.
 */
export class InterleavedBufferAttribute {
  declare readonly isInterleavedBufferAttribute: true;
  name = '';
  data: InterleavedBuffer;
  declare itemSize: number;
  declare offset: number;
  declare normalized: boolean;

  constructor(interleavedBuffer: InterleavedBuffer, itemSize: number, offset: number, normalized = false) {
    this.data = interleavedBuffer;
    this.itemSize = itemSize;
    this.offset = offset;
    this.normalized = normalized;
  }

  get count(): number {
    return this.data.count;
  }
  get array(): TypedArray {
    return this.data.array;
  }
  set needsUpdate(value: boolean) {
    this.data.needsUpdate = value;
  }

  applyMatrix4(m: Matrix4): this {
    for (let i = 0, l = this.data.count; i < l; i++) {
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
  getComponent(index: number, component: number): number {
    const v = this.array[index * this.data.stride + this.offset + component];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setComponent(index: number, component: number, value: number): this {
    this.data.array[index * this.data.stride + this.offset + component] = this.normalized
      ? normalize(value, this.array)
      : value;
    return this;
  }
  setX(index: number, x: number): this {
    this.data.array[index * this.data.stride + this.offset] = this.normalized ? normalize(x, this.array) : x;
    return this;
  }
  setY(index: number, y: number): this {
    this.data.array[index * this.data.stride + this.offset + 1] = this.normalized ? normalize(y, this.array) : y;
    return this;
  }
  setZ(index: number, z: number): this {
    this.data.array[index * this.data.stride + this.offset + 2] = this.normalized ? normalize(z, this.array) : z;
    return this;
  }
  setW(index: number, w: number): this {
    this.data.array[index * this.data.stride + this.offset + 3] = this.normalized ? normalize(w, this.array) : w;
    return this;
  }
  getX(index: number): number {
    const v = this.data.array[index * this.data.stride + this.offset];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  getY(index: number): number {
    const v = this.data.array[index * this.data.stride + this.offset + 1];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  getZ(index: number): number {
    const v = this.data.array[index * this.data.stride + this.offset + 2];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  getW(index: number): number {
    const v = this.data.array[index * this.data.stride + this.offset + 3];
    return this.normalized ? denormalize(v, this.array) : v;
  }
  setXY(index: number, x: number, y: number): this {
    const i = index * this.data.stride + this.offset;
    const a = this.data.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
    }
    a[i] = x;
    a[i + 1] = y;
    return this;
  }
  setXYZ(index: number, x: number, y: number, z: number): this {
    const i = index * this.data.stride + this.offset;
    const a = this.data.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
      z = normalize(z, a);
    }
    a[i] = x;
    a[i + 1] = y;
    a[i + 2] = z;
    return this;
  }
  setXYZW(index: number, x: number, y: number, z: number, w: number): this {
    const i = index * this.data.stride + this.offset;
    const a = this.data.array;
    if (this.normalized) {
      x = normalize(x, a);
      y = normalize(y, a);
      z = normalize(z, a);
      w = normalize(w, a);
    }
    a[i] = x;
    a[i + 1] = y;
    a[i + 2] = z;
    a[i + 3] = w;
    return this;
  }
  /**
   * Without `data`: de-interleaves into a standalone BufferAttribute (raw values copied).
   * With `data` (shared map): returns an InterleavedBufferAttribute over a shared clone of the buffer.
   */
  clone(data?: Map<InterleavedBuffer, InterleavedBuffer>): BufferAttribute | InterleavedBufferAttribute {
    if (data === undefined) {
      const Ctor = this.array.constructor as new (n: number) => TypedArray;
      const array = new Ctor(this.count * this.itemSize);
      const stride = this.data.stride;
      const src = this.data.array;
      for (let i = 0; i < this.count; i++) {
        const s = i * stride + this.offset;
        const d = i * this.itemSize;
        for (let j = 0; j < this.itemSize; j++) array[d + j] = src[s + j];
      }
      return new BufferAttribute(array, this.itemSize, this.normalized);
    }
    return new InterleavedBufferAttribute(this.data.clone(data), this.itemSize, this.offset, this.normalized);
  }
}
(InterleavedBufferAttribute.prototype as { isInterleavedBufferAttribute: boolean }).isInterleavedBufferAttribute = true;

const _vector = /*@__PURE__*/ new Vector3();
