/**
 * Geometry utilities for the fortresses:
 *  - Batch: accumulates transformed pieces per material key and merges them into one indexed
 *    BufferGeometry (position, normal, color, aShow + optional extra attributes).
 *  - Primitives: bevelled boxes, lathe/cylinders with chamfers, tubes, struts, lattices, railings,
 *    extrusions — everything smooth-shaded (no flat facets) and without UVs (triplanar shading),
 *    unless explicitly requested.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m3 = new THREE.Matrix3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _e = new THREE.Euler();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * Global primitive detail for the model being built (0 = full, 1 = medium, 2 = low). Curved primitives
 * scale their segment counts, small boxes lose their rounded bevels. Set by the builders around a build.
 */
let gLod: 0 | 1 | 2 = 0;
export function setGeomLod(lod: 0 | 1 | 2): void {
  gLod = lod;
}
export function geomLod(): 0 | 1 | 2 {
  return gLod;
}
/** Scale a segment count for the current LOD (counts ≤ min are kept: deliberate polygons). */
function sseg(n: number, min: number): number {
  if (gLod === 0 || n <= min) return n;
  return Math.max(min, Math.round(n * (gLod === 1 ? 0.8 : 0.6)));
}

export type RGB = [number, number, number];

export interface AddOpts {
  /** Vertex tint (multiplies the material colour): RGB, a scalar (≤ 8) or a hex colour (integer > 8). */
  tint?: RGB | number;
  /** Visible while damage ∈ [show[0], show[1]) — chunks that break off / ruins that appear. */
  show?: [number, number];
  /** Contact darkening: vertices within `aoHeight` above y = aoBase (world) get darker. */
  aoBase?: number;
  aoHeight?: number;
  aoMin?: number;
  /** Extra per-vertex attribute values (same for every vertex of this piece), keyed by attribute name. */
  extra?: Record<string, number[]>;
  /** Per-vertex tint callback (world position, world normal) → multiplier. */
  shade?: (p: THREE.Vector3, n: THREE.Vector3) => number;
}

export interface ExtraAttr {
  name: string;
  size: number;
  def: number[];
}

/** Accumulates geometry for one material. */
export class Batch {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  readonly show: number[] = [];
  readonly idx: number[] = [];
  readonly extra: Map<string, { size: number; def: number[]; data: number[] }> = new Map();
  readonly uv: number[] | null;
  private count = 0;

  constructor(extras: ExtraAttr[] = [], withUv = false) {
    for (const e of extras) this.extra.set(e.name, { size: e.size, def: e.def, data: [] });
    this.uv = withUv ? [] : null;
  }

  get vertexCount(): number {
    return this.count;
  }
  get triangleCount(): number {
    return this.idx.length / 3;
  }

  add(geo: THREE.BufferGeometry, matrix?: THREE.Matrix4 | null, o: AddOpts = {}): void {
    const pa = geo.getAttribute('position') as THREE.BufferAttribute;
    let na = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
    if (!na) {
      geo.computeVertexNormals();
      na = geo.getAttribute('normal') as THREE.BufferAttribute;
    }
    const ua = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const base = this.count;
    if (matrix) _m3.getNormalMatrix(matrix);
    const det = matrix ? matrix.determinant() : 1;
    let tr = 1;
    let tg = 1;
    let tb = 1;
    if (o.tint !== undefined) {
      if (typeof o.tint === 'number') {
        if (Number.isInteger(o.tint) && o.tint > 8) {
          const c = new THREE.Color(o.tint);
          tr = c.r;
          tg = c.g;
          tb = c.b;
        } else tr = tg = tb = o.tint; // scalar brightness multiplier
      } else [tr, tg, tb] = o.tint;
    }
    const s0 = o.show ? o.show[0] : 0;
    const s1 = o.show ? o.show[1] : 0;
    const aoH = o.aoHeight ?? 1.6;
    const aoMin = o.aoMin ?? 0.5;
    for (let i = 0; i < pa.count; i++) {
      _v.fromBufferAttribute(pa, i);
      _n.fromBufferAttribute(na, i);
      if (matrix) {
        _v.applyMatrix4(matrix);
        _n.applyMatrix3(_m3).normalize();
      }
      this.pos.push(_v.x, _v.y, _v.z);
      this.nor.push(_n.x, _n.y, _n.z);
      let k = 1;
      if (o.aoBase !== undefined) {
        const t = Math.min(1, Math.max(0, (_v.y - o.aoBase) / aoH));
        k *= aoMin + (1 - aoMin) * (t * t * (3 - 2 * t));
      }
      if (o.shade) k *= o.shade(_v, _n);
      this.col.push(tr * k, tg * k, tb * k);
      this.show.push(s0, s1);
      if (this.uv) {
        if (ua) this.uv.push(ua.getX(i), ua.getY(i));
        else this.uv.push(0, 0);
      }
      for (const [name, e] of this.extra) {
        const v = o.extra?.[name] ?? e.def;
        for (let c = 0; c < e.size; c++) e.data.push(v[c] ?? 0);
      }
    }
    const index = geo.getIndex();
    const flip = det < 0;
    if (index) {
      for (let i = 0; i < index.count; i += 3) {
        const a = index.getX(i);
        const b = index.getX(i + 1);
        const c = index.getX(i + 2);
        if (flip) this.idx.push(base + a, base + c, base + b);
        else this.idx.push(base + a, base + b, base + c);
      }
    } else {
      for (let i = 0; i < pa.count; i += 3) {
        if (flip) this.idx.push(base + i, base + i + 2, base + i + 1);
        else this.idx.push(base + i, base + i + 1, base + i + 2);
      }
    }
    this.count += pa.count;
  }

  /** Append raw arrays (already in world space). */
  addRaw(pos: ArrayLike<number>, nor: ArrayLike<number>, idx: ArrayLike<number>, col?: ArrayLike<number>, extra?: Record<string, ArrayLike<number>>, show?: [number, number]): void {
    const base = this.count;
    const n = pos.length / 3;
    for (let i = 0; i < pos.length; i++) {
      this.pos.push(pos[i]);
      this.nor.push(nor[i]);
    }
    for (let i = 0; i < n; i++) {
      if (col) this.col.push(col[i * 3], col[i * 3 + 1], col[i * 3 + 2]);
      else this.col.push(1, 1, 1);
      this.show.push(show ? show[0] : 0, show ? show[1] : 0);
      if (this.uv) this.uv.push(0, 0);
    }
    for (const [name, e] of this.extra) {
      const src = extra?.[name];
      if (src) for (let i = 0; i < src.length; i++) e.data.push(src[i]);
      else for (let i = 0; i < n; i++) for (let c = 0; c < e.size; c++) e.data.push(e.def[c] ?? 0);
    }
    for (let i = 0; i < idx.length; i++) this.idx.push(base + idx[i]);
    this.count += n;
  }

  build(): THREE.BufferGeometry | null {
    if (this.count === 0) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aShow', new THREE.Float32BufferAttribute(this.show, 2));
    if (this.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    for (const [name, e] of this.extra) g.setAttribute(name, new THREE.Float32BufferAttribute(e.data, e.size));
    g.setIndex(this.count > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────────────────────────────────────── transforms

/** Compose a matrix from position, Euler rotation (XYZ) and scale. */
export function mat(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): THREE.Matrix4 {
  _e.set(rx, ry, rz, 'XYZ');
  _q.setFromEuler(_e);
  _s.set(sx, sy, sz);
  _p.set(x, y, z);
  return new THREE.Matrix4().compose(_p, _q, _s);
}

/** Matrix that maps local +Y onto the segment a→b (for struts / pipes), positioned at the midpoint. */
export function alongY(a: THREE.Vector3, b: THREE.Vector3, sx = 1, sz = 1): THREE.Matrix4 {
  const d = _v.subVectors(b, a);
  const len = d.length();
  _q.setFromUnitVectors(_up, d.normalize());
  _p.addVectors(a, b).multiplyScalar(0.5);
  _s.set(sx, len, sz);
  return new THREE.Matrix4().compose(_p, _q, _s);
}

// ─────────────────────────────────────────────────────────────── primitives

const geoCache = new Map<string, THREE.BufferGeometry>();
function cached(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let g = geoCache.get(key);
  if (!g) {
    g = make();
    geoCache.set(key, g);
  }
  return g;
}
/** Free the primitive cache (geometries are only templates: their data is copied into batches). */
export function clearPrimitiveCache(): void {
  for (const g of geoCache.values()) g.dispose();
  geoCache.clear();
}

/** Bevelled box centred at the origin. r = bevel radius (absolute units). */
export function bbox(w: number, h: number, d: number, r = 0.08, seg = 1): THREE.BufferGeometry {
  const minDim = Math.min(w, h, d);
  if ((gLod === 2 && minDim < 1.2) || (gLod === 1 && minDim < 0.2) || r <= 0) {
    return cached(`pb${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}`, () => {
      const g = new THREE.BoxGeometry(w, h, d);
      g.deleteAttribute('uv');
      return g;
    });
  }
  if (gLod > 0) seg = 1;
  const rr = Math.min(r, w * 0.49, h * 0.49, d * 0.49);
  return cached(`bb${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)},${rr.toFixed(3)},${seg}`, () => {
    const g = new RoundedBoxGeometry(w, h, d, seg, rr);
    g.deleteAttribute('uv');
    return mergeVertices(g, 1e-4);
  });
}

/** Lathe around +Y from (radius, y) profile points; seg = radial segments. */
export function lathe(profile: [number, number][], seg = 24, phiStart = 0, phiLength = Math.PI * 2): THREE.BufferGeometry {
  seg = sseg(seg, 8);
  const key = `la${seg},${phiStart.toFixed(3)},${phiLength.toFixed(3)}:` + profile.map((p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`).join(';');
  return cached(key, () => {
    const pts = profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 0), y));
    const g = new THREE.LatheGeometry(pts, seg, phiStart, phiLength);
    g.deleteAttribute('uv');
    const m = mergeVertices(g, 1e-4);
    m.computeVertexNormals();
    return m;
  });
}

/** Cylinder along Y with small chamfers on both caps (smooth sides, crisp-but-soft rims). */
export function ccyl(r: number, h: number, seg = 24, ch = 0.04, rTop = r): THREE.BufferGeometry {
  const c = Math.min(ch, r * 0.3, rTop * 0.3, h * 0.25);
  const y0 = -h / 2;
  const y1 = h / 2;
  return lathe(
    [
      [0, y0],
      [r - c, y0],
      [r, y0 + c],
      [rTop, y1 - c],
      [rTop - c, y1],
      [0, y1],
    ],
    seg,
  );
}

/** Open tube (no caps) along Y. */
export function tubeY(r: number, h: number, seg = 12): THREE.BufferGeometry {
  return cached(`ty${r},${h},${seg}`, () => {
    const g = new THREE.CylinderGeometry(r, r, h, seg, 1, true);
    g.deleteAttribute('uv');
    return mergeVertices(g, 1e-5);
  });
}

/** Unit strut (radius 1, length 1 along Y, open ends) — scale with alongY(a, b, r, r). */
export function unitStrut(seg = 8): THREE.BufferGeometry {
  seg = sseg(seg, 4);
  return cached(`us${seg}`, () => {
    const g = new THREE.CylinderGeometry(1, 1, 1, seg, 1, true);
    g.deleteAttribute('uv');
    return mergeVertices(g, 1e-5);
  });
}

export function sphere(r: number, ws = 24, hs = 16, thetaLen = Math.PI): THREE.BufferGeometry {
  ws = sseg(ws, 6);
  hs = sseg(hs, 4);
  return cached(`sp${r},${ws},${hs},${thetaLen.toFixed(3)}`, () => {
    const g = new THREE.SphereGeometry(r, ws, hs, 0, Math.PI * 2, 0, thetaLen);
    g.deleteAttribute('uv');
    return mergeVertices(g, 1e-5);
  });
}

export function torus(R: number, r: number, rs = 10, ts = 32, arc = Math.PI * 2): THREE.BufferGeometry {
  rs = sseg(rs, 4);
  ts = sseg(ts, 8);
  return cached(`to${R},${r},${rs},${ts},${arc.toFixed(3)}`, () => {
    const g = new THREE.TorusGeometry(R, r, rs, ts, arc);
    g.deleteAttribute('uv');
    return mergeVertices(g, 1e-5);
  });
}

/** Tube along a polyline/curve through points. */
export function tubePath(points: THREE.Vector3[], r: number, radial = 8, segPerUnit = 2, closed = false): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points, closed, 'centripetal', 0.5);
  const len = curve.getLength();
  const g = new THREE.TubeGeometry(curve, Math.max(2, Math.ceil(len * segPerUnit * (gLod === 0 ? 1 : gLod === 1 ? 0.75 : 0.5))), r, sseg(radial, 4), closed);
  g.deleteAttribute('uv');
  return g;
}

/** Extrude a 2D outline (XY plane, CCW) along +Z by depth, with a rounded bevel. Centred in Z. */
export function extrude(shape: [number, number][], depth: number, bevel = 0.06, bevelSeg = 2, curveSeg = 6): THREE.BufferGeometry {
  const key = `ex${depth},${bevel},${bevelSeg}:` + shape.map((p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`).join(';');
  return cached(key, () => {
    const s = new THREE.Shape(shape.map(([x, y]) => new THREE.Vector2(x, y)));
    const g = new THREE.ExtrudeGeometry(s, {
      depth: Math.max(0.001, depth - bevel * 2),
      bevelEnabled: bevel > 0,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelOffset: -bevel,
      bevelSegments: bevelSeg,
      curveSegments: curveSeg,
    });
    g.translate(0, 0, -(depth - bevel * 2) / 2);
    g.deleteAttribute('uv');
    const m = mergeVertices(g, 1e-4);
    // smooth bevel normals but keep the big faces flat: recompute with an angle threshold
    return toCreasedNormals(m, Math.PI / 5);
  });
}

/** Recompute normals so that edges sharper than `angle` stay crisp while bevels shade smoothly. */
export function toCreasedNormals(geo: THREE.BufferGeometry, angle: number): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const faceN: THREE.Vector3[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let i = 0; i < n; i += 3) {
    a.fromBufferAttribute(pos, i);
    b.fromBufferAttribute(pos, i + 1);
    c.fromBufferAttribute(pos, i + 2);
    const fn = new THREE.Vector3().subVectors(c, b).cross(new THREE.Vector3().subVectors(a, b));
    const area = fn.length();
    faceN.push(area > 0 ? fn.divideScalar(area).multiplyScalar(Math.min(area, 1e3)) : fn);
  }
  const keyOf = (i: number) => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
  const map = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const k = keyOf(i);
    let l = map.get(k);
    if (!l) map.set(k, (l = []));
    l.push(i);
  }
  const cosA = Math.cos(angle);
  const normals = new Float32Array(n * 3);
  const unit: THREE.Vector3[] = faceN.map((f) => f.clone().normalize());
  for (let i = 0; i < n; i++) {
    const fi = Math.floor(i / 3);
    const own = unit[fi];
    const acc = new THREE.Vector3();
    for (const j of map.get(keyOf(i))!) {
      const fj = Math.floor(j / 3);
      if (unit[fj].dot(own) >= cosA) acc.add(faceN[fj]);
    }
    acc.normalize();
    normals[i * 3] = acc.x;
    normals[i * 3 + 1] = acc.y;
    normals[i * 3 + 2] = acc.z;
  }
  g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return mergeVertices(g, 1e-4);
}

/** Rectangular hollow frame (door / window surround) in the XY plane, depth along Z. */
export function frame(w: number, h: number, t: number, depth: number, r = 0.03): THREE.BufferGeometry[] {
  return [bbox(w, t, depth, r), bbox(w, t, depth, r), bbox(t, h - 2 * t, depth, r), bbox(t, h - 2 * t, depth, r)];
}

/** Planar quad facing +Z (for window panes / decals), optionally with UVs. */
export function quad(w: number, h: number): THREE.BufferGeometry {
  return cached(`q${w},${h}`, () => new THREE.PlaneGeometry(w, h));
}

/** Smooth ellipsoid-ish boulder from a displaced icosphere (deterministic per seed). */
export function boulder(seed: number, detail: number, rough = 0.28): THREE.BufferGeometry {
  return cached(`bo${seed},${detail},${rough}`, () => {
    let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, detail);
    g.deleteAttribute('uv');
    g.deleteAttribute('normal');
    g = mergeVertices(g, 1e-5);
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const s1 = (seed * 12.9898) % 7;
    const s2 = (seed * 78.233) % 5;
    for (let i = 0; i < p.count; i++) {
      _v.fromBufferAttribute(p, i);
      const n =
        Math.sin(_v.x * 2.1 + s1) * Math.cos(_v.y * 2.7 + s2) * 0.5 +
        Math.sin(_v.z * 3.3 + s2 * 1.7) * Math.cos(_v.x * 1.9 - s1) * 0.35 +
        Math.sin((_v.x + _v.y + _v.z) * 5.1 + s1 * 2.3) * 0.15;
      // flatten into slab-like fractured faces
      let k = 1 + n * rough;
      if (_v.y < -0.3) k *= 1 - (-_v.y - 0.3) * 0.45;
      _v.multiplyScalar(k);
      p.setXYZ(i, _v.x, _v.y * 0.8, _v.z);
    }
    g.computeVertexNormals();
    return g;
  });
}

/**
 * Concrete armour unit (tetrapod): a rounded core and four tapered legs on tetrahedral axes.
 * Leg length ≈ 1.05 (tip from the centre) — scale with the matrix (s ≈ 1.4–1.9 m for 10–25 t units).
 */
export function tetrapod(seg = 10): THREE.BufferGeometry {
  return cached(`tp${seg},${gLod}`, () => {
    const prof: [number, number][] =
      seg > 8
        ? [
            [0.47, -0.12],
            [0.45, 0.2],
            [0.41, 0.48],
            [0.37, 0.74],
            [0.34, 0.9],
            [0.29, 0.99],
            [0.18, 1.045],
            [0, 1.06],
          ]
        : [
            [0.47, -0.12],
            [0.4, 0.5],
            [0.33, 0.93],
            [0.2, 1.04],
            [0, 1.06],
          ];
    const parts: THREE.BufferGeometry[] = [];
    const s89 = Math.sqrt(8 / 9);
    const dirs = [
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(s89, -1 / 3, 0),
      new THREE.Vector3(-s89 / 2, -1 / 3, (s89 * Math.sqrt(3)) / 2),
      new THREE.Vector3(-s89 / 2, -1 / 3, (-s89 * Math.sqrt(3)) / 2),
    ];
    for (const d of dirs) {
      const leg = lathe(prof, seg).clone();
      _q.setFromUnitVectors(_up, d);
      leg.applyQuaternion(_q);
      parts.push(leg);
    }
    parts.push(sphere(0.52, seg, Math.max(4, Math.round(seg * 0.6))).clone());
    for (const g of parts) for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    const m = mergeGeometries(parts, false)!;
    for (const g of parts) g.dispose();
    return m;
  });
}

export const V3 = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);
