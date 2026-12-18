import { Vector2 } from '../math/Vector2';
import { Vector3 } from '../math/Vector3';
import { ShapeUtils } from '../math/ShapeUtils';
import { Float32BufferAttribute } from './BufferAttribute';
import { BufferGeometry } from './BufferGeometry';
import { Shape } from './curves/CurvePath';
import type { Curve, FrenetFrames } from './curves/Curve';

export interface UVGenerator {
  generateTopUV(geometry: ExtrudeGeometry, vertices: number[], a: number, b: number, c: number): Vector2[];
  generateSideWallUV(geometry: ExtrudeGeometry, vertices: number[], a: number, b: number, c: number, d: number): Vector2[];
}

export interface ExtrudeGeometryOptions {
  /** Points per curve segment of the shape. Default 12. */
  curveSegments?: number;
  /** Subdivisions along the depth. Default 1. */
  steps?: number;
  /** Extrusion depth along +Z. Default 1. */
  depth?: number;
  bevelEnabled?: boolean;
  /** Bevel depth along Z. Default 0.2. */
  bevelThickness?: number;
  /** Outline offset of the bevel. Default bevelThickness - 0.1. */
  bevelSize?: number;
  /** Outline offset where the bevel starts. Default 0. */
  bevelOffset?: number;
  bevelSegments?: number;
  /** Extrude along this 3D curve instead of +Z (disables bevels). */
  extrudePath?: Curve<Vector3>;
  UVGenerator?: UVGenerator;
}

/** Default UVs: lids use world XY; side walls use X or Y (whichever varies more along the edge) and 1 - Z. */
export const WorldUVGenerator: UVGenerator = {
  generateTopUV(_g, v, a, b, c) {
    return [new Vector2(v[a * 3], v[a * 3 + 1]), new Vector2(v[b * 3], v[b * 3 + 1]), new Vector2(v[c * 3], v[c * 3 + 1])];
  },
  generateSideWallUV(_g, v, a, b, c, d) {
    const o = Math.abs(v[a * 3 + 1] - v[b * 3 + 1]) < Math.abs(v[a * 3] - v[b * 3]) ? 0 : 1;
    return [a, b, c, d].map((i) => new Vector2(v[i * 3 + o], 1 - v[i * 3 + 2]));
  },
};

type P2 = { x: number; y: number };

/**
 * Offset direction for an outline vertex given its neighbours, scaled so that moving by `size` keeps both
 * adjacent edges `size` away (length capped at sqrt(2) for sharp corners).
 */
function bevelVector(pt: P2, prev: P2, next: P2): Vector2 {
  const px = pt.x - prev.x;
  const py = pt.y - prev.y;
  const nx = next.x - pt.x;
  const ny = next.y - pt.y;
  const prevLenSq = px * px + py * py;
  const cross = px * ny - py * nx;
  let tx: number;
  let ty: number;
  let shrink: number;
  if (Math.abs(cross) > Number.EPSILON) {
    // Intersect the two edges shifted sideways by unit distance.
    const prevLen = Math.sqrt(prevLenSq);
    const nextLen = Math.sqrt(nx * nx + ny * ny);
    const ax = prev.x - py / prevLen;
    const ay = prev.y + px / prevLen;
    const bx = next.x - ny / nextLen;
    const by = next.y + nx / nextLen;
    const sf = ((bx - ax) * ny - (by - ay) * nx) / (px * ny - py * nx);
    tx = ax + px * sf - pt.x;
    ty = ay + py * sf - pt.y;
    const lenSq = tx * tx + ty * ty;
    if (lenSq <= 2) return new Vector2(tx, ty);
    shrink = Math.sqrt(lenSq / 2);
  } else {
    // Collinear edges: straight continuation (perpendicular) or a spike (along the edge).
    let sameDir: boolean;
    if (px > Number.EPSILON) sameDir = nx > Number.EPSILON;
    else if (px < -Number.EPSILON) sameDir = nx < -Number.EPSILON;
    else sameDir = Math.sign(py) === Math.sign(ny);
    if (sameDir) {
      tx = -py;
      ty = px;
      shrink = Math.sqrt(prevLenSq);
    } else {
      tx = px;
      ty = py;
      shrink = Math.sqrt(prevLenSq / 2);
    }
  }
  return new Vector2(tx / shrink, ty / shrink);
}

/** Removes points closer than 1e-10 (relative to coordinate magnitude) to their predecessor, cyclically. */
function mergeOverlappingPoints(points: P2[]): void {
  const thSq = 1e-10 * 1e-10;
  let prev = points[0];
  for (let i = 1; i <= points.length; i++) {
    const ci = i % points.length;
    const cur = points[ci];
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    const s = Math.max(Math.abs(cur.x), Math.abs(cur.y), Math.abs(prev.x), Math.abs(prev.y));
    if (dx * dx + dy * dy <= thSq * s * s) {
      points.splice(ci, 1);
      i--;
      continue;
    }
    prev = cur;
  }
}

function ringMovements(ring: P2[]): Vector2[] {
  const n = ring.length;
  const out: Vector2[] = [];
  for (let i = 0; i < n; i++) out[i] = bevelVector(ring[i], ring[(i + n - 1) % n], ring[(i + 1) % n]);
  return out;
}

/**
 * Extrudes 2D shapes (with holes) along +Z (or along `extrudePath`), with optional rounded bevels.
 * Non-indexed; group 0 = lids (front/back caps), group 1 = side walls. Output matches three r187.
 */
export class ExtrudeGeometry extends BufferGeometry {
  parameters: { shapes: Shape | Shape[]; options: ExtrudeGeometryOptions };

  constructor(
    shapes: Shape | Shape[] = new Shape([
      new Vector2(0.5, 0.5),
      new Vector2(-0.5, 0.5),
      new Vector2(-0.5, -0.5),
      new Vector2(0.5, -0.5),
    ]),
    options: ExtrudeGeometryOptions = {},
  ) {
    super();
    this.type = 'ExtrudeGeometry';
    this.parameters = { shapes, options };
    const list = Array.isArray(shapes) ? shapes : [shapes];
    const positions: number[] = [];
    const uvs: number[] = [];
    for (const shape of list) this.addShape(shape, options, positions, uvs);
    this.setAttribute('position', new Float32BufferAttribute(positions, 3));
    this.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
    this.computeVertexNormals();
  }

  private addShape(shape: Shape, options: ExtrudeGeometryOptions, out: number[], uvOut: number[]): void {
    const curveSegments = options.curveSegments ?? 12;
    const steps = options.steps ?? 1;
    const depth = options.depth ?? 1;
    let bevelEnabled = options.bevelEnabled ?? true;
    let bevelThickness = options.bevelThickness ?? 0.2;
    let bevelSize = options.bevelSize ?? bevelThickness - 0.1;
    let bevelOffset = options.bevelOffset ?? 0;
    let bevelSegments = options.bevelSegments ?? 3;
    const path = options.extrudePath;
    const uvgen = options.UVGenerator ?? WorldUVGenerator;

    let pathPts: Vector3[] = [];
    let frames: FrenetFrames | null = null;
    if (path) {
      pathPts = path.getSpacedPoints(steps);
      bevelEnabled = false;
      const c = path as { isCatmullRomCurve3?: boolean; closed?: boolean };
      frames = path.computeFrenetFrames(steps, c.isCatmullRomCurve3 ? !!c.closed : false);
    }
    if (!bevelEnabled) {
      bevelSegments = 0;
      bevelThickness = 0;
      bevelSize = 0;
      bevelOffset = 0;
    }

    // Outline clockwise, holes counter-clockwise.
    const extracted = shape.extractPoints(curveSegments);
    let contour: P2[] = extracted.shape;
    const holes: P2[][] = extracted.holes;
    if (!ShapeUtils.isClockWise(contour)) {
      contour = contour.reverse();
      for (let h = 0; h < holes.length; h++) if (ShapeUtils.isClockWise(holes[h])) holes[h] = holes[h].reverse();
    }
    mergeOverlappingPoints(contour);
    holes.forEach(mergeOverlappingPoints);

    const all: P2[] = contour.concat(...holes);
    const vlen = all.length;
    const contourMoves = ringMovements(contour);
    const holeMoves = holes.map(ringMovements);
    const allMoves = contourMoves.concat(...holeMoves);

    // Layered vertex pool: [bevel layers (back)][steps + 1 body layers][bevel layers (front)], vlen each.
    const pool: number[] = [];
    const v = (x: number, y: number, z: number): void => {
      pool.push(x, y, z);
    };
    const offsetPt = (p: P2, m: Vector2, s: number): P2 => ({ x: p.x + m.x * s, y: p.y + m.y * s });

    let faces: number[][];
    if (bevelSegments === 0) {
      faces = ShapeUtils.triangulateShape(contour, holes);
    } else {
      const lidContour: P2[] = [];
      const lidHoles: P2[][] = [];
      for (let b = 0; b < bevelSegments; b++) {
        const t = b / bevelSegments;
        const z = bevelThickness * Math.cos((t * Math.PI) / 2);
        const bs = bevelSize * Math.sin((t * Math.PI) / 2) + bevelOffset;
        for (let i = 0; i < contour.length; i++) {
          const p = offsetPt(contour[i], contourMoves[i], bs);
          v(p.x, p.y, -z);
          if (t === 0) lidContour.push(p);
        }
        for (let h = 0; h < holes.length; h++) {
          const ring: P2[] = [];
          for (let i = 0; i < holes[h].length; i++) {
            const p = offsetPt(holes[h][i], holeMoves[h][i], bs);
            v(p.x, p.y, -z);
            if (t === 0) ring.push(p);
          }
          if (t === 0) lidHoles.push(ring);
        }
      }
      faces = ShapeUtils.triangulateShape(lidContour, lidHoles);
    }

    const bodyBs = bevelSize + bevelOffset;
    const n = new Vector3();
    const bn = new Vector3();
    const p3 = new Vector3();
    for (let s = 0; s <= steps; s++) {
      for (let i = 0; i < vlen; i++) {
        const p = bevelEnabled ? offsetPt(all[i], allMoves[i], bodyBs) : all[i];
        if (!frames) {
          v(p.x, p.y, s === 0 ? 0 : (depth / steps) * s);
        } else {
          n.copy(frames.normals[s]).multiplyScalar(p.x);
          bn.copy(frames.binormals[s]).multiplyScalar(p.y);
          p3.copy(pathPts[s]).add(n).add(bn);
          v(p3.x, p3.y, p3.z);
        }
      }
    }
    for (let b = bevelSegments - 1; b >= 0; b--) {
      const t = b / bevelSegments;
      const z = bevelThickness * Math.cos((t * Math.PI) / 2);
      const bs = bevelSize * Math.sin((t * Math.PI) / 2) + bevelOffset;
      for (let i = 0; i < contour.length; i++) {
        const p = offsetPt(contour[i], contourMoves[i], bs);
        v(p.x, p.y, depth + z);
      }
      for (let h = 0; h < holes.length; h++) {
        for (let i = 0; i < holes[h].length; i++) {
          const p = offsetPt(holes[h][i], holeMoves[h][i], bs);
          if (!frames) v(p.x, p.y, depth + z);
          else v(p.x, p.y + pathPts[steps - 1].y, pathPts[steps - 1].x + z);
        }
      }
    }

    // Emit triangles (non-indexed) with UVs.
    const push = (i: number): void => {
      out.push(pool[i * 3], pool[i * 3 + 1], pool[i * 3 + 2]);
    };
    const addUV = (uv: Vector2): void => {
      uvOut.push(uv.x, uv.y);
    };
    const tri = (a: number, b: number, c: number): void => {
      push(a);
      push(b);
      push(c);
      const k = out.length / 3;
      const uv = uvgen.generateTopUV(this, out, k - 3, k - 2, k - 1);
      addUV(uv[0]);
      addUV(uv[1]);
      addUV(uv[2]);
    };
    const quadFace = (a: number, b: number, c: number, d: number): void => {
      push(a);
      push(b);
      push(d);
      push(b);
      push(c);
      push(d);
      const k = out.length / 3;
      const uv = uvgen.generateSideWallUV(this, out, k - 6, k - 3, k - 2, k - 1);
      addUV(uv[0]);
      addUV(uv[1]);
      addUV(uv[3]);
      addUV(uv[1]);
      addUV(uv[2]);
      addUV(uv[3]);
    };

    const layers = steps + bevelSegments * 2;
    // Lids: back (layer 0) reversed, front (last layer) as triangulated.
    let start = out.length / 3;
    for (const f of faces) tri(f[2], f[1], f[0]);
    const front = vlen * layers;
    for (const f of faces) tri(f[0] + front, f[1] + front, f[2] + front);
    this.addGroup(start, out.length / 3 - start, 0);

    // Side walls: one quad strip per ring edge across all layers.
    start = out.length / 3;
    const walls = (ring: P2[], base: number): void => {
      for (let i = ring.length - 1; i >= 0; i--) {
        const k = i - 1 < 0 ? ring.length - 1 : i - 1;
        for (let s = 0; s < layers; s++) {
          const l1 = vlen * s;
          const l2 = vlen * (s + 1);
          quadFace(base + i + l1, base + k + l1, base + k + l2, base + i + l2);
        }
      }
    };
    let base = 0;
    walls(contour, base);
    base += contour.length;
    for (const h of holes) {
      walls(h, base);
      base += h.length;
    }
    this.addGroup(start, out.length / 3 - start, 1);
  }

  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as ExtrudeGeometry).parameters };
    return this;
  }
}
