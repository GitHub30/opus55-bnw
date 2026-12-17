/**
 * Smooth ship hull lofted from dense station cross-sections.
 *
 * Coordinates: bow toward +X, y = 0 is the design waterline, starboard is +Z. ξ ∈ [0, 1] runs from the
 * transom (x = −L/2) to the stem head (x = +L/2).
 *
 * Section at station ξ (starboard half), from the keel up:
 *   underwater  superellipse quadrant  z = hbWL·cos^(2/n)θ, y = ybot·sin^(2/n)θ   (θ: π/2 → 0)
 *   boot-top    y ∈ [0, bootTop]       z = topZ(ξ, y)
 *   topside     y ∈ [bootTop, deck(ξ)] z = topZ(ξ, y) = hb0 + (hbDeck − hb0)·t^m  (flare / tumblehome)
 * The rows at y = 0 and y = bootTop are exact for every station (stations are also inserted exactly where
 * the stem/run profile crosses those heights), so the mesh splits cleanly into
 *   'antifouling' (below the waterline) · 'bootTop' (thin black stripe) · 'hull' (topside paint) · 'deck'.
 * Stem rake, forefoot, sheer, flare, transom immersion, deck camber are all parameters (HullSpec).
 */
import type { NodeCtx } from './model';
import type { Detail } from './lod';
import { gridNormals } from './prims';
import { clamp, lerp, smoothstep } from './rng';

export interface HullSpec {
  /** Length overall (transom → stem head), beam at the waterline, draft, freeboard amidships. */
  L: number;
  B: number;
  T: number;
  D: number;
  sheerFwd?: number;
  sheerAft?: number;
  /** Where the forward sheer starts rising (ξ). */
  sheerStart?: number;
  /** Stem overhang at deck level (units) measured from the waterline stem. */
  rake?: number;
  /** Stem profile exponent above water (1 = straight rake, < 1 = clipper curve). */
  stemExp?: number;
  /** Forefoot length: keel reaches full draft this far aft of the waterline stem. */
  forefoot?: number;
  /** Parallel midbody (ξ) — full waterline beam between pmbA and pmbF. */
  pmbF?: number;
  pmbA?: number;
  /** Waterline entrance shape: hb = B/2·(1 − f^entP)^entQ. */
  entP?: number;
  entQ?: number;
  /** Waterline / deck half-breadth at the transom as a fraction of the max. */
  transomHB?: number;
  transomDeckHB?: number;
  /** Transom bottom height (negative = immersed transom). */
  transomY?: number;
  /** Bottom starts rising toward the transom at this ξ; exponent of the run. */
  runStart?: number;
  runExp?: number;
  /** Deck half-breadth / waterline half-breadth amidships (>1 flare, <1 tumblehome). */
  flareMid?: number;
  /** Deck plan taper toward the bow: starts at ξ = deckTaper, hb = Bd·(1 − f^deckP)^deckQ. */
  deckTaper?: number;
  deckP?: number;
  deckQ?: number;
  /** Superellipse fullness of underwater sections: midship / bow / stern. */
  nMid?: number;
  nBow?: number;
  nStern?: number;
  /** Topside flare curvature exponent near the bow (>1 = concave flare). */
  mBow?: number;
  /** Deck camber height at full beam. */
  camber?: number;
  /** Boot-top stripe height above the waterline. */
  bootTop?: number;
}

type Req<T> = { [K in keyof T]-?: T[K] };

export interface HullMaterials {
  bottom: string;
  boot: string;
  top: string;
  deck: string;
}
export const HULL_MATS: HullMaterials = { bottom: 'antifouling', boot: 'bootTop', top: 'hull', deck: 'deck' };

export class Hull {
  readonly s: Req<HullSpec>;
  readonly xAft: number;
  readonly xFwd: number;
  /** ξ of the waterline stem, forefoot, boot-top crossing at the stem. */
  readonly xiWS: number;
  readonly xiFF: number;

  constructor(spec: HullSpec) {
    const L = spec.L;
    this.s = {
      L,
      B: spec.B,
      T: spec.T,
      D: spec.D,
      sheerFwd: spec.sheerFwd ?? spec.D * 0.35,
      sheerAft: spec.sheerAft ?? 0,
      sheerStart: spec.sheerStart ?? 0.4,
      rake: spec.rake ?? L * 0.06,
      stemExp: spec.stemExp ?? 1,
      forefoot: spec.forefoot ?? L * 0.08,
      pmbF: spec.pmbF ?? 0.55,
      pmbA: spec.pmbA ?? 0.35,
      entP: spec.entP ?? 2,
      entQ: spec.entQ ?? 1,
      transomHB: spec.transomHB ?? 0.75,
      transomDeckHB: spec.transomDeckHB ?? 0.85,
      transomY: spec.transomY ?? -spec.T * 0.25,
      runStart: spec.runStart ?? 0.3,
      runExp: spec.runExp ?? 1.6,
      flareMid: spec.flareMid ?? 1.04,
      deckTaper: spec.deckTaper ?? 0.6,
      deckP: spec.deckP ?? 2,
      deckQ: spec.deckQ ?? 0.8,
      nMid: spec.nMid ?? 5,
      nBow: spec.nBow ?? 1.8,
      nStern: spec.nStern ?? 3.2,
      mBow: spec.mBow ?? 1.6,
      camber: spec.camber ?? spec.B * 0.012,
      bootTop: spec.bootTop ?? Math.max(0.03, spec.T * 0.14),
    };
    this.xAft = -L / 2;
    this.xFwd = L / 2;
    this.xiWS = 1 - this.s.rake / L;
    this.xiFF = this.xiWS - this.s.forefoot / L;
  }

  xi(x: number): number {
    return (x - this.xAft) / this.s.L;
  }
  x(xi: number): number {
    return this.xAft + xi * this.s.L;
  }

  /** Deck-edge height (sheer line). */
  deck(xi: number): number {
    const s = this.s;
    let y = s.D;
    if (xi > s.sheerStart) {
      const f = (xi - s.sheerStart) / (1 - s.sheerStart);
      y += s.sheerFwd * f * f;
    }
    if (xi < 0.25 && s.sheerAft) {
      const f = (0.25 - xi) / 0.25;
      y += s.sheerAft * f * f;
    }
    return y;
  }

  /** Bottom of the section (keel / stem / run profile). */
  ybot(xi: number): number {
    const s = this.s;
    if (xi >= this.xiWS) {
      const f = clamp((xi - this.xiWS) / (1 - this.xiWS), 0, 1);
      return this.deck(1) * Math.pow(f, 1 / s.stemExp);
    }
    if (xi >= this.xiFF) {
      const f = (xi - this.xiFF) / (this.xiWS - this.xiFF);
      return -s.T * Math.sqrt(Math.max(0, 1 - f * f));
    }
    if (xi < s.runStart) {
      const t = (s.runStart - xi) / s.runStart;
      return -s.T + (s.T + s.transomY) * Math.pow(t, s.runExp);
    }
    return -s.T;
  }

  /** Waterline half-breadth. */
  hbWL(xi: number): number {
    const s = this.s;
    const hb = s.B / 2;
    if (xi >= this.xiWS) return 0;
    if (xi > s.pmbF) {
      const f = (xi - s.pmbF) / (this.xiWS - s.pmbF);
      return hb * Math.pow(Math.max(0, 1 - Math.pow(f, s.entP)), s.entQ);
    }
    if (xi < s.pmbA) {
      const g = (s.pmbA - xi) / s.pmbA;
      return hb * (1 - (1 - s.transomHB) * g * g);
    }
    return hb;
  }

  /** Deck-edge half-breadth. */
  hbDeck(xi: number): number {
    const s = this.s;
    const bd = (s.B / 2) * s.flareMid;
    if (xi >= 1) return 0;
    if (xi > s.deckTaper) {
      const f = (xi - s.deckTaper) / (1 - s.deckTaper);
      return bd * Math.pow(Math.max(0, 1 - Math.pow(f, s.deckP)), s.deckQ);
    }
    const a = Math.min(s.pmbA, 0.3);
    if (xi < a) {
      const g = (a - xi) / a;
      return bd * (1 - (1 - s.transomDeckHB) * g * g);
    }
    return bd;
  }

  nSec(xi: number): number {
    const s = this.s;
    if (xi > s.pmbF) return lerp(s.nMid, s.nBow, smoothstep(s.pmbF, this.xiWS, xi));
    if (xi < s.pmbA) return lerp(s.nMid, s.nStern, smoothstep(s.pmbA, 0, xi));
    return s.nMid;
  }
  mTop(xi: number): number {
    return lerp(1, this.s.mBow, smoothstep(this.s.pmbF - 0.1, 1, xi));
  }

  /** Starboard half-breadth of the topside at height y ≥ max(0, ybot). */
  topZ(xi: number, y: number): number {
    const yb = this.ybot(xi);
    const y0 = Math.max(yb, 0);
    const hb0 = yb < 0 ? this.hbWL(xi) : 0;
    const dk = this.deck(xi);
    const t = clamp((y - y0) / Math.max(1e-6, dk - y0), 0, 1);
    return hb0 + (this.hbDeck(xi) - hb0) * Math.pow(t, this.mTop(xi));
  }

  /** Starboard half-breadth at (x, y) (0 outside the hull profile). */
  halfBreadth(x: number, y: number): number {
    const xi = this.xi(x);
    if (xi < 0 || xi > 1) return 0;
    const yb = this.ybot(xi);
    if (y < yb || y > this.deck(xi) + 1e-6) return 0;
    if (y >= 0 || yb >= 0) return this.topZ(xi, y);
    const n = this.nSec(xi);
    const r = Math.pow(Math.min(1, y / yb), n);
    return this.hbWL(xi) * Math.pow(Math.max(0, 1 - r), 1 / n);
  }

  /** Deck height at (x, z) including camber. */
  deckY(x: number, z = 0): number {
    const xi = clamp(this.xi(x), 0, 1);
    const hb = this.hbDeck(xi);
    const c = this.s.camber * (hb / ((this.s.B / 2) * this.s.flareMid));
    const f = hb > 1e-6 ? Math.min(1, Math.abs(z) / hb) : 1;
    return this.deck(xi) + c * (1 - f * f);
  }

  /** Point + outward normal on the starboard hull surface at (x, y). */
  surface(x: number, y: number, out: { p: number[]; n: number[] } = { p: [0, 0, 0], n: [0, 0, 1] }): { p: number[]; n: number[] } {
    const e = Math.max(1e-3, this.s.L * 2e-4);
    const z = this.halfBreadth(x, y);
    const dzdx = (this.halfBreadth(x + e, y) - this.halfBreadth(x - e, y)) / (2 * e);
    const dzdy = (this.halfBreadth(x, y + e) - this.halfBreadth(x, y - e)) / (2 * e);
    // surface z = f(x,y): normal ∝ (−fx, −fy, 1)
    let nx = -dzdx;
    let ny = -dzdy;
    let nz = 1;
    const l = Math.hypot(nx, ny, nz);
    nx /= l;
    ny /= l;
    nz /= l;
    out.p[0] = x;
    out.p[1] = y;
    out.p[2] = z;
    out.n[0] = nx;
    out.n[1] = ny;
    out.n[2] = nz;
    return out;
  }

  /** Deck-edge polyline (starboard) between x0 and x1, inset inboard by `inset`, raised by `dy`. */
  deckEdge(x0: number, x1: number, n: number, inset = 0, dy = 0): number[] {
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const x = lerp(x0, x1, i / n);
      const xi = clamp(this.xi(x), 0, 1);
      const z = Math.max(0, this.hbDeck(xi) - inset);
      pts.push(x, this.deckY(x, z) + dy, z);
    }
    return pts;
  }

  /** Find ξ in [a, b] where ybot(ξ) = target (bisection; profile monotonic in the bracket). */
  private cross(a: number, b: number, target: number): number | null {
    const fa = this.ybot(a) - target;
    const fb = this.ybot(b) - target;
    if (fa === 0) return a;
    if (fb === 0) return b;
    if (fa * fb > 0) return null;
    let lo = a;
    let hi = b;
    let flo = fa;
    for (let k = 0; k < 60; k++) {
      const m = (lo + hi) / 2;
      const fm = this.ybot(m) - target;
      if (fm * flo <= 0) hi = m;
      else {
        lo = m;
        flo = fm;
      }
    }
    return (lo + hi) / 2;
  }

  /** Station ξ list: clustered toward both ends plus exact profile crossings. */
  stations(count: number): number[] {
    const A = 0.62;
    const xs: number[] = [];
    for (let i = 0; i <= count; i++) {
      const s = i / count;
      xs.push(clamp(s - (A / (2 * Math.PI)) * Math.sin(2 * Math.PI * s), 0, 1));
    }
    const special: number[] = [this.xiWS, this.xiFF, this.s.runStart, 1, 0];
    const bt = this.s.bootTop;
    for (const target of [0, bt]) {
      const c1 = this.cross(this.xiWS - 1e-9, 1, target);
      if (c1 !== null) special.push(c1);
      const c2 = this.cross(0, this.s.runStart, target);
      if (c2 !== null) special.push(c2);
    }
    const minGap = 0.35 / count;
    const out = special.slice();
    for (const x of xs) if (special.every((s) => Math.abs(s - x) > minGap)) out.push(x);
    out.sort((a, b) => a - b);
    const ded: number[] = [];
    for (const x of out) if (!ded.length || x - ded[ded.length - 1] > 1e-7) ded.push(x);
    return ded;
  }
}

export interface HullBuildOpts {
  mats?: Partial<HullMaterials>;
  /** Stations at LOD 0 (default ≈ 24 per unit length, 160…640; LOD1 × 0.55, LOD2 × 0.4). */
  stations?: number;
  /** Skip the deck surface (e.g. carriers that cover it with a flight deck). */
  noDeck?: boolean;
  /** Deck only between these x (e.g. leave a gap for a well deck); default whole length. */
  deckRange?: [number, number];
}

/**
 * Emit the hull (both sides, transom, deck) into node ctx N. Returns triangle count emitted.
 * Rows are exact at y = 0 and y = bootTop so the four materials split cleanly.
 */
export function buildHull(N: NodeCtx, hull: Hull, D: Detail, o: HullBuildOpts = {}): void {
  const mats = { ...HULL_MATS, ...o.mats };
  const s = hull.s;
  const base = o.stations ?? clamp(Math.round(s.L * 24), 160, 640);
  const xis = hull.stations(D.pick(base, Math.round(base * 0.55), Math.round(base * 0.4)));
  const NS = xis.length;
  const Ju = D.pick(34, 18, 12);
  const Jb = D.pick(3, 2, 1);
  const Jt = D.pick(26, 13, 9);
  const R = Ju + Jb + Jt + 1;
  const bt = s.bootTop;
  const P = new Float64Array(NS * R * 3);
  const V = new Float64Array(NS * R); // uv v (arc from deck edge, ≤ 0)
  for (let i = 0; i < NS; i++) {
    const xi = xis[i];
    const x = hull.x(xi);
    const yb = hull.ybot(xi);
    const dk = hull.deck(xi);
    const hbw = hull.hbWL(xi);
    // underwater rows
    const n = hull.nSec(xi);
    for (let j = 0; j <= Ju; j++) {
      const k = (i * R + j) * 3;
      if (yb < 0) {
        const th = (Math.PI / 2) * (1 - j / Ju);
        const c = Math.cos(th);
        const sn = Math.sin(th);
        P[k] = x;
        P[k + 1] = j === Ju ? 0 : yb * Math.pow(sn, 2 / n);
        P[k + 2] = hbw * Math.pow(c, 2 / n);
      } else {
        P[k] = x;
        P[k + 1] = yb;
        P[k + 2] = 0;
      }
    }
    // boot-top rows
    for (let j = 1; j <= Jb; j++) {
      const k = (i * R + Ju + j) * 3;
      P[k] = x;
      if (yb < bt) {
        const lo = Math.max(0, yb);
        const y = j === Jb ? bt : lerp(lo, bt, j / Jb);
        P[k + 1] = y;
        P[k + 2] = hull.topZ(xi, y);
      } else {
        P[k + 1] = yb;
        P[k + 2] = 0;
      }
    }
    // topside rows
    for (let j = 1; j <= Jt; j++) {
      const k = (i * R + Ju + Jb + j) * 3;
      P[k] = x;
      const lo = Math.max(bt, yb);
      // cluster rows a little toward the deck edge (flare curvature)
      const t = j / Jt;
      const tt = 1 - (1 - t) * (1 - t) * 0.35 - (1 - t) * 0.65;
      const y = j === Jt ? dk : lerp(lo, dk, tt);
      P[k + 1] = y;
      P[k + 2] = hull.topZ(xi, y);
    }
    // the boot-top row Ju+Jb must be exactly bt (or collapsed)
    // uv v: arc length from the deck edge downward
    let acc = 0;
    V[i * R + R - 1] = 0;
    for (let j = R - 2; j >= 0; j--) {
      const a = (i * R + j) * 3;
      const b = (i * R + j + 1) * 3;
      acc += Math.hypot(P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
      V[i * R + j] = -acc;
    }
  }
  const Nrm = gridNormals(P, NS, R);
  // fallback normals for collapsed points
  for (let k = 0; k < Nrm.length; k += 3) if (Nrm[k] === 0 && Nrm[k + 1] === 0 && Nrm[k + 2] === 0) Nrm[k + 2] = 1;

  const bands: [string, number, number][] = [
    [mats.bottom, 0, Ju],
    [mats.boot, Ju, Ju + Jb],
    [mats.top, Ju + Jb, R - 1],
  ];
  for (const [mat, r0, r1] of bands) {
    const b = N.m(mat);
    const rows = r1 - r0 + 1;
    for (const side of [1, -1]) {
      const start = b.vc;
      for (let i = 0; i < NS; i++) {
        for (let j = r0; j <= r1; j++) {
          const k = (i * R + j) * 3;
          b.v(P[k], P[k + 1], P[k + 2] * side, Nrm[k], Nrm[k + 1], Nrm[k + 2] * side, P[k], V[i * R + j]);
        }
      }
      for (let i = 0; i < NS - 1; i++) {
        for (let j = 0; j < rows - 1; j++) {
          const a = start + i * rows + j;
          const c = a + rows;
          if (side > 0) {
            b.triChecked(a, c, c + 1);
            b.triChecked(a, c + 1, a + 1);
          } else {
            b.triChecked(a, c + 1, c);
            b.triChecked(a, a + 1, c + 1);
          }
        }
      }
    }
    // transom (station 0) — strip from port to starboard through the centreline
    const tb = b.vc;
    let any = false;
    for (let j = r0; j <= r1; j++) {
      const k = j * 3;
      const z = P[k + 2];
      if (z > 1e-6) any = true;
      const y = P[k + 1];
      const vv = y - hull.deck(0);
      b.v(P[k], y, -z, -1, 0, 0, -z, vv);
      b.v(P[k], y, 0, -1, 0, 0, 0, vv);
      b.v(P[k], y, z, -1, 0, 0, z, vv);
    }
    if (any) {
      for (let j = 0; j < rows - 1; j++) {
        const a = tb + j * 3;
        const c = a + 3;
        // viewed from aft (−X): +Z is to the right
        b.triChecked(a, a + 1, c + 1);
        b.triChecked(a, c + 1, c);
        b.triChecked(a + 1, a + 2, c + 2);
        b.triChecked(a + 1, c + 2, c + 1);
      }
    }
  }

  // deck
  if (!o.noDeck) {
    const b = N.m(mats.deck);
    const K = D.pick(8, 3, 2);
    const [dx0, dx1] = o.deckRange ?? [hull.xAft, hull.xFwd];
    const dxi: number[] = xis.filter((xi) => {
      const x = hull.x(xi);
      return x >= dx0 - 1e-9 && x <= dx1 + 1e-9;
    });
    const ND = dxi.length;
    if (ND >= 2) {
      const DP = new Float64Array(ND * (K + 1) * 3);
      for (let i = 0; i < ND; i++) {
        const xi = dxi[i];
        const x = hull.x(xi);
        const hb = hull.hbDeck(xi);
        // match the hull's top row exactly at the edge
        for (let k = 0; k <= K; k++) {
          const z = hb * (k / K);
          const q = (i * (K + 1) + k) * 3;
          DP[q] = x;
          DP[q + 1] = k === K ? hull.deck(xi) : hull.deckY(x, z);
          DP[q + 2] = z;
        }
      }
      const DN = gridNormals(DP, ND, K + 1);
      for (let k = 0; k < DN.length; k++) DN[k] = -DN[k];
      for (let k = 1; k < DN.length; k += 3) if (DN[k] <= 0.2) DN[k] = 1; // fallback (collapsed tip)
      for (const side of [1, -1]) {
        const start = b.vc;
        for (let i = 0; i < ND; i++) {
          for (let k = 0; k <= K; k++) {
            const q = (i * (K + 1) + k) * 3;
            b.v(DP[q], DP[q + 1], DP[q + 2] * side, DN[q], DN[q + 1], DN[q + 2] * side, DP[q], DP[q + 2] * side);
          }
        }
        for (let i = 0; i < ND - 1; i++) {
          for (let k = 0; k < K; k++) {
            const a = start + i * (K + 1) + k;
            const c = a + K + 1;
            if (side > 0) {
              b.triChecked(a, a + 1, c + 1);
              b.triChecked(a, c + 1, c);
            } else {
              b.triChecked(a, c + 1, a + 1);
              b.triChecked(a, c, c + 1);
            }
          }
        }
      }
    }
  }
}
