import { Vector3 } from './Vector3';
import { Matrix3 } from './Matrix3';
import type { Matrix4 } from './Matrix4';
import type { Sphere } from './Sphere';
import type { Box3 } from './Box3';

/** Plane n·p + constant = 0 (three.js-compatible API). */
export class Plane {
  declare readonly isPlane: true;
  normal: Vector3;
  declare constant: number;

  constructor(normal = new Vector3(1, 0, 0), constant = 0) {
    this.normal = normal;
    this.constant = constant;
  }

  set(normal: Vector3, constant: number): this {
    this.normal.copy(normal);
    this.constant = constant;
    return this;
  }
  setComponents(x: number, y: number, z: number, w: number): this {
    this.normal.set(x, y, z);
    this.constant = w;
    return this;
  }
  setFromNormalAndCoplanarPoint(normal: Vector3, point: Vector3): this {
    this.normal.copy(normal);
    this.constant = -point.dot(this.normal);
    return this;
  }
  /** Counter-clockwise a, b, c → normal facing the viewer. */
  setFromCoplanarPoints(a: Vector3, b: Vector3, c: Vector3): this {
    const normal = _v1.subVectors(c, b).cross(_v2.subVectors(a, b)).normalize();
    return this.setFromNormalAndCoplanarPoint(normal, a);
  }
  copy(plane: Plane): this {
    this.normal.copy(plane.normal);
    this.constant = plane.constant;
    return this;
  }
  normalize(): this {
    const inverseNormalLength = 1 / this.normal.length();
    this.normal.multiplyScalar(inverseNormalLength);
    this.constant *= inverseNormalLength;
    return this;
  }
  negate(): this {
    this.constant *= -1;
    this.normal.negate();
    return this;
  }
  distanceToPoint(point: Vector3): number {
    return this.normal.dot(point) + this.constant;
  }
  distanceToSphere(sphere: Sphere): number {
    return this.distanceToPoint(sphere.center) - sphere.radius;
  }
  projectPoint(point: Vector3, target: Vector3): Vector3 {
    return target.copy(point).addScaledVector(this.normal, -this.distanceToPoint(point));
  }
  intersectsBox(box: Box3): boolean {
    return box.intersectsPlane(this);
  }
  intersectsSphere(sphere: Sphere): boolean {
    return sphere.intersectsPlane(this);
  }
  coplanarPoint(target: Vector3): Vector3 {
    return target.copy(this.normal).multiplyScalar(-this.constant);
  }
  applyMatrix4(matrix: Matrix4, optionalNormalMatrix?: Matrix3): this {
    const normalMatrix = optionalNormalMatrix || _normalMatrix.getNormalMatrix(matrix);
    const referencePoint = this.coplanarPoint(_v1).applyMatrix4(matrix);
    const normal = this.normal.applyMatrix3(normalMatrix).normalize();
    this.constant = -referencePoint.dot(normal);
    return this;
  }
  translate(offset: Vector3): this {
    this.constant -= offset.dot(this.normal);
    return this;
  }
  equals(plane: Plane): boolean {
    return plane.normal.equals(this.normal) && plane.constant === this.constant;
  }
  clone(): Plane {
    return new Plane().copy(this);
  }
}
(Plane.prototype as { isPlane: boolean }).isPlane = true;

const _v1 = /*@__PURE__*/ new Vector3();
const _v2 = /*@__PURE__*/ new Vector3();
const _normalMatrix = /*@__PURE__*/ new Matrix3();
