import type { Euler } from './Euler';
import type { Matrix4 } from './Matrix4';
import type { Vector3 } from './Vector3';
import type { AttributeLike, NumberArray } from './types';

function _noop(): void {}

/**
 * Unit quaternion (three.js-compatible API). Components live in `_x/_y/_z/_w`; the public x/y/z/w accessors fire
 * the onChange hook (used by Object3D to keep `rotation` in sync).
 */
export class Quaternion {
  declare readonly isQuaternion: true;
  /** @internal */ declare _x: number;
  /** @internal */ declare _y: number;
  /** @internal */ declare _z: number;
  /** @internal */ declare _w: number;
  /** @internal */ _onChangeCallback: () => void = _noop;

  constructor(x = 0, y = 0, z = 0, w = 1) {
    this._x = x;
    this._y = y;
    this._z = z;
    this._w = w;
  }

  /** Spherical interpolation between two flat-array quaternions (src0 → src1) written to dst. */
  static slerpFlat(
    dst: NumberArray,
    dstOffset: number,
    src0: ArrayLike<number>,
    srcOffset0: number,
    src1: ArrayLike<number>,
    srcOffset1: number,
    t: number,
  ): void {
    let x0 = src0[srcOffset0];
    let y0 = src0[srcOffset0 + 1];
    let z0 = src0[srcOffset0 + 2];
    let w0 = src0[srcOffset0 + 3];
    let x1 = src1[srcOffset1];
    let y1 = src1[srcOffset1 + 1];
    let z1 = src1[srcOffset1 + 2];
    let w1 = src1[srcOffset1 + 3];
    if (w0 !== w1 || x0 !== x1 || y0 !== y1 || z0 !== z1) {
      let cos = x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1;
      if (cos < 0) {
        x1 = -x1;
        y1 = -y1;
        z1 = -z1;
        w1 = -w1;
        cos = -cos;
      }
      let ka = 1 - t;
      let kb = t;
      if (cos < 0.9995) {
        const theta = Math.acos(cos);
        const sin = Math.sin(theta);
        ka = Math.sin(ka * theta) / sin;
        kb = Math.sin(kb * theta) / sin;
        x0 = x0 * ka + x1 * kb;
        y0 = y0 * ka + y1 * kb;
        z0 = z0 * ka + z1 * kb;
        w0 = w0 * ka + w1 * kb;
      } else {
        x0 = x0 * ka + x1 * kb;
        y0 = y0 * ka + y1 * kb;
        z0 = z0 * ka + z1 * kb;
        w0 = w0 * ka + w1 * kb;
        const f = 1 / Math.sqrt(x0 * x0 + y0 * y0 + z0 * z0 + w0 * w0);
        x0 *= f;
        y0 *= f;
        z0 *= f;
        w0 *= f;
      }
    }
    dst[dstOffset] = x0;
    dst[dstOffset + 1] = y0;
    dst[dstOffset + 2] = z0;
    dst[dstOffset + 3] = w0;
  }

  /** dst = src0 * src1 on flat arrays. */
  static multiplyQuaternionsFlat(
    dst: NumberArray,
    dstOffset: number,
    src0: ArrayLike<number>,
    srcOffset0: number,
    src1: ArrayLike<number>,
    srcOffset1: number,
  ): NumberArray {
    const x0 = src0[srcOffset0];
    const y0 = src0[srcOffset0 + 1];
    const z0 = src0[srcOffset0 + 2];
    const w0 = src0[srcOffset0 + 3];
    const x1 = src1[srcOffset1];
    const y1 = src1[srcOffset1 + 1];
    const z1 = src1[srcOffset1 + 2];
    const w1 = src1[srcOffset1 + 3];
    dst[dstOffset] = x0 * w1 + w0 * x1 + y0 * z1 - z0 * y1;
    dst[dstOffset + 1] = y0 * w1 + w0 * y1 + z0 * x1 - x0 * z1;
    dst[dstOffset + 2] = z0 * w1 + w0 * z1 + x0 * y1 - y0 * x1;
    dst[dstOffset + 3] = w0 * w1 - x0 * x1 - y0 * y1 - z0 * z1;
    return dst;
  }

  get x(): number {
    return this._x;
  }
  set x(value: number) {
    this._x = value;
    this._onChangeCallback();
  }
  get y(): number {
    return this._y;
  }
  set y(value: number) {
    this._y = value;
    this._onChangeCallback();
  }
  get z(): number {
    return this._z;
  }
  set z(value: number) {
    this._z = value;
    this._onChangeCallback();
  }
  get w(): number {
    return this._w;
  }
  set w(value: number) {
    this._w = value;
    this._onChangeCallback();
  }

  set(x: number, y: number, z: number, w: number): this {
    this._x = x;
    this._y = y;
    this._z = z;
    this._w = w;
    this._onChangeCallback();
    return this;
  }
  clone(): Quaternion {
    return new Quaternion(this._x, this._y, this._z, this._w);
  }
  copy(q: { x: number; y: number; z: number; w: number }): this {
    this._x = q.x;
    this._y = q.y;
    this._z = q.z;
    this._w = q.w;
    this._onChangeCallback();
    return this;
  }

  /** Set from Euler angles (applied in the Euler's order, intrinsic). `update === false` skips the onChange hook. */
  setFromEuler(euler: Euler, update = true): this {
    const x = euler._x;
    const y = euler._y;
    const z = euler._z;
    const c1 = Math.cos(x / 2);
    const c2 = Math.cos(y / 2);
    const c3 = Math.cos(z / 2);
    const s1 = Math.sin(x / 2);
    const s2 = Math.sin(y / 2);
    const s3 = Math.sin(z / 2);
    // Products of the three per-axis half-angle rotations; the order flips the sign of the cross terms.
    const a = s1 * c2 * c3;
    const b = c1 * s2 * s3;
    const c = c1 * s2 * c3;
    const d = s1 * c2 * s3;
    const e = c1 * c2 * s3;
    const f = s1 * s2 * c3;
    const g = c1 * c2 * c3;
    const h = s1 * s2 * s3;
    switch (euler._order) {
      case 'XYZ':
        this._x = a + b;
        this._y = c - d;
        this._z = e + f;
        this._w = g - h;
        break;
      case 'YXZ':
        this._x = a + b;
        this._y = c - d;
        this._z = e - f;
        this._w = g + h;
        break;
      case 'ZXY':
        this._x = a - b;
        this._y = c + d;
        this._z = e + f;
        this._w = g - h;
        break;
      case 'ZYX':
        this._x = a - b;
        this._y = c + d;
        this._z = e - f;
        this._w = g + h;
        break;
      case 'YZX':
        this._x = a + b;
        this._y = c + d;
        this._z = e - f;
        this._w = g - h;
        break;
      case 'XZY':
        this._x = a - b;
        this._y = c - d;
        this._z = e + f;
        this._w = g + h;
        break;
      default:
        if (import.meta.env?.DEV) console.warn('[gpu] Quaternion.setFromEuler: unknown order ' + euler._order);
    }
    if (update !== false) this._onChangeCallback();
    return this;
  }

  /** axis must be normalized; angle in radians. */
  setFromAxisAngle(axis: Vector3, angle: number): this {
    const half = angle / 2;
    const s = Math.sin(half);
    this._x = axis.x * s;
    this._y = axis.y * s;
    this._z = axis.z * s;
    this._w = Math.cos(half);
    this._onChangeCallback();
    return this;
  }

  /** From the upper 3x3 of m, which must be a pure (unscaled) rotation. */
  setFromRotationMatrix(m: Matrix4): this {
    const te = m.elements;
    const m11 = te[0];
    const m12 = te[4];
    const m13 = te[8];
    const m21 = te[1];
    const m22 = te[5];
    const m23 = te[9];
    const m31 = te[2];
    const m32 = te[6];
    const m33 = te[10];
    const trace = m11 + m22 + m33;
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1);
      this._w = 0.25 / s;
      this._x = (m32 - m23) * s;
      this._y = (m13 - m31) * s;
      this._z = (m21 - m12) * s;
    } else if (m11 > m22 && m11 > m33) {
      const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
      this._w = (m32 - m23) / s;
      this._x = 0.25 * s;
      this._y = (m12 + m21) / s;
      this._z = (m13 + m31) / s;
    } else if (m22 > m33) {
      const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
      this._w = (m13 - m31) / s;
      this._x = (m12 + m21) / s;
      this._y = 0.25 * s;
      this._z = (m23 + m32) / s;
    } else {
      const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
      this._w = (m21 - m12) / s;
      this._x = (m13 + m31) / s;
      this._y = (m23 + m32) / s;
      this._z = 0.25 * s;
    }
    this._onChangeCallback();
    return this;
  }

  /** Shortest-arc rotation taking unit vector vFrom to unit vector vTo. */
  setFromUnitVectors(vFrom: Vector3, vTo: Vector3): this {
    let r = vFrom.dot(vTo) + 1;
    if (r < 1e-8) {
      // opposite vectors: rotate 180° around any orthogonal axis
      r = 0;
      if (Math.abs(vFrom.x) > Math.abs(vFrom.z)) {
        this._x = -vFrom.y;
        this._y = vFrom.x;
        this._z = 0;
      } else {
        this._x = 0;
        this._y = -vFrom.z;
        this._z = vFrom.y;
      }
      this._w = r;
    } else {
      this._x = vFrom.y * vTo.z - vFrom.z * vTo.y;
      this._y = vFrom.z * vTo.x - vFrom.x * vTo.z;
      this._z = vFrom.x * vTo.y - vFrom.y * vTo.x;
      this._w = r;
    }
    return this.normalize();
  }

  angleTo(q: Quaternion): number {
    const d = this.dot(q);
    return 2 * Math.acos(Math.abs(d < -1 ? -1 : d > 1 ? 1 : d));
  }
  rotateTowards(q: Quaternion, step: number): this {
    const angle = this.angleTo(q);
    if (angle === 0) return this;
    return this.slerp(q, Math.min(1, step / angle));
  }
  identity(): this {
    return this.set(0, 0, 0, 1);
  }
  /** Inverse of a unit quaternion (= conjugate). */
  invert(): this {
    return this.conjugate();
  }
  conjugate(): this {
    this._x *= -1;
    this._y *= -1;
    this._z *= -1;
    this._onChangeCallback();
    return this;
  }
  dot(v: Quaternion): number {
    return this._x * v._x + this._y * v._y + this._z * v._z + this._w * v._w;
  }
  lengthSq(): number {
    return this._x * this._x + this._y * this._y + this._z * this._z + this._w * this._w;
  }
  length(): number {
    return Math.sqrt(this.lengthSq());
  }
  normalize(): this {
    let l = this.length();
    if (l === 0) {
      this._x = 0;
      this._y = 0;
      this._z = 0;
      this._w = 1;
    } else {
      l = 1 / l;
      this._x *= l;
      this._y *= l;
      this._z *= l;
      this._w *= l;
    }
    this._onChangeCallback();
    return this;
  }
  multiply(q: Quaternion): this {
    return this.multiplyQuaternions(this, q);
  }
  premultiply(q: Quaternion): this {
    return this.multiplyQuaternions(q, this);
  }
  multiplyQuaternions(a: Quaternion, b: Quaternion): this {
    const qax = a._x;
    const qay = a._y;
    const qaz = a._z;
    const qaw = a._w;
    const qbx = b._x;
    const qby = b._y;
    const qbz = b._z;
    const qbw = b._w;
    this._x = qax * qbw + qaw * qbx + qay * qbz - qaz * qby;
    this._y = qay * qbw + qaw * qby + qaz * qbx - qax * qbz;
    this._z = qaz * qbw + qaw * qbz + qax * qby - qay * qbx;
    this._w = qaw * qbw - qax * qbx - qay * qby - qaz * qbz;
    this._onChangeCallback();
    return this;
  }
  slerp(qb: Quaternion, t: number): this {
    let x = qb._x;
    let y = qb._y;
    let z = qb._z;
    let w = qb._w;
    let cos = this.dot(qb);
    if (cos < 0) {
      x = -x;
      y = -y;
      z = -z;
      w = -w;
      cos = -cos;
    }
    let ka = 1 - t;
    let kb = t;
    if (cos < 0.9995) {
      const theta = Math.acos(cos);
      const sin = Math.sin(theta);
      ka = Math.sin(ka * theta) / sin;
      kb = Math.sin(kb * theta) / sin;
      this._x = this._x * ka + x * kb;
      this._y = this._y * ka + y * kb;
      this._z = this._z * ka + z * kb;
      this._w = this._w * ka + w * kb;
      this._onChangeCallback();
    } else {
      // nearly parallel: nlerp
      this._x = this._x * ka + x * kb;
      this._y = this._y * ka + y * kb;
      this._z = this._z * ka + z * kb;
      this._w = this._w * ka + w * kb;
      this.normalize();
    }
    return this;
  }
  slerpQuaternions(qa: Quaternion, qb: Quaternion, t: number): this {
    return this.copy(qa).slerp(qb, t);
  }
  /** Uniformly distributed random rotation. */
  random(): this {
    const theta1 = 2 * Math.PI * Math.random();
    const theta2 = 2 * Math.PI * Math.random();
    const x0 = Math.random();
    const r1 = Math.sqrt(1 - x0);
    const r2 = Math.sqrt(x0);
    return this.set(r1 * Math.sin(theta1), r1 * Math.cos(theta1), r2 * Math.sin(theta2), r2 * Math.cos(theta2));
  }
  equals(q: Quaternion): boolean {
    return q._x === this._x && q._y === this._y && q._z === this._z && q._w === this._w;
  }
  fromArray(array: ArrayLike<number>, offset = 0): this {
    this._x = array[offset];
    this._y = array[offset + 1];
    this._z = array[offset + 2];
    this._w = array[offset + 3];
    this._onChangeCallback();
    return this;
  }
  toArray<T extends NumberArray = number[]>(array: T = [] as unknown as T, offset = 0): T {
    array[offset] = this._x;
    array[offset + 1] = this._y;
    array[offset + 2] = this._z;
    array[offset + 3] = this._w;
    return array;
  }
  fromBufferAttribute(attribute: AttributeLike, index: number): this {
    this._x = attribute.getX(index);
    this._y = attribute.getY(index);
    this._z = attribute.getZ(index);
    this._w = attribute.getW(index);
    this._onChangeCallback();
    return this;
  }
  /** @internal Register the change hook (Object3D uses it to keep `rotation` in sync). */
  _onChange(callback: () => void): this {
    this._onChangeCallback = callback;
    return this;
  }
  *[Symbol.iterator](): Generator<number> {
    yield this._x;
    yield this._y;
    yield this._z;
    yield this._w;
  }
}
(Quaternion.prototype as { isQuaternion: boolean }).isQuaternion = true;
