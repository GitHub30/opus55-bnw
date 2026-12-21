/**
 * Helicopter (original design): naval multi-role helicopter, ~3.6 units with rotors (×1.8 drawing scale).
 * Superelliptic cabin pod with a wrap-around framed glass nose, engine cowling with intakes and exhausts,
 * tapered tail boom, swept fin with a 4-blade tail rotor (spin), starboard stabiliser, sponsons with
 * wheels, stub wings with two rocket pods, a lightweight torpedo under the belly, chin sensor ball, search
 * radome, cabin windows and sliding door. Main rotor: 5 twisted, tip-swept blades with painted tips (spin).
 * Mounts: [pylon×2 (rocket pods), bay×1 (torpedo)]. Rotors: main + tail (for disc blur).
 */
import type { ModelDesc } from '../../contracts';
import { ModelAssembler } from '../geom/model';
import type { Lod } from '../geom/lod';
import { cylinder, cylY, ellipsoid, rbox, tube } from '../geom/prims';
import { bladeAntenna, body, bodyPoint, curve, onSurface, store, wing, type BodySpec } from './kit';
import { bladeSet, bodyCap, canopyArch, decal, navLight, pylon } from './parts';

export function buildHelicopter(lod: Lod): ModelDesc {
  const A = new ModelAssembler('helicopter', lod);
  const D = A.D;
  const N = A.node('airframe', -1, 'static', [0, 0, 0]);

  const x0 = -0.5;
  const xN = 1.4;
  const fus: BodySpec = {
    x0,
    x1: xN,
    yc: curve([[x0, 0.08], [-0.2, 0.03], [0.4, 0.0], [1.0, -0.035], [xN, -0.1]]),
    hw: curve([[x0, 0.13], [-0.25, 0.215], [0.2, 0.245], [0.7, 0.24], [1.0, 0.205], [1.2, 0.15], [1.33, 0.085], [1.385, 0.035], [xN, 0]]),
    ht: curve([[x0, 0.15], [-0.25, 0.22], [0.2, 0.24], [0.6, 0.235], [0.9, 0.205], [1.12, 0.135], [1.3, 0.065], [1.385, 0.028], [xN, 0]]),
    hb: curve([[x0, 0.09], [-0.25, 0.2], [0.2, 0.24], [0.8, 0.24], [1.05, 0.205], [1.25, 0.13], [1.36, 0.055], [xN, 0]]),
    n: curve([[x0, 2.6], [0.0, 3.3], [0.8, 3.2], [1.15, 2.6], [xN, 2.2]]),
    nu: D.pick(170, 86, 36),
    nv: D.pick(104, 52, 22),
    cluster: 0.45,
  };
  body(N.m('airSkin'), fus);

  // glass nose: wrap-around canopy blister + frames
  const can: BodySpec = {
    ...fus,
    x0: 0.76,
    x1: 1.345,
    hw: (x) => fus.hw(x) + 0.005,
    ht: (x) => fus.ht(x) + 0.005,
    hb: (x) => fus.hb(x) + 0.005,
    arc: [-0.31, 0.31],
    nu: D.pick(56, 28, 12),
    nv: D.pick(56, 28, 12),
    cluster: 0.2,
  };
  body(N.m('canopy'), can);
  if (D.mid) {
    for (const x of [0.79, 1.02, 1.2]) canopyArch(N, can, x, -0.31, 0.31, 0.007, D, 'airSkin');
    // centre post + lower sills
    for (const t of [0, -0.31, 0.31]) {
      const pts: number[] = [];
      for (let k = 0; k <= 12; k++) {
        const x = 0.77 + (0.565 * k) / 12;
        const p = bodyPoint(can, x, t);
        pts.push(p[0], p[1] + 0.002, p[2]);
      }
      tube(N.m('airSkin'), pts, 0.007, D.pick(8, 5, 4), { caps: true });
    }
  }

  // engine cowling + intakes + exhausts
  const top = (x: number) => fus.yc(x) + fus.ht(x);
  const cowl: BodySpec = {
    x0: -0.62,
    x1: 0.6,
    yc: (x) => top(Math.min(0.55, Math.max(-0.45, x))) - 0.04,
    hw: curve([[-0.62, 0.05], [-0.45, 0.15], [0.2, 0.17], [0.48, 0.13], [0.6, 0.02]]),
    ht: curve([[-0.62, 0.03], [-0.45, 0.11], [0.0, 0.135], [0.35, 0.12], [0.52, 0.06], [0.6, 0.0]]),
    hb: () => 0.04,
    n: 3,
    nu: D.pick(64, 32, 14),
    nv: D.pick(56, 28, 12),
    cluster: 0.4,
  };
  body(N.m('airSkin'), cowl);
  N.mirrorZ(() => {
    onSurface(N, [0.38, cowl.yc(0.38) + 0.04, 0.145], [0.25, 0.1, 1]);
    ellipsoid(N.m('soot'), 0, 0, 0, 0.075, 0.012, 0.045, D.pick(18, 10, 6), D.pick(6, 4, 3));
    N.pop();
    // exhaust stack angled aft / outward
    N.push();
    N.translate(-0.44, cowl.yc(-0.44) + 0.06, 0.13);
    N.rotY(0.45);
    N.rotZ(Math.PI / 2 + 0.25);
    cylY(N.m('nozzle'), 0.045, 0.05, 0.12, D.pick(20, 12, 8), 0);
    cylY(N.m('soot'), 0.04, 0.042, 0.118, D.pick(20, 12, 8), 1, 0);
    N.pop();
  });
  A.exhaust(N, [-0.53, cowl.yc(-0.44) + 0.035, 0.17], [-0.9, 0.25, 0.4]);
  A.exhaust(N, [-0.53, cowl.yc(-0.44) + 0.035, -0.17], [-0.9, 0.25, -0.4]);
  // rotor mast fairing
  N.push();
  N.translate(0.02, cowl.yc(0.02) + 0.1, 0);
  cylY(N.m('airSkin'), 0.075, 0.05, 0.1, D.pick(28, 14, 8), 0);
  cylY(N.m('gunmetal'), 0.035, 0.035, 0.2, D.pick(16, 10, 6), 0);
  N.pop();
  const mastTop = cowl.yc(0.02) + 0.3;

  // tail boom, fin, stabiliser
  const boom: BodySpec = {
    x0: -1.62,
    x1: -0.3,
    yc: curve([[-1.62, 0.27], [-1.2, 0.22], [-0.3, 0.12]]),
    hw: curve([[-1.62, 0.045], [-1.2, 0.065], [-0.6, 0.11], [-0.3, 0.135]]),
    ht: curve([[-1.62, 0.05], [-1.2, 0.07], [-0.6, 0.12], [-0.3, 0.15]]),
    hb: curve([[-1.62, 0.045], [-1.2, 0.065], [-0.6, 0.1], [-0.3, 0.11]]),
    n: 2.3,
    nu: D.pick(80, 40, 16),
    nv: D.pick(48, 24, 12),
    cluster: 0.2,
  };
  body(N.m('airSkin'), boom);
  bodyCap(N.m('airSkin'), boom, -1.62, -1, D.pick(48, 24, 12));
  wing(
    N.m('airSkin'),
    [
      { x: -1.22, y: 0.2, z: 0, c: 0.4, tc: 0.15 },
      { x: -1.42, y: 0.5, z: 0, c: 0.25, tc: 0.13 },
      { x: -1.55, y: 0.7, z: 0, c: 0.2, tc: 0.12 },
    ],
    { nc: D.pick(22, 11, 5), ns: D.pick(8, 4, 2), tipSteps: D.pick(4, 2, 1) },
  );
  wing(
    N.m('airSkin'),
    [
      { x: -1.3, y: 0.27, z: 0.0, c: 0.2, tc: 0.12 },
      { x: -1.33, y: 0.27, z: 0.33, c: 0.15, tc: 0.11 },
    ],
    { nc: D.pick(16, 8, 4), ns: D.pick(6, 3, 1), tipSteps: D.pick(3, 2, 1) },
  );
  // tail-rotor gearbox fairing
  ellipsoid(N.m('airSkin'), -1.55, 0.56, -0.025, 0.07, 0.05, 0.035, D.pick(20, 10, 6), D.pick(10, 6, 4));

  // sponsons with wheels, stub wings with rocket pods
  N.mirrorZ(() => {
    const sp: BodySpec = {
      x0: -0.42,
      x1: 0.42,
      yc: () => -0.13,
      zc: () => 0.235,
      hw: curve([[-0.42, 0.0], [-0.3, 0.07], [0.1, 0.085], [0.32, 0.06], [0.42, 0.0]]),
      ht: curve([[-0.42, 0.0], [-0.3, 0.08], [0.1, 0.095], [0.32, 0.07], [0.42, 0.0]]),
      hb: curve([[-0.42, 0.0], [-0.3, 0.07], [0.1, 0.08], [0.32, 0.06], [0.42, 0.0]]),
      n: 2.6,
      nu: D.pick(40, 20, 10),
      nv: D.pick(36, 18, 10),
      cluster: 0.5,
    };
    body(N.m('airSkin'), sp);
    N.push();
    N.translate(-0.06, -0.225, 0.26);
    N.rotX(Math.PI / 2);
    cylY(N.m('rubber'), 0.052, 0.052, 0.045, D.pick(24, 12, 8), 3);
    N.pop();
    wing(
      N.m('airSkin'),
      [
        { x: 0.22, y: -0.04, z: 0.2, c: 0.34, tc: 0.13 },
        { x: 0.18, y: -0.07, z: 0.62, c: 0.25, tc: 0.11 },
      ],
      { nc: D.pick(18, 9, 4), ns: D.pick(8, 4, 2), tipSteps: D.pick(4, 2, 1) },
    );
  });
  for (const z of [-0.5, 0.5]) {
    pylon(N, D, 0.08, -0.08, -0.12, z, 0.16);
    store(N, 'pod', 0.06, -0.17, z, 0.44, 0.052, { segs: D.pick(24, 12, 8), fins: D.mid });
    A.muzzle(0, N, [0.29, -0.17, z], [1, 0, 0]);
  }
  // lightweight torpedo under the belly (mount 1)
  rbox(N.m('darkSteel'), 0.1, -0.245, 0, 0.18, 0.03, 0.03, 0.01, D.bev(1));
  store(N, 'torpedo', 0.1, -0.29, 0, 0.5, 0.034, { segs: D.pick(24, 12, 8), fins: D.mid });
  A.muzzle(1, N, [0.1, -0.33, 0], [0, -1, 0]);

  // sensors, windows, door, antennas, lights, decals
  ellipsoid(N.m('airDark'), 1.18, -0.205, 0, 0.065, 0.065, 0.065, D.pick(24, 12, 8), D.pick(12, 6, 4));
  if (D.mid) ellipsoid(N.m('canopy'), 1.235, -0.215, 0, 0.018, 0.03, 0.03, D.pick(12, 8, 6), D.pick(6, 4, 3));
  ellipsoid(N.m('radome'), 0.5, -0.24, 0, 0.17, 0.045, 0.15, D.pick(32, 16, 8), D.pick(10, 6, 4));
  const sideZ = (x: number) => bodyPoint(fus, x, 0.75)[2];
  N.mirrorZ((side) => {
    // sliding door (starboard) with rail, cabin windows (on the door / behind it)
    const door = side === 1 && D.mid;
    if (door) {
      rbox(N.m('airSkin'), 0.25, -0.03, sideZ(0.25) + 0.002, 0.42, 0.32, 0.006, 0.02, D.bev(1));
      cylinder(N.m('darkSteel'), 0.5, 0.155, sideZ(0.25) + 0.01, -0.25, 0.155, sideZ(0.25) + 0.01, 0.006, 0.006, 6);
    }
    for (const x of [0.3, -0.12]) {
      const z = sideZ(x) + (door && x > 0 ? 0.007 : 0.002);
      rbox(N.m('canopy'), x, 0.06, z, 0.15, 0.1, 0.008, 0.03, D.bev(2));
    }
  });
  if (D.mid) {
    bladeAntenna(N.m('airDark'), -0.9, boom.yc(-0.9) + boom.ht(-0.9) - 0.005, 0, 0.08, 0.07);
    bladeAntenna(N.m('airDark'), -0.1, -0.235, 0, -0.07, 0.06);
    cylinder(N.m('darkSteel'), xN - 0.02, fus.yc(xN) + 0.03, 0.06, xN + 0.13, fus.yc(xN) + 0.03, 0.06, 0.005, 0.003, 6);
  }
  navLight(N, 'navGreen', [0.08, -0.07, 0.63], 0.012, D);
  navLight(N, 'navRed', [0.08, -0.07, -0.63], 0.012, D);
  navLight(N, 'navRed', [-0.2, cowl.yc(-0.2) + 0.135, 0], 0.012, D);
  if (D.mid) navLight(N, 'navWhite', [-1.63, 0.27, 0], 0.01, D);
  N.mirrorZ(() => {
    const x = -0.95;
    const p = bodyPoint(boom, x, 0.75);
    decal(N, [p[0], p[1], p[2] + 0.001], [0, 0, 1], 0.13, 'roundel', Math.PI / 2);
  });

  // main rotor: hub + 5 twisted blades with swept painted tips
  const R = A.node('mainRotor', N.index, 'spin', [0.02, mastTop, 0], { axis: [0, 1, 0], spinSpeed: 26 });
  ellipsoid(R.m('gunmetal'), 0, 0.0, 0, 0.1, 0.035, 0.1, D.pick(28, 14, 8), D.pick(10, 6, 4));
  ellipsoid(R.m('airSkin'), 0, 0.045, 0, 0.07, 0.04, 0.07, D.pick(24, 12, 8), D.pick(8, 5, 3));
  for (let k = 0; k < 5; k++) {
    R.push();
    R.rotY((k / 5) * Math.PI * 2);
    rbox(R.m('gunmetal'), 0.12, 0, 0, 0.12, 0.022, 0.05, 0.008, D.bev(1));
    R.pop();
  }
  R.push();
  R.rotZ(Math.PI / 2);
  bladeSet(R, D, {
    blades: 5,
    r0: 0.12,
    r1: 1.48,
    ns: 30,
    nc: 12,
    chord: (t) => 0.088 * (t > 0.93 ? 1 - (t - 0.93) * 4 : 1),
    beta: (t) => 0.15 - 0.17 * t,
    sweep: (t) => (t > 0.9 ? (t - 0.9) * 0.9 : 0),
    tc: () => 0.11,
    mat: 'blade',
    tipMat: 'yellow',
    tipFrac: 0.95,
  });
  R.pop();
  A.rotor(R, 1.49);

  // tail rotor (port side of the fin)
  const T = A.node('tailRotor', N.index, 'spin', [-1.56, 0.56, -0.075], { axis: [0, 0, 1], spinSpeed: 60 });
  ellipsoid(T.m('gunmetal'), 0, 0, 0, 0.03, 0.03, 0.03, D.pick(16, 10, 6), D.pick(8, 5, 3));
  T.push();
  T.rotY(-Math.PI / 2);
  bladeSet(T, D, {
    blades: 4,
    r0: 0.025,
    r1: 0.25,
    ns: 8,
    nc: 8,
    chord: () => 0.045,
    beta: (t) => 0.2 - 0.1 * t,
    sweep: () => 0,
    tc: () => 0.12,
    mat: 'blade',
    tipMat: 'white',
    tipFrac: 0.86,
    phase: 0.3,
  });
  T.pop();
  A.rotor(T, 0.25);

  A.fire(N, [0.1, 0.28, 0]);
  A.fire(N, [-0.35, 0.3, 0.12]);
  A.fire(N, [0.6, 0.1, -0.2]);
  A.fire(N, [-1.0, 0.2, 0]);
  return A.build();
}
