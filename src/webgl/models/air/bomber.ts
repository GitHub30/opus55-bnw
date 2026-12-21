/**
 * Heavy bomber (original design): large swept-wing four-engine jet bomber, ~7 units long (×1.8 scale).
 * Slender area-ruled fuselage with a stepped glazed cockpit and dark nose radome, shoulder-mounted
 * cranked swept wing with anhedral and flap-track fairings, four podded turbofans on swept pylons (intake
 * lips, liners, fan faces with spinners, nozzles with core plugs), swept fin with team-accent tip,
 * swept tailplane, tail-cone sensor, long bomb-bay doors, antennas, nav lights, roundels.
 * Mounts: [bay×4]. Exhausts: 4 nozzles.
 */
import type { ModelDesc } from '../../contracts';
import { ModelAssembler, type NodeCtx } from '../geom/model';
import type { Detail, Lod } from '../geom/lod';
import { ellipsoid, rbox } from '../geom/prims';
import { bladeAntenna, body, curve, nacaT, ring, wing, type BodySpec } from './kit';
import { bodyCap, canopyArch, decal, jetNozzle, navLight, pylon } from './parts';

/** Podded turbofan: front lip at xa, nozzle exit at xb (< xa), centre (y, z), radius r. */
function turbofan(N: NodeCtx, D: Detail, xa: number, xb: number, y: number, z: number, r: number): void {
  const L = xa - xb;
  const nac: BodySpec = {
    x0: xb + 0.16,
    x1: xa,
    yc: () => y,
    zc: () => z,
    hw: curve([[xb + 0.16, r * 0.72], [xb + L * 0.45, r * 0.98], [xa - L * 0.25, r], [xa - 0.03, r * 0.97], [xa, r * 0.86]]),
    ht: curve([[xb + 0.16, r * 0.72], [xb + L * 0.45, r * 0.98], [xa - L * 0.25, r], [xa - 0.03, r * 0.97], [xa, r * 0.86]]),
    hb: curve([[xb + 0.16, r * 0.72], [xb + L * 0.45, r * 0.98], [xa - L * 0.25, r], [xa - 0.03, r * 0.97], [xa, r * 0.86]]),
    nu: D.pick(64, 32, 14),
    nv: D.pick(56, 28, 14),
    cluster: 0.5,
  };
  body(N.m('airSkin'), nac);
  // intake liner + fan face + spinner
  const liner: BodySpec = { ...nac, x0: xa - 0.16, x1: xa, hw: () => r * 0.86, ht: () => r * 0.86, hb: () => r * 0.86, nu: D.pick(6, 3, 2), cluster: 0, inside: true };
  body(N.m('soot'), liner);
  bodyCap(N.m('gunmetal'), liner, xa - 0.155, 1, D.pick(56, 28, 14));
  N.push();
  N.translate(0, y, z);
  ring(N.m('gunmetal'), [r * 0.3, xa - 0.155, r * 0.25, xa - 0.12, r * 0.12, xa - 0.08, 0, xa - 0.06], D.pick(24, 12, 8), 70);
  N.pop();
  // nozzle (exit at xb) + core plug
  jetNozzle(N, D, xb, y, z, r * 0.74, 0.2);
  N.push();
  N.translate(0, y, z);
  ring(N.m('nozzle'), [0, xb - 0.1, r * 0.18, xb - 0.06, r * 0.32, xb + 0.04], D.pick(24, 12, 8), 60);
  N.pop();
}

export function buildBomber(lod: Lod): ModelDesc {
  const A = new ModelAssembler('bomber', lod);
  const D = A.D;
  const N = A.node('airframe', -1, 'static', [0, 0, 0]);

  const x0 = -3.42;
  const xN = 3.5;
  const fus: BodySpec = {
    x0,
    x1: xN,
    yc: curve([[x0, 0.2], [-2.6, 0.1], [-1.5, 0.0], [2.4, 0.0], [3.1, -0.04], [xN, -0.1]]),
    hw: curve([[x0, 0.06], [-2.9, 0.18], [-2.0, 0.3], [-1.2, 0.34], [2.0, 0.34], [2.6, 0.3], [3.0, 0.22], [3.3, 0.125], [3.45, 0.05], [xN, 0]]),
    ht: curve([[x0, 0.07], [-2.9, 0.18], [-2.0, 0.3], [-1.2, 0.36], [2.05, 0.37], [2.45, 0.35], [2.85, 0.27], [3.2, 0.14], [3.45, 0.05], [xN, 0]]),
    hb: curve([[x0, 0.05], [-2.9, 0.12], [-2.0, 0.26], [-1.2, 0.34], [2.0, 0.34], [2.6, 0.3], [3.0, 0.22], [3.3, 0.12], [xN, 0]]),
    n: 2.3,
    nu: D.pick(260, 130, 56),
    nv: D.pick(110, 56, 24),
    cluster: 0.35,
  };
  const radX = 3.12;
  body(N.m('airSkin'), { ...fus, x1: radX, nu: Math.round(fus.nu * 0.92) });
  body(N.m('airDark'), { ...fus, x0: radX, nu: Math.round(fus.nu * 0.16), cluster: 0.5 });
  bodyCap(N.m('airDark'), fus, x0, -1, D.pick(48, 24, 12));
  const top = (x: number) => fus.yc(x) + fus.ht(x);
  const bot = (x: number) => fus.yc(x) - fus.hb(x);
  // tail-cone sensor
  ellipsoid(N.m('airDark'), x0 - 0.02, fus.yc(x0), 0, 0.08, 0.06, 0.055, D.pick(24, 12, 8), D.pick(10, 6, 4));

  // stepped cockpit glazing
  const can: BodySpec = {
    ...fus,
    x0: 2.5,
    x1: 2.98,
    hw: (x) => fus.hw(x) + 0.005,
    ht: (x) => fus.ht(x) + 0.005,
    hb: (x) => fus.hb(x) + 0.005,
    arc: [-0.21, 0.21],
    nu: D.pick(40, 20, 8),
    nv: D.pick(40, 20, 8),
    cluster: 0,
  };
  body(N.m('canopy'), can);
  if (D.mid) for (const x of [2.52, 2.68, 2.83, 2.965]) canopyArch(N, can, x, -0.21, 0.21, 0.008, D, 'airSkin');

  // cranked swept shoulder wing
  const ws = [
    { x: 1.05, y: 0.2, z: 0.28, c: 2.3, tc: 0.13, tw: 0.03 },
    { x: 0.16, y: 0.15, z: 1.5, c: 1.27, tc: 0.11, tw: 0.0 },
    { x: -1.4, y: 0.04, z: 3.65, c: 0.5, tc: 0.09, tw: -0.03 },
  ];
  const wingAt = (z: number) => {
    const i = z < 1.5 ? 0 : 1;
    const a = ws[i];
    const b = ws[i + 1];
    const t = Math.min(1, Math.max(0, (z - a.z) / (b.z - a.z)));
    return { le: a.x + (b.x - a.x) * t, c: a.c + (b.c - a.c) * t, y: a.y + (b.y - a.y) * t, tc: a.tc + (b.tc - a.tc) * t };
  };
  N.mirrorZ(() => {
    wing(N.m('airSkin'), ws, { nc: D.pick(40, 18, 8), ns: D.pick(24, 11, 5), tipSteps: D.pick(5, 3, 1), camber: 0.015 });
    if (D.mid)
      for (const z of [0.85, 1.95, 2.9]) {
        const w = wingAt(z);
        const xt = w.le - w.c;
        const yb = w.y - 0.02;
        body(N.m('airSkin'), {
          x0: xt - 0.22,
          x1: xt + w.c * 0.55,
          yc: () => yb,
          zc: () => z,
          hw: curve([[xt - 0.22, 0.0], [xt - 0.1, 0.03], [xt + 0.2, 0.035], [xt + w.c * 0.55, 0.0]]),
          ht: () => 0.02,
          hb: curve([[xt - 0.22, 0.0], [xt - 0.1, 0.05], [xt + 0.2, 0.055], [xt + w.c * 0.55, 0.0]]),
          nu: D.pick(24, 12, 6),
          nv: D.pick(16, 10, 6),
          cluster: 0.5,
        });
      }
  });

  // four podded turbofans
  for (const side of [1, -1]) {
    for (const zz of [1.3, 2.42]) {
      const z = zz * side;
      const w = wingAt(zz);
      const r = 0.13;
      const xa = w.le + 0.32;
      const xb = xa - 1.02;
      const yb = w.y - nacaT(0.3, w.tc) * w.c;
      const y = yb - 0.24;
      pylon(N, D, xa - 0.55, yb + 0.03, y + r * 0.7, z, 0.62);
      turbofan(N, D, xa, xb, y, z, r);
      A.exhaust(N, [xb - 0.02, y, z], [-1, 0, 0]);
    }
  }

  // tail
  wing(
    N.m('airSkin'),
    [
      { x: -2.2, y: top(-2.6) - 0.08, z: 0, c: 1.3, tc: 0.12 },
      { x: -3.08, y: 1.38, z: 0, c: 0.58, tc: 0.1 },
    ],
    { nc: D.pick(32, 14, 6), ns: D.pick(18, 8, 3), tip: false },
  );
  wing(
    N.m('accent'),
    [
      { x: -3.08, y: 1.38, z: 0, c: 0.58, tc: 0.1 },
      { x: -3.22, y: 1.56, z: 0, c: 0.5, tc: 0.1 },
    ],
    { nc: D.pick(32, 14, 6), ns: D.pick(3, 2, 1), tipSteps: D.pick(5, 3, 1) },
  );
  N.mirrorZ(() => {
    wing(
      N.m('airSkin'),
      [
        { x: -2.62, y: fus.yc(-2.9) + 0.04, z: 0.1, c: 0.88, tc: 0.1 },
        { x: -3.3, y: fus.yc(-2.9) + 0.13, z: 1.45, c: 0.35, tc: 0.09 },
      ],
      { nc: D.pick(28, 12, 5), ns: D.pick(16, 7, 3), tipSteps: D.pick(4, 2, 1) },
    );
  });

  // bomb bay (mount 0 × 4)
  for (const z of [-0.09, 0.09]) rbox(N.m('airSkin'), -0.12, bot(-0.12) + 0.004, z, 1.65, 0.008, 0.17, 0.008, D.bev(1));
  for (const x of [0.45, 0.05, -0.35, -0.75]) A.muzzle(0, N, [x, bot(x) - 0.03, 0], [0, -1, 0]);

  // antennas, lights, decals
  if (D.mid) {
    bladeAntenna(N.m('airDark'), 1.5, top(1.5) - 0.005, 0, 0.11, 0.12);
    bladeAntenna(N.m('airDark'), -1.2, top(-1.2) - 0.005, 0, 0.09, 0.1);
    bladeAntenna(N.m('airDark'), 1.2, bot(1.2) + 0.005, 0, -0.09, 0.1);
    rbox(N.m('radome'), 0.6, top(0.6) + 0.012, 0, 0.4, 0.04, 0.16, 0.02, D.bev(2));
  }
  const tip = wingAt(3.65);
  navLight(N, 'navGreen', [tip.le - tip.c * 0.3, tip.y, 3.69], 0.016, D);
  navLight(N, 'navRed', [tip.le - tip.c * 0.3, tip.y, -3.69], 0.016, D);
  navLight(N, 'navRed', [0.2, top(0.2) + 0.005, 0], 0.018, D);
  navLight(N, 'navWhite', [-3.5, fus.yc(x0), 0], 0.014, D);
  for (const z of [-2.85, 2.85]) {
    const w = wingAt(Math.abs(z));
    decal(N, [w.le - w.c * 0.5, w.y + nacaT(0.5, w.tc) * w.c + 0.004, z], [0, 1, 0], 0.34);
  }

  A.fire(N, [1.6, 0.38, 0]);
  A.fire(N, [-0.2, 0.38, 0]);
  A.fire(N, [0.0, 0.2, 1.3]);
  A.fire(N, [-0.4, 0.15, -2.4]);
  A.fire(N, [-2.4, 0.3, 0]);
  A.fire(N, [2.6, 0.2, 0]);
  return A.build();
}
