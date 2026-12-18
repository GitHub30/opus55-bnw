import { Vector3 } from './Vector3';
import type { Matrix3 } from './Matrix3';
import type { Quaternion } from './Quaternion';
import type { Euler } from './Euler';
import type { NumberArray } from './types';

/**
 * 4x4 matrix, column-major `elements: number[]` (three.js-compatible API; `set()` takes row-major arguments).
 *
 * PROJECTION CONVENTION: makePerspective / makeOrthographic build WebGPU clip-space matrices with REVERSED-Z:
 * clip x/y in [-w, w], clip z in [0, w] with the NEAR plane at depth 1 and the FAR plane at depth 0
 * (depth test "greater", depth clear 0). They take no coordinate-system / reversed-depth arguments.
 */
export class Matrix4 {
  declare readonly isMatrix4: true;
  declare elements: number[];

  constructor(
    n11?: number,
    n12?: number,
    n13?: number,
    n14?: number,
    n21?: number,
    n22?: number,
    n23?: number,
    n24?: number,
    n31?: number,
    n32?: number,
    n33?: number,
    n34?: number,
    n41?: number,
    n42?: number,
    n43?: number,
    n44?: number,
  ) {
    this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    if (n11 !== undefined) {
      this.set(n11, n12!, n13!, n14!, n21!, n22!, n23!, n24!, n31!, n32!, n33!, n34!, n41!, n42!, n43!, n44!);
    }
  }

  set(
    n11: number,
    n12: number,
    n13: number,
    n14: number,
    n21: number,
    n22: number,
    n23: number,
    n24: number,
    n31: number,
    n32: number,
    n33: number,
    n34: number,
    n41: number,
    n42: number,
    n43: number,
    n44: number,
  ): this {
    const te = this.elements;
    te[0] = n11;
    te[4] = n12;
    te[8] = n13;
    te[12] = n14;
    te[1] = n21;
    te[5] = n22;
    te[9] = n23;
    te[13] = n24;
    te[2] = n31;
    te[6] = n32;
    te[10] = n33;
    te[14] = n34;
    te[3] = n41;
    te[7] = n42;
    te[11] = n43;
    te[15] = n44;
    return this;
  }
  identity(): this {
    return this.set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  }
  clone(): Matrix4 {
    return new Matrix4().fromArray(this.elements);
  }
  copy(m: Matrix4): this {
    const te = this.elements;
    const me = m.elements;
    te[0] = me[0];
    te[1] = me[1];
    te[2] = me[2];
    te[3] = me[3];
    te[4] = me[4];
    te[5] = me[5];
    te[6] = me[6];
    te[7] = me[7];
    te[8] = me[8];
    te[9] = me[9];
    te[10] = me[10];
    te[11] = me[11];
    te[12] = me[12];
    te[13] = me[13];
    te[14] = me[14];
    te[15] = me[15];
    return this;
  }
  copyPosition(m: Matrix4): this {
    const te = this.elements;
    const me = m.elements;
    te[12] = me[12];
    te[13] = me[13];
    te[14] = me[14];
    return this;
  }
  setFromMatrix3(m: Matrix3): this {
    const me = m.elements;
    return this.set(me[0], me[3], me[6], 0, me[1], me[4], me[7], 0, me[2], me[5], me[8], 0, 0, 0, 0, 1);
  }
  extractBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this {
    if (this.determinantAffine() === 0) {
      xAxis.set(1, 0, 0);
      yAxis.set(0, 1, 0);
      zAxis.set(0, 0, 1);
      return this;
    }
    xAxis.setFromMatrixColumn(this, 0);
    yAxis.setFromMatrixColumn(this, 1);
    zAxis.setFromMatrixColumn(this, 2);
    return this;
  }
  makeBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this {
    return this.set(xAxis.x, yAxis.x, zAxis.x, 0, xAxis.y, yAxis.y, zAxis.y, 0, xAxis.z, yAxis.z, zAxis.z, 0, 0, 0, 0, 1);
  }
  /** Rotation part of m (columns normalized, no translation). Identity when m is singular. */
  extractRotation(m: Matrix4): this {
    if (m.determinantAffine() === 0) return this.identity();
    const te = this.elements;
    const me = m.elements;
    const sx = 1 / Math.sqrt(me[0] * me[0] + me[1] * me[1] + me[2] * me[2]);
    const sy = 1 / Math.sqrt(me[4] * me[4] + me[5] * me[5] + me[6] * me[6]);
    const sz = 1 / Math.sqrt(me[8] * me[8] + me[9] * me[9] + me[10] * me[10]);
    te[0] = me[0] * sx;
    te[1] = me[1] * sx;
    te[2] = me[2] * sx;
    te[3] = 0;
    te[4] = me[4] * sy;
    te[5] = me[5] * sy;
    te[6] = me[6] * sy;
    te[7] = 0;
    te[8] = me[8] * sz;
    te[9] = me[9] * sz;
    te[10] = me[10] * sz;
    te[11] = 0;
    te[12] = 0;
    te[13] = 0;
    te[14] = 0;
    te[15] = 1;
    return this;
  }
  makeRotationFromEuler(euler: Euler): this {
    const te = this.elements;
    const x = euler._x;
    const y = euler._y;
    const z = euler._z;
    const a = Math.cos(x), b = Math.sin(x);
    const c = Math.cos(y), d = Math.sin(y);
    const e = Math.cos(z), f = Math.sin(z);
    switch (euler._order) {
      case 'XYZ': {
        // Rx * Ry * Rz
        const ae = a * e, af = a * f, be = b * e, bf = b * f;
        te[0] = c * e;
        te[4] = -c * f;
        te[8] = d;
        te[1] = af + be * d;
        te[5] = ae - bf * d;
        te[9] = -b * c;
        te[2] = bf - ae * d;
        te[6] = be + af * d;
        te[10] = a * c;
        break;
      }
      case 'YXZ': {
        // Ry * Rx * Rz
        const ce = c * e, cf = c * f, de = d * e, df = d * f;
        te[0] = ce + df * b;
        te[4] = de * b - cf;
        te[8] = a * d;
        te[1] = a * f;
        te[5] = a * e;
        te[9] = -b;
        te[2] = cf * b - de;
        te[6] = df + ce * b;
        te[10] = a * c;
        break;
      }
      case 'ZXY': {
        // Rz * Rx * Ry
        const ce = c * e, cf = c * f, de = d * e, df = d * f;
        te[0] = ce - df * b;
        te[4] = -a * f;
        te[8] = de + cf * b;
        te[1] = cf + de * b;
        te[5] = a * e;
        te[9] = df - ce * b;
        te[2] = -a * d;
        te[6] = b;
        te[10] = a * c;
        break;
      }
      case 'ZYX': {
        // Rz * Ry * Rx
        const ae = a * e, af = a * f, be = b * e, bf = b * f;
        te[0] = c * e;
        te[4] = be * d - af;
        te[8] = ae * d + bf;
        te[1] = c * f;
        te[5] = bf * d + ae;
        te[9] = af * d - be;
        te[2] = -d;
        te[6] = b * c;
        te[10] = a * c;
        break;
      }
      case 'YZX': {
        // Ry * Rz * Rx
        const ac = a * c, ad = a * d, bc = b * c, bd = b * d;
        te[0] = c * e;
        te[4] = bd - ac * f;
        te[8] = bc * f + ad;
        te[1] = f;
        te[5] = a * e;
        te[9] = -b * e;
        te[2] = -d * e;
        te[6] = ad * f + bc;
        te[10] = ac - bd * f;
        break;
      }
      case 'XZY': {
        // Rx * Rz * Ry
        const ac = a * c, ad = a * d, bc = b * c, bd = b * d;
        te[0] = c * e;
        te[4] = -f;
        te[8] = d * e;
        te[1] = ac * f + bd;
        te[5] = a * e;
        te[9] = ad * f - bc;
        te[2] = bc * f - ad;
        te[6] = b * e;
        te[10] = bd * f + ac;
        break;
      }
    }
    te[3] = 0;
    te[7] = 0;
    te[11] = 0;
    te[12] = 0;
    te[13] = 0;
    te[14] = 0;
    te[15] = 1;
    return this;
  }
  makeRotationFromQuaternion(q: Quaternion): this {
    return this.compose(_zero, q, _one);
  }
  /**
   * Rotation whose +Z axis points from target to eye (only the upper 3x3 is written). Object3D.lookAt uses
   * (eye, target) for cameras/lights (which look down −Z) and (target, eye) for other objects (+Z forward).
   */
  lookAt(eye: Vector3, target: Vector3, up: Vector3): this {
    const te = this.elements;
    _z.subVectors(eye, target);
    if (_z.lengthSq() === 0) _z.z = 1; // eye and target coincide
    _z.normalize();
    _x.crossVectors(up, _z);
    if (_x.lengthSq() === 0) {
      // up and z are parallel: nudge z
      if (Math.abs(up.z) === 1) _z.x += 0.0001;
      else _z.z += 0.0001;
      _z.normalize();
      _x.crossVectors(up, _z);
    }
    _x.normalize();
    _y.crossVectors(_z, _x);
    te[0] = _x.x;
    te[4] = _y.x;
    te[8] = _z.x;
    te[1] = _x.y;
    te[5] = _y.y;
    te[9] = _z.y;
    te[2] = _x.z;
    te[6] = _y.z;
    te[10] = _z.z;
    return this;
  }
  multiply(m: Matrix4): this {
    return this.multiplyMatrices(this, m);
  }
  premultiply(m: Matrix4): this {
    return this.multiplyMatrices(m, this);
  }
  multiplyMatrices(a: Matrix4, b: Matrix4): this {
    const ae = a.elements;
    const be = b.elements;
    const te = this.elements;
    const a11 = ae[0], a12 = ae[4], a13 = ae[8], a14 = ae[12];
    const a21 = ae[1], a22 = ae[5], a23 = ae[9], a24 = ae[13];
    const a31 = ae[2], a32 = ae[6], a33 = ae[10], a34 = ae[14];
    const a41 = ae[3], a42 = ae[7], a43 = ae[11], a44 = ae[15];
    const b11 = be[0], b12 = be[4], b13 = be[8], b14 = be[12];
    const b21 = be[1], b22 = be[5], b23 = be[9], b24 = be[13];
    const b31 = be[2], b32 = be[6], b33 = be[10], b34 = be[14];
    const b41 = be[3], b42 = be[7], b43 = be[11], b44 = be[15];
    if (a41 === 0 && a42 === 0 && a43 === 0 && a44 === 1 && b41 === 0 && b42 === 0 && b43 === 0 && b44 === 1) {
      // Both affine (the common scene-graph case): the dropped terms are exact zeros, so the result is identical.
      te[0] = a11 * b11 + a12 * b21 + a13 * b31;
      te[1] = a21 * b11 + a22 * b21 + a23 * b31;
      te[2] = a31 * b11 + a32 * b21 + a33 * b31;
      te[3] = 0;
      te[4] = a11 * b12 + a12 * b22 + a13 * b32;
      te[5] = a21 * b12 + a22 * b22 + a23 * b32;
      te[6] = a31 * b12 + a32 * b22 + a33 * b32;
      te[7] = 0;
      te[8] = a11 * b13 + a12 * b23 + a13 * b33;
      te[9] = a21 * b13 + a22 * b23 + a23 * b33;
      te[10] = a31 * b13 + a32 * b23 + a33 * b33;
      te[11] = 0;
      te[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14;
      te[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24;
      te[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34;
      te[15] = 1;
      return this;
    }
    te[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
    te[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
    te[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
    te[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
    te[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
    te[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
    te[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
    te[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
    te[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
    te[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
    te[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
    te[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
    te[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
    te[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
    te[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
    te[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
    return this;
  }
  /**
   * this = a * b for affine matrices (bottom rows 0,0,0,1). Faster than multiplyMatrices; used by the scene graph
   * when both matrices are known to be affine.
   */
  multiplyAffine(a: Matrix4, b: Matrix4): this {
    const ae = a.elements;
    const be = b.elements;
    const te = this.elements;
    const a11 = ae[0], a12 = ae[4], a13 = ae[8], a14 = ae[12];
    const a21 = ae[1], a22 = ae[5], a23 = ae[9], a24 = ae[13];
    const a31 = ae[2], a32 = ae[6], a33 = ae[10], a34 = ae[14];
    const b11 = be[0], b12 = be[4], b13 = be[8], b14 = be[12];
    const b21 = be[1], b22 = be[5], b23 = be[9], b24 = be[13];
    const b31 = be[2], b32 = be[6], b33 = be[10], b34 = be[14];
    te[0] = a11 * b11 + a12 * b21 + a13 * b31;
    te[4] = a11 * b12 + a12 * b22 + a13 * b32;
    te[8] = a11 * b13 + a12 * b23 + a13 * b33;
    te[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14;
    te[1] = a21 * b11 + a22 * b21 + a23 * b31;
    te[5] = a21 * b12 + a22 * b22 + a23 * b32;
    te[9] = a21 * b13 + a22 * b23 + a23 * b33;
    te[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24;
    te[2] = a31 * b11 + a32 * b21 + a33 * b31;
    te[6] = a31 * b12 + a32 * b22 + a33 * b32;
    te[10] = a31 * b13 + a32 * b23 + a33 * b33;
    te[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34;
    te[3] = 0;
    te[7] = 0;
    te[11] = 0;
    te[15] = 1;
    return this;
  }
  multiplyScalar(s: number): this {
    const te = this.elements;
    for (let i = 0; i < 16; i++) te[i] *= s;
    return this;
  }
  determinant(): number {
    const te = this.elements;
    const n11 = te[0], n12 = te[4], n13 = te[8], n14 = te[12];
    const n21 = te[1], n22 = te[5], n23 = te[9], n24 = te[13];
    const n31 = te[2], n32 = te[6], n33 = te[10], n34 = te[14];
    const n41 = te[3], n42 = te[7], n43 = te[11], n44 = te[15];
    // 2x2 minors of the bottom two rows
    const s0 = n31 * n42 - n32 * n41;
    const s1 = n31 * n43 - n33 * n41;
    const s2 = n31 * n44 - n34 * n41;
    const s3 = n32 * n43 - n33 * n42;
    const s4 = n32 * n44 - n34 * n42;
    const s5 = n33 * n44 - n34 * n43;
    return (
      n11 * (n22 * s5 - n23 * s4 + n24 * s3) -
      n12 * (n21 * s5 - n23 * s2 + n24 * s1) +
      n13 * (n21 * s4 - n22 * s2 + n24 * s0) -
      n14 * (n21 * s3 - n22 * s1 + n23 * s0)
    );
  }
  /** Determinant of the upper-left 3x3. */
  determinantAffine(): number {
    const te = this.elements;
    const n11 = te[0], n12 = te[4], n13 = te[8];
    const n21 = te[1], n22 = te[5], n23 = te[9];
    const n31 = te[2], n32 = te[6], n33 = te[10];
    return n11 * (n22 * n33 - n23 * n32) - n12 * (n21 * n33 - n23 * n31) + n13 * (n21 * n32 - n22 * n31);
  }
  transpose(): this {
    const te = this.elements;
    let t: number;
    t = te[1]; te[1] = te[4]; te[4] = t;
    t = te[2]; te[2] = te[8]; te[8] = t;
    t = te[6]; te[6] = te[9]; te[9] = t;
    t = te[3]; te[3] = te[12]; te[12] = t;
    t = te[7]; te[7] = te[13]; te[13] = t;
    t = te[11]; te[11] = te[14]; te[14] = t;
    return this;
  }
  setPosition(x: number | Vector3, y?: number, z?: number): this {
    const te = this.elements;
    if (typeof x === 'number') {
      te[12] = x;
      te[13] = y!;
      te[14] = z!;
    } else {
      te[12] = x.x;
      te[13] = x.y;
      te[14] = x.z;
    }
    return this;
  }
  /** In-place inverse (all zeros when singular). */
  invert(): this {
    const te = this.elements;
    const n11 = te[0], n21 = te[1], n31 = te[2], n41 = te[3];
    const n12 = te[4], n22 = te[5], n32 = te[6], n42 = te[7];
    const n13 = te[8], n23 = te[9], n33 = te[10], n43 = te[11];
    const n14 = te[12], n24 = te[13], n34 = te[14], n44 = te[15];
    // 2x2 minors of the left two columns (s*) and right two columns (c*)
    const s0 = n11 * n22 - n21 * n12;
    const s1 = n11 * n32 - n31 * n12;
    const s2 = n11 * n42 - n41 * n12;
    const s3 = n21 * n32 - n31 * n22;
    const s4 = n21 * n42 - n41 * n22;
    const s5 = n31 * n42 - n41 * n32;
    const c5 = n33 * n44 - n43 * n34;
    const c4 = n23 * n44 - n43 * n24;
    const c3 = n23 * n34 - n33 * n24;
    const c2 = n13 * n44 - n43 * n14;
    const c1 = n13 * n34 - n33 * n14;
    const c0 = n13 * n24 - n23 * n14;
    const det = s0 * c5 - s1 * c4 + s2 * c3 + s3 * c2 - s4 * c1 + s5 * c0;
    if (det === 0) return this.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    const inv = 1 / det;
    te[0] = (n22 * c5 - n32 * c4 + n42 * c3) * inv;
    te[1] = (-n21 * c5 + n31 * c4 - n41 * c3) * inv;
    te[2] = (n24 * s5 - n34 * s4 + n44 * s3) * inv;
    te[3] = (-n23 * s5 + n33 * s4 - n43 * s3) * inv;
    te[4] = (-n12 * c5 + n32 * c2 - n42 * c1) * inv;
    te[5] = (n11 * c5 - n31 * c2 + n41 * c1) * inv;
    te[6] = (-n14 * s5 + n34 * s2 - n44 * s1) * inv;
    te[7] = (n13 * s5 - n33 * s2 + n43 * s1) * inv;
    te[8] = (n12 * c4 - n22 * c2 + n42 * c0) * inv;
    te[9] = (-n11 * c4 + n21 * c2 - n41 * c0) * inv;
    te[10] = (n14 * s4 - n24 * s2 + n44 * s0) * inv;
    te[11] = (-n13 * s4 + n23 * s2 - n43 * s0) * inv;
    te[12] = (-n12 * c3 + n22 * c1 - n32 * c0) * inv;
    te[13] = (n11 * c3 - n21 * c1 + n31 * c0) * inv;
    te[14] = (-n14 * s3 + n24 * s1 - n34 * s0) * inv;
    te[15] = (n13 * s3 - n23 * s1 + n33 * s0) * inv;
    return this;
  }
  /** Post-multiply by a scale (scales the basis columns). */
  scale(v: Vector3): this {
    const te = this.elements;
    const x = v.x;
    const y = v.y;
    const z = v.z;
    te[0] *= x;
    te[4] *= y;
    te[8] *= z;
    te[1] *= x;
    te[5] *= y;
    te[9] *= z;
    te[2] *= x;
    te[6] *= y;
    te[10] *= z;
    te[3] *= x;
    te[7] *= y;
    te[11] *= z;
    return this;
  }
  getMaxScaleOnAxis(): number {
    const te = this.elements;
    const sx = te[0] * te[0] + te[1] * te[1] + te[2] * te[2];
    const sy = te[4] * te[4] + te[5] * te[5] + te[6] * te[6];
    const sz = te[8] * te[8] + te[9] * te[9] + te[10] * te[10];
    return Math.sqrt(Math.max(sx, sy, sz));
  }
  makeTranslation(x: number | Vector3, y?: number, z?: number): this {
    if (typeof x === 'number') return this.set(1, 0, 0, x, 0, 1, 0, y!, 0, 0, 1, z!, 0, 0, 0, 1);
    return this.set(1, 0, 0, x.x, 0, 1, 0, x.y, 0, 0, 1, x.z, 0, 0, 0, 1);
  }
  makeRotationX(theta: number): this {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return this.set(1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1);
  }
  makeRotationY(theta: number): this {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return this.set(c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, 0, 0, 1);
  }
  makeRotationZ(theta: number): this {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return this.set(c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  }
  /** Rotation of `angle` radians around the (normalized) axis (Rodrigues). */
  makeRotationAxis(axis: Vector3, angle: number): this {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const t = 1 - c;
    const x = axis.x;
    const y = axis.y;
    const z = axis.z;
    const tx = t * x;
    const ty = t * y;
    return this.set(
      tx * x + c, tx * y - s * z, tx * z + s * y, 0,
      tx * y + s * z, ty * y + c, ty * z - s * x, 0,
      tx * z - s * y, ty * z + s * x, t * z * z + c, 0,
      0, 0, 0, 1,
    );
  }
  makeScale(x: number, y: number, z: number): this {
    return this.set(x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1);
  }
  makeShear(xy: number, xz: number, yx: number, yz: number, zx: number, zy: number): this {
    return this.set(1, yx, zx, 0, xy, 1, zy, 0, xz, yz, 1, 0, 0, 0, 0, 1);
  }
  /** T * R * S. */
  compose(position: Vector3, quaternion: Quaternion, scale: Vector3): this {
    const te = this.elements;
    const x = quaternion._x;
    const y = quaternion._y;
    const z = quaternion._z;
    const w = quaternion._w;
    const x2 = x + x;
    const y2 = y + y;
    const z2 = z + z;
    const xx = x * x2;
    const xy = x * y2;
    const xz = x * z2;
    const yy = y * y2;
    const yz = y * z2;
    const zz = z * z2;
    const wx = w * x2;
    const wy = w * y2;
    const wz = w * z2;
    const sx = scale.x;
    const sy = scale.y;
    const sz = scale.z;
    te[0] = (1 - (yy + zz)) * sx;
    te[1] = (xy + wz) * sx;
    te[2] = (xz - wy) * sx;
    te[3] = 0;
    te[4] = (xy - wz) * sy;
    te[5] = (1 - (xx + zz)) * sy;
    te[6] = (yz + wx) * sy;
    te[7] = 0;
    te[8] = (xz + wy) * sz;
    te[9] = (yz - wx) * sz;
    te[10] = (1 - (xx + yy)) * sz;
    te[11] = 0;
    te[12] = position.x;
    te[13] = position.y;
    te[14] = position.z;
    te[15] = 1;
    return this;
  }
  /**
   * Inverse of compose(). A negative determinant is attributed to scale.x. A singular upper 3x3 yields
   * scale (1,1,1) and the identity rotation.
   */
  decompose(position: Vector3, quaternion: Quaternion, scale: Vector3): this {
    const te = this.elements;
    position.x = te[12];
    position.y = te[13];
    position.z = te[14];
    const det = this.determinantAffine();
    if (det === 0) {
      scale.set(1, 1, 1);
      quaternion.identity();
      return this;
    }
    let sx = Math.sqrt(te[0] * te[0] + te[1] * te[1] + te[2] * te[2]);
    const sy = Math.sqrt(te[4] * te[4] + te[5] * te[5] + te[6] * te[6]);
    const sz = Math.sqrt(te[8] * te[8] + te[9] * te[9] + te[10] * te[10]);
    if (det < 0) sx = -sx;
    const me = _m1.elements;
    const ix = 1 / sx;
    const iy = 1 / sy;
    const iz = 1 / sz;
    me[0] = te[0] * ix;
    me[1] = te[1] * ix;
    me[2] = te[2] * ix;
    me[4] = te[4] * iy;
    me[5] = te[5] * iy;
    me[6] = te[6] * iy;
    me[8] = te[8] * iz;
    me[9] = te[9] * iz;
    me[10] = te[10] * iz;
    quaternion.setFromRotationMatrix(_m1);
    scale.x = sx;
    scale.y = sy;
    scale.z = sz;
    return this;
  }
  /**
   * Off-axis perspective projection, WebGPU clip space with REVERSED-Z (near → depth 1, far → depth 0):
   *   z_clip = near/(far-near) * z_view + far*near/(far-near),  w_clip = -z_view.
   */
  makePerspective(left: number, right: number, top: number, bottom: number, near: number, far: number): this {
    const te = this.elements;
    const x = (2 * near) / (right - left);
    const y = (2 * near) / (top - bottom);
    const a = (right + left) / (right - left);
    const b = (top + bottom) / (top - bottom);
    const c = near / (far - near);
    const d = (far * near) / (far - near);
    te[0] = x;
    te[4] = 0;
    te[8] = a;
    te[12] = 0;
    te[1] = 0;
    te[5] = y;
    te[9] = b;
    te[13] = 0;
    te[2] = 0;
    te[6] = 0;
    te[10] = c;
    te[14] = d;
    te[3] = 0;
    te[7] = 0;
    te[11] = -1;
    te[15] = 0;
    return this;
  }
  /**
   * Orthographic projection, WebGPU clip space with REVERSED-Z: z_ndc = (z_view + far) / (far - near)
   * (z_view = -near → 1, z_view = -far → 0).
   */
  makeOrthographic(left: number, right: number, top: number, bottom: number, near: number, far: number): this {
    const te = this.elements;
    const w = 1 / (right - left);
    const h = 1 / (top - bottom);
    const p = 1 / (far - near);
    te[0] = 2 * w;
    te[4] = 0;
    te[8] = 0;
    te[12] = -(right + left) * w;
    te[1] = 0;
    te[5] = 2 * h;
    te[9] = 0;
    te[13] = -(top + bottom) * h;
    te[2] = 0;
    te[6] = 0;
    te[10] = p;
    te[14] = far * p;
    te[3] = 0;
    te[7] = 0;
    te[11] = 0;
    te[15] = 1;
    return this;
  }
  equals(matrix: Matrix4): boolean {
    const te = this.elements;
    const me = matrix.elements;
    for (let i = 0; i < 16; i++) if (te[i] !== me[i]) return false;
    return true;
  }
  fromArray(array: ArrayLike<number>, offset = 0): this {
    const te = this.elements;
    for (let i = 0; i < 16; i++) te[i] = array[i + offset];
    return this;
  }
  toArray<T extends NumberArray = number[]>(array: T = [] as unknown as T, offset = 0): T {
    const te = this.elements;
    array[offset] = te[0];
    array[offset + 1] = te[1];
    array[offset + 2] = te[2];
    array[offset + 3] = te[3];
    array[offset + 4] = te[4];
    array[offset + 5] = te[5];
    array[offset + 6] = te[6];
    array[offset + 7] = te[7];
    array[offset + 8] = te[8];
    array[offset + 9] = te[9];
    array[offset + 10] = te[10];
    array[offset + 11] = te[11];
    array[offset + 12] = te[12];
    array[offset + 13] = te[13];
    array[offset + 14] = te[14];
    array[offset + 15] = te[15];
    return array;
  }
}
(Matrix4.prototype as { isMatrix4: boolean }).isMatrix4 = true;

const _m1 = /*@__PURE__*/ new Matrix4();
const _zero = /*@__PURE__*/ new Vector3(0, 0, 0);
const _one = /*@__PURE__*/ new Vector3(1, 1, 1);
const _x = /*@__PURE__*/ new Vector3();
const _y = /*@__PURE__*/ new Vector3();
const _z = /*@__PURE__*/ new Vector3();
