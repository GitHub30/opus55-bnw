/**
 * PLACEHOLDER aircraft models (helicopter, fighter, patrolPlane, bomber, drone) so the library is complete
 * before the dedicated aircraft module lands. They satisfy the contract (nodes, mounts per
 * src/game/mounts.ts, exhausts, rotors, fires) with simple but clean shapes; the aircraft module replaces
 * this file (same registerModel ids).
 *
 * Rest pose: nose toward +X, origin at the centre of mass, materials 'super' (team paint), 'panel',
 * 'glass', 'darkSteel', 'gunmetal'.
 */
import type { ModelDesc } from '../../contracts';
import type { UnitTypeId } from '../../../game/ids';
import { ModelAssembler, type NodeCtx } from '../geom/model';
import type { Lod } from '../geom/lod';
import { cylY, ellipsoid, extrudeZ, lathe, prism, rbox } from '../geom/prims';
import { registerModel } from '../registry';

interface PlaneSpec {
  len: number;
  r: number;
  span: number;
  chord: number;
  sweep: number;
  wingX: number;
  wingY: number;
  engines: { x: number; y: number; z: number; r: number; len: number }[];
  tail: 'single' | 'twin' | 'none';
  canopyX: number;
}

/** Fuselage of revolution along +X (radius profile in fractions of len). */
function fuselage(N: NodeCtx, len: number, r: number, segs: number): void {
  const prof: number[] = [];
  const K = 14;
  for (let k = 0; k <= K; k++) {
    const t = k / K; // tail → nose
    let rr: number;
    if (t < 0.25) rr = 0.35 + 0.65 * Math.sin((t / 0.25) * (Math.PI / 2));
    else if (t > 0.7) rr = Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.7) / 0.3, 2)));
    else rr = 1;
    prof.push(k === K ? 0 : Math.max(k === 0 ? r * 0.3 : 1e-4, rr * r), (t - 0.5) * len);
  }
  N.push();
  N.rotZ(-Math.PI / 2);
  lathe(N.m('super'), prof, segs, { crease: 70 });
  N.pop();
}

function wing(N: NodeCtx, x: number, y: number, span: number, chord: number, sweep: number, thick: number, mat = 'super'): void {
  const tip = chord * 0.4;
  const poly = [x + chord / 2, -0.001, x + chord / 2 - sweep, span / 2, x + chord / 2 - sweep - tip, span / 2, x - chord / 2, -0.001];
  for (const s of [1, -1]) {
    N.push();
    if (s < 0) N.scale(1, 1, -1);
    prism(N.m(mat), poly, y - thick / 2, y + thick / 2, { bevel: thick * 0.4, bs: 1 });
    N.pop();
  }
}

function buildPlane(id: UnitTypeId, lod: Lod, p: PlaneSpec, mounts: (A: ModelAssembler, N: NodeCtx) => void): ModelDesc {
  const A = new ModelAssembler(id, lod);
  const D = A.D;
  const N = A.node('body', -1, 'static', [0, 0, 0]);
  const segs = D.pick(32, 16, 8);
  fuselage(N, p.len, p.r, segs);
  ellipsoid(N.m('glass'), p.canopyX, p.r * 0.72, 0, p.len * 0.09, p.r * 0.45, p.r * 0.42, D.pick(20, 12, 6), D.pick(8, 5, 3));
  wing(N, p.wingX, p.wingY, p.span, p.chord, p.sweep, p.r * 0.18);
  // tail
  const tx = -p.len * 0.42;
  wing(N, tx + p.chord * 0.1, p.r * 0.2, p.span * 0.38, p.chord * 0.42, p.chord * 0.2, p.r * 0.12);
  const fin = (z: number, lean: number) => {
    N.push();
    N.translate(0, 0, z);
    N.rotX(lean);
    extrudeZ(N.m('super'), [tx - p.chord * 0.2, p.r * 0.3, tx + p.chord * 0.35, p.r * 0.3, tx + p.chord * 0.05, p.r * 0.3 + p.span * 0.2, tx - p.chord * 0.22, p.r * 0.3 + p.span * 0.2], -p.r * 0.06, p.r * 0.06, {});
    N.pop();
  };
  if (p.tail === 'single') fin(0, 0);
  else if (p.tail === 'twin') {
    fin(p.r * 0.6, -0.35);
    fin(-p.r * 0.6, 0.35);
  }
  for (const e of p.engines) {
    N.push();
    N.translate(e.x - e.len / 2, e.y, e.z);
    N.rotZ(-Math.PI / 2);
    lathe(N.m('panel'), [e.r * 0.7, 0, e.r, e.len * 0.15, e.r, e.len * 0.85, e.r * 0.85, e.len, 0, e.len], D.pick(20, 12, 6), { crease: 40 });
    N.pop();
    A.exhaust(N, [e.x - e.len / 2, e.y, e.z], [-1, 0, 0]);
  }
  mounts(A, N);
  A.fire(N, [0, p.r, 0]);
  A.fire(N, [p.wingX, p.wingY, p.span * 0.25]);
  A.fire(N, [p.wingX, p.wingY, -p.span * 0.25]);
  return A.build();
}

function pylons(A: ModelAssembler, N: NodeCtx, mount: number, x: number, y: number, zs: number[], len: number): void {
  const D = A.D;
  for (const z of zs) {
    rbox(N.m('darkSteel'), x, y - 0.03, z, len * 0.4, 0.04, 0.02, 0.006, D.bev(1));
    N.push();
    N.translate(x - len / 2, y - 0.08, z);
    N.rotZ(-Math.PI / 2);
    lathe(N.m('white'), [0.025, 0, 0.025, len * 0.8, 0, len], D.pick(10, 6, 4), { crease: 40 });
    N.pop();
    A.muzzle(mount, N, [x + len / 2, y - 0.08, z], [1, 0, 0]);
  }
}

function bay(A: ModelAssembler, N: NodeCtx, mount: number, x: number, y: number, n: number, dx: number): void {
  rbox(N.m('darkSteel'), x, y, 0, Math.max(0.2, n * dx), 0.01, 0.16, 0.004, 0);
  for (let i = 0; i < n; i++) A.muzzle(mount, N, [x + (i - (n - 1) / 2) * dx, y - 0.02, 0], [0, -1, 0]);
}

registerModel('fighter', (_l, lod) =>
  buildPlane('fighter', lod, { len: 3.6, r: 0.2, span: 2.3, chord: 1.2, sweep: 0.75, wingX: -0.35, wingY: 0, engines: [{ x: -1.55, y: 0, z: 0, r: 0.15, len: 0.5 }], tail: 'twin', canopyX: 0.85 }, (A, N) => {
    pylons(A, N, 0, -0.3, -0.02, [-0.75, -0.45, 0.45, 0.75], 0.5);
    A.muzzle(1, N, [1.2, 0.05, 0.15], [1, 0, 0]);
  }),
);
registerModel('drone', (_l, lod) =>
  buildPlane('drone', lod, { len: 2.4, r: 0.16, span: 2.6, chord: 0.9, sweep: 0.55, wingX: -0.1, wingY: 0, engines: [{ x: -1.0, y: 0.08, z: 0, r: 0.1, len: 0.35 }], tail: 'none', canopyX: 0.7 }, (A, N) => {
    pylons(A, N, 0, -0.15, -0.02, [-0.55, 0.55], 0.4);
  }),
);
registerModel('patrolPlane', (_l, lod) =>
  buildPlane('patrolPlane', lod, { len: 5.5, r: 0.3, span: 5.2, chord: 0.75, sweep: 0.12, wingX: 0.3, wingY: 0.12, engines: [-1.1, -0.55, 0.55, 1.1].map((z) => ({ x: 0.55, y: 0.05, z, r: 0.09, len: 0.55 })), tail: 'single', canopyX: 2.2 }, (A, N) => {
    bay(A, N, 0, 0.6, -0.29, 2, 0.4);
    pylons(A, N, 1, 0.3, 0.06, [-1.7, 1.7], 0.5);
  }),
);
registerModel('bomber', (_l, lod) =>
  buildPlane('bomber', lod, { len: 7, r: 0.4, span: 7.4, chord: 1.6, sweep: 1.4, wingX: -0.4, wingY: 0, engines: [-1.6, -0.9, 0.9, 1.6].map((z) => ({ x: -0.8, y: -0.18, z, r: 0.14, len: 0.9 })), tail: 'single', canopyX: 2.8 }, (A, N) => {
    bay(A, N, 0, 0.2, -0.39, 4, 0.35);
  }),
);
registerModel('helicopter', (_l, lod) => {
  const A = new ModelAssembler('helicopter', lod);
  const D = A.D;
  const N = A.node('body', -1, 'static', [0, 0, 0]);
  const segs = D.pick(28, 14, 8);
  N.push();
  N.translate(0.3, 0, 0);
  N.scale(1, 1, 0.8);
  fuselage(N, 2.2, 0.38, segs);
  N.pop();
  ellipsoid(N.m('glass'), 1.05, 0.12, 0, 0.32, 0.24, 0.28, D.pick(20, 12, 6), D.pick(8, 5, 3));
  // tail boom
  N.push();
  N.translate(-0.7, 0.1, 0);
  N.rotZ(Math.PI / 2);
  cylY(N.m('super'), 0.12, 0.05, 1.6, D.pick(16, 10, 6), 2);
  N.pop();
  extrudeZ(N.m('super'), [-2.35, 0.1, -2.1, 0.1, -2.2, 0.6, -2.4, 0.6], -0.03, 0.03, {});
  // stub wings with pylons
  wing(N, 0.1, -0.1, 1.3, 0.3, 0.05, 0.05);
  pylons(A, N, 0, 0.1, -0.12, [-0.55, 0.55], 0.4);
  bay(A, N, 1, 0.3, -0.37, 1, 0.2);
  rbox(N.m('panel'), 0.2, 0.42, 0, 0.6, 0.18, 0.35, 0.05, D.bev(2));
  A.exhaust(N, [-0.15, 0.45, 0.18], [-1, 0.2, 0.5]);
  A.exhaust(N, [-0.15, 0.45, -0.18], [-1, 0.2, -0.5]);
  // main rotor (spin about +Y) and tail rotor (spin about +Z)
  const R = A.node('rotor', N.index, 'spin', [0.2, 0.62, 0], { axis: [0, 1, 0], spinSpeed: 28 });
  cylY(R.m('darkSteel'), 0.07, 0.05, 0.1, 12, 3);
  for (let k = 0; k < 4; k++) {
    R.push();
    R.rotY((k / 4) * Math.PI * 2);
    rbox(R.m('darkSteel'), 0.95, 0.06, 0, 1.8, 0.015, 0.11, 0.006, D.bev(1));
    R.pop();
  }
  A.rotor(R, 1.85);
  const T = A.node('tailRotor', N.index, 'spin', [-2.28, 0.45, 0.08], { axis: [0, 0, 1], spinSpeed: 40 });
  for (let k = 0; k < 2; k++) {
    T.push();
    T.rotZ((k / 2) * Math.PI);
    rbox(T.m('darkSteel'), 0, 0, 0, 0.5, 0.05, 0.01, 0.003, 0);
    T.pop();
  }
  A.rotor(T, 0.26);
  A.fire(N, [0, 0.3, 0]);
  A.fire(N, [-1.2, 0.15, 0]);
  A.fire(N, [0.6, 0.0, 0.25]);
  return A.build();
});
