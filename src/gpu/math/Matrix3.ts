import type { Matrix4 } from './Matrix4';
import type { Vector2 } from './Vector2';
import type { Vector3 } from './Vector3';
import type { NumberArray } from './types';

/** 3x3 matrix, column-major `elements` (three.js-compatible API; `set()` takes row-major arguments). */
export class Matrix3 {
  declare readonly isMatrix3: true;
  declare elements: number[];

  constructor(
    n11?: number,
    n12?: number,
    n13?: number,
    n21?: number,
    n22?: number,
    n23?: number,
    n31?: number,
    n32?: number,
    n33?: number,
  ) {
    this.elements = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    if (n11 !== undefined) this.set(n11, n12!, n13!, n21!, n22!, n23!, n31!, n32!, n33!);
  }

  set(n11: number, n12: number, n13: number, n21: number, n22: number, n23: number, n31: number, n32: number, n33: number): this {
    const te = this.elements;
    te[0] = n11;
    te[1] = n21;
    te[2] = n31;
    te[3] = n12;
    te[4] = n22;
    te[5] = n32;
    te[6] = n13;
    te[7] = n23;
    te[8] = n33;
    return this;
  }
  identity(): this {
    return this.set(1, 0, 0, 0, 1, 0, 0, 0, 1);
  }
  copy(m: Matrix3): this {
    const te = this.elements;
    const me = m.elements;
    for (let i = 0; i < 9; i++) te[i] = me[i];
    return this;
  }
  extractBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this {
    xAxis.setFromMatrix3Column(this, 0);
    yAxis.setFromMatrix3Column(this, 1);
    zAxis.setFromMatrix3Column(this, 2);
    return this;
  }
  /** Upper-left 3x3 of a Matrix4. */
  setFromMatrix4(m: Matrix4): this {
    const me = m.elements;
    return this.set(me[0], me[4], me[8], me[1], me[5], me[9], me[2], me[6], me[10]);
  }
  multiply(m: Matrix3): this {
    return this.multiplyMatrices(this, m);
  }
  premultiply(m: Matrix3): this {
    return this.multiplyMatrices(m, this);
  }
  multiplyMatrices(a: Matrix3, b: Matrix3): this {
    const ae = a.elements;
    const be = b.elements;
    const te = this.elements;
    const a11 = ae[0], a12 = ae[3], a13 = ae[6];
    const a21 = ae[1], a22 = ae[4], a23 = ae[7];
    const a31 = ae[2], a32 = ae[5], a33 = ae[8];
    const b11 = be[0], b12 = be[3], b13 = be[6];
    const b21 = be[1], b22 = be[4], b23 = be[7];
    const b31 = be[2], b32 = be[5], b33 = be[8];
    te[0] = a11 * b11 + a12 * b21 + a13 * b31;
    te[3] = a11 * b12 + a12 * b22 + a13 * b32;
    te[6] = a11 * b13 + a12 * b23 + a13 * b33;
    te[1] = a21 * b11 + a22 * b21 + a23 * b31;
    te[4] = a21 * b12 + a22 * b22 + a23 * b32;
    te[7] = a21 * b13 + a22 * b23 + a23 * b33;
    te[2] = a31 * b11 + a32 * b21 + a33 * b31;
    te[5] = a31 * b12 + a32 * b22 + a33 * b32;
    te[8] = a31 * b13 + a32 * b23 + a33 * b33;
    return this;
  }
  multiplyScalar(s: number): this {
    const te = this.elements;
    for (let i = 0; i < 9; i++) te[i] *= s;
    return this;
  }
  determinant(): number {
    const te = this.elements;
    const a = te[0], b = te[1], c = te[2];
    const d = te[3], e = te[4], f = te[5];
    const g = te[6], h = te[7], i = te[8];
    return a * e * i - a * f * h - b * d * i + b * f * g + c * d * h - c * e * g;
  }
  /** In-place inverse (all zeros when singular). */
  invert(): this {
    const te = this.elements;
    const n11 = te[0], n21 = te[1], n31 = te[2];
    const n12 = te[3], n22 = te[4], n32 = te[5];
    const n13 = te[6], n23 = te[7], n33 = te[8];
    // first column of the adjugate (cofactors of row 1)
    const c11 = n22 * n33 - n32 * n23;
    const c12 = n32 * n13 - n12 * n33;
    const c13 = n12 * n23 - n22 * n13;
    const det = n11 * c11 + n21 * c12 + n31 * c13;
    if (det === 0) return this.set(0, 0, 0, 0, 0, 0, 0, 0, 0);
    const inv = 1 / det;
    te[0] = c11 * inv;
    te[1] = (n31 * n23 - n21 * n33) * inv;
    te[2] = (n21 * n32 - n31 * n22) * inv;
    te[3] = c12 * inv;
    te[4] = (n11 * n33 - n31 * n13) * inv;
    te[5] = (n31 * n12 - n11 * n32) * inv;
    te[6] = c13 * inv;
    te[7] = (n21 * n13 - n11 * n23) * inv;
    te[8] = (n11 * n22 - n21 * n12) * inv;
    return this;
  }
  transpose(): this {
    const m = this.elements;
    let t = m[1];
    m[1] = m[3];
    m[3] = t;
    t = m[2];
    m[2] = m[6];
    m[6] = t;
    t = m[5];
    m[5] = m[7];
    m[7] = t;
    return this;
  }
  /** Inverse-transpose of the upper 3x3 of a model matrix (transforms normals). */
  getNormalMatrix(matrix4: Matrix4): this {
    return this.setFromMatrix4(matrix4).invert().transpose();
  }
  transposeIntoArray(r: NumberArray): this {
    const m = this.elements;
    r[0] = m[0];
    r[1] = m[3];
    r[2] = m[6];
    r[3] = m[1];
    r[4] = m[4];
    r[5] = m[7];
    r[6] = m[2];
    r[7] = m[5];
    r[8] = m[8];
    return this;
  }
  /** UV transform: offset (tx, ty), repeat (sx, sy), rotation (radians) around center (cx, cy). */
  setUvTransform(tx: number, ty: number, sx: number, sy: number, rotation: number, cx: number, cy: number): this {
    const c = Math.cos(rotation);
    const s = Math.sin(rotation);
    return this.set(
      sx * c,
      sx * s,
      -sx * (c * cx + s * cy) + cx + tx,
      -sy * s,
      sy * c,
      -sy * (-s * cx + c * cy) + cy + ty,
      0,
      0,
      1,
    );
  }
  scale(sx: number, sy: number): this {
    return this.premultiply(_m3.makeScale(sx, sy));
  }
  rotate(theta: number): this {
    return this.premultiply(_m3.makeRotation(-theta));
  }
  translate(tx: number, ty: number): this {
    return this.premultiply(_m3.makeTranslation(tx, ty));
  }
  makeTranslation(x: number | Vector2, y?: number): this {
    if (typeof x === 'number') this.set(1, 0, x, 0, 1, y!, 0, 0, 1);
    else this.set(1, 0, x.x, 0, 1, x.y, 0, 0, 1);
    return this;
  }
  /** Counter-clockwise rotation by theta (radians). */
  makeRotation(theta: number): this {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return this.set(c, -s, 0, s, c, 0, 0, 0, 1);
  }
  makeScale(x: number, y: number): this {
    return this.set(x, 0, 0, 0, y, 0, 0, 0, 1);
  }
  equals(matrix: Matrix3): boolean {
    const te = this.elements;
    const me = matrix.elements;
    for (let i = 0; i < 9; i++) if (te[i] !== me[i]) return false;
    return true;
  }
  fromArray(array: ArrayLike<number>, offset = 0): this {
    const te = this.elements;
    for (let i = 0; i < 9; i++) te[i] = array[i + offset];
    return this;
  }
  toArray<T extends NumberArray = number[]>(array: T = [] as unknown as T, offset = 0): T {
    const te = this.elements;
    for (let i = 0; i < 9; i++) array[offset + i] = te[i];
    return array;
  }
  clone(): Matrix3 {
    return new Matrix3().fromArray(this.elements);
  }
}
(Matrix3.prototype as { isMatrix3: boolean }).isMatrix3 = true;

const _m3 = /*@__PURE__*/ new Matrix3();
