/**
 * Lofting toolkit for aircraft and submarines (draws into MeshBuilders of the shared geom toolkit).
 *
 *   curve(keys)          monotone cubic (Fritsch–Carlson) interpolation through [x, v] keys → smooth profiles
 *   body(b, spec)        fuselage / nacelle / hull loft from dense superelliptic cross-sections along +X
 *                        (independent top / bottom half-heights, width, centre line, squareness)
 *   foil(b, stations)    NACA 4-digit airfoil surface through arbitrary 3D stations (LE → TE chord vectors),
 *                        cosine chord spacing, sharp trailing edge, rounded closed tip — wings, fins, blades
 *   wing(b, st, opts)    convenience: stations given as LE point + chord + t/c + twist (chord along −X)
 *   ring(b, …)           lathe helper along +X (nozzles, spinners, ducts)
 *   store(N, …)          missiles / torpedoes / bombs / rocket pods with fins and seeker heads
 *
 * Conventions follow geom/builder.ts: CCW outward faces, world-unit UVs from arc lengths (panel normal maps
 * tile correctly), nose / bow toward +X, +Y up, starboard +Z.
 */
import type { MeshBuilder } from '../geom/builder';
import type { NodeCtx } from '../geom/model';
import { lathe, surface } from '../geom/prims';

export type Fn = (x: number) => number;
export type V3 = [number, number, number];

/** Monotone cubic Hermite interpolation through keys [[x, v], …] (x ascending). Clamped outside. */
export function curve(keys: readonly (readonly [number, number])[]): Fn {
  const n = keys.length;
  const X = keys.map((k) => k[0]);
  const Y = keys.map((k) => k[1]);
  if (n === 1) return () => Y[0];
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((Y[i + 1] - Y[i]) / (X[i + 1] - X[i]));
  const m: number[] = new Array(n);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }
  return (x: number) => {
    if (x <= X[0]) return Y[0];
    if (x >= X[n - 1]) return Y[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (X[mid] > x) hi = mid;
      else lo = mid;
    }
    const h = X[hi] - X[lo];
    const t = (x - X[lo]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * Y[lo] + (t3 - 2 * t2 + t) * h * m[lo] + (-2 * t3 + 3 * t2) * Y[hi] + (t3 - t2) * h * m[hi];
  };
}

/** Elliptic nose / tail closure: r·sqrt(1 − ((x − xs)/(xe − xs))²) style helper for profiles. */
export const ell = (t: number): number => Math.sqrt(Math.max(0, 1 - t * t));

const sp = (t: number, e: number) => (t < 0 ? -Math.pow(-t, e) : Math.pow(t, e));

export interface BodySpec {
  /** Tail end and nose end x (x1 > x0). */
  x0: number;
  x1: number;
  yc: Fn;
  /** Half width (z). */
  hw: Fn;
  /** Half heights above / below the centre line. */
  ht: Fn;
  hb: Fn;
  /** Superellipse exponent (2 = ellipse, 3–5 = boxy with round corners). */
  n?: Fn | number;
  /** Exponent of the lower half (defaults to n). */
  nb?: Fn | number;
  /** Lateral centre (nacelles). */
  zc?: Fn;
  nu: number;
  nv: number;
  /** 0..1: station clustering toward both ends (round noses need dense rows). */
  cluster?: number;
  /** Partial section arc in turns of θ (θ runs top 0 → port −Z 0.25 → bottom 0.5 → starboard +Z 0.75). */
  arc?: [number, number];
  /** Rotate section parameter so the seam sits at the bottom (default) or elsewhere. */
  seam?: number;
  /** Faces point inward (intake / duct liners). */
  inside?: boolean;
}

/**
 * Loft a body of superelliptic sections along +X. θ = 0 is the top; the default seam is at the bottom.
 * The nose (x1) / tail (x0) close to a point when hw = ht = hb = 0 there.
 */
export function body(b: MeshBuilder, s: BodySpec): void {
  const n = s.n ?? 2;
  const nf: Fn = typeof n === 'number' ? () => n : n;
  const nb = s.nb ?? n;
  const nbf: Fn = typeof nb === 'number' ? () => nb : nb;
  const k = s.cluster ?? 0.5;
  const full = !s.arc;
  const a0 = s.arc ? s.arc[0] : 0;
  const a1 = s.arc ? s.arc[1] : 1;
  const seam = s.seam ?? 0.5;
  surface(
    b,
    s.nu,
    s.nv,
    (u, v, o) => {
      const w = (1 - k) * u + k * (0.5 - 0.5 * Math.cos(Math.PI * u));
      const x = s.x0 + (s.x1 - s.x0) * w;
      const th = (full ? seam + v : a0 + (a1 - a0) * v) * Math.PI * 2;
      const sn = Math.sin(th);
      const cs = Math.cos(th);
      const e = 2 / (cs >= 0 ? nf(x) : nbf(x));
      const hw = Math.max(0, s.hw(x));
      const h = cs >= 0 ? Math.max(0, s.ht(x)) : Math.max(0, s.hb(x));
      o[0] = x;
      o[1] = s.yc(x) + h * sp(cs, e);
      o[2] = (s.zc ? s.zc(x) : 0) - hw * sp(sn, e);
    },
    { closedV: full, flip: !!s.inside },
  );
}

/** Point on a body section surface at x and angle θ (turns, 0 = top), for placing details. */
export function bodyPoint(s: BodySpec, x: number, turns: number): V3 {
  const n = s.n ?? 2;
  const e = 2 / (typeof n === 'number' ? n : n(x));
  const th = turns * Math.PI * 2;
  const sn = Math.sin(th);
  const cs = Math.cos(th);
  const h = cs >= 0 ? s.ht(x) : s.hb(x);
  return [x, s.yc(x) + h * sp(cs, e), (s.zc ? s.zc(x) : 0) - s.hw(x) * sp(sn, e)];
}

// ───────────────────────────────────────────────────────── airfoils

/** NACA 4-digit half thickness (closed trailing edge) at chord fraction xc for t/c = tc. */
export function nacaT(xc: number, tc: number): number {
  return 5 * tc * (0.2969 * Math.sqrt(xc) - 0.126 * xc - 0.3516 * xc * xc + 0.2843 * xc * xc * xc - 0.1036 * xc * xc * xc * xc);
}
/** NACA camber line (max camber m at p). */
export function nacaC(xc: number, m: number, p: number): number {
  if (m <= 0) return 0;
  return xc < p ? (m / (p * p)) * (2 * p * xc - xc * xc) : (m / ((1 - p) * (1 - p))) * (1 - 2 * p + 2 * p * xc - xc * xc);
}

export interface FoilStation {
  le: V3;
  te: V3;
  /** Thickness / chord. */
  tc: number;
}
export interface FoilOpts {
  /** Points per surface along the chord (cosine spaced). */
  nc: number;
  /** Rounded closed tip after the last station (default true). */
  tip?: boolean;
  /** Tip rounding radius as a multiple of the tip half thickness (default 1.2). */
  tipR?: number;
  tipSteps?: number;
  /** Rounded closed root before the first station (free-standing parts). */
  root?: boolean;
  camber?: number;
  camberPos?: number;
  /** Fixed thickness direction (projected ⟂ chord) instead of chord × span. */
  thick?: V3;
  /** Blunt-nose factor: >1 flattens the leading edge (sub sails). */
  blunt?: number;
}

const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * Airfoil surface through stations (span order). Upper surface faces chord × span. Leading edge rounded,
 * trailing edge sharp (open seam with split normals), optional rounded closed tip / root.
 */
export function foil(b: MeshBuilder, st: readonly FoilStation[], o: FoilOpts): void {
  const nc = o.nc;
  const m = o.camber ?? 0;
  const p = o.camberPos ?? 0.4;
  const blunt = o.blunt ?? 1;
  // per station frames
  interface Row {
    le: V3;
    cd: V3;
    L: number;
    td: V3;
    tc: number;
  }
  const rows: Row[] = [];
  const N = st.length;
  const mid = (i: number): V3 => {
    const s = st[i];
    return [(s.le[0] + s.te[0]) / 2, (s.le[1] + s.te[1]) / 2, (s.le[2] + s.te[2]) / 2];
  };
  for (let i = 0; i < N; i++) {
    const s = st[i];
    const c = sub3(s.te, s.le);
    const L = Math.hypot(c[0], c[1], c[2]) || 1e-6;
    const cd: V3 = [c[0] / L, c[1] / L, c[2] / L];
    const span = norm(sub3(mid(Math.min(N - 1, i + 1)), mid(Math.max(0, i - 1))));
    const up = cross(cd, span);
    let td: V3;
    if (o.thick) {
      const t = o.thick;
      const d = dot(t, cd);
      td = norm([t[0] - cd[0] * d, t[1] - cd[1] * d, t[2] - cd[2] * d]);
      // keep the upper surface on the outward-facing side of the grid winding
      if (dot(td, up) < 0) td = [-td[0], -td[1], -td[2]];
    } else td = norm(up);
    rows.push({ le: s.le, cd, L, td, tc: s.tc });
  }
  // tip / root rounding rows
  const steps = o.tipSteps ?? 5;
  const R = o.tipR ?? 1.2;
  const capRows = (r: Row, dir: V3, rev: boolean): Row[] => {
    const out: Row[] = [];
    const ht = r.tc * r.L * 0.5;
    for (let k = 1; k <= steps; k++) {
      const phi = (k / steps) * (Math.PI / 2);
      const off = ht * R * Math.sin(phi);
      const cs = 1 - 0.18 * (1 - Math.cos(phi));
      const L = r.L * cs;
      const shift = (r.L - L) * 0.35;
      out.push({
        le: [r.le[0] + dir[0] * off + r.cd[0] * shift, r.le[1] + dir[1] * off + r.cd[1] * shift, r.le[2] + dir[2] * off + r.cd[2] * shift],
        cd: r.cd,
        L,
        td: r.td,
        tc: (r.tc * Math.cos(phi) * r.L) / L,
      });
    }
    return rev ? out.reverse() : out;
  };
  let all = rows;
  if (o.tip !== false && N >= 2) {
    const dir = norm(sub3(mid(N - 1), mid(N - 2)));
    all = all.concat(capRows(rows[N - 1], dir, false));
  }
  if (o.root && N >= 2) {
    const dir = norm(sub3(mid(0), mid(1)));
    all = capRows(rows[0], dir, true).concat(all);
  }
  const NV = 2 * nc;
  const pts = new Float64Array((all.length) * (NV + 1) * 3);
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    for (let k = 0; k <= NV; k++) {
      const upper = k <= nc;
      const q = upper ? (nc - k) / nc : (k - nc) / nc;
      const xc = 0.5 - 0.5 * Math.cos(Math.PI * q);
      let yt = nacaT(xc, r.tc);
      if (blunt !== 1) yt *= 1 + (blunt - 1) * Math.max(0, 1 - xc * 4);
      const yc = nacaC(xc, m, p);
      const y = (upper ? yt : -yt) + yc;
      const o3 = (i * (NV + 1) + k) * 3;
      pts[o3] = r.le[0] + r.cd[0] * xc * r.L + r.td[0] * y * r.L;
      pts[o3 + 1] = r.le[1] + r.cd[1] * xc * r.L + r.td[1] * y * r.L;
      pts[o3 + 2] = r.le[2] + r.cd[2] * xc * r.L + r.td[2] * y * r.L;
    }
  }
  const nu = all.length - 1;
  surface(
    b,
    nu,
    NV,
    (u, v, out) => {
      const i = Math.round(u * nu);
      const k = Math.round(v * NV);
      const o3 = (i * (NV + 1) + k) * 3;
      out[0] = pts[o3];
      out[1] = pts[o3 + 1];
      out[2] = pts[o3 + 2];
    },
    {},
  );
}

export interface WingSt {
  /** Leading-edge point. */
  x: number;
  y: number;
  z: number;
  /** Chord (along −X). */
  c: number;
  tc: number;
  /** Twist (rad, nose up). */
  tw?: number;
}

/** Wing / fin through LE stations with chord along −X; `ns` interpolated segments per panel. */
export function wing(b: MeshBuilder, st: readonly WingSt[], o: FoilOpts & { ns: number }): void {
  const out: FoilStation[] = [];
  for (let i = 0; i < st.length - 1; i++) {
    const a = st[i];
    const c = st[i + 1];
    const last = i === st.length - 2;
    for (let k = 0; k <= o.ns; k++) {
      if (k === o.ns && !last) continue;
      const t = k / o.ns;
      const L = (q: keyof WingSt) => ((a[q] ?? 0) as number) + (((c[q] ?? 0) as number) - ((a[q] ?? 0) as number)) * t;
      const x = L('x');
      const y = L('y');
      const z = L('z');
      const ch = L('c');
      const tw = L('tw');
      out.push({ le: [x, y, z], te: [x - ch * Math.cos(tw), y - ch * Math.sin(tw), z], tc: L('tc') });
    }
  }
  foil(b, out, o);
}

/** Surface of revolution along +X: prof = [r0, x0, r1, x1, …] (x ascending or any order). */
export function ring(b: MeshBuilder, prof: readonly number[], segs: number, crease = 50): void {
  b.xf.push();
  b.xf.rotZ(-Math.PI / 2);
  // lathe works in (r, y); after rotZ(−π/2) local +Y maps to +X
  lathe(b, prof, segs, { crease });
  b.xf.pop();
}

export type StoreKind = 'aam' | 'asm' | 'torpedo' | 'bomb' | 'pod' | 'tank';

/**
 * External store pointing +X, centred on (x, y, z) (x = store centre). len / r = length / body radius.
 * Draws body, nose, fins and colour bands with the given materials.
 */
export function store(N: NodeCtx, kind: StoreKind, x: number, y: number, z: number, len: number, r: number, detail: { segs: number; fins: boolean }): void {
  const s = detail.segs;
  const xa = x - len / 2;
  N.push();
  N.translate(xa, y, z);
  if (kind === 'aam' || kind === 'asm') {
    const nose = kind === 'aam' ? 0.13 : 0.16;
    ring(N.m('white'), [0, 0, r * 0.82, 0.004, r, len * 0.02, r, len * (1 - nose - 0.01)], s, 30);
    ring(N.m(kind === 'aam' ? 'radome' : 'airDark'), [r, len * (1 - nose - 0.01), r * 0.97, len * (1 - nose * 0.85), r * 0.72, len * (1 - nose * 0.5), r * 0.32, len * (1 - nose * 0.12), 0, len], s, 70);
    ring(N.m('yellow'), [r * 1.004, len * 0.62, r * 1.004, len * 0.66], s, 10);
    if (detail.fins) {
      for (let k = 0; k < 4; k++) {
        N.push();
        N.rotX(Math.PI / 4 + (k * Math.PI) / 2);
        const fl = len * 0.1;
        // tail fins
        foil(
          N.m('white'),
          [
            { le: [len * 0.13, r * 0.6, 0], te: [len * 0.01, r * 0.6, 0], tc: 0.06 },
            { le: [len * 0.06, r + fl * 0.9, 0], te: [len * 0.005, r + fl * 0.9, 0], tc: 0.05 },
          ],
          { nc: 4, tipSteps: 2, thick: [0, 0, 1] },
        );
        if (kind === 'aam') {
          foil(
            N.m('white'),
            [
              { le: [len * 0.72, r * 0.6, 0], te: [len * 0.6, r * 0.6, 0], tc: 0.06 },
              { le: [len * 0.66, r + fl * 0.5, 0], te: [len * 0.62, r + fl * 0.5, 0], tc: 0.05 },
            ],
            { nc: 4, tipSteps: 2, thick: [0, 0, 1] },
          );
        }
        N.pop();
      }
    }
  } else if (kind === 'torpedo') {
    ring(N.m('darkSteel'), [0, 0, r * 0.5, 0.01, r * 0.92, len * 0.08, r, len * 0.16, r, len * 0.84, r * 0.85, len * 0.94, r * 0.4, len * 0.995, 0, len], s, 40);
    ring(N.m('orange'), [r * 1.004, len * 0.86, r * 1.004, len * 0.9], s, 10);
    if (detail.fins) {
      for (let k = 0; k < 4; k++) {
        N.push();
        N.rotX((k * Math.PI) / 2);
        foil(
          N.m('darkSteel'),
          [
            { le: [len * 0.12, r * 0.6, 0], te: [len * 0.03, r * 0.6, 0], tc: 0.08 },
            { le: [len * 0.1, r * 1.5, 0], te: [len * 0.03, r * 1.5, 0], tc: 0.06 },
          ],
          { nc: 3, tipSteps: 2, thick: [0, 0, 1] },
        );
        N.pop();
      }
    }
  } else if (kind === 'bomb') {
    ring(N.m('airDark'), [0, len * 0.08, r * 0.55, len * 0.1, r * 0.98, len * 0.3, r, len * 0.62, r * 0.75, len * 0.92, r * 0.35, len * 0.99, 0, len], s, 50);
    ring(N.m('yellow'), [r * 1.004, len * 0.7, r * 1.004, len * 0.74], s, 10);
    if (detail.fins) {
      for (let k = 0; k < 4; k++) {
        N.push();
        N.rotX(Math.PI / 4 + (k * Math.PI) / 2);
        foil(
          N.m('airDark'),
          [
            { le: [len * 0.3, r * 0.4, 0], te: [len * 0.02, r * 0.4, 0], tc: 0.05 },
            { le: [len * 0.24, r * 1.25, 0], te: [len * 0.02, r * 1.25, 0], tc: 0.05 },
          ],
          { nc: 3, tipSteps: 2, thick: [0, 0, 1] },
        );
        N.pop();
      }
    }
  } else if (kind === 'pod') {
    // rocket pod: cylinder with recessed tube faces at the front
    ring(N.m('airDark'), [0, 0, r * 0.75, 0.002, r * 0.95, len * 0.08, r, len * 0.2, r, len * 0.92, r * 0.97, len * 0.98, r * 0.9, len], s, 30);
    ring(N.m('soot'), [r * 0.9, len, r * 0.88, len - 0.004, 0, len - 0.004], s, 30);
    const tubes = s >= 16 ? 7 : 1;
    for (let k = 0; k < tubes; k++) {
      const a = (k / 6) * Math.PI * 2;
      const rr = k === 6 ? 0 : r * 0.55;
      const cy = Math.cos(a) * rr;
      const cz = Math.sin(a) * rr;
      N.push();
      N.translate(len - 0.0035, cy, cz);
      ring(N.m('white'), [r * 0.2, 0, r * 0.2, 0.002, r * 0.16, 0.002, 0, -0.01], Math.max(8, s >> 1), 30);
      N.pop();
    }
    ring(N.m('accent'), [r * 1.004, len * 0.2, r * 1.004, len * 0.24], s, 10);
  } else {
    ring(N.m('airSkin'), [0, 0, r * 0.5, len * 0.03, r * 0.95, len * 0.2, r, len * 0.5, r * 0.9, len * 0.85, r * 0.4, len * 0.98, 0, len], s, 40);
  }
  N.pop();
}

/** Small blade antenna (swept) on a surface, base centre (x, y, z), height h, chord c; leaning rotX. */
export function bladeAntenna(b: MeshBuilder, x: number, y: number, z: number, h: number, c: number, lean = 0, nc = 4): void {
  b.xf.push();
  b.xf.translate(x, y, z);
  b.xf.rotX(lean);
  foil(
    b,
    [
      { le: [c * 0.5, -h * 0.15, 0], te: [-c * 0.5, -h * 0.15, 0], tc: 0.12 },
      { le: [c * 0.5 - c * 0.45, h, 0], te: [-c * 0.5 + 0.0, h, 0], tc: 0.1 },
    ],
    { nc, tipSteps: 3, thick: [0, 0, 1] },
  );
  b.xf.pop();
}

/**
 * Push a frame on N whose local +Y is the surface normal n at point p and local +X is the hull / fuselage
 * axis (+X) projected onto the tangent plane. Caller must N.pop().
 */
export function onSurface(N: NodeCtx, p: V3, n: V3): void {
  const v = norm(n);
  let u: V3 = [1 - v[0] * v[0], -v[0] * v[1], -v[0] * v[2]];
  if (Math.hypot(u[0], u[1], u[2]) < 1e-4) u = [0, 0, 1];
  u = norm(u);
  const w = cross(u, v);
  N.push();
  N.xf.frame(u[0], u[1], u[2], v[0], v[1], v[2], w[0], w[1], w[2], p[0], p[1], p[2]);
}

/** Outward normal of a body of revolution r(x) at (x, θ turns). */
export function revNormal(r: Fn, x: number, turns: number): V3 {
  const h = 1e-3;
  const dr = (r(x + h) - r(x - h)) / (2 * h);
  const th = turns * Math.PI * 2;
  const ny = Math.cos(th);
  const nz = -Math.sin(th);
  return norm([-dr, ny, nz]);
}
/** Point on a body of revolution r(x) (axis y = yc) at (x, θ turns), offset outward by d. */
export function revPoint(r: Fn, x: number, turns: number, d = 0, yc = 0): V3 {
  const th = turns * Math.PI * 2;
  const rr = r(x) + d;
  return [x, yc + rr * Math.cos(th), -rr * Math.sin(th)];
}
