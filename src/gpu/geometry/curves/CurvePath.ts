import { generateUUID } from '../../math/MathUtils';
import { Vector2 } from '../../math/Vector2';
import { Vector3 } from '../../math/Vector3';
import { Curve, type CurveVector } from './Curve';
import { CubicBezierCurve, EllipseCurve, LineCurve, LineCurve3, QuadraticBezierCurve, SplineCurve } from './curves';

/** Sequence of connected curves treated as one curve (t spans the total length). */
export class CurvePath<T extends CurveVector = CurveVector> extends Curve<T> {
  curves: Curve<T>[] = [];
  autoClose = false;
  cacheLengths: number[] | null = null;

  constructor() {
    super();
    this.type = 'CurvePath';
  }
  add(curve: Curve<T>): void {
    this.curves.push(curve);
  }
  /** Appends a straight segment back to the start point if the path is open. */
  closePath(): this {
    const start = this.curves[0].getPoint(0);
    const end = this.curves[this.curves.length - 1].getPoint(1);
    if (!(start as Vector3).equals(end as Vector3)) {
      const line = (start as Vector2).isVector2
        ? new LineCurve(end as Vector2, start as Vector2)
        : new LineCurve3(end as Vector3, start as Vector3);
      this.curves.push(line as unknown as Curve<T>);
    }
    return this;
  }
  getPoint(t: number, optionalTarget?: T): T {
    const d = t * this.getLength();
    const lengths = this.getCurveLengths();
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] >= d) {
        const diff = lengths[i] - d;
        const curve = this.curves[i];
        const len = curve.getLength();
        return curve.getPointAt(len === 0 ? 0 : 1 - diff / len, optionalTarget);
      }
    }
    return null as unknown as T;
  }
  override getLength(): number {
    const lens = this.getCurveLengths();
    return lens[lens.length - 1];
  }
  override updateArcLengths(): void {
    this.needsUpdate = true;
    this.cacheLengths = null;
    this.getCurveLengths();
  }
  /** Cumulative length at the end of each sub-curve. */
  getCurveLengths(): number[] {
    if (this.cacheLengths && this.cacheLengths.length === this.curves.length) return this.cacheLengths;
    const out: number[] = [];
    let sum = 0;
    for (const c of this.curves) {
      sum += c.getLength();
      out.push(sum);
    }
    this.cacheLengths = out;
    return out;
  }
  override getSpacedPoints(divisions = 40): T[] {
    const pts: T[] = [];
    for (let i = 0; i <= divisions; i++) pts.push(this.getPoint(i / divisions));
    if (this.autoClose) pts.push(pts[0]);
    return pts;
  }
  /**
   * Samples each sub-curve at its own resolution (lines: endpoints only; ellipses: 2x; splines: x point count),
   * dropping consecutive duplicates.
   */
  override getPoints(divisions = 12): T[] {
    const pts: T[] = [];
    let last: T | undefined;
    for (const curve of this.curves) {
      const c = curve as unknown as {
        isEllipseCurve?: boolean;
        isLineCurve?: boolean;
        isLineCurve3?: boolean;
        isSplineCurve?: boolean;
        points?: unknown[];
      };
      const resolution = c.isEllipseCurve
        ? divisions * 2
        : c.isLineCurve || c.isLineCurve3
          ? 1
          : c.isSplineCurve
            ? divisions * c.points!.length
            : divisions;
      for (const p of curve.getPoints(resolution)) {
        if (last && (last as Vector3).equals(p as Vector3)) continue;
        pts.push(p);
        last = p;
      }
    }
    if (this.autoClose && pts.length > 1 && !(pts[pts.length - 1] as Vector3).equals(pts[0] as Vector3)) {
      pts.push(pts[0]);
    }
    return pts;
  }
  override copy(source: CurvePath<T>): this {
    super.copy(source);
    this.curves = source.curves.map((c) => c.clone());
    this.autoClose = source.autoClose;
    this.cacheLengths = null;
    return this;
  }
}

/** 2D path built with canvas-like commands. */
export class Path extends CurvePath<Vector2> {
  currentPoint = new Vector2();

  constructor(points?: Vector2[]) {
    super();
    this.type = 'Path';
    if (points) this.setFromPoints(points);
  }
  setFromPoints(points: ReadonlyArray<{ x: number; y: number }>): this {
    this.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) this.lineTo(points[i].x, points[i].y);
    return this;
  }
  moveTo(x: number, y: number): this {
    this.currentPoint.set(x, y);
    return this;
  }
  lineTo(x: number, y: number): this {
    this.curves.push(new LineCurve(this.currentPoint.clone(), new Vector2(x, y)));
    this.currentPoint.set(x, y);
    return this;
  }
  quadraticCurveTo(aCPx: number, aCPy: number, aX: number, aY: number): this {
    this.curves.push(new QuadraticBezierCurve(this.currentPoint.clone(), new Vector2(aCPx, aCPy), new Vector2(aX, aY)));
    this.currentPoint.set(aX, aY);
    return this;
  }
  bezierCurveTo(aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): this {
    this.curves.push(
      new CubicBezierCurve(
        this.currentPoint.clone(),
        new Vector2(aCP1x, aCP1y),
        new Vector2(aCP2x, aCP2y),
        new Vector2(aX, aY),
      ),
    );
    this.currentPoint.set(aX, aY);
    return this;
  }
  splineThru(pts: Vector2[]): this {
    this.curves.push(new SplineCurve([this.currentPoint.clone(), ...pts]));
    this.currentPoint.copy(pts[pts.length - 1]);
    return this;
  }
  /** Arc centered relative to the current point. */
  arc(aX: number, aY: number, aRadius: number, aStartAngle: number, aEndAngle: number, aClockwise?: boolean): this {
    const { x, y } = this.currentPoint;
    return this.absarc(aX + x, aY + y, aRadius, aStartAngle, aEndAngle, aClockwise);
  }
  absarc(aX: number, aY: number, aRadius: number, aStartAngle: number, aEndAngle: number, aClockwise?: boolean): this {
    return this.absellipse(aX, aY, aRadius, aRadius, aStartAngle, aEndAngle, aClockwise);
  }
  ellipse(
    aX: number,
    aY: number,
    xRadius: number,
    yRadius: number,
    aStartAngle: number,
    aEndAngle: number,
    aClockwise?: boolean,
    aRotation?: number,
  ): this {
    const { x, y } = this.currentPoint;
    return this.absellipse(aX + x, aY + y, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);
  }
  /** Adds a connecting line first when the ellipse does not start at the current point. */
  absellipse(
    aX: number,
    aY: number,
    xRadius: number,
    yRadius: number,
    aStartAngle: number,
    aEndAngle: number,
    aClockwise?: boolean,
    aRotation?: number,
  ): this {
    const curve = new EllipseCurve(aX, aY, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);
    if (this.curves.length > 0) {
      const first = curve.getPoint(0);
      if (!first.equals(this.currentPoint)) this.lineTo(first.x, first.y);
    }
    this.curves.push(curve);
    this.currentPoint.copy(curve.getPoint(1));
    return this;
  }
  override copy(source: Path): this {
    super.copy(source);
    this.currentPoint.copy(source.currentPoint);
    return this;
  }
}

/** Closed 2D outline with optional holes (used by ExtrudeGeometry / ShapeUtils). */
export class Shape extends Path {
  holes: Path[] = [];
  private _uuid: string | undefined;

  constructor(points?: Vector2[]) {
    super(points);
    this.type = 'Shape';
  }
  get uuid(): string {
    return (this._uuid ??= generateUUID());
  }
  set uuid(v: string) {
    this._uuid = v;
  }
  getPointsHoles(divisions?: number): Vector2[][] {
    return this.holes.map((h) => h.getPoints(divisions));
  }
  extractPoints(divisions?: number): { shape: Vector2[]; holes: Vector2[][] } {
    return { shape: this.getPoints(divisions), holes: this.getPointsHoles(divisions) };
  }
  override copy(source: Shape): this {
    super.copy(source);
    this.holes = source.holes.map((h) => h.clone());
    return this;
  }
}
