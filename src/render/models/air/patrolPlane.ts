/**
 * Maritime patrol aircraft (original design): four-turboprop, ~5.5 units long (×1.8 drawing scale).
 * Long circular fuselage with chin search radome, framed cockpit glazing, cabin portholes and aft
 * observation blisters; low-mounted tapered NACA-section wing with dihedral and wingtip ESM pods; four
 * nacelles with chin intakes, exhaust stubs, spinners and 6-blade scimitar propellers (spin nodes);
 * upswept tail cone with a tall fin, dihedral tailplane and a long MAD boom; forward bomb bay doors,
 * sonobuoy chutes, two anti-ship missiles on outer wing pylons, antennas, nav lights, roundels.
 * Mounts: [bay×2, pylon×2]. Rotors: 4 propeller discs.
 */
import type { ModelDesc } from '../../contracts';
import { ModelAssembler } from '../geom/model';
import type { Lod } from '../geom/lod';
import { cylinder, ellipsoid, rbox } from '../geom/prims';
import { bladeAntenna, body, bodyPoint, curve, nacaT, onSurface, ring, store, wing, type BodySpec } from './kit';
import { bladeSet, canopyArch, decal, navLight, pylon } from './parts';

export function buildPatrolPlane(lod: Lod): ModelDesc {
  const A = new ModelAssembler('patrolPlane', lod);
  const D = A.D;
  const N = A.node('airframe', -1, 'static', [0, 0, 0]);

  const x0 = -2.2;
  const xN = 2.75;
  const fus: BodySpec = {
    x0,
    x1: xN,
    yc: curve([[x0, 0.2], [-1.6, 0.1], [-0.8, 0.0], [1.8, 0.0], [2.4, -0.02], [xN, -0.07]]),
    hw: curve([[x0, 0.04], [-1.8, 0.11], [-1.2, 0.22], [-0.6, 0.27], [1.6, 0.27], [2.2, 0.24], [2.5, 0.18], [2.66, 0.11], [2.73, 0.05], [xN, 0]]),
    ht: curve([[x0, 0.045], [-1.8, 0.11], [-1.2, 0.22], [-0.6, 0.28], [1.6, 0.28], [2.15, 0.255], [2.4, 0.19], [2.6, 0.11], [2.72, 0.045], [xN, 0]]),
    hb: curve([[x0, 0.04], [-1.8, 0.075], [-1.2, 0.18], [-0.6, 0.27], [1.6, 0.28], [2.2, 0.25], [2.5, 0.18], [2.66, 0.11], [xN, 0]]),
    n: 2.1,
    nu: D.pick(230, 120, 50),
    nv: D.pick(104, 56, 24),
    cluster: 0.35,
  };
  const radX = 2.5;
  body(N.m('airSkin'), { ...fus, x1: radX, nu: Math.round(fus.nu * 0.9) });
  body(N.m('panel'), { ...fus, x0: radX, nu: Math.round(fus.nu * 0.18), cluster: 0.5 });
  const top = (x: number) => fus.yc(x) + fus.ht(x);
  const bot = (x: number) => fus.yc(x) - fus.hb(x);

  // cockpit glazing band + frames
  const can: BodySpec = {
    ...fus,
    x0: 2.18,
    x1: 2.58,
    hw: (x) => fus.hw(x) + 0.004,
    ht: (x) => fus.ht(x) + 0.004,
    hb: (x) => fus.hb(x) + 0.004,
    arc: [-0.2, 0.2],
    nu: D.pick(36, 18, 8),
    nv: D.pick(36, 18, 8),
    cluster: 0,
  };
  body(N.m('canopy'), can);
  if (D.mid) for (const x of [2.2, 2.33, 2.46, 2.565]) canopyArch(N, can, x, -0.2, 0.2, 0.006, D, 'airSkin');
  // chin search radome
  ellipsoid(N.m('airDark'), 1.85, bot(1.85) + 0.03, 0, 0.36, 0.08, 0.22, D.pick(40, 20, 10), D.pick(14, 8, 4));
  // portholes + observation blisters
  N.mirrorZ(() => {
    if (D.mid)
      for (let i = 0; i < 7; i++) {
        const x = 1.55 - i * 0.36;
        const p = bodyPoint(fus, x, 0.71);
        onSurface(N, p, [0, 0.4, 1]);
        ellipsoid(N.m('canopy'), 0, 0.002, 0, 0.034, 0.006, 0.034, D.pick(14, 8, 6), 3);
        N.pop();
      }
    const p = bodyPoint(fus, -0.95, 0.7);
    onSurface(N, p, [0, 0.5, 1]);
    ellipsoid(N.m('canopy'), 0, 0, 0, 0.07, 0.035, 0.065, D.pick(20, 10, 6), D.pick(8, 5, 3));
    N.pop();
  });

  // wing (low, tapered, dihedral, washout)
  const wy = (z: number) => -0.13 + ((z - 0.2) / 2.58) * 0.21;
  const wingSpec = [
    { x: 0.64, y: wy(0.2), z: 0.2, c: 1.0, tc: 0.17, tw: 0.035 },
    { x: 0.38, y: wy(2.78), z: 2.78, c: 0.4, tc: 0.12, tw: -0.02 },
  ];
  const wingAt = (z: number) => {
    const t = (z - 0.2) / 2.58;
    return { le: 0.64 - 0.26 * t, c: 1.0 - 0.6 * t, y: wy(z), tc: 0.17 - 0.05 * t };
  };
  N.mirrorZ(() => {
    wing(N.m('airSkin'), wingSpec, { nc: D.pick(36, 16, 7), ns: D.pick(40, 18, 8), tipSteps: D.pick(5, 3, 1), camber: 0.02 });
    // wingtip ESM pod
    const t = wingAt(2.8);
    ellipsoid(N.m('airDark'), t.le - t.c * 0.4, t.y, 2.81, 0.26, 0.032, 0.032, D.pick(20, 10, 6), D.pick(10, 6, 4));
  });

  // nacelles + propellers
  const nacZ = [0.92, 1.78];
  let pi = 0;
  for (const side of [1, -1]) {
    for (const zz of nacZ) {
      const z = zz * side;
      const w = wingAt(zz);
      const yc = w.y + 0.025;
      const xa = -0.42;
      const xb = 1.06;
      const nac: BodySpec = {
        x0: xa,
        x1: xb,
        yc: () => yc,
        zc: () => z,
        hw: curve([[xa, 0.0], [xa + 0.2, 0.05], [0.25, 0.085], [0.85, 0.085], [1.0, 0.072], [xb, 0.066]]),
        ht: curve([[xa, 0.0], [xa + 0.2, 0.05], [0.25, 0.09], [0.85, 0.09], [1.0, 0.075], [xb, 0.066]]),
        hb: curve([[xa, 0.0], [xa + 0.25, 0.06], [0.25, 0.12], [0.8, 0.125], [0.98, 0.09], [xb, 0.066]]),
        n: 2.2,
        nu: D.pick(60, 30, 12),
        nv: D.pick(40, 20, 10),
        cluster: 0.4,
      };
      body(N.m('airSkin'), nac);
      onSurface(N, [0.93, yc - 0.105, z], [0.6, -1, 0]);
      ellipsoid(N.m('soot'), 0, 0, 0, 0.035, 0.012, 0.04, D.pick(14, 8, 6), D.pick(5, 3, 2));
      N.pop();
      // exhaust stub on the outboard side
      const zo = z + Math.sign(z) * 0.078;
      cylinder(N.m('nozzle'), 0.32, yc + 0.02, zo, 0.18, yc + 0.035, zo + Math.sign(z) * 0.02, 0.026, 0.03, D.pick(14, 8, 6), 0);
      cylinder(N.m('soot'), 0.319, yc + 0.02, zo, 0.181, yc + 0.035, zo + Math.sign(z) * 0.02, 0.022, 0.026, D.pick(14, 8, 6), 1);
      A.exhaust(N, [0.17, yc + 0.035, zo + Math.sign(z) * 0.022], [-1, 0.05, Math.sign(z) * 0.25]);
      // propeller (spin)
      const P = A.node(`prop${pi++}`, N.index, 'spin', [xb, yc, z], { axis: [1, 0, 0], spinSpeed: 34 });
      ring(P.m('airSkin'), [0.068, 0.0, 0.066, 0.06, 0.05, 0.15, 0.022, 0.21, 0, 0.23], D.pick(28, 14, 8), 70);
      bladeSet(P, D, {
        blades: 6,
        r0: 0.045,
        r1: 0.37,
        ns: 14,
        nc: 10,
        chord: (t) => 0.05 + 0.035 * Math.sin(Math.PI * Math.min(1, t * 0.95 + 0.05)),
        beta: (t) => 0.95 - 0.7 * t,
        sweep: (t) => 0.06 * t * t,
        tc: (t) => 0.16 - 0.11 * t,
        mat: 'blade',
        tipMat: 'yellow',
        tipFrac: 0.9,
        phase: 0.25 * pi,
      });
      A.rotor(P, 0.375);
    }
  }

  // tail: fin, tailplane, MAD boom
  wing(
    N.m('airSkin'),
    [
      { x: -0.95, y: top(-1.3) - 0.06, z: 0, c: 1.02, tc: 0.12 },
      { x: -1.55, y: 1.02, z: 0, c: 0.52, tc: 0.1 },
      { x: -1.68, y: 1.16, z: 0, c: 0.4, tc: 0.09 },
    ],
    { nc: D.pick(30, 14, 6), ns: D.pick(16, 8, 3), tipSteps: D.pick(5, 3, 1) },
  );
  // dorsal fillet
  wing(
    N.m('airSkin'),
    [
      { x: -0.35, y: top(-0.6) - 0.06, z: 0, c: 0.75, tc: 0.06 },
      { x: -0.92, y: top(-1.1) + 0.12, z: 0, c: 0.15, tc: 0.08 },
    ],
    { nc: D.pick(20, 10, 5), ns: D.pick(6, 3, 1), tipSteps: 2 },
  );
  N.mirrorZ(() => {
    wing(
      N.m('airSkin'),
      [
        { x: -1.6, y: fus.yc(-1.9) + 0.02, z: 0.06, c: 0.62, tc: 0.11 },
        { x: -1.88, y: fus.yc(-1.9) + 0.1, z: 1.05, c: 0.28, tc: 0.09 },
      ],
      { nc: D.pick(26, 12, 5), ns: D.pick(14, 6, 3), tipSteps: D.pick(4, 2, 1) },
    );
  });
  N.push();
  N.translate(0, fus.yc(x0), 0);
  ring(N.m('airDark'), [0, x0 - 0.62, 0.02, x0 - 0.6, 0.03, x0 - 0.54, 0.034, x0 - 0.3, 0.038, x0 + 0.03], D.pick(24, 12, 8), 40);
  N.pop();

  // bomb bay doors (mount 0) + sonobuoy chutes
  for (const z of [-0.075, 0.075]) rbox(N.m('airSkin'), 1.3, bot(1.3) + 0.004, z, 0.72, 0.008, 0.145, 0.006, D.bev(1));
  A.muzzle(0, N, [1.48, bot(1.48) - 0.02, 0], [0, -1, 0]);
  A.muzzle(0, N, [1.12, bot(1.12) - 0.02, 0], [0, -1, 0]);
  if (D.hi)
    for (let i = 0; i < 12; i++) {
      const x = -0.55 - (i >> 1) * 0.09;
      const z = (i % 2 ? 1 : -1) * 0.05;
      onSurface(N, [x, bot(x) + 0.002, z], [0, -1, 0]);
      ellipsoid(N.m('soot'), 0, 0, 0, 0.022, 0.004, 0.022, 10, 3);
      N.pop();
    }

  // anti-ship missiles on outer pylons (mount 1)
  for (const z of [-2.28, 2.28]) {
    const w = wingAt(Math.abs(z));
    const xc = w.le - w.c * 0.4;
    const yb = w.y - nacaT(0.4, w.tc) * w.c;
    const ym = yb - 0.1;
    const len = 0.74;
    pylon(N, D, xc, yb + 0.01, ym + 0.04, z, 0.32);
    store(N, 'asm', xc + 0.06, ym, z, len, 0.045, { segs: D.pick(22, 12, 8), fins: D.mid });
    A.muzzle(1, N, [xc + 0.06 + len / 2, ym, z], [1, 0, 0]);
  }

  // antennas, lights, decals
  if (D.mid) {
    bladeAntenna(N.m('airDark'), 0.9, top(0.9) - 0.005, 0, 0.09, 0.1);
    bladeAntenna(N.m('airDark'), -0.3, top(-0.3) - 0.005, 0, 0.07, 0.08);
    bladeAntenna(N.m('airDark'), 0.4, bot(0.4) + 0.005, 0, -0.07, 0.08);
    rbox(N.m('radome'), 0.2, top(0.2) + 0.01, 0, 0.3, 0.035, 0.12, 0.015, D.bev(2));
  }
  const tip = wingAt(2.78);
  navLight(N, 'navGreen', [tip.le - 0.02, tip.y, 2.84], 0.014, D);
  navLight(N, 'navRed', [tip.le - 0.02, tip.y, -2.84], 0.014, D);
  navLight(N, 'navRed', [0.5, top(0.5) + 0.005, 0], 0.016, D);
  navLight(N, 'navWhite', [-1.7, 1.17, 0], 0.012, D);
  for (const z of [-2.0, 2.0]) {
    const w = wingAt(Math.abs(z));
    decal(N, [w.le - w.c * 0.5, w.y + nacaT(0.5, w.tc) * w.c + 0.004, z], [0, 1, 0], 0.26);
  }
  N.mirrorZ(() => {
    const p = bodyPoint(fus, -1.35, 0.75);
    decal(N, [p[0], p[1], p[2] + 0.001], [0, 0, 1], 0.2, 'roundel', Math.PI / 2);
  });

  A.fire(N, [0.8, 0.3, 0]);
  A.fire(N, [0.2, 0.0, 0.92]);
  A.fire(N, [0.2, 0.05, -1.78]);
  A.fire(N, [-1.0, 0.25, 0]);
  A.fire(N, [1.9, 0.2, 0]);
  return A.build();
}
