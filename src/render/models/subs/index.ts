/**
 * PLACEHOLDER submarine models (attackSub, missileSub) so the library is complete before the dedicated
 * submarine module lands. Contract-complete (mounts per src/game/mounts.ts, propeller spin node, wake,
 * exhaust at the propulsor, fires) with a clean teardrop hull, sail, planes and X-rudders.
 * Rest pose: bow toward +X, origin at the centre of buoyancy (hull axis).
 */
import type { ModelDesc } from '../../contracts';
import type { UnitTypeId } from '../../../game/ids';
import { ModelAssembler } from '../geom/model';
import type { Lod } from '../geom/lod';
import { extrudeZ, lathe, prism, rbox } from '../geom/prims';
import { registerModel } from '../registry';

function buildSub(id: UnitTypeId, lod: Lod, len: number, r: number, vlsCells: number): ModelDesc {
  const A = new ModelAssembler(id, lod);
  const D = A.D;
  const N = A.node('hull', -1, 'static', [0, 0, 0]);
  const segs = D.pick(48, 24, 12);
  const K = D.pick(40, 20, 10);
  const prof: number[] = [];
  for (let k = 0; k <= K; k++) {
    const t = k / K; // stern → bow
    let rr: number;
    if (t < 0.3) rr = Math.pow(Math.sin((t / 0.3) * (Math.PI / 2)), 1.3) * 0.96 + 0.04;
    else if (t > 0.88) rr = Math.pow(Math.max(0, 1 - Math.pow((t - 0.88) / 0.12, 2)), 0.5);
    else rr = 1;
    prof.push(k === K ? 0 : rr * r, (t - 0.5) * len);
  }
  N.push();
  N.rotZ(-Math.PI / 2);
  lathe(N.m('hull'), prof, segs, { crease: 60 });
  N.pop();
  // sail
  const sx = len * 0.22;
  prism(N.m('hull'), [sx - 0.7, -0.14, sx + 0.55, -0.14, sx + 0.75, 0, sx + 0.55, 0.14, sx - 0.7, 0.14], r * 0.9, r + 0.75, { r: 0.12, rs: D.bev(3), bevel: 0.05, bs: D.bev(2), taper: 0.04 });
  extrudeZ(N.m('hull'), [sx - 0.1, r + 0.4, sx + 0.35, r + 0.4, sx + 0.3, r + 0.45, sx - 0.12, r + 0.45], -0.55, 0.55, { bevel: 0.01, bs: 1 });
  if (D.mid) for (const dz of [-0.04, 0.04]) rbox(N.m('darkSteel'), sx - 0.2 + dz * 3, r + 0.85, dz, 0.03, 0.2, 0.03, 0.01, 1);
  // stern X-planes
  const tx = -len * 0.44;
  for (let k = 0; k < 4; k++) {
    N.push();
    N.translate(tx, 0, 0);
    N.rotX(Math.PI / 4 + (k * Math.PI) / 2);
    extrudeZ(N.m('hull'), [-0.35, 0, 0.35, 0, 0.1, r * 1.1, -0.3, r * 1.1], -0.025, 0.025, { bevel: 0.01, bs: 1 });
    N.pop();
  }
  // missile hatches
  if (vlsCells > 0) {
    for (let i = 0; i < vlsCells; i++) {
      const cx = sx - 1.2 - Math.floor(i / 2) * 0.45;
      const cz = (i % 2 ? 1 : -1) * 0.2;
      rbox(N.m('darkSteel'), cx, r * 0.97, cz, 0.3, 0.02, 0.3, 0.01, D.bev(1));
      A.muzzle(0, N, [cx, r, cz], [0, 1, 0]);
    }
  }
  const tubeMount = vlsCells > 0 ? 1 : 0;
  for (let i = 0; i < 4; i++) A.muzzle(tubeMount, N, [len * 0.48, (i < 2 ? 1 : -1) * r * 0.25, (i % 2 ? 1 : -1) * r * 0.3], [1, 0, 0]);
  // propulsor
  const P = A.node('propulsor', N.index, 'spin', [-len * 0.5 - 0.05, 0, 0], { axis: [1, 0, 0], spinSpeed: 6 });
  P.push();
  P.rotZ(-Math.PI / 2);
  lathe(P.m('bronze'), [0, -0.25, 0.22, -0.2, 0.28, 0.05, 0, 0.12], D.pick(20, 12, 6), { crease: 40 });
  P.pop();
  for (let k = 0; k < 7; k++) {
    P.push();
    P.rotX((k / 7) * Math.PI * 2);
    rbox(P.m('bronze'), 0, 0.35, 0, 0.12, 0.42, 0.015, 0.005, 0);
    P.pop();
  }
  A.exhaust(N, [-len * 0.5 - 0.2, 0, 0], [-1, 0, 0]);
  A.setWake(N, [-len * 0.5, 0, 0], [-1, 0, 0]);
  A.fire(N, [sx, r + 0.5, 0]);
  A.fire(N, [len * 0.3, r * 0.8, 0]);
  A.fire(N, [-len * 0.25, r * 0.8, 0]);
  return A.build();
}

registerModel('attackSub', (_l, lod) => buildSub('attackSub', lod, 11, 0.55, 0));
registerModel('missileSub', (_l, lod) => buildSub('missileSub', lod, 16, 0.75, 12));
