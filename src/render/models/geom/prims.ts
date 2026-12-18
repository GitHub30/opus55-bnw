/**
 * Procedural primitives that write straight into a MeshBuilder (current local frame of its Xform).
 * Every primitive emits analytic / crease-aware normals and world-unit UVs (see builder.ts).
 *
 *  box        crisp box (face mask to skip hidden faces)
 *  rbox       rounded box with real bevel segments (exact normals, watertight)
 *  cylinder   cylinder / cone between two points (optional caps)
 *  lathe      surface of revolution from an (r, y) profile with crease-angle normals
 *  prism      plan-view polygon extruded upward with rounded corners, taper and top bevel
 *  sweep      generic (outline × profile) sweep used by prism
 *  extrudeZ   XY side-profile polygon extruded along Z (via prism)
 *  tube       tube along a polyline with parallel-transport frames
 *  surface    parametric grid surface with accumulated normals
 *  ellipsoid, sphere, torus, disc, quad, panel
 */
import { ShapeUtils, Vector2 } from '../../../gpu';
import type { MeshBuilder } from './builder';

export const FACE = { PX: 1, NX: 2, PY: 4, NY: 8, PZ: 16, NZ: 32, ALL: 63, NO_BOTTOM: 63 & ~8 } as const;

// face table: normal axis, sign, tangent axes T1, T2 with T1 × T2 = sign·N
const FACES: readonly [number, number, number, number, number][] = [
  [0, 1, 1, 2, FACE.PX],
  [0, -1, 2, 1, FACE.NX],
  [1, 1, 2, 0, FACE.PY],
  [1, -1, 0, 2, FACE.NY],
  [2, 1, 0, 1, FACE.PZ],
  [2, -1, 1, 0, FACE.NZ],
];

function faceUV(axis: number, sign: number, x: number, y: number, z: number, top: number, out: number[]): void {
  if (axis === 0) {
    out[0] = sign > 0 ? -z : z;
    out[1] = y - top;
  } else if (axis === 2) {
    out[0] = sign > 0 ? x : -x;
    out[1] = y - top;
  } else {
    out[0] = x;
    out[1] = sign > 0 ? -z : z;
  }
}

const _uv = [0, 0];
const _c = [0, 0, 0];

/** Axis-aligned box centred at (cx, cy, cz). */
export function box(b: MeshBuilder, cx: number, cy: number, cz: number, w: number, h: number, d: number, faces: number = FACE.ALL): void {
  const half = [w / 2, h / 2, d / 2];
  const ctr = [cx, cy, cz];
  const top = cy + h / 2;
  for (const [ax, sg, t1, t2, bit] of FACES) {
    if (!(faces & bit)) continue;
    const base = b.vc;
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 2; j++) {
        _c[ax] = ctr[ax] + sg * half[ax];
        _c[t1] = ctr[t1] + (i ? 1 : -1) * half[t1];
        _c[t2] = ctr[t2] + (j ? 1 : -1) * half[t2];
        faceUV(ax, sg, _c[0], _c[1], _c[2], top, _uv);
        const n0 = ax === 0 ? sg : 0;
        const n1 = ax === 1 ? sg : 0;
        const n2 = ax === 2 ? sg : 0;
        b.v(_c[0], _c[1], _c[2], n0, n1, n2, _uv[0], _uv[1]);
      }
    }
    // vertices: (i,j) → base + i*2 + j
    b.quad(base, base + 2, base + 3, base + 1);
  }
}

/** Rounded box centred at (cx, cy, cz) with bevel radius r and `segs` bevel segments (0 → crisp box). */
export function rbox(
  b: MeshBuilder,
  cx: number,
  cy: number,
  cz: number,
  w: number,
  h: number,
  d: number,
  r: number,
  segs: number,
  faces: number = FACE.ALL,
): void {
  r = Math.min(r, w / 2, h / 2, d / 2);
  if (segs <= 0 || r <= 1e-6) {
    box(b, cx, cy, cz, w, h, d, faces);
    return;
  }
  const inner = [w / 2 - r, h / 2 - r, d / 2 - r];
  const ctr = [cx, cy, cz];
  const top = cy + h / 2;
  // tangent samples: (inner sign, tan β)
  const n = 2 * (segs + 1);
  const sIn = new Float64Array(n);
  const sTan = new Float64Array(n);
  for (let i = 0; i <= segs; i++) {
    sIn[i] = -1;
    sTan[i] = Math.tan((-Math.PI / 4) * (1 - i / segs));
    sIn[segs + 1 + i] = 1;
    sTan[segs + 1 + i] = Math.tan((Math.PI / 4) * (i / segs));
  }
  const dir = [0, 0, 0];
  const pos = [0, 0, 0];
  for (const [ax, sg, t1, t2, bit] of FACES) {
    if (!(faces & bit)) continue;
    const base = b.vc;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        dir[ax] = sg;
        dir[t1] = sTan[i];
        dir[t2] = sTan[j];
        const l = Math.hypot(dir[0], dir[1], dir[2]);
        const dx = dir[0] / l;
        const dy = dir[1] / l;
        const dz = dir[2] / l;
        pos[ax] = sg * inner[ax];
        pos[t1] = sIn[i] * inner[t1];
        pos[t2] = sIn[j] * inner[t2];
        const x = ctr[0] + pos[0] + r * dx;
        const y = ctr[1] + pos[1] + r * dy;
        const z = ctr[2] + pos[2] + r * dz;
        faceUV(ax, sg, x, y, z, top, _uv);
        b.v(x, y, z, dx, dy, dz, _uv[0], _uv[1]);
      }
    }
    for (let i = 0; i < n - 1; i++) {
      for (let j = 0; j < n - 1; j++) {
        const a = base + i * n + j;
        b.quad(a, a + n, a + n + 1, a + 1);
      }
    }
  }
}

/** Cylinder along local +Y from y = 0 to y = h. caps: bit 1 = bottom, bit 2 = top. */
export function cylY(b: MeshBuilder, r0: number, r1: number, h: number, segs: number, caps = 3, phase = 0): void {
  const slope = (r0 - r1) / h;
  const rm = Math.max(r0, r1);
  const base = b.vc;
  for (let j = 0; j <= segs; j++) {
    const a = phase + (j / segs) * Math.PI * 2;
    const s = Math.sin(a);
    const c = Math.cos(a);
    b.v(r0 * s, 0, r0 * c, s, slope, c, a * rm, -h);
    b.v(r1 * s, h, r1 * c, s, slope, c, a * rm, 0);
  }
  for (let j = 0; j < segs; j++) {
    const k = base + j * 2;
    b.quad(k, k + 2, k + 3, k + 1);
  }
  if (caps & 1 && r0 > 1e-6) {
    const c0 = b.vc;
    b.v(0, 0, 0, 0, -1, 0, 0, 0);
    for (let j = 0; j <= segs; j++) {
      const a = phase + (j / segs) * Math.PI * 2;
      b.v(r0 * Math.sin(a), 0, r0 * Math.cos(a), 0, -1, 0, r0 * Math.sin(a), r0 * Math.cos(a));
    }
    for (let j = 0; j < segs; j++) b.tri(c0, c0 + 2 + j, c0 + 1 + j);
  }
  if (caps & 2 && r1 > 1e-6) {
    const c1 = b.vc;
    b.v(0, h, 0, 0, 1, 0, 0, 0);
    for (let j = 0; j <= segs; j++) {
      const a = phase + (j / segs) * Math.PI * 2;
      b.v(r1 * Math.sin(a), h, r1 * Math.cos(a), 0, 1, 0, r1 * Math.sin(a), -r1 * Math.cos(a));
    }
    for (let j = 0; j < segs; j++) b.tri(c1, c1 + 1 + j, c1 + 2 + j);
  }
}

/** Cylinder / cone between two points (in the current frame). */
export function cylinder(
  b: MeshBuilder,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  r0: number,
  r1: number,
  segs: number,
  caps = 3,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  const h = Math.hypot(dx, dy, dz);
  if (h < 1e-9) return;
  b.xf.push();
  b.xf.alignY(dx, dy, dz, x0, y0, z0);
  cylY(b, r0, r1, h, segs, caps);
  b.xf.pop();
}

export interface LatheOpts {
  /** Crease angle in degrees: profile corners sharper than this get split normals (default 40). */
  crease?: number;
  phi0?: number;
  phiLen?: number;
}

/**
 * Surface of revolution around local +Y. `prof` = [r0, y0, r1, y1, …] from bottom to top.
 * Points with r = 0 become poles (triangle fans).
 */
export function lathe(b: MeshBuilder, prof: readonly number[], segs: number, o: LatheOpts = {}): void {
  const K = prof.length / 2;
  if (K < 2) return;
  const creaseCos = Math.cos(((o.crease ?? 40) * Math.PI) / 180);
  const phi0 = o.phi0 ?? 0;
  const phiLen = o.phiLen ?? Math.PI * 2;
  // segment normals
  const snr: number[] = [];
  const sny: number[] = [];
  const slen: number[] = [];
  let total = 0;
  for (let k = 0; k < K - 1; k++) {
    const dr = prof[k * 2 + 2] - prof[k * 2];
    const dy = prof[k * 2 + 3] - prof[k * 2 + 1];
    const l = Math.hypot(dr, dy) || 1e-9;
    snr.push(dy / l);
    sny.push(-dr / l);
    slen.push(l);
    total += l;
  }
  // rings: for each vertex k a lower ring (top of segment k-1) and upper ring (bottom of segment k)
  type Ring = { r: number; y: number; nr: number; ny: number; v: number; start: number };
  const lower: Ring[] = [];
  const upper: Ring[] = [];
  let acc = 0;
  const rings: Ring[] = [];
  const mk = (k: number, nr: number, ny: number): Ring => {
    const R: Ring = { r: prof[k * 2], y: prof[k * 2 + 1], nr, ny, v: acc - total, start: 0 };
    rings.push(R);
    return R;
  };
  for (let k = 0; k < K; k++) {
    if (k > 0) acc += slen[k - 1];
    const hasBelow = k > 0;
    const hasAbove = k < K - 1;
    if (hasBelow && hasAbove) {
      const d = snr[k - 1] * snr[k] + sny[k - 1] * sny[k];
      if (d >= creaseCos) {
        const nr = snr[k - 1] + snr[k];
        const ny = sny[k - 1] + sny[k];
        const l = Math.hypot(nr, ny) || 1;
        const R = mk(k, nr / l, ny / l);
        lower.push(R);
        upper.push(R);
      } else {
        lower.push(mk(k, snr[k - 1], sny[k - 1]));
        upper.push(mk(k, snr[k], sny[k]));
      }
    } else if (hasAbove) {
      const R = mk(k, snr[k], sny[k]);
      lower.push(R);
      upper.push(R);
    } else {
      const R = mk(k, snr[k - 1], sny[k - 1]);
      lower.push(R);
      upper.push(R);
    }
  }
  // emit ring vertices
  for (const R of rings) {
    R.start = b.vc;
    for (let j = 0; j <= segs; j++) {
      const a = phi0 + (j / segs) * phiLen;
      const s = Math.sin(a);
      const c = Math.cos(a);
      b.v(R.r * s, R.y, R.r * c, R.nr * s, R.ny, R.nr * c, a * R.r, R.v);
    }
  }
  for (let k = 0; k < K - 1; k++) {
    const A = upper[k];
    const B = lower[k + 1];
    const poleA = A.r < 1e-7;
    const poleB = B.r < 1e-7;
    if (poleA && poleB) continue;
    for (let j = 0; j < segs; j++) {
      const a0 = A.start + j;
      const b0 = B.start + j;
      if (poleA) b.tri(a0, b0 + 1, b0);
      else if (poleB) b.tri(a0, a0 + 1, b0);
      else b.quad(a0, a0 + 1, b0 + 1, b0);
    }
  }
}

// ───────────────────────────────────────────────────────── sweep / prism

/** Plan outline with per-point outward normal, miter offset direction and perimeter coordinate. */
export interface Outline {
  x: number[];
  z: number[];
  nx: number[];
  nz: number[];
  mx: number[];
  mz: number[];
  u: number[];
  /** Indices where a crisp crease starts (duplicate point with a new normal) — quads across i-1→i are skipped. */
  crease: boolean[];
  /** Convex arc points: arc centre, radius and the sharp-corner miter (insets deeper than the radius
   *  collapse onto the mitred sharp corner instead of folding through the centre). rr = 0 → not an arc. */
  cx: number[];
  cz: number[];
  rr: number[];
  kx: number[];
  kz: number[];
}

/** Outline point i offset by h along its miter (h < 0 = inset), handling convex arcs correctly. */
export function outlineAt(O: Outline, i: number, h: number, out: number[]): number[] {
  const r = O.rr[i];
  if (r > 0 && r + h < 0) {
    out[0] = O.cx[i] + O.kx[i] * (h + r);
    out[1] = O.cz[i] + O.kz[i] * (h + r);
  } else {
    out[0] = O.x[i] + O.mx[i] * h;
    out[1] = O.z[i] + O.mz[i] * h;
  }
  return out;
}

/** Signed area (positive = our canonical orientation with outward normal (dz, -dx)). */
export function polyArea(p: readonly number[]): number {
  let a = 0;
  const n = p.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += p[i * 2] * p[j * 2 + 1] - p[j * 2] * p[i * 2 + 1];
  }
  return a / 2;
}

/** Build a closed outline from a polygon [x0,z0,x1,z1,…] with rounded corners (radius r, rs segments). */
export function makeOutline(poly: readonly number[], r = 0, rs = 0): Outline {
  let p = poly.slice();
  if (polyArea(p) < 0) {
    const q: number[] = [];
    for (let i = p.length / 2 - 1; i >= 0; i--) q.push(p[i * 2], p[i * 2 + 1]);
    p = q;
  }
  const n = p.length / 2;
  const O: Outline = { x: [], z: [], nx: [], nz: [], mx: [], mz: [], u: [], crease: [], cx: [], cz: [], rr: [], kx: [], kz: [] };
  const push = (x: number, z: number, nx: number, nz: number, mx: number, mz: number, crease: boolean, arc?: number[]) => {
    O.x.push(x);
    O.z.push(z);
    O.nx.push(nx);
    O.nz.push(nz);
    O.mx.push(mx);
    O.mz.push(mz);
    O.crease.push(crease);
    O.cx.push(arc ? arc[0] : 0);
    O.cz.push(arc ? arc[1] : 0);
    O.rr.push(arc ? arc[2] : 0);
    O.kx.push(arc ? arc[3] : 0);
    O.kz.push(arc ? arc[4] : 0);
  };
  for (let i = 0; i < n; i++) {
    const px = p[i * 2];
    const pz = p[i * 2 + 1];
    const ax = p[((i + n - 1) % n) * 2];
    const az = p[((i + n - 1) % n) * 2 + 1];
    const bx = p[((i + 1) % n) * 2];
    const bz = p[((i + 1) % n) * 2 + 1];
    let d1x = px - ax;
    let d1z = pz - az;
    let d2x = bx - px;
    let d2z = bz - pz;
    const l1 = Math.hypot(d1x, d1z) || 1;
    const l2 = Math.hypot(d2x, d2z) || 1;
    d1x /= l1;
    d1z /= l1;
    d2x /= l2;
    d2z /= l2;
    const n1x = d1z;
    const n1z = -d1x;
    const n2x = d2z;
    const n2z = -d2x;
    const cross = d1x * d2z - d1z * d2x; // >0 left turn (convex for our orientation)… sign depends on axes
    const dot = d1x * d2x + d1z * d2z;
    const turn = Math.atan2(cross, dot); // signed turning angle
    const rr = Math.min(r, 0.45 * Math.min(l1, l2) / Math.max(1e-6, Math.tan(Math.abs(turn) / 2)));
    if (rs > 0 && rr > 1e-6 && Math.abs(turn) > 1e-3) {
      const t = rr * Math.tan(Math.abs(turn) / 2);
      const t1x = px - d1x * t;
      const t1z = pz - d1z * t;
      // centre is on the inner side of edge 1
      const convex = n1x * d2x + n1z * d2z < 0; // turning away from outward normal → convex
      const cx = t1x + (convex ? -n1x : n1x) * rr;
      const cz = t1z + (convex ? -n1z : n1z) * rr;
      const a0 = Math.atan2(t1z - cz, t1x - cx);
      const t2x = px + d2x * t;
      const t2z = pz + d2z * t;
      let a1 = Math.atan2(t2z - cz, t2x - cx);
      let da = a1 - a0;
      while (da > Math.PI) da -= Math.PI * 2;
      while (da < -Math.PI) da += Math.PI * 2;
      a1 = a0 + da;
      const den = 1 + n1x * n2x + n1z * n2z;
      const kx = den > 1e-3 ? (n1x + n2x) / den : n1x;
      const kz = den > 1e-3 ? (n1z + n2z) / den : n1z;
      const arcInfo = convex ? [cx, cz, rr, kx, kz] : undefined;
      for (let s = 0; s <= rs; s++) {
        const a = a0 + (da * s) / rs;
        const ex = Math.cos(a);
        const ez = Math.sin(a);
        const x = cx + ex * rr;
        const z = cz + ez * rr;
        const nx = convex ? ex : -ex;
        const nz = convex ? ez : -ez;
        push(x, z, nx, nz, nx, nz, false, arcInfo);
      }
    } else {
      // crisp corner: two points, miter offset shared
      const den = 1 + n1x * n2x + n1z * n2z;
      const mx = den > 1e-3 ? (n1x + n2x) / den : n1x;
      const mz = den > 1e-3 ? (n1z + n2z) / den : n1z;
      if (Math.abs(turn) < 1e-3) {
        push(px, pz, n1x, n1z, mx, mz, false);
      } else {
        push(px, pz, n1x, n1z, mx, mz, false);
        push(px, pz, n2x, n2z, mx, mz, true);
      }
    }
  }
  // perimeter coordinate
  let u = 0;
  for (let i = 0; i < O.x.length; i++) {
    if (i > 0) u += Math.hypot(O.x[i] - O.x[i - 1], O.z[i] - O.z[i - 1]);
    O.u.push(u);
  }
  return O;
}

/** Vertical profile entry: horizontal outward offset h (negative = inset), height y, normal (nh, ny). */
export interface ProfilePt {
  h: number;
  y: number;
  nh: number;
  ny: number;
}

/** Wall profile from y0 to y1 with taper (top inset) and rounded/chamfered top (and optional bottom) bevel. */
export function wallProfile(y0: number, y1: number, taper = 0, bevel = 0, bs = 2, bottomBevel = 0): ProfilePt[] {
  const H = y1 - y0;
  const L = Math.hypot(H, taper) || 1;
  const wnh = H / L; // wall outward normal
  const wny = taper / L;
  const dwh = -taper / L; // wall direction (upward)
  const dwy = H / L;
  const P: ProfilePt[] = [];
  const arc = (cx: number, cy: number, r: number, a0: number, a1: number, segs: number) => {
    for (let s = 0; s <= segs; s++) {
      const a = a0 + ((a1 - a0) * s) / segs;
      P.push({ h: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, nh: Math.cos(a), ny: Math.sin(a) });
    }
  };
  // bottom
  if (bottomBevel > 0) {
    const rb = Math.min(bottomBevel, H * 0.45);
    // corner at (0, y0) between the bottom face (moving outward +h) and the wall (direction dw)
    const phi = Math.acos(Math.max(-1, Math.min(1, dwh)));
    const t = rb * Math.tan(phi / 2);
    const cx = -t;
    const cy = y0 + rb;
    const aWall = Math.atan2(wny, wnh);
    if (bs > 0) arc(cx, cy, rb, -Math.PI / 2, aWall, bs);
    else {
      const fnh = Math.cos((aWall - Math.PI / 2) / 2);
      const fny = Math.sin((aWall - Math.PI / 2) / 2);
      P.push({ h: -t, y: y0, nh: fnh, ny: fny });
      P.push({ h: dwh * t, y: y0 + dwy * t, nh: fnh, ny: fny });
      P.push({ h: dwh * t, y: y0 + dwy * t, nh: wnh, ny: wny });
    }
  } else {
    P.push({ h: 0, y: y0, nh: wnh, ny: wny });
  }
  if (bevel > 0) {
    const rb = Math.min(bevel, H * 0.45);
    // turning angle between wall dir and inward horizontal (-1, 0)
    const phi = Math.acos(Math.max(-1, Math.min(1, dwh * -1 + dwy * 0)));
    const t = rb * Math.tan(phi / 2);
    const cornerH = -taper;
    const t1h = cornerH - dwh * t;
    const t1y = y1 - dwy * t;
    const cx = t1h - wnh * rb;
    const cy = t1y - wny * rb;
    const aWall = Math.atan2(wny, wnh);
    if (bs > 0) arc(cx, cy, rb, aWall, Math.PI / 2, bs);
    else {
      P.push({ h: t1h, y: t1y, nh: wnh, ny: wny });
      // chamfer facet
      const ch = cornerH - t;
      const fnh = Math.cos((aWall + Math.PI / 2) / 2);
      const fny = Math.sin((aWall + Math.PI / 2) / 2);
      P.push({ h: t1h, y: t1y, nh: fnh, ny: fny });
      P.push({ h: ch, y: y1, nh: fnh, ny: fny });
      P.push({ h: ch, y: y1, nh: 0, ny: 1 });
    }
  } else {
    P.push({ h: -taper, y: y1, nh: wnh, ny: wny });
  }
  return P;
}

export interface SweepOpts {
  /** Close the top with a cap at the last profile point (default true). */
  top?: boolean;
  /** Close the bottom at the first profile point (default false). */
  bottom?: boolean;
  /** y of the top edge used for wall UVs (v = y − vTop). Defaults to the highest profile y. */
  vTop?: number;
}

/** Sweep a vertical profile around a plan outline (walls + optional caps). */
export function sweep(b: MeshBuilder, O: Outline, P: readonly ProfilePt[], o: SweepOpts = {}): void {
  const N = O.x.length;
  const M = P.length;
  let vTop = o.vTop ?? -Infinity;
  if (o.vTop === undefined) for (const q of P) vTop = Math.max(vTop, q.y);
  const perim = O.u[N - 1] + Math.hypot(O.x[0] - O.x[N - 1], O.z[0] - O.z[N - 1]);
  // vertices: grid (N+1) × M, column N duplicates column 0 (uv seam)
  const base = b.vc;
  const xz = [0, 0];
  for (let i = 0; i <= N; i++) {
    const k = i % N;
    const u = i === N ? perim : O.u[k];
    for (let j = 0; j < M; j++) {
      const q = P[j];
      outlineAt(O, k, q.h, xz);
      b.v(xz[0], q.y, xz[1], O.nx[k] * q.nh, q.ny, O.nz[k] * q.nh, u, q.y - vTop);
    }
  }
  for (let i = 0; i < N; i++) {
    if (i + 1 < N && O.crease[i + 1]) continue; // zero-width quad between duplicated crease points
    for (let j = 0; j < M - 1; j++) {
      if (P[j].h === P[j + 1].h && P[j].y === P[j + 1].y) continue;
      const a = base + i * M + j;
      const c = base + (i + 1) * M + j;
      b.quad(a, a + 1, c + 1, c);
    }
  }
  const cap = (q: ProfilePt, up: boolean) => {
    const pts: Vector2[] = [];
    const idx: number[] = [];
    const start = b.vc;
    let lx = NaN;
    let lz = NaN;
    for (let i = 0; i < N; i++) {
      if (O.crease[i]) continue;
      outlineAt(O, i, q.h, xz);
      const x = xz[0];
      const z = xz[1];
      if (Math.abs(x - lx) < 1e-9 && Math.abs(z - lz) < 1e-9) continue; // collapsed arc points
      lx = x;
      lz = z;
      pts.push(new Vector2(x, z));
      idx.push(b.v(x, q.y, z, 0, up ? 1 : -1, 0, x, up ? -z : z));
    }
    if (pts.length < 3) return;
    const tris = ShapeUtils.triangulateShape(pts, []);
    for (const t of tris) {
      const A = pts[t[0]];
      const B = pts[t[1]];
      const C = pts[t[2]];
      // y-component of (B−A)×(C−A) in (x,y,z) with points in XZ: (Bz−Az)(Cx−Ax) − (Bx−Ax)(Cz−Az)
      const ny = (B.y - A.y) * (C.x - A.x) - (B.x - A.x) * (C.y - A.y);
      if (ny > 0 === up) b.tri(idx[t[0]], idx[t[1]], idx[t[2]]);
      else b.tri(idx[t[0]], idx[t[2]], idx[t[1]]);
    }
    void start;
  };
  if (o.top !== false) cap(P[M - 1], true);
  if (o.bottom) cap(P[0], false);
}

export interface PrismOpts {
  /** Plan-view corner radius and segments (0 → crisp vertical edges). */
  r?: number;
  rs?: number;
  /** Top edge bevel radius and segments (segments 0 → chamfer). */
  bevel?: number;
  bs?: number;
  /** Inset of the top outline relative to the base (sloped walls). */
  taper?: number;
  bottomBevel?: number;
  top?: boolean;
  bottom?: boolean;
}

/** Extrude a plan polygon [x,z,…] upward from y0 to y1 (rounded corners, taper, bevels). */
export function prism(b: MeshBuilder, poly: readonly number[], y0: number, y1: number, o: PrismOpts = {}): void {
  const O = makeOutline(poly, o.r ?? 0, o.rs ?? 0);
  const P = wallProfile(y0, y1, o.taper ?? 0, o.bevel ?? 0, o.bs ?? 2, o.bottomBevel ?? 0);
  sweep(b, O, P, { top: o.top, bottom: o.bottom, vTop: y1 });
}

/** Rectangle polygon helper (x0,z0)-(x1,z1). */
export function rect(x0: number, z0: number, x1: number, z1: number): number[] {
  return [x0, z0, x1, z0, x1, z1, x0, z1];
}

/** Extrude a side-profile polygon [x,y,…] (XY plane) along Z from z0 to z1. */
export function extrudeZ(b: MeshBuilder, polyXY: readonly number[], z0: number, z1: number, o: PrismOpts = {}): void {
  b.xf.push();
  // local (x, y, z) → node (x, z, y): polygon (x, "z") becomes (x, y); extrusion along Z
  b.xf.frame(1, 0, 0, 0, 0, 1, 0, 1, 0);
  prism(b, polyXY, z0, z1, { ...o, bottom: o.bottom ?? true });
  b.xf.pop();
}

// ───────────────────────────────────────────────────────── tube / surface

export interface TubeOpts {
  closed?: boolean;
  caps?: boolean;
  /** Radius at the end (tapered tube). */
  r1?: number;
}

/** Tube along a polyline [x,y,z,…] (parallel transport frames). */
export function tube(b: MeshBuilder, pts: readonly number[], r: number, segs: number, o: TubeOpts = {}): void {
  const n = pts.length / 3;
  if (n < 2) return;
  const closed = !!o.closed;
  const T: number[] = [];
  for (let i = 0; i < n; i++) {
    const ip = closed ? (i + n - 1) % n : Math.max(0, i - 1);
    const inx = closed ? (i + 1) % n : Math.min(n - 1, i + 1);
    let tx = pts[inx * 3] - pts[ip * 3];
    let ty = pts[inx * 3 + 1] - pts[ip * 3 + 1];
    let tz = pts[inx * 3 + 2] - pts[ip * 3 + 2];
    const l = Math.hypot(tx, ty, tz) || 1;
    tx /= l;
    ty /= l;
    tz /= l;
    T.push(tx, ty, tz);
  }
  // initial normal
  let nx = 0;
  let ny = 1;
  let nz = 0;
  if (Math.abs(T[1]) > 0.9) {
    nx = 1;
    ny = 0;
  }
  const rows = closed ? n + 1 : n;
  let len = 0;
  const base = b.vc;
  const capRings: number[][] = [];
  for (let ii = 0; ii < rows; ii++) {
    const i = ii % n;
    if (ii > 0) {
      const pi = (ii - 1) % n;
      len += Math.hypot(pts[i * 3] - pts[pi * 3], pts[i * 3 + 1] - pts[pi * 3 + 1], pts[i * 3 + 2] - pts[pi * 3 + 2]);
    }
    const tx = T[i * 3];
    const ty = T[i * 3 + 1];
    const tz = T[i * 3 + 2];
    // project previous normal
    const d = nx * tx + ny * ty + nz * tz;
    nx -= d * tx;
    ny -= d * ty;
    nz -= d * tz;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    // binormal = t × n
    const bx = ty * nz - tz * ny;
    const by = tz * nx - tx * nz;
    const bz = tx * ny - ty * nx;
    const rr = o.r1 !== undefined ? r + (o.r1 - r) * (ii / (rows - 1)) : r;
    const keep = o.caps && !closed && (ii === 0 || ii === rows - 1);
    const ring: number[] = [];
    for (let j = 0; j <= segs; j++) {
      const a = (j / segs) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const ox = c * nx + s * bx;
      const oy = c * ny + s * by;
      const oz = c * nz + s * bz;
      const px = pts[i * 3] + ox * rr;
      const py = pts[i * 3 + 1] + oy * rr;
      const pz = pts[i * 3 + 2] + oz * rr;
      if (keep) ring.push(px, py, pz);
      b.v(px, py, pz, ox, oy, oz, a * rr, len);
    }
    if (keep) capRings.push(ring);
  }
  const S = segs + 1;
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < segs; j++) {
      const a = base + i * S + j;
      b.quad(a, a + 1, a + S + 1, a + S);
    }
  }
  if (o.caps && !closed && capRings.length === 2) {
    for (let e = 0; e < 2; e++) {
      const end = e === 0 ? 0 : n - 1;
      const sgn = e === 0 ? -1 : 1;
      const tx = T[end * 3] * sgn;
      const ty = T[end * 3 + 1] * sgn;
      const tz = T[end * 3 + 2] * sgn;
      const ring = capRings[e];
      const c = b.vc;
      b.v(pts[end * 3], pts[end * 3 + 1], pts[end * 3 + 2], tx, ty, tz, 0, 0);
      for (let j = 0; j <= segs; j++) b.v(ring[j * 3], ring[j * 3 + 1], ring[j * 3 + 2], tx, ty, tz, ring[j * 3], ring[j * 3 + 2]);
      for (let j = 0; j < segs; j++) {
        if (e === 0) b.tri(c, c + 2 + j, c + 1 + j);
        else b.tri(c, c + 1 + j, c + 2 + j);
      }
    }
  }
}

/** Accumulate smooth normals for a (nu × nv) grid of positions (Float64Array xyz). */
export function gridNormals(P: Float64Array, nu: number, nv: number, closedU = false, closedV = false): Float64Array {
  const N = new Float64Array(nu * nv * 3);
  const at = (i: number, j: number) => (i * nv + j) * 3;
  for (let i = 0; i < nu - 1; i++) {
    for (let j = 0; j < nv - 1; j++) {
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i + 1, j + 1);
      const d = at(i, j + 1);
      const e1x = P[c] - P[a];
      const e1y = P[c + 1] - P[a + 1];
      const e1z = P[c + 2] - P[a + 2];
      const e2x = P[d] - P[b];
      const e2y = P[d + 1] - P[b + 1];
      const e2z = P[d + 2] - P[b + 2];
      const fx = e1y * e2z - e1z * e2y;
      const fy = e1z * e2x - e1x * e2z;
      const fz = e1x * e2y - e1y * e2x;
      for (const k of [a, b, c, d]) {
        N[k] += fx;
        N[k + 1] += fy;
        N[k + 2] += fz;
      }
    }
  }
  if (closedU) {
    for (let j = 0; j < nv; j++) {
      const a = at(0, j);
      const b = at(nu - 1, j);
      for (let c = 0; c < 3; c++) {
        const s = N[a + c] + N[b + c];
        N[a + c] = s;
        N[b + c] = s;
      }
    }
  }
  if (closedV) {
    for (let i = 0; i < nu; i++) {
      const a = at(i, 0);
      const b = at(i, nv - 1);
      for (let c = 0; c < 3; c++) {
        const s = N[a + c] + N[b + c];
        N[a + c] = s;
        N[b + c] = s;
      }
    }
  }
  for (let k = 0; k < N.length; k += 3) {
    const l = Math.hypot(N[k], N[k + 1], N[k + 2]);
    if (l > 1e-15) {
      N[k] /= l;
      N[k + 1] /= l;
      N[k + 2] /= l;
    }
  }
  return N;
}

export interface SurfaceOpts {
  closedU?: boolean;
  closedV?: boolean;
  /** Flip the facing (if ∂u × ∂v points inward). */
  flip?: boolean;
  /** UV from arc lengths (default) or param × scale. */
  uvScale?: [number, number];
  /** Skip zero-area triangles (degenerate poles). */
  checkDegenerate?: boolean;
}

/** Parametric surface: fn(u∈[0,1], v∈[0,1], out xyz). Outward = ∂P/∂u × ∂P/∂v (unless flip). */
export function surface(b: MeshBuilder, nu: number, nv: number, fn: (u: number, v: number, out: number[]) => void, o: SurfaceOpts = {}): void {
  const NU = nu + 1;
  const NV = nv + 1;
  const P = new Float64Array(NU * NV * 3);
  const tmp = [0, 0, 0];
  for (let i = 0; i < NU; i++) {
    for (let j = 0; j < NV; j++) {
      fn(i / nu, j / nv, tmp);
      const k = (i * NV + j) * 3;
      P[k] = tmp[0];
      P[k + 1] = tmp[1];
      P[k + 2] = tmp[2];
    }
  }
  emitGrid(b, P, NU, NV, o);
}

/** Emit a position grid (NU × NV) with accumulated normals. */
export function emitGrid(b: MeshBuilder, P: Float64Array, NU: number, NV: number, o: SurfaceOpts = {}): void {
  const N = gridNormals(P, NU, NV, o.closedU, o.closedV);
  const sg = o.flip ? -1 : 1;
  // uv: arc length along u (row 0) and along v (column 0) unless uvScale
  const U = new Float64Array(NU);
  const V = new Float64Array(NV);
  if (o.uvScale) {
    for (let i = 0; i < NU; i++) U[i] = (i / (NU - 1)) * o.uvScale[0];
    for (let j = 0; j < NV; j++) V[j] = (j / (NV - 1)) * o.uvScale[1];
  } else {
    const jm = Math.floor(NV / 2);
    const im = Math.floor(NU / 2);
    for (let i = 1; i < NU; i++) {
      const a = (i * NV + jm) * 3;
      const c = ((i - 1) * NV + jm) * 3;
      U[i] = U[i - 1] + Math.hypot(P[a] - P[c], P[a + 1] - P[c + 1], P[a + 2] - P[c + 2]);
    }
    for (let j = 1; j < NV; j++) {
      const a = (im * NV + j) * 3;
      const c = (im * NV + j - 1) * 3;
      V[j] = V[j - 1] + Math.hypot(P[a] - P[c], P[a + 1] - P[c + 1], P[a + 2] - P[c + 2]);
    }
  }
  const base = b.vc;
  for (let i = 0; i < NU; i++) {
    for (let j = 0; j < NV; j++) {
      const k = (i * NV + j) * 3;
      b.v(P[k], P[k + 1], P[k + 2], N[k] * sg, N[k + 1] * sg, N[k + 2] * sg, U[i], V[j]);
    }
  }
  const check = o.checkDegenerate ?? true;
  for (let i = 0; i < NU - 1; i++) {
    for (let j = 0; j < NV - 1; j++) {
      const a = base + i * NV + j;
      const bb = a + NV;
      const c = bb + 1;
      const d = a + 1;
      if (o.flip) {
        if (check) {
          triLocal(b, a, d, c);
          triLocal(b, a, c, bb);
        } else b.quad(a, d, c, bb);
      } else if (check) {
        triLocal(b, a, bb, c);
        triLocal(b, a, c, d);
      } else b.quad(a, bb, c, d);
    }
  }
}

/** Triangle with degenerate check on stored (node-space) positions; respects mirroring. */
function triLocal(b: MeshBuilder, a: number, c1: number, c2: number): void {
  const P = b.p;
  const ux = P[c1 * 3] - P[a * 3];
  const uy = P[c1 * 3 + 1] - P[a * 3 + 1];
  const uz = P[c1 * 3 + 2] - P[a * 3 + 2];
  const vx = P[c2 * 3] - P[a * 3];
  const vy = P[c2 * 3 + 1] - P[a * 3 + 1];
  const vz = P[c2 * 3 + 2] - P[a * 3 + 2];
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  if (cx * cx + cy * cy + cz * cz < 1e-18) return;
  b.tri(a, c1, c2);
}

// ───────────────────────────────────────────────────────── round shapes

/** Ellipsoid centred at (cx,cy,cz) with radii (rx, ry, rz). */
export function ellipsoid(b: MeshBuilder, cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, segs: number, rings: number): void {
  const prof: number[] = [];
  for (let k = 0; k <= rings; k++) {
    const a = -Math.PI / 2 + (k / rings) * Math.PI;
    prof.push(Math.cos(a), Math.sin(a));
  }
  prof[0] = 0;
  prof[prof.length - 2] = 0;
  b.xf.push();
  b.xf.translate(cx, cy, cz);
  b.xf.scale(rx, ry, rz);
  lathe(b, prof, segs, { crease: 89 });
  b.xf.pop();
}

export function sphere(b: MeshBuilder, cx: number, cy: number, cz: number, r: number, segs: number, rings = Math.max(3, segs >> 1)): void {
  ellipsoid(b, cx, cy, cz, r, r, r, segs, rings);
}

/** Torus around local Y (ring radius R, tube radius r) centred at (cx,cy,cz). */
export function torus(b: MeshBuilder, cx: number, cy: number, cz: number, R: number, r: number, segs: number, tubeSegs: number, arc = Math.PI * 2): void {
  surface(
    b,
    segs,
    tubeSegs,
    (u, v, o) => {
      const a = u * arc;
      const t = v * Math.PI * 2;
      const rr = R + r * Math.cos(t);
      o[0] = cx + rr * Math.sin(a);
      o[1] = cy + r * Math.sin(t);
      o[2] = cz + rr * Math.cos(a);
    },
    { closedU: arc >= Math.PI * 2 - 1e-6, closedV: true, checkDegenerate: false },
  );
}

/** Disc facing +Y at height y (or −Y with down=true). */
export function disc(b: MeshBuilder, cx: number, cy: number, cz: number, r: number, segs: number, down = false): void {
  const c = b.v(cx, cy, cz, 0, down ? -1 : 1, 0, cx, -cz);
  for (let j = 0; j <= segs; j++) {
    const a = (j / segs) * Math.PI * 2;
    const x = cx + r * Math.sin(a);
    const z = cz + r * Math.cos(a);
    b.v(x, cy, z, 0, down ? -1 : 1, 0, x, -z);
  }
  for (let j = 0; j < segs; j++) {
    if (down) b.tri(c, c + 2 + j, c + 1 + j);
    else b.tri(c, c + 1 + j, c + 2 + j);
  }
}

/** Flat quad from 4 points (CCW seen from the front) with explicit UVs (default 0..1). */
export function quad(
  b: MeshBuilder,
  p0: readonly number[],
  p1: readonly number[],
  p2: readonly number[],
  p3: readonly number[],
  uv: readonly number[] = [0, 0, 1, 0, 1, 1, 0, 1],
  doubleSided = false,
): void {
  const ux = p1[0] - p0[0];
  const uy = p1[1] - p0[1];
  const uz = p1[2] - p0[2];
  const vx = p3[0] - p0[0];
  const vy = p3[1] - p0[1];
  const vz = p3[2] - p0[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz) || 1;
  nx /= l;
  ny /= l;
  nz /= l;
  const P = [p0, p1, p2, p3];
  const a = b.vc;
  for (let k = 0; k < 4; k++) b.v(P[k][0], P[k][1], P[k][2], nx, ny, nz, uv[k * 2], uv[k * 2 + 1]);
  b.quad(a, a + 1, a + 2, a + 3);
  if (doubleSided) {
    const c = b.vc;
    for (let k = 0; k < 4; k++) b.v(P[k][0], P[k][1], P[k][2], -nx, -ny, -nz, uv[k * 2], uv[k * 2 + 1]);
    b.quad(c, c + 3, c + 2, c + 1);
  }
}

/** Thin flat panel in the local XY plane facing +Z (w × h, centred), e.g. windows and decals. */
export function panel(b: MeshBuilder, cx: number, cy: number, cz: number, w: number, h: number, uv?: readonly number[]): void {
  quad(b, [cx - w / 2, cy - h / 2, cz], [cx + w / 2, cy - h / 2, cz], [cx + w / 2, cy + h / 2, cz], [cx - w / 2, cy + h / 2, cz], uv ?? [cx - w / 2, cy - h / 2, cx + w / 2, cy - h / 2, cx + w / 2, cy + h / 2, cx - w / 2, cy + h / 2]);
}
