/**
 * Ship assembly core: a ModelAssembler with a static hull root node, the lofted hull, underwater
 * appendages, hull decals and plane/face helpers used by all surface ships.
 */
import type { UnitTypeId } from '../../../../game/ids';
import type { ModelDesc } from '../../../contracts';
import { ModelAssembler, type NodeCtx } from '../../geom/model';
import { Hull, buildHull, type HullBuildOpts, type HullSpec } from '../../geom/hull';
import type { Detail, Lod } from '../../geom/lod';
import { box, cylinder, emitGrid, lathe, prism, surface } from '../../geom/prims';
import { atlasUV } from '../../textures';

export type V3 = [number, number, number];

/** A planar face frame: origin o, unit axes u (along face), v (up the face), n = u × v (outward). */
export interface Face {
  o: V3;
  u: V3;
  v: V3;
  n: V3;
  /** Extent along u and v (for helpers). */
  w: number;
  h: number;
}

export function norm(a: number[]): V3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
export function cross(a: readonly number[], b: readonly number[]): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Face from a base edge A→B (at its bottom) and a top point above A (sloped walls). */
export function faceFrom(A: readonly number[], B: readonly number[], Atop: readonly number[]): Face {
  const u = norm([B[0] - A[0], B[1] - A[1], B[2] - A[2]]);
  const vr = [Atop[0] - A[0], Atop[1] - A[1], Atop[2] - A[2]];
  // orthogonalise v against u
  const d = vr[0] * u[0] + vr[1] * u[1] + vr[2] * u[2];
  const v = norm([vr[0] - d * u[0], vr[1] - d * u[1], vr[2] - d * u[2]]);
  const n = cross(u, v);
  return {
    o: [A[0], A[1], A[2]],
    u,
    v,
    n,
    w: Math.hypot(B[0] - A[0], B[1] - A[1], B[2] - A[2]),
    h: Math.hypot(vr[0] - d * u[0], vr[1] - d * u[1], vr[2] - d * u[2]),
  };
}

/** Run fn with the node frame set to a face (local x = u, y = v, z = n). */
export function onFace(N: NodeCtx, f: Face, fn: () => void): void {
  N.push();
  N.xf.frame(f.u[0], f.u[1], f.u[2], f.v[0], f.v[1], f.v[2], f.n[0], f.n[1], f.n[2], f.o[0], f.o[1], f.o[2]);
  fn();
  N.pop();
}

export interface PropSpec {
  x: number;
  y: number;
  z: number;
  r: number;
  blades?: number;
  /** Shaft exits the hull at this x (towards the bow). */
  shaftX: number;
  /** Rotation direction ±1. */
  hand?: number;
}

export class Ship {
  readonly A: ModelAssembler;
  readonly D: Detail;
  /** Static root node (hull, superstructure, fittings). */
  readonly H: NodeCtx;
  hull!: Hull;

  constructor(
    readonly id: UnitTypeId,
    lod: Lod,
  ) {
    this.A = new ModelAssembler(id, lod);
    this.D = this.A.D;
    this.H = this.A.node('hull', -1, 'static', [0, 0, 0]);
  }

  buildHull(spec: HullSpec, o: HullBuildOpts = {}): Hull {
    this.hull = new Hull(spec);
    buildHull(this.H, this.hull, this.D, o);
    const h = this.hull;
    this.A.setBow(this.H, [h.x(h.xiWS), 0, 0], [1, 0, 0]);
    this.A.setWake(this.H, [h.xAft, 0, 0], [-1, 0, 0]);
    return h;
  }

  /** Deck height at (x, z) on the main deck. */
  deckY(x: number, z = 0): number {
    return this.hull.deckY(x, z);
  }

  // ───────────────────────────────────────────────────── underwater appendages

  /** Propeller (spin node), shaft, A-bracket strut and bossing. hand = rotation sense. */
  propeller(spec: PropSpec): void {
    const D = this.D;
    const N = this.H;
    // keep the disc clear of the hull: centre at most r + clearance below the hull bottom just ahead of it
    const yHull = Math.min(this.hullYAt(spec.x + spec.r * 0.3, Math.abs(spec.z)), this.hullYAt(spec.x, Math.abs(spec.z)));
    const p = { ...spec, y: Math.min(spec.y, yHull - spec.r * 1.1 - 0.015) };
    const blades = p.blades ?? 5;
    const segs = D.pick(14, 8, 6);
    // shaft from hull to hub
    const sr = p.r * 0.09;
    cylinder(N.m('steel'), p.shaftX, p.y + (p.shaftX - p.x) * 0.035, p.z, p.x + p.r * 0.32, p.y, p.z, sr, sr, segs, 0);
    // bossing where the shaft leaves the hull
    N.push();
    N.translate(p.shaftX, p.y + (p.shaftX - p.x) * 0.035, p.z);
    N.rotZ(Math.PI / 2);
    lathe(N.m('antifouling'), [0, -0.0001, sr * 2.2, p.r * 0.05, sr * 1.9, p.r * 0.5, sr * 1.2, p.r * 0.9], segs, { crease: 50 });
    N.pop();
    // A-bracket: two struts from the hull bottom to a barrel near the propeller
    if (D.mid) {
      const bx = p.x + p.r * 0.75;
      const hy = this.hull.ybot(this.hull.xi(bx));
      for (const dz of [-1, 1]) {
        const top: V3 = [bx + 0.05 * p.r, Math.min(-0.02, hy + 0.04 * p.r + Math.abs(p.z) * 0.0), p.z + dz * p.r * 0.55];
        const zTop = this.hull.halfBreadth(top[0], Math.max(top[1], hy * 0.6));
        top[2] = Math.sign(p.z || 1) * Math.min(Math.abs(top[2]), zTop * 0.95);
        const yTop = Math.min(-0.01, this.hullYAt(top[0], Math.abs(top[2])) + 0.01);
        top[1] = yTop;
        this.foilStrut(top, [bx, p.y, p.z], p.r * 0.13, p.r * 0.035);
      }
      N.push();
      N.translate(bx, p.y, p.z);
      N.rotZ(-Math.PI / 2);
      lathe(N.m('antifouling'), [0, -p.r * 0.2, sr * 1.7, -p.r * 0.16, sr * 1.8, p.r * 0.12, 0, p.r * 0.16], segs, { crease: 50 });
      N.pop();
    }
    // propeller hub + blades on a spin node
    const node = this.A.node(`prop${p.z >= 0 ? 'S' : 'P'}${Math.round(Math.abs(p.z) * 100)}`, this.H.index, 'spin', [p.x, p.y, p.z], {
      axis: [1, 0, 0],
      spinSpeed: 9 * (p.hand ?? (p.z >= 0 ? 1 : -1)),
    });
    const hub = node.m('bronze');
    node.push();
    node.rotZ(-Math.PI / 2);
    lathe(hub, [0, -p.r * 0.33, sr * 1.6, -p.r * 0.3, p.r * 0.2, -p.r * 0.12, p.r * 0.2, p.r * 0.1, p.r * 0.12, p.r * 0.24, 0, p.r * 0.3], segs, {
      crease: 45,
    });
    node.pop();
    const nu = D.pick(9, 5, 3);
    const nv = D.pick(12, 6, 4);
    const hand = p.hand ?? (p.z >= 0 ? 1 : -1);
    for (let k = 0; k < blades; k++) {
      const a0 = (k / blades) * Math.PI * 2;
      surface(
        hub,
        nu,
        nv,
        (u, v, o) => {
          // u: radius hub→tip ; v: around the blade section (0..1 closed)
          const r = p.r * (0.19 + 0.81 * u);
          const rr = (r / p.r - 0.19) / 0.81;
          const chord = p.r * (0.38 + 0.42 * Math.sin(Math.PI * Math.min(1, rr * 0.85 + 0.1))) * (1 - 0.65 * rr * rr * rr);
          const skew = 0.35 * rr * rr;
          const pitch = Math.atan2(1.1 * p.r, 2 * Math.PI * r * 0.62) * 0.9;
          const t = (v < 0.5 ? v * 2 : 2 - v * 2) * 2 - 1; // −1..1 along chord (round trip)
          const side = v < 0.5 ? 1 : -1;
          const thick = p.r * 0.035 * (1 - rr * 0.8) * Math.sqrt(Math.max(0, 1 - t * t)) * side;
          const s = t * chord * 0.5;
          const ang = a0 + (s / r) * Math.cos(pitch) + skew * hand;
          const ax = s * Math.sin(pitch) * hand + thick * Math.cos(pitch);
          const rad = r;
          o[0] = ax;
          o[1] = Math.cos(ang) * rad;
          o[2] = Math.sin(ang) * rad * hand;
        },
        { closedV: true, flip: hand < 0 },
      );
    }
  }

  /** Bottom y of the hull at (x, |z|) (searching the section). */
  hullYAt(x: number, z: number): number {
    const h = this.hull;
    const xi = h.xi(x);
    const yb = h.ybot(xi);
    if (yb >= 0) return yb;
    // binary search y in [yb, 0] where halfBreadth(x, y) = z
    let lo = yb;
    let hi = 0;
    if (h.halfBreadth(x, 0) <= z) return 0;
    for (let i = 0; i < 30; i++) {
      const m = (lo + hi) / 2;
      if (h.halfBreadth(x, m) < z) lo = m;
      else hi = m;
    }
    return (lo + hi) / 2;
  }

  /** Streamlined strut between two points (chord c, thickness t). */
  foilStrut(a: readonly number[], b: readonly number[], c: number, t: number): void {
    const N = this.H;
    N.push();
    N.xf.alignY(b[0] - a[0], b[1] - a[1], b[2] - a[2], a[0], a[1], a[2]);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    prism(N.m('antifouling'), foil(c, t, this.D.pick(10, 6, 4)), 0, len, { top: true, bottom: true });
    N.pop();
  }

  /** Spade rudder below the hull at (x, z) with chord c, height h. */
  rudder(x: number, z: number, c: number, h: number): void {
    const N = this.H;
    const top = this.hullYAt(x, Math.abs(z)) + 0.02;
    N.push();
    N.translate(x, top - h, z);
    N.rotZ(0.04);
    prism(N.m('antifouling'), foil(c, c * 0.16, this.D.pick(14, 8, 5)), 0, h, { bevel: c * 0.04, bs: this.D.bev(2), bottom: true, bottomBevel: c * 0.05 });
    N.pop();
    // rudder stock
    cylinder(N.m('steel'), x + c * 0.12, top - 0.01, z, x + c * 0.12, top + 0.05, z, c * 0.05, c * 0.05, 8, 0);
  }

  /** Bilge keels: thin plates along the turn of the bilge between x0 and x1. */
  bilgeKeels(x0: number, x1: number, depth: number): void {
    const N = this.H;
    const h = this.hull;
    const n = this.D.pick(28, 14, 6);
    const P = new Float64Array((n + 1) * 4 * 3);
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const xi = h.xi(x);
      const yb = h.ybot(xi);
      const nn = h.nSec(xi);
      const th = Math.PI / 4;
      const y = yb * Math.pow(Math.sin(th), 2 / nn);
      const s = h.surface(x, y);
      // taper ends
      const e = Math.sin(Math.PI * (i / n));
      const dd = depth * Math.min(1, e * 3);
      const tz = 0.006;
      const pts = [
        [s.p[0], s.p[1] + tz, s.p[2]],
        [s.p[0] + s.n[0] * dd, s.p[1] + s.n[1] * dd + tz * 0.5, s.p[2] + s.n[2] * dd],
        [s.p[0] + s.n[0] * dd, s.p[1] + s.n[1] * dd - tz * 0.5, s.p[2] + s.n[2] * dd],
        [s.p[0], s.p[1] - tz, s.p[2]],
      ];
      for (let k = 0; k < 4; k++) {
        P[(i * 4 + k) * 3] = pts[k][0];
        P[(i * 4 + k) * 3 + 1] = pts[k][1];
        P[(i * 4 + k) * 3 + 2] = pts[k][2];
      }
    }
    N.mirrorZ(() => emitGrid(N.m('antifouling'), P, n + 1, 4, { flip: true }));
  }

  /** Bow sonar dome (bulb) blended onto the forefoot. */
  sonarDome(len: number, r: number, yc: number, protrude = 0.35): void {
    const N = this.H;
    const h = this.hull;
    const xNose = h.x(h.xiWS) + len * protrude;
    const segs = this.D.pick(28, 14, 8);
    const rings = this.D.pick(16, 8, 5);
    N.push();
    N.translate(xNose - len, yc, 0);
    N.rotZ(-Math.PI / 2);
    const prof: number[] = [];
    for (let k = 0; k <= rings; k++) {
      const t = k / rings; // 0 aft … 1 nose
      const y = t * len;
      const rr = t < 0.55 ? r * Math.pow(Math.sin((Math.PI / 2) * (t / 0.55)), 0.6) : r * Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.55) / 0.45, 2)));
      prof.push(k === rings ? 0 : Math.max(k === 0 ? 0 : 1e-4, rr), y);
    }
    N.scale(1, 1, 0.8);
    lathe(N.m('antifouling'), prof, segs, { crease: 80 });
    N.pop();
  }

  // ───────────────────────────────────────────────────── decals

  /** Conforming decal patch on the starboard (side=1) or port (side=−1) hull surface. */
  hullDecal(cell: string, xc: number, yc: number, w: number, hgt: number, side: 1 | -1, off = 0.004): void {
    if (this.D.lod === 2 && cell.startsWith('draft')) return;
    const N = this.H;
    const h = this.hull;
    const [u0, v0, u1, v1] = atlasUV(cell);
    const nu = this.D.pick(8, 4, 2);
    const nv = this.D.pick(3, 2, 1);
    const b = N.m('markings');
    const base = b.vc;
    for (let i = 0; i <= nu; i++) {
      for (let j = 0; j <= nv; j++) {
        // starboard: text reads left→right going aft→fwd? For a hull number reading from outside: on the
        // starboard side (+Z) the viewer's right is +X(bow)… so u increases toward the bow.
        const fx = i / nu;
        const fy = j / nv;
        const x = xc + (side > 0 ? fx - 0.5 : 0.5 - fx) * w;
        const y = yc + (fy - 0.5) * hgt;
        const s = h.surface(x, y);
        const z = s.p[2] + s.n[2] * off;
        b.v(x + s.n[0] * off, y + s.n[1] * off, z * side, s.n[0], s.n[1], s.n[2] * side, u0 + (u1 - u0) * fx, v0 + (v1 - v0) * fy);
      }
    }
    const S = nv + 1;
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const a = base + i * S + j;
        // i runs toward the viewer's right on both sides (x reversed on port), so one winding fits both
        b.quad(a, a + S, a + S + 1, a + 1);
      }
    }
  }

  /** Hull number on both bow sides plus draft marks fore and aft. */
  markings(xNum: number, yNum: number, numH: number): void {
    const cell = `num.${this.id}`;
    const w = numH * 4;
    this.hullDecal(cell, xNum, yNum, w, numH, 1);
    this.hullDecal(cell, xNum, yNum, w, numH, -1);
    const h = this.hull;
    const T = h.s.T;
    const dh = Math.min(0.32, T * 0.9);
    const xs = [h.x(h.xiWS) - 0.08, h.xAft + 0.06];
    for (const x of xs) {
      this.hullDecal('draft', x, -dh / 2 + 0.03, dh * 0.25, dh, 1, 0.003);
      this.hullDecal('draft', x, -dh / 2 + 0.03, dh * 0.25, dh, -1, 0.003);
    }
  }

  /** Anchor in a hull pocket + hawse on both bows at x (y below deck). */
  anchors(x: number, y: number, s: number): void {
    const N = this.H;
    const D = this.D;
    const h = this.hull;
    for (const side of [1, -1] as const) {
      const q = h.surface(x, y);
      N.push();
      const px = q.p[0];
      const py = q.p[1];
      const pz = q.p[2] * side;
      const nx = q.n[0];
      const ny = q.n[1];
      const nz = q.n[2] * side;
      N.xf.alignY(nx, ny, nz, px, py, pz);
      // pocket recess look: dark disc + rim
      const segs = D.pick(16, 10, 6);
      lathe(N.m('hull'), [s * 0.75, -0.004, s * 0.72, 0.006, s * 0.55, 0.012], segs, { crease: 30 });
      lathe(N.m('soot'), [s * 0.56, 0.006, 0, 0.008], segs, { crease: 80 });
      // anchor (stockless): shank + crown + flukes, hanging down the pocket
      if (D.mid) {
        const ad = N.m('darkSteel');
        box(ad, 0, 0.016, -s * 0.15, s * 0.14, s * 0.06, s * 0.75);
        box(ad, 0, 0.02, -s * 0.55, s * 0.7, s * 0.08, s * 0.22);
        box(ad, -s * 0.28, 0.02, -s * 0.42, s * 0.14, s * 0.07, s * 0.36);
        box(ad, s * 0.28, 0.02, -s * 0.42, s * 0.14, s * 0.07, s * 0.36);
      }
      N.pop();
    }
  }

  /** Lowest deck height over the rectangle [x0, x1] × [−hz, hz] (seat deckhouses without gaps). */
  baseY(x0: number, x1: number, hz: number): number {
    let m = Infinity;
    for (let i = 0; i <= 4; i++) {
      const x = x0 + ((x1 - x0) * i) / 4;
      m = Math.min(m, this.deckY(x, hz), this.deckY(x, -hz));
    }
    return m - 0.006;
  }

  /** Damage fire locators (hull node). */
  fires(pts: readonly number[][]): void {
    for (const p of pts) this.A.fire(this.H, p);
  }

  /** Conforming decal on the main deck (atlas cell), centred (xc, zc), size w (x) × d (z), rotated by rotY. */
  deckDecal(cell: string, xc: number, zc: number, w: number, d: number, rotY = 0, lift = 0.004): void {
    const N = this.H;
    const [u0, v0, u1, v1] = atlasUV(cell);
    const n = this.D.pick(8, 4, 1);
    const b = N.m('markings');
    const base = b.vc;
    const c = Math.cos(rotY);
    const s = Math.sin(rotY);
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n; j++) {
        const fx = i / n - 0.5;
        const fz = j / n - 0.5;
        const lx = fx * w;
        const lz = fz * d;
        const x = xc + lx * c + lz * s;
        const z = zc - lx * s + lz * c;
        // texture: u along x (bow = right), v up = toward port (−z) so the cell reads from the starboard side
        b.v(x, this.deckY(x, z) + lift, z, 0, 1, 0, u0 + (u1 - u0) * (fx + 0.5), v0 + (v1 - v0) * (0.5 - fz));
      }
    }
    const S = n + 1;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const a = base + i * S + j;
        b.quad(a, a + 1, a + S + 1, a + S);
      }
    }
  }

  build(): ModelDesc {
    return this.A.build();
  }
}

/** Symmetric foil section polygon [x, z, …] (chord c along X centred at 0, thickness t). */
export function foil(c: number, t: number, n: number): number[] {
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const s = 1 - (1 - Math.cos((Math.PI * i) / n)) / 2; // 1 → 0 (cosine spacing)
    const y = 5 * t * (0.2969 * Math.sqrt(s) - 0.126 * s - 0.3516 * s * s + 0.2843 * s * s * s - 0.1036 * s * s * s * s);
    pts.push(c * (0.5 - s), y);
  }
  for (let i = n - 1; i > 0; i--) pts.push(pts[i * 2], -pts[i * 2 + 1]);
  return pts;
}
