import { Vector3 } from './Vector3';
import type { Matrix4 } from './Matrix4';
import type { Sphere } from './Sphere';
import type { Plane } from './Plane';
import type { AttributeLike } from './types';

/** Structural view of a scene object, enough for Box3.setFromObject / expandByObject (meshes only). */
export interface BoundableObject {
  matrixWorld: Matrix4;
  children: BoundableObject[];
  updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void;
  geometry?: {
    boundingBox: Box3 | null;
    computeBoundingBox(): void;
    getAttribute(name: string): AttributeLike | undefined;
  };
  /** InstancedMesh / SkinnedMesh carry their own (instance-aware) bounds. */
  boundingBox?: Box3 | null;
  computeBoundingBox?(): void;
  isInstancedMesh?: boolean;
}

/** Axis-aligned bounding box (three.js-compatible API). Empty = min +Inf, max −Inf. */
export class Box3 {
  declare readonly isBox3: true;
  min: Vector3;
  max: Vector3;

  constructor(min = new Vector3(+Infinity, +Infinity, +Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)) {
    this.min = min;
    this.max = max;
  }

  set(min: Vector3, max: Vector3): this {
    this.min.copy(min);
    this.max.copy(max);
    return this;
  }
  setFromArray(array: ArrayLike<number>): this {
    this.makeEmpty();
    const min = this.min;
    const max = this.max;
    for (let i = 0, il = array.length; i < il; i += 3) {
      const x = array[i];
      const y = array[i + 1];
      const z = array[i + 2];
      if (x < min.x) min.x = x;
      if (y < min.y) min.y = y;
      if (z < min.z) min.z = z;
      if (x > max.x) max.x = x;
      if (y > max.y) max.y = y;
      if (z > max.z) max.z = z;
    }
    return this;
  }
  /** Bounds of a vec3 attribute (plain or interleaved). */
  setFromBufferAttribute(attribute: AttributeLike): this {
    this.makeEmpty();
    const min = this.min;
    const max = this.max;
    for (let i = 0, il = attribute.count; i < il; i++) {
      const x = attribute.getX(i);
      const y = attribute.getY(i);
      const z = attribute.getZ(i);
      if (x < min.x) min.x = x;
      if (y < min.y) min.y = y;
      if (z < min.z) min.z = z;
      if (x > max.x) max.x = x;
      if (y > max.y) max.y = y;
      if (z > max.z) max.z = z;
    }
    return this;
  }
  setFromPoints(points: readonly Vector3[]): this {
    this.makeEmpty();
    for (let i = 0, il = points.length; i < il; i++) this.expandByPoint(points[i]);
    return this;
  }
  setFromCenterAndSize(center: Vector3, size: Vector3): this {
    const hx = size.x * 0.5;
    const hy = size.y * 0.5;
    const hz = size.z * 0.5;
    this.min.set(center.x - hx, center.y - hy, center.z - hz);
    this.max.set(center.x + hx, center.y + hy, center.z + hz);
    return this;
  }
  /** World-space bounds of an object hierarchy (geometry bounds transformed by matrixWorld; precise = per vertex). */
  setFromObject(object: BoundableObject, precise = false): this {
    this.makeEmpty();
    return this.expandByObject(object, precise);
  }
  clone(): Box3 {
    return new Box3().copy(this);
  }
  copy(box: Box3): this {
    this.min.copy(box.min);
    this.max.copy(box.max);
    return this;
  }
  makeEmpty(): this {
    this.min.x = this.min.y = this.min.z = +Infinity;
    this.max.x = this.max.y = this.max.z = -Infinity;
    return this;
  }
  isEmpty(): boolean {
    return this.max.x < this.min.x || this.max.y < this.min.y || this.max.z < this.min.z;
  }
  getCenter(target: Vector3): Vector3 {
    return this.isEmpty() ? target.set(0, 0, 0) : target.addVectors(this.min, this.max).multiplyScalar(0.5);
  }
  getSize(target: Vector3): Vector3 {
    return this.isEmpty() ? target.set(0, 0, 0) : target.subVectors(this.max, this.min);
  }
  expandByPoint(point: Vector3): this {
    this.min.min(point);
    this.max.max(point);
    return this;
  }
  expandByVector(vector: Vector3): this {
    this.min.sub(vector);
    this.max.add(vector);
    return this;
  }
  expandByScalar(scalar: number): this {
    this.min.addScalar(-scalar);
    this.max.addScalar(scalar);
    return this;
  }
  expandByObject(object: BoundableObject, precise = false): this {
    object.updateWorldMatrix(false, false);
    const geometry = object.geometry;
    if (geometry !== undefined) {
      const position = geometry.getAttribute('position');
      if (precise && position !== undefined && object.isInstancedMesh !== true) {
        const m = object.matrixWorld;
        for (let i = 0, l = position.count; i < l; i++) {
          this.expandByPoint(_vector.fromBufferAttribute(position, i).applyMatrix4(m));
        }
      } else {
        if (object.boundingBox !== undefined && object.computeBoundingBox) {
          if (object.boundingBox === null) object.computeBoundingBox();
          _box.copy(object.boundingBox!);
        } else {
          if (geometry.boundingBox === null) geometry.computeBoundingBox();
          _box.copy(geometry.boundingBox!);
        }
        _box.applyMatrix4(object.matrixWorld);
        this.union(_box);
      }
    }
    const children = object.children;
    for (let i = 0, l = children.length; i < l; i++) this.expandByObject(children[i], precise);
    return this;
  }
  containsPoint(point: Vector3): boolean {
    return !(
      point.x < this.min.x || point.x > this.max.x ||
      point.y < this.min.y || point.y > this.max.y ||
      point.z < this.min.z || point.z > this.max.z
    );
  }
  containsBox(box: Box3): boolean {
    return (
      this.min.x <= box.min.x && box.max.x <= this.max.x &&
      this.min.y <= box.min.y && box.max.y <= this.max.y &&
      this.min.z <= box.min.z && box.max.z <= this.max.z
    );
  }
  /** Position of point relative to the box (0..1 inside). */
  getParameter(point: Vector3, target: Vector3): Vector3 {
    return target.set(
      (point.x - this.min.x) / (this.max.x - this.min.x),
      (point.y - this.min.y) / (this.max.y - this.min.y),
      (point.z - this.min.z) / (this.max.z - this.min.z),
    );
  }
  intersectsBox(box: Box3): boolean {
    return !(
      box.max.x < this.min.x || box.min.x > this.max.x ||
      box.max.y < this.min.y || box.min.y > this.max.y ||
      box.max.z < this.min.z || box.min.z > this.max.z
    );
  }
  intersectsSphere(sphere: Sphere): boolean {
    this.clampPoint(sphere.center, _vector);
    return _vector.distanceToSquared(sphere.center) <= sphere.radius * sphere.radius;
  }
  intersectsPlane(plane: Plane): boolean {
    // min/max of the plane distance over the box corners
    let min: number;
    let max: number;
    const n = plane.normal;
    if (n.x > 0) {
      min = n.x * this.min.x;
      max = n.x * this.max.x;
    } else {
      min = n.x * this.max.x;
      max = n.x * this.min.x;
    }
    if (n.y > 0) {
      min += n.y * this.min.y;
      max += n.y * this.max.y;
    } else {
      min += n.y * this.max.y;
      max += n.y * this.min.y;
    }
    if (n.z > 0) {
      min += n.z * this.min.z;
      max += n.z * this.max.z;
    } else {
      min += n.z * this.max.z;
      max += n.z * this.min.z;
    }
    return min <= -plane.constant && max >= -plane.constant;
  }
  clampPoint(point: Vector3, target: Vector3): Vector3 {
    return target.copy(point).clamp(this.min, this.max);
  }
  distanceToPoint(point: Vector3): number {
    return this.clampPoint(point, _vector).distanceTo(point);
  }
  getBoundingSphere(target: Sphere): Sphere {
    if (this.isEmpty()) {
      target.makeEmpty();
    } else {
      this.getCenter(target.center);
      target.radius = this.getSize(_vector).length() * 0.5;
    }
    return target;
  }
  intersect(box: Box3): this {
    this.min.max(box.min);
    this.max.min(box.max);
    if (this.isEmpty()) this.makeEmpty();
    return this;
  }
  union(box: Box3): this {
    this.min.min(box.min);
    this.max.max(box.max);
    return this;
  }
  /** Bounds of the 8 transformed corners. */
  applyMatrix4(matrix: Matrix4): this {
    if (this.isEmpty()) return this;
    const e = matrix.elements;
    const x0 = this.min.x, y0 = this.min.y, z0 = this.min.z;
    const x1 = this.max.x, y1 = this.max.y, z1 = this.max.z;
    // affine fast path: center/extent transform (exact for affine matrices)
    if (e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1) {
      const cx = (x0 + x1) * 0.5, cy = (y0 + y1) * 0.5, cz = (z0 + z1) * 0.5;
      const hx = (x1 - x0) * 0.5, hy = (y1 - y0) * 0.5, hz = (z1 - z0) * 0.5;
      const ncx = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
      const ncy = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
      const ncz = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
      const ex = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
      const ey = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
      const ez = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;
      this.min.set(ncx - ex, ncy - ey, ncz - ez);
      this.max.set(ncx + ex, ncy + ey, ncz + ez);
      return this;
    }
    this.makeEmpty();
    for (let i = 0; i < 8; i++) {
      _vector.set(i & 4 ? x1 : x0, i & 2 ? y1 : y0, i & 1 ? z1 : z0).applyMatrix4(matrix);
      this.expandByPoint(_vector);
    }
    return this;
  }
  translate(offset: Vector3): this {
    this.min.add(offset);
    this.max.add(offset);
    return this;
  }
  equals(box: Box3): boolean {
    return box.min.equals(this.min) && box.max.equals(this.max);
  }
}
(Box3.prototype as { isBox3: boolean }).isBox3 = true;

const _vector = /*@__PURE__*/ new Vector3();
const _box = /*@__PURE__*/ new Box3();
