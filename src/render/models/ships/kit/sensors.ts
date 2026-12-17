/**
 * Masts and sensors: lattice / enclosed / pole masts with platforms and yardarms, rotating radars
 * (kind 'spin' nodes about +Y), fixed phased-array faces, radomes, EO directors, whip antennas.
 */
import type { NodeCtx } from '../../geom/model';
import { box, cylinder, cylY, extrudeZ, lathe, prism, rbox, sphere } from '../../geom/prims';
import { railing } from '../../geom/arrays';
import { navLight } from './fittings';
import { onFace, type Face, type Ship } from './ship';

/** Thin whip antenna (tapered) from (x, y, z) upward, with a base insulator. */
export function whip(N: NodeCtx, x: number, y: number, z: number, h: number, tilt = 0): void {
  const D = N.asm.D;
  if (D.lod === 2 && h < 0.3) return;
  const s = D.pick(6, 4, 3);
  cylinder(N.m('darkSteel'), x, y, z, x, y + 0.03, z, 0.008, 0.006, s, 0);
  cylinder(N.m('darkSteel'), x, y + 0.03, z, x + Math.sin(tilt) * h, y + 0.03 + Math.cos(tilt) * h, z, 0.0045, 0.0015, s, 2);
}

/** Pole mast (tapered) from y0 to y0 + h. */
export function poleMast(N: NodeCtx, x: number, y0: number, z: number, h: number, r0: number, r1: number, mat = 'panel'): void {
  const D = N.asm.D;
  N.push();
  N.translate(x, y0, z);
  cylY(N.m(mat), r0, r1, h, D.pick(14, 8, 6), 2);
  N.pop();
}

/** Yardarm across Z at (x, y, z) with optional small antennas and signal lights. */
export function yardarm(N: NodeCtx, x: number, y: number, z: number, span: number): void {
  const D = N.asm.D;
  cylinder(N.m('panel'), x, y, z - span / 2, x, y, z + span / 2, 0.008, 0.008, D.pick(8, 5, 4), 3);
  if (D.mid) {
    for (const s of [-1, 1]) {
      whip(N, x, y, z + s * span * 0.42, 0.18);
      cylinder(N.m('darkSteel'), x, y - 0.003, z + s * span * 0.3, x, y - 0.1, z + s * span * 0.3, 0.003, 0.003, 4, 2);
    }
  }
}

/** Four-legged tapering lattice mast with ring frames and cross bracing. Returns top centre y. */
export function latticeMast(N: NodeCtx, x: number, y0: number, z: number, h: number, w0: number, w1: number, levels: number): number {
  const D = N.asm.D;
  const b = N.m('panel');
  const segs = D.pick(8, 5, 4);
  const legR = Math.max(0.006, w0 * 0.035);
  const brR = legR * 0.45;
  const corner = (k: number, t: number): [number, number, number] => {
    const w = w0 + (w1 - w0) * t;
    const sx = k === 0 || k === 3 ? -1 : 1;
    const sz = k < 2 ? -1 : 1;
    return [x + (sx * w) / 2, y0 + t * h, z + (sz * w) / 2];
  };
  for (let k = 0; k < 4; k++) {
    const a = corner(k, 0);
    const c = corner(k, 1);
    cylinder(b, a[0], a[1], a[2], c[0], c[1], c[2], legR, legR * 0.8, segs, 0);
  }
  if (D.lod < 2) {
    for (let l = 0; l <= levels; l++) {
      const t = l / levels;
      for (let k = 0; k < 4; k++) {
        const a = corner(k, t);
        const c = corner((k + 1) % 4, t);
        cylinder(b, a[0], a[1], a[2], c[0], c[1], c[2], brR, brR, segs, 0);
      }
    }
    for (let l = 0; l < levels; l++) {
      const t0 = l / levels;
      const t1 = (l + 1) / levels;
      for (let k = 0; k < 4; k++) {
        if (!D.hi && k % 2) continue;
        const a = corner(k, t0);
        const c = corner((k + 1) % 4, t1);
        cylinder(b, a[0], a[1], a[2], c[0], c[1], c[2], brR, brR, segs, 0);
        if (D.hi) {
          const a2 = corner((k + 1) % 4, t0);
          const c2 = corner(k, t1);
          cylinder(b, a2[0], a2[1], a2[2], c2[0], c2[1], c2[2], brR, brR, segs, 0);
        }
      }
    }
  }
  return y0 + h;
}

/** Platform plate with railing around it (square w × d) at height y. */
export function platform(N: NodeCtx, x: number, y: number, z: number, w: number, d: number, rails = true): void {
  const D = N.asm.D;
  rbox(N.m('panel'), x, y - 0.006, z, w, 0.012, d, 0.004, D.bev(1));
  if (rails && D.lod < 2) {
    railing(N, [x - w / 2, y, z - d / 2, x + w / 2, y, z - d / 2, x + w / 2, y, z + d / 2, x - w / 2, y, z + d / 2], { h: 0.07, spacing: 0.08, closed: true, rails: 2 });
  }
}

/** Enclosed pyramidal mast (stealth) from y0, base w0 × d0 tapering to the top by `taper`. */
export function enclosedMast(N: NodeCtx, x: number, y0: number, z: number, h: number, w0: number, d0: number, taper: number): void {
  const D = N.asm.D;
  const poly = [x - w0 / 2, z - d0 / 2, x + w0 / 2, z - d0 / 2, x + w0 / 2, z + d0 / 2, x - w0 / 2, z + d0 / 2];
  prism(N.m('super'), poly, y0, y0 + h, { r: 0.02, rs: D.bev(2), bevel: 0.015, bs: D.bev(2), taper });
}

export interface RadarOpts {
  /** Rotation speed rad/s (default 2.2). */
  speed?: number;
  /** Array width and height (3-D search radar face). */
  w?: number;
  h?: number;
}

/** Rotating 3-D search radar (tilted planar array on a turntable). Creates a spin node. */
export function radar3D(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, o: RadarOpts = {}): NodeCtx {
  const D = S.D;
  const w = o.w ?? 0.42;
  const h = o.h ?? 0.2;
  const segs = D.pick(16, 10, 6);
  parent.push();
  parent.translate(x, y, z);
  lathe(parent.m('panel'), [0.06, 0, 0.055, 0.04, 0.045, 0.05, 0, 0.05], segs, { crease: 40 });
  parent.pop();
  const R = S.A.node(name, parent.index, 'spin', [x, y + 0.05, z], { axis: [0, 1, 0], spinSpeed: o.speed ?? 2.2 });
  cylY(R.m('darkSteel'), 0.04, 0.04, 0.03, segs, 2);
  R.push();
  R.translate(0.02, 0.03 + h / 2 + 0.01, 0);
  R.rotZ(0.28);
  // array face (front +X) + back frame
  rbox(R.m('arrayFace'), 0, 0, 0, 0.03, h, w, 0.008, D.bev(2));
  if (D.mid) {
    rbox(R.m('darkSteel'), -0.03, 0, 0, 0.03, h * 0.7, w * 0.8, 0.006, D.bev(1));
    rbox(R.m('darkSteel'), -0.004, h / 2 + 0.012, 0, 0.012, 0.02, w * 0.9, 0.004, 1);
  }
  R.pop();
  // counterweight / electronics box behind
  rbox(R.m('panel'), -0.07, 0.06, 0, 0.07, 0.05, 0.08, 0.008, D.bev(1));
  return R;
}

/** Rotating long-range 2-D radar: curved open reflector with feed arm. Creates a spin node. */
export function radar2D(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, w = 0.7, h = 0.24, speed = 1.4): NodeCtx {
  const D = S.D;
  const segs = D.pick(14, 8, 6);
  parent.push();
  parent.translate(x, y, z);
  lathe(parent.m('panel'), [0.05, 0, 0.045, 0.04, 0, 0.04], segs, { crease: 40 });
  parent.pop();
  const R = S.A.node(name, parent.index, 'spin', [x, y + 0.04, z], { axis: [0, 1, 0], spinSpeed: speed });
  cylY(R.m('darkSteel'), 0.035, 0.035, 0.03, segs, 2);
  // curved reflector: side profile (XY) arc slab extruded across Z (width)
  const n = D.pick(10, 6, 3);
  const prof: number[] = [];
  const t = 0.014;
  for (let i = 0; i <= n; i++) {
    const v = i / n - 0.5;
    prof.push(-0.06 * (1 - 4 * v * v) - 0.02, 0.05 + h / 2 + v * h);
  }
  for (let i = n; i >= 0; i--) {
    const v = i / n - 0.5;
    prof.push(-0.06 * (1 - 4 * v * v) - 0.02 - t, 0.05 + h / 2 + v * h);
  }
  extrudeZ(R.m('darkSteel'), prof, -w / 2, w / 2, {});
  if (D.mid) {
    // feed arm + horn
    cylinder(R.m('panel'), -0.03, 0.05, 0, 0.14, 0.05 + h * 0.35, 0, 0.006, 0.006, 6, 0);
    rbox(R.m('panel'), 0.15, 0.05 + h * 0.38, 0, 0.04, 0.03, 0.05, 0.006, 1);
    // backing struts
    for (const zz of [-w * 0.3, w * 0.3]) cylinder(R.m('panel'), -0.03, 0.04, 0, -0.08, 0.05 + h * 0.4, zz, 0.005, 0.005, 5, 0);
  }
  return R;
}

/** Small rotating navigation radar (slotted bar) — spin node. */
export function navRadar(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, len = 0.24, speed = 3.5): NodeCtx {
  const D = S.D;
  const R = S.A.node(name, parent.index, 'spin', [x, y, z], { axis: [0, 1, 0], spinSpeed: speed });
  cylY(R.m('darkSteel'), 0.018, 0.018, 0.03, D.pick(10, 6, 4), 2);
  rbox(R.m('radome'), 0, 0.045, 0, 0.026, 0.026, len, 0.008, D.bev(2));
  return R;
}

/** Octagonal fixed phased-array face on a face frame, centred at (cx, cy) in face coords. */
export function arrayFace(N: NodeCtx, f: Face, cx: number, cy: number, size: number): void {
  const D = N.asm.D;
  const k = size * 0.29;
  const s = size / 2;
  const oct = [-s + k, -s, s - k, -s, s, -s + k, s, s - k, s - k, s, -s + k, s, -s, s - k, -s, -s + k];
  onFace(N, f, () => {
    N.push();
    N.translate(cx, cy, 0);
    N.rotX(Math.PI / 2); // prism (x, y, z) → face (x, −z, y): extrusion along the face normal
    prism(N.m('super'), oct.map((v) => v * 1.08), -0.002, 0.014, { r: 0.006, rs: D.bev(1), bevel: 0.006, bs: D.bev(1) });
    prism(N.m('arrayFace'), oct, 0.012, 0.022, { r: 0.004, rs: D.bev(1), bevel: 0.004, bs: D.bev(1) });
    N.pop();
  });
}

/** White radome on a cylindrical pedestal at (x, y, z). */
export function radome(N: NodeCtx, x: number, y: number, z: number, r: number, ped = r * 0.6): void {
  const D = N.asm.D;
  const segs = D.pick(24, 14, 8);
  N.push();
  N.translate(x, y, z);
  cylY(N.m('panel'), r * 0.45, r * 0.4, ped, segs, 0);
  const prof: number[] = [r * 0.4, ped];
  const n = D.pick(10, 6, 3);
  for (let i = 0; i <= n; i++) {
    const a = -0.35 + (i / n) * (Math.PI / 2 + 0.35);
    prof.push(i === n ? 0 : Math.cos(a) * r, ped + r * 0.35 + Math.sin(a) * r);
  }
  lathe(N.m('radome'), prof, segs, { crease: 50 });
  N.pop();
}

/** Electro-optical director: ball turret on a yoke at (x, y, z). */
export function eoDirector(N: NodeCtx, x: number, y: number, z: number, r = 0.045): void {
  const D = N.asm.D;
  const segs = D.pick(16, 10, 6);
  N.push();
  N.translate(x, y, z);
  cylY(N.m('panel'), r * 0.6, r * 0.6, r * 0.6, segs, 2);
  sphere(N.m('panel'), 0, r * 1.5, 0, r, segs);
  if (D.mid) rbox(N.m('glass'), r * 0.85, r * 1.55, 0, r * 0.3, r * 0.5, r * 0.9, r * 0.1, 1);
  N.pop();
}

/** Fire-control dish director on a pedestal (static) at (x, y, z) facing rotY. */
export function dishDirector(N: NodeCtx, x: number, y: number, z: number, r = 0.08, rotY = 0): void {
  const D = N.asm.D;
  const segs = D.pick(18, 10, 6);
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  cylY(N.m('panel'), 0.03, 0.03, 0.06, segs, 0);
  rbox(N.m('panel'), 0, 0.07, 0, 0.06, 0.04, 0.06, 0.008, D.bev(1));
  N.translate(0.04, 0.1, 0);
  N.rotZ(-Math.PI / 2 + 0.25);
  lathe(N.m('panel'), [0, 0, r * 0.5, 0.004, r, 0.03, r * 0.98, 0.034, r * 0.48, 0.01, 0, 0.008], segs, { crease: 50 });
  N.pop();
}

/** Mast-top cluster: masthead light, small radome / ESM ring and whips. */
export function mastTop(N: NodeCtx, x: number, y: number, z: number, scale = 1): void {
  const D = N.asm.D;
  poleMast(N, x, y, z, 0.35 * scale, 0.012 * scale, 0.006 * scale, 'panel');
  if (D.mid) {
    cylY(N.m('darkSteel'), 0.03 * scale, 0.03 * scale, 0.04 * scale, D.pick(12, 8, 6), 3);
  }
  N.push();
  N.translate(x, y + 0.1 * scale, z);
  if (D.mid) cylY(N.m('darkSteel'), 0.028 * scale, 0.028 * scale, 0.035 * scale, D.pick(12, 8, 5), 3);
  N.pop();
  navLight(N, x, y + 0.36 * scale, z, 'navWhite', 0.8 * scale);
  whip(N, x + 0.03, y + 0.15 * scale, z + 0.03, 0.35 * scale, 0.05);
}

/** Satcom dome pair, ESM blocks, misc sensor boxes on a roof (cluster helper). */
export function sensorCluster(N: NodeCtx, x: number, y: number, z: number, s = 1): void {
  const D = N.asm.D;
  if (!D.mid) return;
  radome(N, x, y, z, 0.05 * s, 0.035 * s);
  box(N.m('panel'), x + 0.1 * s, y + 0.02 * s, z, 0.06 * s, 0.04 * s, 0.05 * s);
  whip(N, x - 0.06 * s, y, z + 0.04 * s, 0.25 * s);
}
