/**
 * Carrier-launched UCAV (original design): tailless cranked-kite flying wing, ~2.4 units long.
 * Blended dorsal spine with a top-mounted intake (lip, liner, fan face), cranked trailing edge, buried
 * beavertail slot exhaust with shielding tabs, weapons-bay door outlines, two light missiles on wing pylons,
 * nav lights and roundels. Mounts: [pylon×2]. Exhausts: 1.
 */
import type { ModelDesc } from '../../contracts';
import { ModelAssembler } from '../geom/model';
import type { Lod } from '../geom/lod';
import { rbox } from '../geom/prims';
import { bladeAntenna, body, curve, nacaT, store, wing, type BodySpec, type WingSt } from './kit';
import { bodyCap, decal, navLight, pylon } from './parts';

export function buildDrone(lod: Lod): ModelDesc {
  const A = new ModelAssembler('drone', lod);
  const D = A.D;
  const N = A.node('airframe', -1, 'static', [0, 0, 0]);

  const ws: WingSt[] = [
    { x: 1.2, y: 0.0, z: 0.0, c: 2.32, tc: 0.1 },
    { x: 0.62, y: 0.0, z: 0.32, c: 1.6, tc: 0.085 },
    { x: 0.12, y: -0.006, z: 0.72, c: 0.78, tc: 0.065, tw: -0.01 },
    { x: -0.42, y: -0.012, z: 1.3, c: 0.36, tc: 0.055, tw: -0.03 },
  ];
  const wingAt = (z: number) => {
    let i = 0;
    while (i < ws.length - 2 && z > ws[i + 1].z) i++;
    const a = ws[i];
    const b = ws[i + 1];
    const t = Math.min(1, Math.max(0, (z - a.z) / (b.z - a.z)));
    return { le: a.x + (b.x - a.x) * t, c: a.c + (b.c - a.c) * t, y: a.y + (b.y - a.y) * t, tc: a.tc + (b.tc - a.tc) * t };
  };
  N.mirrorZ(() => {
    wing(N.m('airSkin'), ws, { nc: D.pick(48, 20, 8), ns: D.pick(14, 6, 3), tipSteps: D.pick(5, 3, 1), camber: 0.012, camberPos: 0.3 });
  });

  // dorsal spine
  const sp: BodySpec = {
    x0: -0.98,
    x1: 1.02,
    yc: () => 0.0,
    hw: curve([[-0.98, 0.0], [-0.8, 0.14], [-0.3, 0.24], [0.3, 0.25], [0.75, 0.17], [1.02, 0.0]]),
    ht: curve([[-0.98, 0.03], [-0.8, 0.075], [-0.2, 0.15], [0.3, 0.175], [0.7, 0.12], [1.02, 0.0]]),
    hb: () => 0.02,
    n: curve([[-0.98, 2.2], [0.0, 2.6], [1.02, 2.2]]),
    nu: D.pick(110, 56, 24),
    nv: D.pick(64, 32, 14),
    cluster: 0.4,
  };
  body(N.m('airSkin'), sp);
  // ventral blister (bay)
  body(N.m('airSkin'), { ...sp, x0: -0.6, x1: 0.7, ht: () => 0.02, hb: curve([[-0.6, 0.0], [-0.3, 0.05], [0.3, 0.055], [0.7, 0.0]]), hw: curve([[-0.6, 0.0], [-0.3, 0.17], [0.3, 0.18], [0.7, 0.0]]), nu: D.pick(48, 24, 10) });

  // top intake: duct rolling into a lip, liner, fan face
  const iy = (x: number) => sp.yc(x) + sp.ht(x) - 0.035;
  const intake: BodySpec = {
    x0: 0.05,
    x1: 0.56,
    yc: (x) => iy(Math.min(x, 0.5)) + 0.008,
    hw: curve([[0.05, 0.08], [0.45, 0.11], [0.53, 0.105], [0.56, 0.095]]),
    ht: curve([[0.05, 0.03], [0.45, 0.055], [0.53, 0.052], [0.56, 0.045]]),
    hb: () => 0.03,
    n: 3,
    nu: D.pick(32, 16, 8),
    nv: D.pick(40, 20, 10),
    cluster: 0.5,
  };
  body(N.m('airSkin'), intake);
  const liner: BodySpec = { ...intake, x0: 0.34, x1: 0.56, hw: () => 0.095, ht: () => 0.045, hb: () => 0.028, nu: 4, cluster: 0, inside: true };
  body(N.m('soot'), liner);
  bodyCap(N.m('gunmetal'), liner, 0.345, 1, D.pick(40, 20, 10));

  // buried slot exhaust: flattened beavertail fairing ending in a dark slot
  const ex: BodySpec = {
    x0: -1.05,
    x1: -0.62,
    yc: () => 0.012,
    hw: curve([[-1.05, 0.15], [-0.88, 0.155], [-0.62, 0.0]]),
    ht: curve([[-1.05, 0.022], [-0.85, 0.04], [-0.62, 0.0]]),
    hb: () => 0.02,
    n: 4,
    nu: D.pick(28, 14, 6),
    nv: D.pick(40, 20, 10),
    cluster: 0.4,
  };
  body(N.m('airSkin'), ex);
  bodyCap(N.m('soot'), ex, -1.05, -1, D.pick(40, 20, 10));
  if (D.mid) for (const z of [-0.155, 0.155]) rbox(N.m('nozzle'), -1.0, 0.012, z, 0.12, 0.03, 0.012, 0.004, D.bev(1));
  A.exhaust(N, [-1.06, 0.012, 0], [-1, 0, 0]);

  // weapons-bay door outlines (belly)
  for (const z of [-0.08, 0.08]) rbox(N.m('airSkin'), 0.05, -0.072, z, 0.7, 0.006, 0.14, 0.006, D.bev(1));

  // pylons + light missiles (mount 0)
  for (const z of [-0.62, 0.62]) {
    const w = wingAt(Math.abs(z));
    const xc = w.le - w.c * 0.45;
    const yb = w.y - nacaT(0.45, w.tc) * w.c;
    const ym = yb - 0.07;
    const len = 0.44;
    pylon(N, D, xc, yb + 0.008, ym + 0.025, z, 0.22);
    store(N, 'aam', xc + 0.03, ym, z, len, 0.026, { segs: D.pick(18, 10, 6), fins: D.mid });
    A.muzzle(0, N, [xc + 0.03 + len / 2, ym, z], [1, 0, 0]);
  }

  // antennas, lights, decals
  if (D.mid) {
    bladeAntenna(N.m('airDark'), -0.45, sp.ht(-0.45) - 0.005, 0, 0.05, 0.06);
    bladeAntenna(N.m('airDark'), 0.6, -0.065, 0, -0.04, 0.05);
  }
  const tip = wingAt(1.3);
  navLight(N, 'navGreen', [tip.le - tip.c * 0.3, tip.y, 1.31], 0.01, D);
  navLight(N, 'navRed', [tip.le - tip.c * 0.3, tip.y, -1.31], 0.01, D);
  for (const z of [-0.9, 0.9]) {
    const w = wingAt(Math.abs(z));
    decal(N, [w.le - w.c * 0.5, w.y + nacaT(0.5, w.tc) * w.c + 0.003, z], [0, 1, 0], 0.16);
  }

  A.fire(N, [0.2, 0.16, 0]);
  A.fire(N, [-0.4, 0.05, 0.6]);
  A.fire(N, [-0.4, 0.05, -0.6]);
  return A.build();
}
