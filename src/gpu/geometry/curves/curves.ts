import { Vector2 } from '../../math/Vector2';
import { Vector3 } from '../../math/Vector3';
import { Curve } from './Curve';

// --- scalar interpolants ---------------------------------------------------------------------------------------

function catmullRom(t: number, p0: number, p1: number, p2: number, p3: number): number {
  const v0 = (p2 - p0) * 0.5;
  const v1 = (p3 - p1) * 0.5;
  const t2 = t * t;
  const t3 = t * t2;
  return (2 * p1 - 2 * p2 + v0 + v1) * t3 + (-3 * p1 + 3 * p2 - 2 * v0 - v1) * t2 + v0 * t + p1;
}
function quadraticBezier(t: number, p0: number, p1: number, p2: number): number {
  const k = 1 - t;
  return k * k * p0 + 2 * (1 - t) * t * p1 + t * t * p2;
}
function cubicBezier(t: number, p0: number, p1: number, p2: number, p3: number): number {
  const k = 1 - t;
  return k * k * k * p0 + 3 * k * k * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3;
}

// --- lines -----------------------------------------------------------------------------------------------------

export class LineCurve extends Curve<Vector2> {
  declare readonly isLineCurve: true;
  v1: Vector2;
  v2: Vector2;
  constructor(v1 = new Vector2(), v2 = new Vector2()) {
    super();
    this.type = 'LineCurve';
    this.v1 = v1;
    this.v2 = v2;
  }
  getPoint(t: number, optionalTarget = new Vector2()): Vector2 {
    if (t === 1) return optionalTarget.copy(this.v2);
    return optionalTarget.copy(this.v2).sub(this.v1).multiplyScalar(t).add(this.v1);
  }
  // Linear, so arc length and t coincide.
  override getPointAt(u: number, optionalTarget?: Vector2): Vector2 {
    return this.getPoint(u, optionalTarget);
  }
  override getTangent(_t: number, optionalTarget = new Vector2()): Vector2 {
    return optionalTarget.subVectors(this.v2, this.v1).normalize();
  }
  override getTangentAt(u: number, optionalTarget?: Vector2): Vector2 {
    return this.getTangent(u, optionalTarget);
  }
  override copy(source: LineCurve): this {
    super.copy(source);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    return this;
  }
}
(LineCurve.prototype as { isLineCurve: boolean }).isLineCurve = true;

export class LineCurve3 extends Curve<Vector3> {
  declare readonly isLineCurve3: true;
  v1: Vector3;
  v2: Vector3;
  constructor(v1 = new Vector3(), v2 = new Vector3()) {
    super();
    this.type = 'LineCurve3';
    this.v1 = v1;
    this.v2 = v2;
  }
  getPoint(t: number, optionalTarget = new Vector3()): Vector3 {
    if (t === 1) return optionalTarget.copy(this.v2);
    return optionalTarget.copy(this.v2).sub(this.v1).multiplyScalar(t).add(this.v1);
  }
  override getPointAt(u: number, optionalTarget?: Vector3): Vector3 {
    return this.getPoint(u, optionalTarget);
  }
  override getTangent(_t: number, optionalTarget = new Vector3()): Vector3 {
    return optionalTarget.subVectors(this.v2, this.v1).normalize();
  }
  override getTangentAt(u: number, optionalTarget?: Vector3): Vector3 {
    return this.getTangent(u, optionalTarget);
  }
  override copy(source: LineCurve3): this {
    super.copy(source);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    return this;
  }
}
(LineCurve3.prototype as { isLineCurve3: boolean }).isLineCurve3 = true;

// --- beziers ---------------------------------------------------------------------------------------------------

export class QuadraticBezierCurve extends Curve<Vector2> {
  v0: Vector2;
  v1: Vector2;
  v2: Vector2;
  constructor(v0 = new Vector2(), v1 = new Vector2(), v2 = new Vector2()) {
    super();
    this.type = 'QuadraticBezierCurve';
    this.v0 = v0;
    this.v1 = v1;
    this.v2 = v2;
  }
  getPoint(t: number, optionalTarget = new Vector2()): Vector2 {
    const { v0, v1, v2 } = this;
    return optionalTarget.set(quadraticBezier(t, v0.x, v1.x, v2.x), quadraticBezier(t, v0.y, v1.y, v2.y));
  }
  override copy(source: QuadraticBezierCurve): this {
    super.copy(source);
    this.v0.copy(source.v0);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    return this;
  }
}

export class QuadraticBezierCurve3 extends Curve<Vector3> {
  v0: Vector3;
  v1: Vector3;
  v2: Vector3;
  constructor(v0 = new Vector3(), v1 = new Vector3(), v2 = new Vector3()) {
    super();
    this.type = 'QuadraticBezierCurve3';
    this.v0 = v0;
    this.v1 = v1;
    this.v2 = v2;
  }
  getPoint(t: number, optionalTarget = new Vector3()): Vector3 {
    const { v0, v1, v2 } = this;
    return optionalTarget.set(
      quadraticBezier(t, v0.x, v1.x, v2.x),
      quadraticBezier(t, v0.y, v1.y, v2.y),
      quadraticBezier(t, v0.z, v1.z, v2.z),
    );
  }
  override copy(source: QuadraticBezierCurve3): this {
    super.copy(source);
    this.v0.copy(source.v0);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    return this;
  }
}

export class CubicBezierCurve extends Curve<Vector2> {
  v0: Vector2;
  v1: Vector2;
  v2: Vector2;
  v3: Vector2;
  constructor(v0 = new Vector2(), v1 = new Vector2(), v2 = new Vector2(), v3 = new Vector2()) {
    super();
    this.type = 'CubicBezierCurve';
    this.v0 = v0;
    this.v1 = v1;
    this.v2 = v2;
    this.v3 = v3;
  }
  getPoint(t: number, optionalTarget = new Vector2()): Vector2 {
    const { v0, v1, v2, v3 } = this;
    return optionalTarget.set(cubicBezier(t, v0.x, v1.x, v2.x, v3.x), cubicBezier(t, v0.y, v1.y, v2.y, v3.y));
  }
  override copy(source: CubicBezierCurve): this {
    super.copy(source);
    this.v0.copy(source.v0);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    this.v3.copy(source.v3);
    return this;
  }
}

export class CubicBezierCurve3 extends Curve<Vector3> {
  v0: Vector3;
  v1: Vector3;
  v2: Vector3;
  v3: Vector3;
  constructor(v0 = new Vector3(), v1 = new Vector3(), v2 = new Vector3(), v3 = new Vector3()) {
    super();
    this.type = 'CubicBezierCurve3';
    this.v0 = v0;
    this.v1 = v1;
    this.v2 = v2;
    this.v3 = v3;
  }
  getPoint(t: number, optionalTarget = new Vector3()): Vector3 {
    const { v0, v1, v2, v3 } = this;
    return optionalTarget.set(
      cubicBezier(t, v0.x, v1.x, v2.x, v3.x),
      cubicBezier(t, v0.y, v1.y, v2.y, v3.y),
      cubicBezier(t, v0.z, v1.z, v2.z, v3.z),
    );
  }
  override copy(source: CubicBezierCurve3): this {
    super.copy(source);
    this.v0.copy(source.v0);
    this.v1.copy(source.v1);
    this.v2.copy(source.v2);
    this.v3.copy(source.v3);
    return this;
  }
}

// --- ellipse / arc ---------------------------------------------------------------------------------------------

export class EllipseCurve extends Curve<Vector2> {
  declare readonly isEllipseCurve: true;
  declare aX: number;
  declare aY: number;
  declare xRadius: number;
  declare yRadius: number;
  declare aStartAngle: number;
  declare aEndAngle: number;
  declare aClockwise: boolean;
  declare aRotation: number;

  constructor(
    aX = 0,
    aY = 0,
    xRadius = 1,
    yRadius = 1,
    aStartAngle = 0,
    aEndAngle = Math.PI * 2,
    aClockwise = false,
    aRotation = 0,
  ) {
    super();
    this.type = 'EllipseCurve';
    this.aX = aX;
    this.aY = aY;
    this.xRadius = xRadius;
    this.yRadius = yRadius;
    this.aStartAngle = aStartAngle;
    this.aEndAngle = aEndAngle;
    this.aClockwise = aClockwise;
    this.aRotation = aRotation;
  }
  getPoint(t: number, optionalTarget = new Vector2()): Vector2 {
    const twoPi = Math.PI * 2;
    let delta = this.aEndAngle - this.aStartAngle;
    const samePoints = Math.abs(delta) < Number.EPSILON;
    // Normalize the sweep into [0, 2pi]; a zero sweep between distinct angles means a full turn.
    while (delta < 0) delta += twoPi;
    while (delta > twoPi) delta -= twoPi;
    if (delta < Number.EPSILON) delta = samePoints ? 0 : twoPi;
    if (this.aClockwise === true && !samePoints) delta = delta === twoPi ? -twoPi : delta - twoPi;
    const angle = this.aStartAngle + t * delta;
    let x = this.aX + this.xRadius * Math.cos(angle);
    let y = this.aY + this.yRadius * Math.sin(angle);
    if (this.aRotation !== 0) {
      const c = Math.cos(this.aRotation);
      const s = Math.sin(this.aRotation);
      const tx = x - this.aX;
      const ty = y - this.aY;
      x = tx * c - ty * s + this.aX;
      y = tx * s + ty * c + this.aY;
    }
    return optionalTarget.set(x, y);
  }
  override copy(source: EllipseCurve): this {
    super.copy(source);
    this.aX = source.aX;
    this.aY = source.aY;
    this.xRadius = source.xRadius;
    this.yRadius = source.yRadius;
    this.aStartAngle = source.aStartAngle;
    this.aEndAngle = source.aEndAngle;
    this.aClockwise = source.aClockwise;
    this.aRotation = source.aRotation;
    return this;
  }
}
(EllipseCurve.prototype as { isEllipseCurve: boolean }).isEllipseCurve = true;

export class ArcCurve extends EllipseCurve {
  constructor(aX?: number, aY?: number, aRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean) {
    super(aX, aY, aRadius, aRadius, aStartAngle, aEndAngle, aClockwise);
    this.type = 'ArcCurve';
  }
}

// --- splines ---------------------------------------------------------------------------------------------------

/** Uniform Catmull-Rom through 2D points (endpoints duplicated). */
export class SplineCurve extends Curve<Vector2> {
  declare readonly isSplineCurve: true;
  points: Vector2[];
  constructor(points: Vector2[] = []) {
    super();
    this.type = 'SplineCurve';
    this.points = points;
  }
  getPoint(t: number, optionalTarget = new Vector2()): Vector2 {
    const pts = this.points;
    const n = pts.length;
    const p = (n - 1) * t;
    const i = Math.floor(p);
    const w = p - i;
    const p0 = pts[i === 0 ? i : i - 1];
    const p1 = pts[i];
    const p2 = pts[i > n - 2 ? n - 1 : i + 1];
    const p3 = pts[i > n - 3 ? n - 1 : i + 2];
    return optionalTarget.set(catmullRom(w, p0.x, p1.x, p2.x, p3.x), catmullRom(w, p0.y, p1.y, p2.y, p3.y));
  }
  override copy(source: SplineCurve): this {
    super.copy(source);
    this.points = source.points.map((p) => p.clone());
    return this;
  }
}
(SplineCurve.prototype as { isSplineCurve: boolean }).isSplineCurve = true;

export type CatmullRomCurveType = 'centripetal' | 'chordal' | 'catmullrom';

/** Hermite coefficients c0 + c1 t + c2 t^2 + c3 t^3 for one axis of one span. */
class Cubic {
  c0 = 0;
  c1 = 0;
  c2 = 0;
  c3 = 0;
  private init(x0: number, x1: number, t0: number, t1: number): void {
    this.c0 = x0;
    this.c1 = t0;
    this.c2 = -3 * x0 + 3 * x1 - 2 * t0 - t1;
    this.c3 = 2 * x0 - 2 * x1 + t0 + t1;
  }
  uniform(x0: number, x1: number, x2: number, x3: number, tension: number): void {
    this.init(x1, x2, tension * (x2 - x0), tension * (x3 - x1));
  }
  /** Non-uniform knot spacing dt0..dt2 (centripetal / chordal parametrization). */
  nonUniform(x0: number, x1: number, x2: number, x3: number, dt0: number, dt1: number, dt2: number): void {
    let t1 = (x1 - x0) / dt0 - (x2 - x0) / (dt0 + dt1) + (x2 - x1) / dt1;
    let t2 = (x2 - x1) / dt1 - (x3 - x1) / (dt1 + dt2) + (x3 - x2) / dt2;
    t1 *= dt1;
    t2 *= dt1;
    this.init(x1, x2, t1, t2);
  }
  at(t: number): number {
    const t2 = t * t;
    const t3 = t2 * t;
    return this.c0 + this.c1 * t + this.c2 * t2 + this.c3 * t3;
  }
}
const _cx = new Cubic();
const _cy = new Cubic();
const _cz = new Cubic();
const _pre = new Vector3();
const _post = new Vector3();

/** Catmull-Rom spline through 3D points; open ends are extrapolated, `closed` wraps around. */
export class CatmullRomCurve3 extends Curve<Vector3> {
  declare readonly isCatmullRomCurve3: true;
  points: Vector3[];
  declare closed: boolean;
  declare curveType: CatmullRomCurveType;
  declare tension: number;

  constructor(points: Vector3[] = [], closed = false, curveType: CatmullRomCurveType = 'centripetal', tension = 0.5) {
    super();
    this.type = 'CatmullRomCurve3';
    this.points = points;
    this.closed = closed;
    this.curveType = curveType;
    this.tension = tension;
  }
  getPoint(t: number, optionalTarget = new Vector3()): Vector3 {
    const pts = this.points;
    const l = pts.length;
    const p = (l - (this.closed ? 0 : 1)) * t;
    let i = Math.floor(p);
    let w = p - i;
    if (this.closed) {
      i += i > 0 ? 0 : (Math.floor(Math.abs(i) / l) + 1) * l;
    } else if (w === 0 && i === l - 1) {
      i = l - 2;
      w = 1;
    }
    const p0 = this.closed || i > 0 ? pts[(i - 1) % l] : _pre.subVectors(pts[0], pts[1]).add(pts[0]);
    const p1 = pts[i % l];
    const p2 = pts[(i + 1) % l];
    const p3 =
      this.closed || i + 2 < l ? pts[(i + 2) % l] : _post.subVectors(pts[l - 1], pts[l - 2]).add(pts[l - 1]);
    if (this.curveType === 'centripetal' || this.curveType === 'chordal') {
      const pow = this.curveType === 'chordal' ? 0.5 : 0.25;
      let dt0 = Math.pow(p0.distanceToSquared(p1), pow);
      let dt1 = Math.pow(p1.distanceToSquared(p2), pow);
      let dt2 = Math.pow(p2.distanceToSquared(p3), pow);
      // Coincident points would divide by zero.
      if (dt1 < 1e-4) dt1 = 1.0;
      if (dt0 < 1e-4) dt0 = dt1;
      if (dt2 < 1e-4) dt2 = dt1;
      _cx.nonUniform(p0.x, p1.x, p2.x, p3.x, dt0, dt1, dt2);
      _cy.nonUniform(p0.y, p1.y, p2.y, p3.y, dt0, dt1, dt2);
      _cz.nonUniform(p0.z, p1.z, p2.z, p3.z, dt0, dt1, dt2);
    } else if (this.curveType === 'catmullrom') {
      _cx.uniform(p0.x, p1.x, p2.x, p3.x, this.tension);
      _cy.uniform(p0.y, p1.y, p2.y, p3.y, this.tension);
      _cz.uniform(p0.z, p1.z, p2.z, p3.z, this.tension);
    }
    return optionalTarget.set(_cx.at(w), _cy.at(w), _cz.at(w));
  }
  override copy(source: CatmullRomCurve3): this {
    super.copy(source);
    this.points = source.points.map((p) => p.clone());
    this.closed = source.closed;
    this.curveType = source.curveType;
    this.tension = source.tension;
    return this;
  }
}
(CatmullRomCurve3.prototype as { isCatmullRomCurve3: boolean }).isCatmullRomCurve3 = true;
