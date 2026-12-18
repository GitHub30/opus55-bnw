import { Quaternion } from './Quaternion';
import { Matrix4 } from './Matrix4';
import type { Vector3 } from './Vector3';
import { clamp } from './MathUtils';

export type EulerOrder = 'XYZ' | 'YXZ' | 'ZXY' | 'ZYX' | 'YZX' | 'XZY';

function _noop(): void {}

/**
 * Euler angles in radians, applied as intrinsic rotations in `order` (three.js-compatible API).
 * Components live in `_x/_y/_z/_order`; the public accessors fire the onChange hook.
 */
export class Euler {
  declare readonly isEuler: true;
  static DEFAULT_ORDER: EulerOrder = 'XYZ';

  /** @internal */ declare _x: number;
  /** @internal */ declare _y: number;
  /** @internal */ declare _z: number;
  /** @internal */ declare _order: EulerOrder;
  /** @internal */ _onChangeCallback: () => void = _noop;

  constructor(x = 0, y = 0, z = 0, order: EulerOrder = Euler.DEFAULT_ORDER) {
    this._x = x;
    this._y = y;
    this._z = z;
    this._order = order;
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
  get order(): EulerOrder {
    return this._order;
  }
  set order(value: EulerOrder) {
    this._order = value;
    this._onChangeCallback();
  }

  set(x: number, y: number, z: number, order: EulerOrder = this._order): this {
    this._x = x;
    this._y = y;
    this._z = z;
    this._order = order;
    this._onChangeCallback();
    return this;
  }
  clone(): Euler {
    return new Euler(this._x, this._y, this._z, this._order);
  }
  copy(euler: Euler): this {
    this._x = euler._x;
    this._y = euler._y;
    this._z = euler._z;
    this._order = euler._order;
    this._onChangeCallback();
    return this;
  }

  /** From the upper 3x3 of m (must be unscaled). `update === false` skips the onChange hook. */
  setFromRotationMatrix(m: Matrix4, order: EulerOrder = this._order, update = true): this {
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
    // Gimbal-lock threshold on the middle axis.
    const LOCK = 0.9999999;
    switch (order) {
      case 'XYZ':
        this._y = Math.asin(clamp(m13, -1, 1));
        if (Math.abs(m13) < LOCK) {
          this._x = Math.atan2(-m23, m33);
          this._z = Math.atan2(-m12, m11);
        } else {
          this._x = Math.atan2(m32, m22);
          this._z = 0;
        }
        break;
      case 'YXZ':
        this._x = Math.asin(-clamp(m23, -1, 1));
        if (Math.abs(m23) < LOCK) {
          this._y = Math.atan2(m13, m33);
          this._z = Math.atan2(m21, m22);
        } else {
          this._y = Math.atan2(-m31, m11);
          this._z = 0;
        }
        break;
      case 'ZXY':
        this._x = Math.asin(clamp(m32, -1, 1));
        if (Math.abs(m32) < LOCK) {
          this._y = Math.atan2(-m31, m33);
          this._z = Math.atan2(-m12, m22);
        } else {
          this._y = 0;
          this._z = Math.atan2(m21, m11);
        }
        break;
      case 'ZYX':
        this._y = Math.asin(-clamp(m31, -1, 1));
        if (Math.abs(m31) < LOCK) {
          this._x = Math.atan2(m32, m33);
          this._z = Math.atan2(m21, m11);
        } else {
          this._x = 0;
          this._z = Math.atan2(-m12, m22);
        }
        break;
      case 'YZX':
        this._z = Math.asin(clamp(m21, -1, 1));
        if (Math.abs(m21) < LOCK) {
          this._x = Math.atan2(-m23, m22);
          this._y = Math.atan2(-m31, m11);
        } else {
          this._x = 0;
          this._y = Math.atan2(m13, m33);
        }
        break;
      case 'XZY':
        this._z = Math.asin(-clamp(m12, -1, 1));
        if (Math.abs(m12) < LOCK) {
          this._x = Math.atan2(m32, m22);
          this._y = Math.atan2(m13, m11);
        } else {
          this._x = Math.atan2(-m23, m33);
          this._y = 0;
        }
        break;
      default:
        if (import.meta.env?.DEV) console.warn('[gpu] Euler.setFromRotationMatrix: unknown order ' + order);
    }
    this._order = order;
    if (update !== false) this._onChangeCallback();
    return this;
  }

  setFromQuaternion(q: Quaternion, order?: EulerOrder, update?: boolean): this {
    _matrix.makeRotationFromQuaternion(q);
    return this.setFromRotationMatrix(_matrix, order, update);
  }

  setFromVector3(v: Vector3, order: EulerOrder = this._order): this {
    return this.set(v.x, v.y, v.z, order);
  }

  /** Re-express the same rotation in another order (may lose precision near gimbal lock). */
  reorder(newOrder: EulerOrder): this {
    _quaternion.setFromEuler(this);
    return this.setFromQuaternion(_quaternion, newOrder);
  }

  equals(euler: Euler): boolean {
    return euler._x === this._x && euler._y === this._y && euler._z === this._z && euler._order === this._order;
  }
  fromArray(array: [number, number, number, EulerOrder?] | ArrayLike<number | string>): this {
    this._x = array[0] as number;
    this._y = array[1] as number;
    this._z = array[2] as number;
    if (array[3] !== undefined) this._order = array[3] as EulerOrder;
    this._onChangeCallback();
    return this;
  }
  toArray(array: Array<number | string> = [], offset = 0): Array<number | string> {
    array[offset] = this._x;
    array[offset + 1] = this._y;
    array[offset + 2] = this._z;
    array[offset + 3] = this._order;
    return array;
  }
  /** @internal */
  _onChange(callback: () => void): this {
    this._onChangeCallback = callback;
    return this;
  }
  *[Symbol.iterator](): Generator<number | string> {
    yield this._x;
    yield this._y;
    yield this._z;
    yield this._order;
  }
}
(Euler.prototype as { isEuler: boolean }).isEuler = true;

const _matrix = /*@__PURE__*/ new Matrix4();
const _quaternion = /*@__PURE__*/ new Quaternion();
