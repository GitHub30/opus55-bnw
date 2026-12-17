/**
 * Superstructure and deck fittings: deckhouses (rounded/sloped prisms) with window bands and doors,
 * funnels, RHIBs with davits, cranes, life-raft canisters, flagstaffs + flags, navigation lights,
 * deck-edge railings and mooring fittings.
 */
import type { NodeCtx } from '../../geom/model';
import { box, cylinder, cylY, emitGrid, extrudeZ, lathe, prism, quad, rbox, surface, tube } from '../../geom/prims';
import { bitts, fairlead, mushroomVent, railing } from '../../geom/arrays';
import { atlasUV } from '../../textures';
import { faceFrom, onFace, type Face, type Ship, type V3 } from './ship';

// ───────────────────────────────────────────────────────── deckhouses

export interface HouseOpts {
  /** Plan corner radius (default 0.025). */
  r?: number;
  /** Top bevel (default 0.012). */
  bevel?: number;
  /** Wall slope: top inset (default 0). */
  taper?: number;
  mat?: string;
  /** Skip the roof (another block sits on top). */
  noTop?: boolean;
  /** Roof-edge railing (default true unless noTop). */
  rails?: boolean;
  /** Small wall details: cable trays, junction boxes (default true, LOD 0 only). */
  details?: boolean;
}

export interface House {
  poly: number[];
  y0: number;
  y1: number;
  taper: number;
  /**
   * Wall faces, one per edge i (vertex i → i+1 of the canonical CCW polygon, see prism), origin at the bottom
   * of vertex i+1, u running toward vertex i (= the viewer's right when facing the wall from outside).
   * For rect(x0,z0,x1,z1): walls[0] port (−Z), [1] front (+X), [2] starboard (+Z), [3] aft (−X).
   */
  walls: Face[];
}

/** Deckhouse: plan polygon [x,z,…] from y0 to y1 with rounded vertical edges, bevel and taper. */
export function house(N: NodeCtx, poly: number[], y0: number, y1: number, o: HouseOpts = {}): House {
  const D = N.asm.D;
  const taper = o.taper ?? 0;
  const r = o.r ?? 0.025;
  prism(N.m(o.mat ?? 'super'), poly, y0, y1, {
    r,
    rs: D.bev(3),
    bevel: o.bevel ?? 0.012,
    bs: D.bev(2),
    taper,
    top: !o.noTop,
  });
  // wall faces (counter-clockwise canonical orientation as used by prism)
  let p = poly.slice();
  let area = 0;
  const n = p.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += p[i * 2] * p[j * 2 + 1] - p[j * 2] * p[i * 2 + 1];
  }
  if (area < 0) {
    const q: number[] = [];
    for (let i = n - 1; i >= 0; i--) q.push(p[i * 2], p[i * 2 + 1]);
    p = q;
  }
  const walls: Face[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = p[i * 2];
    const az = p[i * 2 + 1];
    const bx = p[j * 2];
    const bz = p[j * 2 + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const l = Math.hypot(dx, dz) || 1;
    // outward normal (dz, −dx)/l → inset at the top
    const nx = dz / l;
    const nz = -dx / l;
    // trim the rounded corners
    const tr = Math.min(r, l * 0.45);
    // traverse end → start so that u × up points outward (u = viewer's right when facing the wall)
    const A: V3 = [bx - (dx / l) * tr, y0, bz - (dz / l) * tr];
    const B: V3 = [ax + (dx / l) * tr, y0, az + (dz / l) * tr];
    const At: V3 = [A[0] - nx * taper, y1, A[2] - nz * taper];
    walls.push(faceFrom(A, B, At));
  }
  if (D.mid && o.rails !== false && !o.noTop) roofRail(N, p, y1, taper + 0.03);
  if (D.hi && o.details !== false) for (const f of walls) wallDetail(N, f);
  return { poly: p, y0, y1, taper, walls };
}

/** Railing around a roof: polygon (canonical CCW) inset by d (miter), at height y. */
export function roofRail(N: NodeCtx, p: readonly number[], y: number, d: number, h = 0.075): void {
  const n = p.length / 2;
  const path: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i + n - 1) % n;
    const c = (i + 1) % n;
    let e1x = p[i * 2] - p[a * 2];
    let e1z = p[i * 2 + 1] - p[a * 2 + 1];
    let e2x = p[c * 2] - p[i * 2];
    let e2z = p[c * 2 + 1] - p[i * 2 + 1];
    const l1 = Math.hypot(e1x, e1z) || 1;
    const l2 = Math.hypot(e2x, e2z) || 1;
    e1x /= l1;
    e1z /= l1;
    e2x /= l2;
    e2z /= l2;
    // outward normals (dz, −dx)
    const n1x = e1z;
    const n1z = -e1x;
    const n2x = e2z;
    const n2z = -e2x;
    const k = 1 + n1x * n2x + n1z * n2z;
    const mx = (n1x + n2x) / Math.max(0.3, k);
    const mz = (n1z + n2z) / Math.max(0.3, k);
    path.push(p[i * 2] - mx * d, y, p[i * 2 + 1] - mz * d);
  }
  railing(N, path, { h, spacing: 0.12, rails: 2, closed: true, r: 0.006 });
}

/** Cable tray with brackets and a junction box or two on a wall (LOD 0 dressing). */
export function wallDetail(N: NodeCtx, f: Face): void {
  if (f.w < 0.35 || f.h < 0.16) return;
  const seed = Math.abs(Math.round(f.o[0] * 131 + f.o[1] * 71 + f.o[2] * 37)) % 997;
  const R = (k: number) => ((seed * 9301 + k * 49297) % 233280) / 233280;
  onFace(N, f, () => {
    const st = N.m('steel');
    const v = f.h * (0.72 + R(1) * 0.12);
    const s0 = 0.04 + R(2) * 0.08;
    const s1 = f.w - 0.04 - R(3) * 0.08;
    if (s1 - s0 > 0.2) {
      cylinder(st, s0, v, 0.011, s1, v, 0.011, 0.0045, 0.0045, 5, 3);
      for (let s = s0 + 0.04; s < s1; s += 0.22) box(st, s, v, 0.006, 0.008, 0.016, 0.012);
    }
    const nb = 1 + Math.floor(R(4) * 2.2);
    for (let k = 0; k < nb; k++) {
      const s = 0.08 + R(5 + k) * (f.w - 0.16);
      rbox(N.m('super'), s, f.h * (0.35 + R(9 + k) * 0.2), 0.008, 0.035 + R(12 + k) * 0.025, 0.045, 0.016, 0.003, 1);
    }
  });
}

/** Deck-edge dressing between x0 and x1 (lockers, vents, hose reels, crates), skipping `exclude` x-ranges. */
export function deckClutter(S: Ship, x0: number, x1: number, exclude: readonly (readonly [number, number])[] = [], density = 1): void {
  const D = S.D;
  if (!D.mid) return;
  const N = S.H;
  const h = S.hull;
  let seed = Math.round(Math.abs(x0 * 1000 + x1 * 7)) + S.id.length * 7919;
  const R = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (const side of [1, -1]) {
    let x = x0 + R() * 0.3;
    while (x < x1) {
      const step = (0.32 + R() * 0.55) / density;
      const kind = R();
      if (!exclude.some(([a, b]) => x > a - 0.1 && x < b + 0.1) && (D.hi || kind < 0.35)) {
        const hb = h.hbDeck(h.xi(x));
        const zi = side * (hb - 0.075);
        const y = S.deckY(x, zi) - 0.002;
        if (kind < 0.35) {
          rbox(N.m('super'), x, y + 0.05, zi - side * 0.02, 0.09 + R() * 0.06, 0.1, 0.045, 0.006, D.bev(1));
        } else if (kind < 0.55) {
          mushroomVent(N, x, y, zi - side * 0.02, 0.05 + R() * 0.03, 0.022);
        } else if (kind < 0.7) {
          N.push();
          N.translate(x, y + 0.035, zi - side * 0.02);
          N.rotX(Math.PI / 2);
          N.translate(0, -0.022, 0);
          cylY(N.m('darkSteel'), 0.032, 0.032, 0.044, D.pick(12, 8, 6), 3);
          N.pop();
          box(N.m('steel'), x, y + 0.012, zi - side * 0.02, 0.05, 0.024, 0.05);
        } else if (kind < 0.85) {
          rbox(N.m('panel'), x, y + 0.025, zi - side * 0.03, 0.07, 0.05, 0.06, 0.006, D.bev(1));
        } else {
          rbox(N.m('orange'), x, y + 0.03, zi - side * 0.012, 0.03, 0.06, 0.02, 0.004, D.bev(1));
        }
      }
      x += step;
    }
  }
}

/**
 * Window band on a face: `count` panes between s0..s1 (metres along the face from its origin, in units),
 * from height v0 to v1 (measured along the face). Raised frames at LOD0.
 */
export function windows(N: NodeCtx, f: Face, s0: number, s1: number, v0: number, v1: number, count: number, gap = 0.012): void {
  const D = N.asm.D;
  const span = s1 - s0;
  const w = (span - gap * (count - 1)) / count;
  if (w <= 0) return;
  onFace(N, f, () => {
    const g = N.m('glass');
    if (D.lod === 2) {
      quad(g, [s0, v0, 0.003], [s1, v0, 0.003], [s1, v1, 0.003], [s0, v1, 0.003], [s0, v0, s1, v0, s1, v1, s0, v1]);
      return;
    }
    for (let i = 0; i < count; i++) {
      const a = s0 + i * (w + gap);
      quad(g, [a, v0, 0.003], [a + w, v0, 0.003], [a + w, v1, 0.003], [a, v1, 0.003], [a, v0, a + w, v0, a + w, v1, a, v1]);
    }
    if (D.hi) {
      // frame: sill, head and mullions
      const b = N.m('super');
      const t = 0.006;
      box(b, (s0 + s1) / 2, v0 - t / 2, 0.004, span + t * 2, t, 0.01);
      box(b, (s0 + s1) / 2, v1 + t / 2, 0.004, span + t * 2, t, 0.01);
      for (let i = 0; i <= count; i++) {
        const x = s0 + i * (w + gap) - gap / 2;
        const xx = i === 0 ? s0 - t / 2 : i === count ? s1 + t / 2 : x;
        box(b, xx, (v0 + v1) / 2, 0.004, i === 0 || i === count ? t : Math.max(t, gap), v1 - v0, 0.008);
      }
      // sun visor above the band
      box(b, (s0 + s1) / 2, v1 + 0.012, 0.016, span + 0.02, 0.004, 0.032);
    }
  });
}

/** Watertight door at position s along the face (w × h). */
export function door(N: NodeCtx, f: Face, s: number, w = 0.07, h = 0.17): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  onFace(N, f, () => {
    const b = N.m('super');
    rbox(b, s, h / 2 + 0.008, 0.004, w + 0.012, h + 0.012, 0.008, 0.003, D.bev(1));
    rbox(b, s, h / 2 + 0.008, 0.009, w, h, 0.006, 0.006, D.bev(1));
    if (D.hi) {
      box(N.m('darkSteel'), s + w * 0.3, h * 0.55, 0.014, 0.008, 0.02, 0.006);
      box(N.m('darkSteel'), s - w * 0.4, h * 0.25, 0.013, 0.004, 0.02, 0.004);
      box(N.m('darkSteel'), s - w * 0.4, h * 0.85, 0.013, 0.004, 0.02, 0.004);
    }
  });
}

/** Thin accent band (team colour) wrapped around a face at height v. */
export function accentBand(N: NodeCtx, f: Face, v: number, h: number, mat = 'accent'): void {
  onFace(N, f, () => {
    quad(N.m(mat), [0, v, 0.0025], [f.w, v, 0.0025], [f.w, v + h, 0.0025], [0, v + h, 0.0025]);
  });
}

// ───────────────────────────────────────────────────────── funnels

export interface FunnelOpts {
  x: number;
  z?: number;
  y0: number;
  /** Height, length (x), width (z). */
  h: number;
  l: number;
  w: number;
  /** Top inset (sloped sides) and rake (top moved aft). */
  taper?: number;
  rake?: number;
  pipes?: number;
  band?: boolean;
}

/** Funnel with sloped sides, cap grille, exhaust pipes, soot band and team accent band. Adds exhaust locators. */
export function funnel(S: Ship, o: FunnelOpts): void {
  const N = S.H;
  const D = S.D;
  const z = o.z ?? 0;
  const taper = o.taper ?? o.w * 0.12;
  const rake = o.rake ?? o.l * 0.25;
  const hw = o.w / 2;
  const hl = o.l / 2;
  N.push();
  N.translate(o.x, 0, z);
  // shear: draw a raked funnel by extruding a side profile along Z (width), then trimming sides via taper
  const prof = [-hl, o.y0, hl, o.y0, hl - rake, o.y0 + o.h, -hl - rake * 1.05, o.y0 + o.h];
  extrudeZ(N.m('super'), prof, -hw, hw, { r: 0.04, rs: D.bev(3), bevel: 0.02, bs: D.bev(2), taper: 0 });
  // accent band + soot band near the top
  const topX = -rake;
  if (o.band !== false) {
    const bandY = o.y0 + o.h * 0.8;
    const t = (bandY - o.y0) / o.h;
    const x0 = -hl - rake * 1.05 * t;
    const x1 = hl - rake * t;
    box(N.m('accent'), (x0 + x1) / 2, bandY, 0, x1 - x0 + 0.006, o.h * 0.06, o.w + 0.006);
  }
  {
    const y = o.y0 + o.h - 0.012;
    box(N.m('soot'), topX - rake * 0.02, y, 0, o.l + 0.008, 0.03, o.w + 0.008);
  }
  // top grille and pipes
  const yt = o.y0 + o.h;
  rbox(N.m('grating'), topX - rake * 0.03, yt + 0.004, 0, o.l * 0.86, 0.01, o.w * 0.84, 0.004, D.bev(1));
  const pipes = o.pipes ?? 2;
  const segs = D.pick(16, 10, 6);
  for (let i = 0; i < pipes; i++) {
    const px = topX - rake * 0.03 + (pipes === 1 ? 0 : (i / (pipes - 1) - 0.5) * o.l * 0.5);
    const pr = Math.min(o.w, o.l / pipes) * 0.22;
    N.push();
    N.translate(px, yt, 0);
    lathe(N.m('soot'), [pr, -0.02, pr, 0.07, pr * 1.06, 0.075, pr * 0.92, 0.078, pr * 0.92, 0.0], segs, { crease: 40 });
    N.pop();
    S.A.exhaust(N, [px, yt + 0.08, 0], [-0.25, 1, 0]);
  }
  // service ladder up the funnel side
  if (D.hi) {
    for (const s of [1, -1]) box(N.m('steel'), 0, o.y0 + o.h * 0.5, s * (hw + 0.006), 0.05, o.h * 0.9, 0.004);
  }
  N.pop();
  void taper;
}

// ───────────────────────────────────────────────────────── boats

/** RHIB centred at (x, y, z) (y = keel), length len, facing +X (rotY to turn). */
export function rhib(N: NodeCtx, x: number, y: number, z: number, len: number, rotY = 0, hullMat = 'white'): void {
  const D = N.asm.D;
  const beam = len * 0.33;
  const dep = len * 0.11;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  const nu = D.pick(16, 8, 4);
  const nv = D.pick(10, 6, 3);
  // deep-V hull: u along length (stern→bow), v around the section (port gunwale → keel → starboard gunwale)
  surface(
    N.m(hullMat),
    nu,
    nv,
    (u, v, o) => {
      const xx = (u - 0.5) * len;
      const bowF = Math.max(0, (u - 0.62) / 0.38);
      const halfB = (beam / 2) * Math.sqrt(Math.max(0, 1 - bowF * bowF)) * (u < 0.05 ? 0.92 + u * 1.6 : 1);
      const keelY = bowF * bowF * dep * 0.8;
      const a = (v - 0.5) * 2; // −1 port … 1 starboard
      const zz = a * halfB;
      const yy = keelY + Math.abs(a) * dep * 0.55 + (Math.abs(a) > 0.85 ? (Math.abs(a) - 0.85) * dep * 3 : 0);
      o[0] = xx;
      o[1] = Math.min(dep, yy);
      o[2] = zz;
    },
    { flip: false },
  );
  // transom
  box(N.m(hullMat), -len / 2 + 0.003, dep * 0.55, 0, 0.006, dep * 0.8, beam * 0.86);
  // inflatable collar: tube around the gunwale
  const pts: number[] = [];
  const n = D.pick(20, 10, 6);
  for (let i = 0; i <= n; i++) {
    const t = i / n; // around: stern port → bow → stern starboard
    const u = t < 0.5 ? t * 2 : 2 - t * 2;
    const side = t < 0.5 ? -1 : 1;
    const bowF = Math.max(0, (u - 0.62) / 0.38);
    const xx = (u - 0.5) * len * 0.98 - len * 0.04;
    const zz = side * (beam / 2) * 0.98 * Math.sqrt(Math.max(0, 1 - bowF * bowF));
    pts.push(xx, dep + len * 0.035 + bowF * bowF * len * 0.05, zz);
  }
  tube(N.m('rubber'), pts, len * 0.045, D.pick(10, 6, 4), { caps: true });
  if (D.mid) {
    // console, engine, seats
    rbox(N.m('white'), len * 0.05, dep + 0.03, 0, len * 0.12, len * 0.11, beam * 0.3, 0.008, D.bev(1));
    rbox(N.m('glass'), len * 0.11, dep + 0.075, 0, 0.004, len * 0.05, beam * 0.26, 0.002, 0);
    rbox(N.m('darkSteel'), -len * 0.5 - 0.01, dep + 0.02, 0, len * 0.07, len * 0.13, beam * 0.16, 0.01, D.bev(1));
    rbox(N.m('rubber'), -len * 0.15, dep + 0.025, 0, len * 0.18, len * 0.05, beam * 0.35, 0.008, D.bev(1));
  }
  N.pop();
}

/** Pair of gravity davits holding a boat outboard of a deck at (x, deckY, zEdge) on side s. */
export function davits(N: NodeCtx, x: number, y: number, zEdge: number, s: 1 | -1, len: number, reach: number, height: number): void {
  const D = N.asm.D;
  const segs = D.pick(10, 6, 4);
  for (const dx of [-len * 0.32, len * 0.32]) {
    const pts = [x + dx, y, zEdge - s * 0.04, x + dx, y + height * 0.7, zEdge, x + dx, y + height, zEdge + s * reach * 0.55, x + dx, y + height * 0.92, zEdge + s * reach];
    tube(N.m('steel'), pts, 0.012, segs, { caps: true });
    rbox(N.m('steel'), x + dx, y + 0.01, zEdge - s * 0.04, 0.05, 0.02, 0.05, 0.004, D.bev(1));
    if (D.mid) cylinder(N.m('darkSteel'), x + dx, y + height * 0.92, zEdge + s * reach, x + dx, y + height * 0.45, zEdge + s * reach, 0.002, 0.002, 4, 0);
  }
  if (D.hi) {
    // winch
    rbox(N.m('darkSteel'), x, y + 0.03, zEdge - s * 0.08, 0.08, 0.05, 0.05, 0.008, 1);
  }
}

/** Knuckle-boom crane on a pedestal at (x, y, z), boom pointing along rotY. */
export function crane(N: NodeCtx, x: number, y: number, z: number, reach: number, rotY = 0): void {
  const D = N.asm.D;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  const segs = D.pick(16, 10, 6);
  lathe(N.m('panel'), [0.05, 0, 0.045, 0.12, 0.06, 0.13, 0.06, 0.16, 0, 0.165], segs, { crease: 40 });
  rbox(N.m('panel'), 0.02, 0.2, 0, 0.12, 0.08, 0.08, 0.012, D.bev(2));
  N.push();
  N.translate(0.04, 0.22, 0);
  N.rotZ(0.55);
  rbox(N.m('panel'), reach * 0.27, 0, 0, reach * 0.6, 0.04, 0.045, 0.01, D.bev(2));
  N.translate(reach * 0.56, 0, 0);
  N.rotZ(-1.05);
  rbox(N.m('panel'), reach * 0.22, 0, 0, reach * 0.48, 0.03, 0.035, 0.008, D.bev(2));
  if (D.mid) cylinder(N.m('darkSteel'), reach * 0.45, -0.01, 0, reach * 0.45, -0.12, 0, 0.003, 0.003, 4, 0);
  if (D.mid) rbox(N.m('yellow'), reach * 0.45, -0.13, 0, 0.02, 0.02, 0.02, 0.004, 1);
  N.pop();
  N.pop();
}

/** Row of life-raft canisters in cradles along X starting at (x, y, z) on side s (count, spacing). */
export function liferafts(N: NodeCtx, x: number, y: number, z: number, count: number, rotY = 0): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  const segs = D.pick(14, 8, 6);
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  for (let i = 0; i < count; i++) {
    const cx = i * 0.075;
    // cradle
    box(N.m('steel'), cx, 0.008, 0, 0.06, 0.016, 0.14, D.hi ? FACE_NB : 63);
    // canister lying along Z
    N.push();
    N.translate(cx, 0.042, -0.075);
    N.rotX(Math.PI / 2);
    lathe(N.m('white'), [0, 0, 0.024, 0.004, 0.03, 0.02, 0.03, 0.06, 0.028, 0.075, 0.03, 0.09, 0.03, 0.13, 0.024, 0.146, 0, 0.15], segs, { crease: 45 });
    N.pop();
    if (D.hi) box(N.m('darkSteel'), cx, 0.044, 0, 0.064, 0.004, 0.012);
  }
  N.pop();
}
const FACE_NB = 63 & ~8;

/** Lifebuoy (orange ring) on a wall bracket at (x, y, z) facing ±Z. */
export function lifebuoy(N: NodeCtx, x: number, y: number, z: number, s: 1 | -1): void {
  const D = N.asm.D;
  if (!D.hi) return;
  N.push();
  N.translate(x, y, z + s * 0.012);
  N.rotX(Math.PI / 2);
  surface(
    N.m('orange'),
    16,
    6,
    (u, v, o) => {
      const a = u * Math.PI * 2;
      const t = v * Math.PI * 2;
      const R = 0.032;
      const r = 0.009;
      o[0] = (R + r * Math.cos(t)) * Math.sin(a);
      o[1] = r * Math.sin(t);
      o[2] = (R + r * Math.cos(t)) * Math.cos(a);
    },
    { closedU: true, closedV: true, checkDegenerate: false },
  );
  N.pop();
}

// ───────────────────────────────────────────────────────── flags & lights

/** Flagstaff with a gently waving flag (atlas cell 'ensign') at (x, y, z), height h, flag length fl. */
export function flagstaff(N: NodeCtx, x: number, y: number, z: number, h: number, fl: number, cell = 'ensign', toward = -1): void {
  const D = N.asm.D;
  const segs = D.pick(8, 5, 4);
  cylinder(N.m('steel'), x, y, z, x, y + h, z, 0.006, 0.004, segs, 2);
  const fh = fl * 0.62;
  const [u0, v0, u1, v1] = atlasUV(cell);
  const nu = D.pick(10, 5, 2);
  const nv = D.pick(3, 2, 1);
  const top = y + h - 0.01;
  for (const side of [1, -1]) {
    const b = N.m('flag');
    const base = b.vc;
    const P = new Float64Array((nu + 1) * (nv + 1) * 3);
    for (let i = 0; i <= nu; i++) {
      for (let j = 0; j <= nv; j++) {
        const t = i / nu;
        const k = (i * (nv + 1) + j) * 3;
        P[k] = x + toward * t * fl;
        P[k + 1] = top - fh + (j / nv) * fh - t * t * fl * 0.08;
        P[k + 2] = z + Math.sin(t * 5.2 + j * 0.3) * fl * 0.06 * t;
      }
    }
    // normals from the grid
    for (let i = 0; i <= nu; i++) {
      for (let j = 0; j <= nv; j++) {
        const k = (i * (nv + 1) + j) * 3;
        const i2 = Math.min(nu, i + 1);
        const i1 = Math.max(0, i - 1);
        const j2 = Math.min(nv, j + 1);
        const j1 = Math.max(0, j - 1);
        const ax = P[(i2 * (nv + 1) + j) * 3] - P[(i1 * (nv + 1) + j) * 3];
        const ay = P[(i2 * (nv + 1) + j) * 3 + 1] - P[(i1 * (nv + 1) + j) * 3 + 1];
        const az = P[(i2 * (nv + 1) + j) * 3 + 2] - P[(i1 * (nv + 1) + j) * 3 + 2];
        const bx = P[(i * (nv + 1) + j2) * 3] - P[(i * (nv + 1) + j1) * 3];
        const by = P[(i * (nv + 1) + j2) * 3 + 1] - P[(i * (nv + 1) + j1) * 3 + 1];
        const bz = P[(i * (nv + 1) + j2) * 3 + 2] - P[(i * (nv + 1) + j1) * 3 + 2];
        let nx = ay * bz - az * by;
        let ny = az * bx - ax * bz;
        let nz = ax * by - ay * bx;
        const l = Math.hypot(nx, ny, nz) || 1;
        nx = (nx / l) * side * -toward;
        ny = (ny / l) * side * -toward;
        nz = (nz / l) * side * -toward;
        const uu = side > 0 ? u0 + (u1 - u0) * (i / nu) : u0 + (u1 - u0) * (i / nu);
        b.v(P[k], P[k + 1], P[k + 2] + side * 0.0008, nx, ny, nz, uu, v0 + (v1 - v0) * (j / nv));
      }
    }
    const S = nv + 1;
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const a = base + i * S + j;
        if (side * -toward > 0) b.quad(a, a + S, a + S + 1, a + 1);
        else b.quad(a, a + 1, a + S + 1, a + S);
      }
    }
  }
}

/** Small navigation light housing with emissive lens. */
export function navLight(N: NodeCtx, x: number, y: number, z: number, mat: 'navRed' | 'navGreen' | 'navWhite', s = 1): void {
  const D = N.asm.D;
  rbox(N.m('darkSteel'), x, y, z, 0.022 * s, 0.03 * s, 0.022 * s, 0.004 * s, D.bev(1));
  const segs = D.pick(10, 6, 4);
  N.push();
  N.translate(x, y + 0.015 * s, z);
  cylY(N.m(mat), 0.009 * s, 0.009 * s, 0.014 * s, segs, 2);
  N.pop();
}

// ───────────────────────────────────────────────────────── deck edge

/** Deck-edge railings on both sides between x0 and x1 (follows sheer/flare). */
export function deckRails(S: Ship, x0: number, x1: number, inset = 0.012, h = 0.1): void {
  if (S.D.lod === 2) return;
  const n = Math.max(2, Math.round((x1 - x0) / 0.25));
  const pts = S.hull.deckEdge(x0, x1, n, inset);
  S.H.mirrorZ(() => railing(S.H, pts, { h }));
}

/** Mooring fittings: bitts + fairleads pairs along the deck edge at the given x stations. */
export function mooring(S: Ship, xs: readonly number[], s = 1): void {
  if (S.D.lod === 2) return;
  const h = S.hull;
  for (const x of xs) {
    const hb = h.hbDeck(h.xi(x));
    for (const side of [1, -1]) {
      const z = side * (hb - 0.06 * s);
      bitts(S.H, x, S.deckY(x, z) - 0.002, z - side * 0.06 * s, 0, s);
      fairlead(S.H, x + 0.08 * s, S.deckY(x, z) - 0.002, side * (hb - 0.025 * s), Math.PI / 2, s);
    }
  }
}

/** Gun-shield style faceted box on a face (generic equipment panel). */
export function equipmentBox(N: NodeCtx, x: number, y: number, z: number, w: number, h: number, d: number, mat = 'super'): void {
  rbox(N.m(mat), x, y + h / 2, z, w, h, d, Math.min(w, h, d) * 0.15, N.asm.D.bev(2));
}

/** Solid bulwark along both deck edges from x0 to x1 (height h, continuing the topside flare). */
export function bulwark(S: Ship, x0: number, x1: number, h: number, t = 0.012): void {
  const D = S.D;
  const hull = S.hull;
  const n = Math.max(4, Math.round((x1 - x0) * D.pick(24, 8, 4)));
  const rows = 4;
  const P = new Float64Array((n + 1) * rows * 3);
  for (let i = 0; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n;
    const xi = Math.min(1, hull.xi(x));
    const z = hull.hbDeck(xi);
    const y = hull.deck(xi);
    const hh = h * Math.min(1, (i / n) * 5);
    const fl = hh * 0.18 * Math.min(1, z * 4);
    const pts = [
      [x, y - 0.006, z],
      [x, y + hh, z + fl],
      [x, y + hh, Math.max(0, z + fl - t)],
      [x, y - 0.006, Math.max(0, z - t)],
    ];
    for (let r = 0; r < rows; r++) for (let c = 0; c < 3; c++) P[(i * rows + r) * 3 + c] = pts[r][c];
  }
  S.H.mirrorZ(() => emitGrid(S.H.m('hull'), P, n + 1, rows, {}));
}
