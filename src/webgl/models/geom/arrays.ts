/**
 * Repetitive detail helpers (LOD-aware). All draw into a NodeCtx in its current local frame.
 *   railing     stanchions + top/mid rails along a polyline
 *   ladder      inclined / vertical ladder (stringers + treads)
 *   porthole    rimmed porthole aligned to a surface normal
 *   chain       anchor chain links along a polyline
 *   mushroomVent, louvreBox, bitts, fairlead, cleat
 *   along       sample points along a polyline at a spacing (array placement)
 */
import type { NodeCtx } from './model';
import { box, cylinder, cylY, disc, lathe, rbox, torus } from './prims';

export interface RailOpts {
  /** Height of the top rail (default 0.1 = 1 m). */
  h?: number;
  /** Stanchion spacing (default 0.16). */
  spacing?: number;
  /** Number of rails incl. the top rail (default 3). */
  rails?: number;
  /** Stanchion radius (default 0.0075). */
  r?: number;
  mat?: string;
  closed?: boolean;
}

/** Cumulative-length sampling of a polyline [x,y,z,…] every `spacing` (always includes both ends). */
export function along(path: readonly number[], spacing: number, closed = false): number[] {
  const n = path.length / 3;
  const pts: number[] = [];
  const segs = closed ? n : n - 1;
  let total = 0;
  const L: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = i * 3;
    const b = ((i + 1) % n) * 3;
    const l = Math.hypot(path[b] - path[a], path[b + 1] - path[a + 1], path[b + 2] - path[a + 2]);
    L.push(l);
    total += l;
  }
  const count = Math.max(1, Math.round(total / spacing));
  let seg = 0;
  let acc = 0;
  for (let k = 0; k <= count; k++) {
    if (closed && k === count) break;
    const d = (k / count) * total;
    while (seg < segs - 1 && acc + L[seg] < d) {
      acc += L[seg];
      seg++;
    }
    const t = L[seg] > 0 ? Math.min(1, (d - acc) / L[seg]) : 0;
    const a = seg * 3;
    const b = ((seg + 1) % n) * 3;
    pts.push(path[a] + (path[b] - path[a]) * t, path[a + 1] + (path[b + 1] - path[a + 1]) * t, path[a + 2] + (path[b + 2] - path[a + 2]) * t);
  }
  return pts;
}

/** Deck railing along a polyline (LOD0: stanchions + rails; LOD1: sparser, top + mid rail; LOD2: none). */
export function railing(N: NodeCtx, path: readonly number[], o: RailOpts = {}): void {
  const D = N.asm.D;
  if (D.lod === 2 || path.length < 6) return;
  const b = N.m(o.mat ?? 'steel');
  const h = o.h ?? 0.1;
  const r = o.r ?? 0.0075;
  const spacing = (o.spacing ?? 0.16) * (D.lod === 0 ? 1 : 2);
  const rails = D.lod === 0 ? (o.rails ?? 3) : Math.min(2, o.rails ?? 3);
  const segs = D.lod === 0 ? 6 : 3;
  const posts = along(path, spacing, o.closed);
  for (let i = 0; i < posts.length; i += 3) {
    cylinder(b, posts[i], posts[i + 1], posts[i + 2], posts[i], posts[i + 1] + h, posts[i + 2], r, r, segs, 0);
  }
  const n = path.length / 3;
  for (let k = 1; k <= rails; k++) {
    const y = (h * k) / rails;
    const pts: number[] = [];
    for (let i = 0; i < n; i++) pts.push(path[i * 3], path[i * 3 + 1] + y, path[i * 3 + 2]);
    if (o.closed) pts.push(path[0], path[1] + y, path[2]);
    tubeRail(N, pts, k === rails ? r * 1.15 : r * 0.8, segs);
  }
}

function tubeRail(N: NodeCtx, pts: number[], r: number, segs: number): void {
  // straight cylinders between points (cheaper than a swept tube, crisp at corners like real rails)
  const b = N.m('steel');
  for (let i = 0; i + 5 < pts.length; i += 3) {
    cylinder(b, pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5], r, r, segs, 0);
  }
}

/** Ladder from p0 (bottom) to p1 (top), width w, treads every `step`. */
export function ladder(N: NodeCtx, p0: readonly number[], p1: readonly number[], w = 0.07, step = 0.03, mat = 'steel'): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  const b = N.m(mat);
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz);
  N.push();
  N.xf.alignY(dx, dy, dz, p0[0], p0[1], p0[2]);
  // in this frame +Y runs up the ladder; choose X as the width axis
  box(b, -w / 2, len / 2, 0, 0.006, len, 0.018);
  box(b, w / 2, len / 2, 0, 0.006, len, 0.018);
  if (D.lod === 0) {
    const n = Math.max(2, Math.floor(len / step));
    for (let i = 1; i < n; i++) box(b, 0, (i * len) / n, 0, w, 0.004, 0.012);
  }
  N.pop();
}

/** Rimmed porthole at p facing outward along n (radius r). */
export function porthole(N: NodeCtx, p: readonly number[], n: readonly number[], r: number): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.xf.alignY(n[0], n[1], n[2], p[0], p[1], p[2]);
  const segs = D.pick(12, 8, 6);
  lathe(N.m('steel'), [r * 1.35, -0.002, r * 1.35, 0.003, r * 1.05, 0.006, r, 0.004], segs, { crease: 30 });
  disc(N.m('glass'), 0, 0.003, 0, r * 1.02, segs);
  N.pop();
}

/** Anchor chain along a polyline (link length l). */
export function chain(N: NodeCtx, path: readonly number[], l = 0.035): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  const b = N.m('darkSteel');
  const pts = along(path, l * 0.75);
  for (let i = 0; i + 5 < pts.length; i += 3) {
    const k = i / 3;
    const dx = pts[i + 3] - pts[i];
    const dy = pts[i + 4] - pts[i + 1];
    const dz = pts[i + 5] - pts[i + 2];
    N.push();
    N.xf.alignY(dx, dy, dz, (pts[i] + pts[i + 3]) / 2, (pts[i + 1] + pts[i + 4]) / 2, (pts[i + 2] + pts[i + 5]) / 2);
    N.rotY(k % 2 ? Math.PI / 2 : 0);
    N.rotZ(Math.PI / 2);
    N.scale(1, 1, 1.6);
    if (D.lod === 0) torus(b, 0, 0, 0, l * 0.3, l * 0.11, 8, 4);
    else box(b, 0, 0, 0, l * 0.8, l * 0.2, l * 1.1);
    N.pop();
  }
}

/** Mushroom vent (base at y, height h, cap radius r). */
export function mushroomVent(N: NodeCtx, x: number, y: number, z: number, h: number, r: number): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.translate(x, y, z);
  const s = D.pick(14, 8, 6);
  lathe(N.m('super'), [r * 0.55, 0, r * 0.5, h * 0.7, r * 1.05, h * 0.72, r, h * 0.85, r * 0.55, h, 0, h * 1.02], s, { crease: 35 });
  N.pop();
}

/** Louvred vent box (w × h × d) on a wall facing +Z (local), base centre at (x, y, z). */
export function louvreBox(N: NodeCtx, x: number, y: number, z: number, w: number, h: number, d: number): void {
  const D = N.asm.D;
  N.push();
  N.translate(x, y, z);
  rbox(N.m('super'), 0, h / 2, 0, w, h, d, Math.min(w, h, d) * 0.12, D.bev(1));
  if (D.hi) {
    const n = Math.max(3, Math.round(h / 0.03));
    for (let i = 0; i < n; i++) {
      const yy = h * (0.15 + (0.7 * (i + 0.5)) / n);
      box(N.m('grating'), 0, yy, d / 2 + 0.002, w * 0.84, (h * 0.5) / n, 0.006);
    }
  } else {
    box(N.m('grating'), 0, h / 2, d / 2 + 0.002, w * 0.84, h * 0.7, 0.004);
  }
  N.pop();
}

/** Double bollard (bitts) on a base plate, rotated about Y. s ≈ 1 for a destroyer-size fitting. */
export function bitts(N: NodeCtx, x: number, y: number, z: number, rotY = 0, s = 1): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  const b = N.m('darkSteel');
  rbox(b, 0, 0.006 * s, 0, 0.12 * s, 0.012 * s, 0.05 * s, 0.004 * s, D.bev(1));
  const segs = D.pick(12, 8, 6);
  for (const dx of [-0.032, 0.032]) {
    N.push();
    N.translate(dx * s, 0, 0);
    lathe(b, [0.016 * s, 0, 0.015 * s, 0.045 * s, 0.021 * s, 0.05 * s, 0.021 * s, 0.056 * s, 0, 0.057 * s], segs, { crease: 30 });
    N.pop();
  }
  N.pop();
}

/** Closed fairlead / chock at the deck edge (opening along local X). */
export function fairlead(N: NodeCtx, x: number, y: number, z: number, rotY = 0, s = 1): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  const b = N.m('darkSteel');
  rbox(b, 0, 0.012 * s, -0.016 * s, 0.07 * s, 0.024 * s, 0.012 * s, 0.004 * s, D.bev(1));
  rbox(b, 0, 0.012 * s, 0.016 * s, 0.07 * s, 0.024 * s, 0.012 * s, 0.004 * s, D.bev(1));
  rbox(b, 0, 0.028 * s, 0, 0.07 * s, 0.008 * s, 0.044 * s, 0.003 * s, D.bev(1));
  N.pop();
}

/** Simple cleat / small capstan. */
export function capstan(N: NodeCtx, x: number, y: number, z: number, r: number, h: number): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.translate(x, y, z);
  const s = D.pick(18, 10, 6);
  lathe(N.m('darkSteel'), [r * 1.25, 0, r * 1.25, h * 0.12, r * 0.85, h * 0.2, r * 0.75, h * 0.55, r * 0.85, h * 0.85, r * 1.1, h * 0.9, r * 1.1, h, 0, h], s, {
    crease: 35,
  });
  N.pop();
}

/** Short pipe stub / gooseneck vent rising from a deck. */
export function gooseneck(N: NodeCtx, x: number, y: number, z: number, h: number, r: number): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  const b = N.m('steel');
  const s = D.pick(8, 6, 4);
  N.push();
  N.translate(x, y, z);
  cylY(b, r, r, h, s, 0);
  cylinder(b, 0, h, 0, r * 1.2, h + r * 1.1, 0, r, r, s, 0);
  cylinder(b, r * 1.2, h + r * 1.1, 0, r * 2.2, h + r * 0.2, 0, r, r * 1.2, s, 2);
  N.pop();
}
