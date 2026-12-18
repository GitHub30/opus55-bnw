import { clamp } from '../../math/MathUtils';
import { Vector2 } from '../../math/Vector2';
import { Vector3 } from '../../math/Vector3';
import { Matrix4 } from '../../math/Matrix4';

export type CurveVector = Vector2 | Vector3;

export interface FrenetFrames {
  tangents: Vector3[];
  normals: Vector3[];
  binormals: Vector3[];
}

/**
 * Parametric curve base (three.js-compatible). `getPoint(t)` is the raw parametrization; the *At variants use
 * arc-length parametrization u in [0, 1] via a cached table of `arcLengthDivisions` + 1 cumulative lengths.
 */
export abstract class Curve<T extends CurveVector = CurveVector> {
  type = 'Curve';
  arcLengthDivisions = 200;
  /** Set true after editing control points so the next arc-length query rebuilds the cache. */
  needsUpdate = false;
  cacheArcLengths: number[] | null = null;

  abstract getPoint(t: number, optionalTarget?: T): T;

  getPointAt(u: number, optionalTarget?: T): T {
    return this.getPoint(this.getUtoTmapping(u), optionalTarget);
  }
  /** divisions + 1 points at uniform t. */
  getPoints(divisions = 5): T[] {
    const pts: T[] = [];
    for (let d = 0; d <= divisions; d++) pts.push(this.getPoint(d / divisions));
    return pts;
  }
  /** divisions + 1 points equally spaced along the arc. */
  getSpacedPoints(divisions = 5): T[] {
    const pts: T[] = [];
    for (let d = 0; d <= divisions; d++) pts.push(this.getPointAt(d / divisions));
    return pts;
  }
  getLength(): number {
    const lengths = this.getLengths();
    return lengths[lengths.length - 1];
  }
  getLengths(divisions = this.arcLengthDivisions): number[] {
    const cached = this.cacheArcLengths;
    if (cached && cached.length === divisions + 1 && !this.needsUpdate) return cached;
    this.needsUpdate = false;
    const out: number[] = [0];
    let last = this.getPoint(0) as Vector3;
    let sum = 0;
    for (let p = 1; p <= divisions; p++) {
      const cur = this.getPoint(p / divisions) as Vector3;
      sum += cur.distanceTo(last);
      out.push(sum);
      last = cur;
    }
    this.cacheArcLengths = out;
    return out;
  }
  updateArcLengths(): void {
    this.needsUpdate = true;
    this.getLengths();
  }
  /** Maps arc-length fraction u (or an absolute `distance` when given) to curve parameter t. */
  getUtoTmapping(u: number, distance: number | null = null): number {
    const lengths = this.getLengths();
    const n = lengths.length;
    const target = distance ? distance : u * lengths[n - 1];
    // Largest i with lengths[i] <= target.
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = Math.floor(lo + (hi - lo) / 2);
      const cmp = lengths[mid] - target;
      if (cmp < 0) lo = mid + 1;
      else if (cmp > 0) hi = mid - 1;
      else {
        hi = mid;
        break;
      }
    }
    const i = hi;
    if (lengths[i] === target) return i / (n - 1);
    const before = lengths[i];
    const frac = (target - before) / (lengths[i + 1] - before);
    return (i + frac) / (n - 1);
  }
  /** Unit tangent by central difference (delta 1e-4, clamped to [0, 1]). */
  getTangent(t: number, optionalTarget?: T): T {
    const delta = 0.0001;
    const t1 = Math.max(0, t - delta);
    const t2 = Math.min(1, t + delta);
    const a = this.getPoint(t1);
    const b = this.getPoint(t2);
    const out = optionalTarget ?? ((a as Vector2).isVector2 ? new Vector2() : new Vector3());
    return (out as Vector3).copy(b as Vector3).sub(a as Vector3).normalize() as unknown as T;
  }
  getTangentAt(u: number, optionalTarget?: T): T {
    return this.getTangent(this.getUtoTmapping(u), optionalTarget);
  }
  /**
   * Parallel-transport frames at segments + 1 arc-length-uniform samples (3D curves). With `closed`, the
   * accumulated twist is spread evenly so the last frame matches the first.
   */
  computeFrenetFrames(segments: number, closed = false): FrenetFrames {
    const tangents: Vector3[] = [];
    const normals: Vector3[] = [];
    const binormals: Vector3[] = [];
    const vec = new Vector3();
    const mat = new Matrix4();
    for (let i = 0; i <= segments; i++) tangents[i] = this.getTangentAt(i / segments, new Vector3() as T) as Vector3;

    // Initial normal: the world axis least aligned with the first tangent.
    const t0 = tangents[0];
    const ax = Math.abs(t0.x);
    const ay = Math.abs(t0.y);
    const az = Math.abs(t0.z);
    const seed = new Vector3();
    let min = Number.MAX_VALUE;
    if (ax <= min) {
      min = ax;
      seed.set(1, 0, 0);
    }
    if (ay <= min) {
      min = ay;
      seed.set(0, 1, 0);
    }
    if (az <= min) seed.set(0, 0, 1);
    vec.crossVectors(t0, seed).normalize();
    normals[0] = new Vector3().crossVectors(t0, vec);
    binormals[0] = new Vector3().crossVectors(t0, normals[0]);

    for (let i = 1; i <= segments; i++) {
      normals[i] = normals[i - 1].clone();
      binormals[i] = binormals[i - 1].clone();
      vec.crossVectors(tangents[i - 1], tangents[i]);
      if (vec.length() > Number.EPSILON) {
        vec.normalize();
        const theta = Math.acos(clamp(tangents[i - 1].dot(tangents[i]), -1, 1));
        normals[i].applyMatrix4(mat.makeRotationAxis(vec, theta));
      }
      binormals[i].crossVectors(tangents[i], normals[i]);
    }
    if (closed) {
      let theta = Math.acos(clamp(normals[0].dot(normals[segments]), -1, 1)) / segments;
      if (tangents[0].dot(vec.crossVectors(normals[0], normals[segments])) > 0) theta = -theta;
      for (let i = 1; i <= segments; i++) {
        normals[i].applyMatrix4(mat.makeRotationAxis(tangents[i], theta * i));
        binormals[i].crossVectors(tangents[i], normals[i]);
      }
    }
    return { tangents, normals, binormals };
  }
  clone(): this {
    return new (this.constructor as new () => this)().copy(this);
  }
  copy(source: Curve<T>): this {
    this.arcLengthDivisions = source.arcLengthDivisions;
    this.cacheArcLengths = null;
    return this;
  }
}
