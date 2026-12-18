import { Vector3 } from './Vector3';
import { Sphere } from './Sphere';
import { Plane } from './Plane';
import type { Matrix4 } from './Matrix4';
import type { Box3 } from './Box3';

/** Object with a bounding sphere source, enough for Frustum.intersectsObject. */
export interface CullableObject {
  matrixWorld: Matrix4;
  /** InstancedMesh / SkinnedMesh: object-level bounds (computed on demand when null). */
  boundingSphere?: Sphere | null;
  computeBoundingSphere?(): void;
  geometry?: { boundingSphere: Sphere | null; computeBoundingSphere(): void };
}

/**
 * Six clip planes (normals pointing inside), three.js-compatible API.
 * setFromProjectionMatrix assumes the engine's WebGPU clip space: 0 <= z <= w (reversed-Z: plane 4 = far
 * (z >= 0), plane 5 = near (z <= w)). Planes 0..3 = right, left, bottom, top.
 */
export class Frustum {
  planes: [Plane, Plane, Plane, Plane, Plane, Plane];

  constructor(p0 = new Plane(), p1 = new Plane(), p2 = new Plane(), p3 = new Plane(), p4 = new Plane(), p5 = new Plane()) {
    this.planes = [p0, p1, p2, p3, p4, p5];
  }

  set(p0: Plane, p1: Plane, p2: Plane, p3: Plane, p4: Plane, p5: Plane): this {
    const planes = this.planes;
    planes[0].copy(p0);
    planes[1].copy(p1);
    planes[2].copy(p2);
    planes[3].copy(p3);
    planes[4].copy(p4);
    planes[5].copy(p5);
    return this;
  }
  copy(frustum: Frustum): this {
    for (let i = 0; i < 6; i++) this.planes[i].copy(frustum.planes[i]);
    return this;
  }
  /** Planes of a view-projection matrix (projection * view) in WebGPU reversed-Z clip space. */
  setFromProjectionMatrix(m: Matrix4): this {
    const planes = this.planes;
    const me = m.elements;
    const me0 = me[0], me1 = me[1], me2 = me[2], me3 = me[3];
    const me4 = me[4], me5 = me[5], me6 = me[6], me7 = me[7];
    const me8 = me[8], me9 = me[9], me10 = me[10], me11 = me[11];
    const me12 = me[12], me13 = me[13], me14 = me[14], me15 = me[15];
    planes[0].setComponents(me3 - me0, me7 - me4, me11 - me8, me15 - me12).normalize(); // x <= w
    planes[1].setComponents(me3 + me0, me7 + me4, me11 + me8, me15 + me12).normalize(); // x >= -w
    planes[2].setComponents(me3 + me1, me7 + me5, me11 + me9, me15 + me13).normalize(); // y >= -w
    planes[3].setComponents(me3 - me1, me7 - me5, me11 - me9, me15 - me13).normalize(); // y <= w
    planes[4].setComponents(me2, me6, me10, me14).normalize(); // z >= 0 (far, reversed-Z)
    planes[5].setComponents(me3 - me2, me7 - me6, me11 - me10, me15 - me14).normalize(); // z <= w (near)
    return this;
  }
  /** Mesh-like objects: object.boundingSphere (instanced/skinned) or geometry.boundingSphere, in world space. */
  intersectsObject(object: CullableObject): boolean {
    if (object.boundingSphere !== undefined) {
      if (object.boundingSphere === null) object.computeBoundingSphere!();
      _sphere.copy(object.boundingSphere!).applyMatrix4(object.matrixWorld);
    } else {
      const geometry = object.geometry!;
      if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
      _sphere.copy(geometry.boundingSphere!).applyMatrix4(object.matrixWorld);
    }
    return this.intersectsSphere(_sphere);
  }
  intersectsSphere(sphere: Sphere): boolean {
    const planes = this.planes;
    const center = sphere.center;
    const negRadius = -sphere.radius;
    for (let i = 0; i < 6; i++) {
      if (planes[i].distanceToPoint(center) < negRadius) return false;
    }
    return true;
  }
  intersectsBox(box: Box3): boolean {
    const planes = this.planes;
    for (let i = 0; i < 6; i++) {
      const plane = planes[i];
      const n = plane.normal;
      // corner furthest along the plane normal
      _vector.x = n.x > 0 ? box.max.x : box.min.x;
      _vector.y = n.y > 0 ? box.max.y : box.min.y;
      _vector.z = n.z > 0 ? box.max.z : box.min.z;
      if (plane.distanceToPoint(_vector) < 0) return false;
    }
    return true;
  }
  containsPoint(point: Vector3): boolean {
    const planes = this.planes;
    for (let i = 0; i < 6; i++) if (planes[i].distanceToPoint(point) < 0) return false;
    return true;
  }
  clone(): Frustum {
    return new Frustum().copy(this);
  }
}

const _sphere = /*@__PURE__*/ new Sphere();
const _vector = /*@__PURE__*/ new Vector3();
