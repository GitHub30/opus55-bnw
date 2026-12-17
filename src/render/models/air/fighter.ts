/**
 * Fighter (original design): twin-engine carrier strike fighter, ~3.6 units long (×1.8 drawing scale).
 * Chined area-ruled fuselage lofted from dense superelliptic sections, LERX blended into a trapezoidal
 * NACA-section wing, outward-canted twin tails with team-accent tips, all-moving stabilators, raked side
 * intakes with lip / liner / fan face, two convergent nozzles with liners and turbine cones, bubble canopy
 * with frame arches, 4 AAMs on wing pylons, internal cannon port, tail hook, blade antennas, nav lights,
 * faction roundels. Mounts: [pylon×4, gun×1]. Nose +X, origin ≈ centre of mass.
 */
import type { ModelDesc } from '../../contracts';
import { ModelAssembler } from '../geom/model';
import type { Lod } from '../geom/lod';
import { cylinder, ellipsoid, rbox, tube } from '../geom/prims';
import { bladeAntenna, body, bodyPoint, curve, nacaT, store, wing, type BodySpec, type WingSt } from './kit';
import { bodyCap, canopyArch, decal, jetNozzle, navLight, pylon } from './parts';

export function buildFighter(lod: Lod): ModelDesc {
  const A = new ModelAssembler('fighter', lod);
  const D = A.D;
  const N = A.node('airframe', -1, 'static', [0, 0, 0]);

  // ── fuselage
  const xT = -1.52;
  const xN = 1.86;
  const fus: BodySpec = {
    x0: xT,
    x1: xN,
    yc: curve([[xT, 0.0], [-0.6, 0.0], [0.5, 0.0], [1.2, -0.008], [xN, -0.04]]),
    hw: curve([[xT, 0.26], [-1.2, 0.29], [-0.6, 0.31], [-0.1, 0.3], [0.3, 0.235], [0.6, 0.175], [0.95, 0.15], [1.3, 0.118], [1.55, 0.082], [1.75, 0.045], [1.83, 0.02], [xN, 0]]),
    ht: curve([[xT, 0.1], [-1.0, 0.112], [-0.3, 0.125], [0.3, 0.135], [0.7, 0.14], [1.0, 0.13], [1.3, 0.105], [1.6, 0.066], [1.8, 0.03], [xN, 0]]),
    hb: curve([[xT, 0.105], [-1.0, 0.145], [-0.3, 0.165], [0.3, 0.165], [0.7, 0.148], [1.0, 0.13], [1.3, 0.105], [1.6, 0.066], [1.8, 0.03], [xN, 0]]),
    n: curve([[xT, 3.0], [-0.5, 3.4], [0.4, 3.1], [0.85, 2.7], [1.3, 2.3], [1.6, 2.05], [xN, 2.0]]),
    nu: D.pick(210, 110, 48),
    nv: D.pick(128, 64, 28),
    cluster: 0.45,
  };
  // radome (dark) from 1.42 forward, skin aft of it
  const radomeX = 1.42;
  body(N.m('airSkin'), { ...fus, x1: radomeX, nu: Math.round(fus.nu * 0.85), cluster: 0.2 });
  body(N.m('panel'), { ...fus, x0: radomeX, nu: Math.round(fus.nu * 0.3), cluster: 0.55 });
  bodyCap(N.m('soot'), fus, xT, -1, D.pick(64, 32, 16));
  const topY = (x: number) => fus.yc(x) + fus.ht(x);

  // ── canopy + frames
  const can: BodySpec = {
    x0: 0.4,
    x1: 1.22,
    yc: (x) => topY(x) - 0.03,
    hw: curve([[0.4, 0.03], [0.55, 0.095], [0.8, 0.112], [1.0, 0.1], [1.15, 0.055], [1.22, 0.0]]),
    ht: curve([[0.4, 0.03], [0.58, 0.112], [0.78, 0.13], [0.98, 0.105], [1.14, 0.05], [1.22, 0.0]]),
    hb: () => 0.01,
    nu: D.pick(64, 32, 14),
    nv: D.pick(48, 24, 10),
    arc: [-0.24, 0.24],
    cluster: 0.3,
  };
  body(N.m('canopy'), can);
  if (D.mid) {
    canopyArch(N, can, 1.0, -0.235, 0.235, 0.0055, D);
    canopyArch(N, can, 0.6, -0.235, 0.235, 0.005, D);
  }
  if (D.hi) {
    // canopy sill rails
    for (const t of [-0.235, 0.235]) {
      const pts: number[] = [];
      for (let k = 0; k <= 16; k++) {
        const x = 0.45 + (0.72 * k) / 16;
        const p = bodyPoint(can, x, t);
        pts.push(p[0], p[1], p[2]);
      }
      tube(N.m('airDark'), pts, 0.006, 6, { caps: true });
    }
  }

  // ── side intakes (outer duct rolling into a rounded lip, sooty liner, fan face)
  N.mirrorZ(() => {
    const mouth = 0.64;
    const intake: BodySpec = {
      x0: -0.45,
      x1: mouth,
      yc: () => -0.055,
      zc: () => 0.215,
      hw: curve([[-0.45, 0.06], [0.0, 0.074], [mouth - 0.04, 0.078], [mouth - 0.012, 0.074], [mouth, 0.064]]),
      ht: curve([[-0.45, 0.08], [0.0, 0.098], [mouth - 0.04, 0.102], [mouth - 0.012, 0.098], [mouth, 0.088]]),
      hb: curve([[-0.45, 0.08], [0.0, 0.094], [mouth - 0.04, 0.098], [mouth - 0.012, 0.094], [mouth, 0.084]]),
      n: 3.4,
      nu: D.pick(48, 22, 10),
      nv: D.pick(56, 28, 14),
      cluster: 0.6,
    };
    body(N.m('airSkin'), intake);
    const liner: BodySpec = { ...intake, x0: 0.22, x1: mouth, hw: () => 0.064, ht: () => 0.088, hb: () => 0.084, nu: D.pick(10, 5, 2), cluster: 0, inside: true };
    body(N.m('soot'), liner);
    bodyCap(N.m('gunmetal'), liner, 0.23, 1, D.pick(56, 28, 14));
    if (D.mid) cylinder(N.m('gunmetal'), 0.235, -0.055, 0.215, 0.275, -0.055, 0.215, 0.022, 0.0, D.pick(14, 8, 6), 1);
  });

  // ── wing with LERX
  const ws: WingSt[] = [
    { x: 0.8, y: 0.035, z: 0.15, c: 1.95, tc: 0.028 },
    { x: 0.12, y: 0.0, z: 0.34, c: 1.25, tc: 0.045 },
    { x: -0.44, y: -0.03, z: 1.2, c: 0.37, tc: 0.04 },
  ];
  N.mirrorZ(() => {
    wing(N.m('airSkin'), ws, { nc: D.pick(36, 16, 7), ns: D.pick(14, 6, 3), tipSteps: D.pick(5, 3, 1), camber: 0.01 });
  });
  const wingAt = (z: number) => {
    const t = Math.min(1, Math.max(0, (z - 0.34) / (1.2 - 0.34)));
    return { le: 0.12 + (-0.44 - 0.12) * t, c: 1.25 + (0.37 - 1.25) * t, y: -0.03 * t, tc: 0.045 - 0.005 * t };
  };

  // ── stabilators
  N.mirrorZ(() => {
    wing(
      N.m('airSkin'),
      [
        { x: -0.97, y: -0.03, z: 0.22, c: 0.62, tc: 0.04 },
        { x: -1.36, y: -0.05, z: 0.8, c: 0.24, tc: 0.035 },
      ],
      { nc: D.pick(24, 12, 5), ns: D.pick(10, 5, 2), tipSteps: D.pick(4, 2, 1) },
    );
  });

  // ── canted twin tails (accent tips)
  const cant = 0.33;
  const tailSt = (h: number): WingSt => ({ x: -0.6 - h * 0.86, y: 0.105 + h * Math.cos(cant), z: 0.2 + h * Math.sin(cant), c: 0.74 - h * 0.74, tc: 0.045 });
  N.mirrorZ(() => {
    wing(N.m('airSkin'), [tailSt(0), tailSt(0.53)], { nc: D.pick(26, 12, 5), ns: D.pick(12, 6, 2), tip: false });
    wing(N.m('accent'), [tailSt(0.53), tailSt(0.62)], { nc: D.pick(26, 12, 5), ns: D.pick(2, 1, 1), tipSteps: D.pick(4, 2, 1) });
    // roundel on the outer face of each fin
    const h = 0.3;
    const st = tailSt(h);
    const xc = st.x - st.c * 0.45;
    const th = nacaT(0.45, 0.045) * st.c;
    decal(N, [xc, st.y + Math.sin(cant) * th, st.z + Math.cos(cant) * th], [0, Math.sin(cant), Math.cos(cant)], 0.15, 'roundel', 0);
  });

  // ── nozzles + tail hook
  for (const z of [-0.135, 0.135]) {
    jetNozzle(N, D, -1.75, -0.01, z, 0.118, 0.27);
    A.exhaust(N, [-1.76, -0.01, z], [-1, 0, 0]);
  }
  if (D.mid) {
    rbox(N.m('darkSteel'), -1.36, -0.13, 0, 0.36, 0.018, 0.026, 0.008, D.bev(1));
    rbox(N.m('yellow'), -1.55, -0.135, 0, 0.04, 0.028, 0.03, 0.01, D.bev(1));
  }

  // ── stores: 4 AAMs on pylons (mount 0), cannon (mount 1)
  for (const z of [-0.84, -0.55, 0.55, 0.84]) {
    const w = wingAt(Math.abs(z));
    const xc = w.le - w.c * 0.42;
    const yBot = w.y - nacaT(0.42, w.tc) * w.c;
    const ym = yBot - 0.085;
    const len = 0.62;
    pylon(N, D, xc, yBot + 0.01, ym + 0.03, z, 0.3);
    store(N, 'aam', xc + 0.04, ym, z, len, 0.032, { segs: D.pick(20, 10, 6), fins: D.mid });
    A.muzzle(0, N, [xc + 0.04 + len / 2, ym, z], [1, 0, 0]);
  }
  ellipsoid(N.m('soot'), 0.98, 0.06, -0.14, 0.03, 0.012, 0.01, D.pick(12, 8, 6), D.pick(6, 4, 3));
  A.muzzle(1, N, [1.02, 0.06, -0.145], [1, 0, 0]);

  // ── antennas, pitot, lights, decals
  if (D.mid) {
    bladeAntenna(N.m('airDark'), -0.35, topY(-0.35) - 0.005, 0, 0.07, 0.08);
    bladeAntenna(N.m('airDark'), 0.25, -(fus.hb(0.25) - fus.yc(0.25)) + 0.01, 0, -0.06, 0.07);
    cylinder(N.m('darkSteel'), xN - 0.01, fus.yc(xN), 0, xN + 0.12, fus.yc(xN), 0, 0.006, 0.003, 6);
  }
  const tipZ = 1.2;
  const tip = wingAt(tipZ);
  navLight(N, 'navGreen', [tip.le - tip.c * 0.3, tip.y, tipZ + 0.028], 0.012, D);
  navLight(N, 'navRed', [tip.le - tip.c * 0.3, tip.y, -tipZ - 0.028], 0.012, D);
  if (D.mid) navLight(N, 'navWhite', [-1.52, 0.1, 0], 0.01, D);
  for (const z of [-0.82, 0.82]) {
    const w = wingAt(Math.abs(z));
    const xc = w.le - w.c * 0.5;
    decal(N, [xc, w.y + nacaT(0.5, w.tc) * w.c + 0.004, z], [0, 1, 0], 0.2);
  }

  A.fire(N, [0.2, 0.16, 0]);
  A.fire(N, [-0.5, 0.1, 0.3]);
  A.fire(N, [-0.5, 0.1, -0.3]);
  A.fire(N, [-1.25, 0.12, 0]);
  return A.build();
}
