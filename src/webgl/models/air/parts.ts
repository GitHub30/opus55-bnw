/**
 * Shared aircraft parts built on kit.ts: section end caps, jet nozzles, navigation lights, decals,
 * canopy frames, pylons and blade sets (rotors / propellers).
 */
import type { MeshBuilder } from '../geom/builder';
import type { Detail } from '../geom/lod';
import type { NodeCtx } from '../geom/model';
import { ellipsoid, quad, tube } from '../geom/prims';
import { atlasUV } from '../textures';
import { bodyPoint, foil, onSurface, ring, type BodySpec, type FoilStation, type V3 } from './kit';

/** Flat fan closing a body section at x, facing +X (dir 1) or −X (dir −1). */
export function bodyCap(b: MeshBuilder, s: BodySpec, x: number, dir: 1 | -1, nv: number): void {
  const zc = s.zc ? s.zc(x) : 0;
  const c = b.v(x, s.yc(x), zc, dir, 0, 0, s.yc(x), zc);
  const first = b.vc;
  for (let k = 0; k <= nv; k++) {
    const p = bodyPoint(s, x, k / nv);
    b.v(p[0], p[1], p[2], dir, 0, 0, p[1], p[2]);
  }
  for (let k = 0; k < nv; k++) {
    if (dir === 1) b.tri(c, first + k + 1, first + k);
    else b.tri(c, first + k, first + k + 1);
  }
}

/** Jet nozzle with its exit at xExit (pointing −X): outer petals, sooty liner, turbine cone. */
export function jetNozzle(N: NodeCtx, D: Detail, xExit: number, y: number, z: number, r: number, len: number): void {
  const s = D.pick(48, 24, 12);
  N.push();
  N.translate(0, y, z);
  ring(N.m('nozzle'), [r * 0.86, xExit, r * 0.9, xExit + len * 0.12, r * 0.965, xExit + len * 0.5, r, xExit + len], s, 35);
  ring(N.m('soot'), [r * 0.74, xExit + len * 0.75, r * 0.8, xExit + 0.008, r * 0.86, xExit], s, 60);
  ring(N.m('gunmetal'), [0, xExit + len * 0.42, r * 0.26, xExit + len * 0.5, r * 0.5, xExit + len * 0.62, r * 0.76, xExit + len * 0.74], s, 40);
  if (D.hi) {
    // flame-holder ring
    ring(N.m('darkSteel'), [r * 0.62, xExit + len * 0.55, r * 0.6, xExit + len * 0.6, r * 0.58, xExit + len * 0.55], s, 60);
  }
  N.pop();
}

/** Emissive navigation light (small ellipsoid). */
export function navLight(N: NodeCtx, mat: 'navRed' | 'navGreen' | 'navWhite', p: V3, r: number, D: Detail): void {
  ellipsoid(N.m(mat), p[0], p[1], p[2], r * 1.4, r, r, D.pick(12, 8, 6), D.pick(6, 4, 3));
}

/** Atlas decal quad lying on a surface (point p, normal n), size s, rotated about the normal. */
export function decal(N: NodeCtx, p: V3, n: V3, s: number, cell = 'roundel', rot = 0): void {
  const [u0, v0, u1, v1] = atlasUV(cell);
  onSurface(N, p, n);
  if (rot) N.rotY(rot);
  const a = s / 2;
  quad(N.m('markings'), [-a, 0.0015, a], [a, 0.0015, a], [a, 0.0015, -a], [-a, 0.0015, -a], [u0, v0, u1, v0, u1, v1, u0, v1]);
  N.pop();
}

/** Canopy frame arch: tube along the section of a canopy body at x over θ ∈ [t0, t1] turns. */
export function canopyArch(N: NodeCtx, s: BodySpec, x: number, t0: number, t1: number, r: number, D: Detail, mat = 'airDark'): void {
  const pts: number[] = [];
  const n = D.pick(18, 10, 6);
  for (let k = 0; k <= n; k++) {
    const p = bodyPoint(s, x, t0 + ((t1 - t0) * k) / n);
    // push slightly outward from the section centre
    const dy = p[1] - s.yc(x);
    const dz = p[2] - (s.zc ? s.zc(x) : 0);
    const l = Math.hypot(dy, dz) || 1;
    pts.push(p[0], p[1] + (dy / l) * r * 0.15, p[2] + (dz / l) * r * 0.15);
  }
  tube(N.m(mat), pts, r, D.pick(8, 6, 4), { caps: true });
}

/** Streamlined vertical pylon between a wing underside (y0) and a store top (y1). */
export function pylon(N: NodeCtx, D: Detail, x: number, y0: number, y1: number, z: number, chord: number): void {
  N.push();
  N.translate(0, 0, z);
  foil(
    N.m('airSkin'),
    [
      { le: [x + chord / 2, y1, 0], te: [x - chord / 2, y1, 0], tc: 0.12 },
      { le: [x + chord / 2, y0, 0], te: [x - chord / 2, y0, 0], tc: 0.12 },
    ],
    { nc: D.pick(10, 5, 3), tip: false, thick: [0, 0, 1] },
  );
  N.pop();
}

/**
 * Blade set in the frame of a spin node whose axis is +X (propellers) — blades radiate in the YZ plane.
 * `shape(t)` gives chord / pitch-angle / sweep at span fraction t. Tips get an optional painted band.
 */
export function bladeSet(
  N: NodeCtx,
  D: Detail,
  o: { blades: number; r0: number; r1: number; chord: (t: number) => number; beta: (t: number) => number; sweep: (t: number) => number; tc: (t: number) => number; mat: string; tipMat?: string; tipFrac?: number; phase?: number; ns?: number; nc?: number },
): void {
  const ns = D.pick(o.ns ?? 14, Math.ceil((o.ns ?? 14) / 2), Math.ceil((o.ns ?? 14) / 4));
  const nc = D.pick(o.nc ?? 12, Math.ceil((o.nc ?? 12) / 2), 3);
  const tipFrac = o.tipFrac ?? 0.9;
  const st = (t: number): FoilStation => {
    const rr = o.r0 + (o.r1 - o.r0) * t;
    const c = o.chord(t);
    const b = o.beta(t);
    const sw = o.sweep(t);
    // chord lies in the plane spanned by the rotation direction (+Z at blade azimuth 0) and the axis (+X)
    const half = c / 2;
    return {
      le: [half * Math.sin(b), rr, half * Math.cos(b) - sw],
      te: [-half * Math.sin(b), rr, -half * Math.cos(b) - sw],
      tc: o.tc(t),
    };
  };
  for (let k = 0; k < o.blades; k++) {
    N.push();
    N.rotX((o.phase ?? 0) + (k / o.blades) * Math.PI * 2);
    const main: FoilStation[] = [];
    const tipS: FoilStation[] = [];
    const nMain = Math.max(2, Math.round(ns * tipFrac));
    for (let i = 0; i <= nMain; i++) main.push(st((i / nMain) * tipFrac));
    if (o.tipMat) {
      const nt = Math.max(1, ns - nMain);
      for (let i = 0; i <= nt; i++) tipS.push(st(tipFrac + ((1 - tipFrac) * i) / nt));
      foil(N.m(o.mat), main, { nc, tip: false, root: true, tipSteps: 2 });
      foil(N.m(o.tipMat), tipS, { nc, tipSteps: D.pick(3, 2, 1), tipR: 1.5 });
    } else {
      for (let i = nMain + 1; i <= ns; i++) main.push(st(tipFrac + ((1 - tipFrac) * (i - nMain)) / Math.max(1, ns - nMain)));
      foil(N.m(o.mat), main, { nc, root: true, tipSteps: D.pick(3, 2, 1), tipR: 1.5 });
    }
    N.pop();
  }
}
