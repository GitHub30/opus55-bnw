/**
 * Fortress turrets (original designs): bevelled armoured gunhouses, rapid-fire mounts, a gatling
 * close-in system, a trainable box launcher and an underwater torpedo door — all on the shared
 * skinned rig (bones: base → yaw → pitch → barrels / spin / door). Authored facing local +X.
 */
import * as THREE from 'three';
import type { FortressTurretKind } from '../../game/ids';
import { bbox, ccyl, extrude, lathe, mat, sphere, torus, tubePath, V3 } from './geom';
import type { Rig, RigKey } from './rig';

export interface Q {
  lod: 0 | 1 | 2;
  /** Scale a radial segment count for the LOD. */
  seg(n: number): number;
  /** RoundedBox bevel segments. */
  bs: number;
}

export function quality(lod: 0 | 1 | 2): Q {
  const k = lod === 0 ? 1 : lod === 1 ? 0.62 : 0.4;
  return { lod, seg: (n) => Math.max(6, Math.round(n * k)), bs: lod === 0 ? 2 : 1 };
}

const HALF_PI = Math.PI / 2;
/** Lathe axis (+Y) → +X. */
const alongX = (x: number, y: number, z: number, sx = 1, sy = 1, sz = 1) => mat(x, y, z, 0, 0, -HALF_PI, sx, sy, sz);
/** Lathe axis (+Y) → +Z. */
const alongZ = (x: number, y: number, z: number) => mat(x, y, z, HALF_PI, 0, 0);

/** Lathe profile of a gun barrel: [x, r] stations (breech → muzzle), hollow bore at the muzzle. */
function barrel(st: [number, number][], bore: number, boreDepth: number, seg: number): THREE.BufferGeometry {
  const p: [number, number][] = [[0, st[0][0]]];
  for (const [x, r] of st) p.push([r, x]);
  const L = st[st.length - 1][0];
  p.push([bore, L - 0.004]);
  p.push([bore, L - boreDepth]);
  p.push([0, L - boreDepth]);
  return lathe(p, seg);
}

/** Ribbed cooling jacket profile (alternating radii). */
function ribbed(x0: number, x1: number, r: number, rib: number, pitch: number, seg: number): THREE.BufferGeometry {
  const p: [number, number][] = [[0, x0], [r, x0]];
  for (let x = x0 + pitch * 0.5; x < x1 - pitch * 0.25; x += pitch) {
    p.push([r, x - pitch * 0.18]);
    p.push([r + rib, x - pitch * 0.08]);
    p.push([r + rib, x + pitch * 0.08]);
    p.push([r, x + pitch * 0.18]);
  }
  p.push([r, x1], [0, x1]);
  return lathe(p, seg);
}

export interface TurretInst {
  slot: number;
  kind: FortressTurretKind;
  base: number;
  yaw: number;
  pitch: number;
  barrels: number[];
  barrelRest: number[];
  muzzleBone: number[];
  muzzleLocal: THREE.Vector3[];
  spin: number;
  door: number;
  elevMin: number;
  elevMax: number;
  rest: number;
  yawRate: number;
  pitchRate: number;
  recoil: number;
  salvo: boolean;
  active: boolean;
  curYaw: number;
  curPitch: number;
  tgtYaw: number;
  tgtPitch: number;
  prevFired: number;
  shots: number;
  fireT: number[];
  lastShot: number;
  spinVel: number;
  spinAng: number;
  doorAng: number;
}

function inst(slot: number, kind: FortressTurretKind, base: number, yaw: number, pitch: number, p: Partial<TurretInst>): TurretInst {
  const rest = p.rest ?? 0;
  return {
    slot,
    kind,
    base,
    yaw,
    pitch,
    barrels: [],
    barrelRest: [],
    muzzleBone: [],
    muzzleLocal: [],
    spin: -1,
    door: -1,
    elevMin: -0.1,
    elevMax: 0.8,
    yawRate: 1,
    pitchRate: 0.8,
    recoil: 0.4,
    salvo: true,
    active: true,
    curYaw: 0,
    curPitch: rest,
    tgtYaw: 0,
    tgtPitch: rest,
    prevFired: 1e9,
    shots: 0,
    fireT: [-99, -99, -99, -99, -99, -99, -99, -99],
    lastShot: -99,
    spinVel: 0,
    spinAng: 0,
    doorAng: 0,
    ...p,
    rest,
  };
}

const DARK: [number, number, number] = [0.07, 0.07, 0.075];
const CANVAS: [number, number, number] = [0.34, 0.33, 0.29];

export interface TurretBuildCtx {
  rig: Rig;
  q: Q;
  /** Accent colour (linear RGB) for livery stripes. */
  accent: [number, number, number];
  /** Paint shade tint for secondary panels. */
  team: 0 | 1;
}

// ─────────────────────────────────────────────────────────────── gunhouse helpers

function roofHatch(c: TurretBuildCtx, bone: number, x: number, y: number, z: number, r: number): void {
  const { rig, q } = c;
  rig.add('rigPaint', bone, ccyl(r, 0.1, q.seg(20), 0.03), mat(x, y + 0.05, z));
  rig.add('rigPaint', bone, ccyl(r * 0.82, 0.06, q.seg(20), 0.02), mat(x, y + 0.12, z));
  rig.add('rigSteel', bone, torus(r * 0.35, 0.018, 6, q.seg(14)), mat(x, y + 0.17, z, HALF_PI, 0, 0));
  rig.add('rigSteel', bone, bbox(0.1, 0.07, r * 0.9, 0.02), mat(x - r * 0.95, y + 0.05, z));
}

function handRail(c: TurretBuildCtx, bone: number, pts: THREE.Vector3[], r = 0.025): void {
  c.rig.add('rigSteel', bone, tubePath(pts, r, c.q.lod === 0 ? 6 : 4, 3), null);
}

// ─────────────────────────────────────────────────────────────── coastal gun (twin)

function coastalGun(c: TurretBuildCtx, slot: number, B: number, heavy: boolean): TurretInst {
  const { rig, q } = c;
  const s = heavy ? 1.45 : 1;
  const nb = heavy ? 3 : 2;
  const spacing = heavy ? 1.42 : 0.66;
  // base: roller path + skirt
  rig.add('rigSteel', B, ccyl(2.35 * s, 0.32, q.seg(48), 0.05), mat(0, 0.16, 0));
  rig.add('rigPaint', B, lathe([[2.32 * s, 0.3], [2.28 * s, 0.42], [2.18 * s, 0.6], [0, 0.6]], q.seg(48)), null);
  if (heavy) {
    rig.add('rigPaint', B, lathe([[3.75, 0], [3.8, 0.1], [3.8, 0.62], [3.7, 0.72], [3.35, 0.72], [3.35, 0.5]], q.seg(64)), null);
  }
  const Y = rig.bone(B, 0, 0, 0);
  // gunhouse: faceted armoured shell (side profile, extruded across)
  const prof: [number, number][] = heavy
    ? [[-3.7, 0.62], [2.55, 0.62], [3.45, 1.05], [3.2, 2.72], [1.75, 3.18], [-2.75, 3.18], [-3.85, 2.66]]
    : [[-2.55, 0.48], [1.72, 0.48], [2.45, 0.78], [2.26, 1.86], [1.22, 2.2], [-1.9, 2.2], [-2.66, 1.84]];
  const W = heavy ? 5.7 : 3.7;
  rig.add('rigPaint', Y, extrude(prof, W, 0.1 * s, q.lod === 0 ? 3 : 2), null);
  // side panels / armour seams
  const top = heavy ? 3.18 : 2.2;
  for (const sz of [-1, 1]) {
    rig.add('rigPaint', Y, bbox(3.0 * s, 0.05, 0.05, 0.02), mat(-0.45 * s, top * 0.62, sz * (W / 2 + 0.01)));
    rig.add('rigPlain', Y, bbox(2.6 * s, 0.2 * s, 0.03, 0.01), mat(-0.6 * s, top * 0.45, sz * (W / 2 + 0.012)), { tint: c.accent });
    // side door
    rig.add('rigPaint', Y, bbox(0.75 * s, 1.15 * s, 0.06, 0.04), mat(-1.6 * s, top * 0.5, sz * (W / 2 + 0.02)));
    rig.add('rigSteel', Y, bbox(0.06, 0.25, 0.06, 0.02), mat(-1.3 * s, top * 0.5, sz * (W / 2 + 0.06)));
    // lifting eyes
    rig.add('rigSteel', Y, torus(0.08 * s, 0.025 * s, 6, 12), mat(1.0 * s, top + 0.06, sz * (W / 2 - 0.25)));
    rig.add('rigSteel', Y, torus(0.08 * s, 0.025 * s, 6, 12), mat(-2.2 * s, top + 0.06, sz * (W / 2 - 0.25)));
  }
  // roof: hatches, commander's cupola, periscopes, vents, rails
  roofHatch(c, Y, -1.1 * s, top, 0.85 * s, 0.34 * s);
  roofHatch(c, Y, -1.1 * s, top, -0.85 * s, 0.34 * s);
  rig.add('rigPaint', Y, lathe([[0.5 * s, 0], [0.5 * s, 0.32 * s], [0.42 * s, 0.42 * s], [0, 0.44 * s]], q.seg(24)), mat(0.3 * s, top, -1.05 * s));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    rig.add('rigSteel', Y, bbox(0.08, 0.06, 0.12, 0.015), mat(0.3 * s + Math.cos(a) * 0.48 * s, top + 0.22 * s, -1.05 * s + Math.sin(a) * 0.48 * s, 0, -a, 0));
  }
  rig.add('rigPaint', Y, bbox(0.55, 0.32, 0.4, 0.06, q.bs), mat(0.6 * s, top + 0.14, 1.15 * s));
  rig.add('rigSteel', Y, bbox(0.05, 0.12, 0.3, 0.015), mat(0.88 * s, top + 0.16, 1.15 * s), { tint: DARK });
  rig.add('rigPaint', Y, ccyl(0.16, 0.36, q.seg(14), 0.03), mat(-2.0 * s, top + 0.18, 0));
  rig.add('rigPaint', Y, ccyl(0.26, 0.06, q.seg(14), 0.02), mat(-2.0 * s, top + 0.38, 0));
  const ry = top + 0.18;
  const rx0 = -2.3 * s;
  const rx1 = 0.9 * s;
  for (const sz of [-1, 1]) {
    const zz = sz * (W / 2 - 0.12);
    handRail(c, Y, [V3(rx0, top, zz), V3(rx0, ry, zz), V3(rx1, ry, zz), V3(rx1, top, zz)]);
  }
  if (heavy) {
    // optical rangefinder arms across the rear roof
    rig.add('rigPaint', Y, ccyl(0.32, 7.4, q.seg(20), 0.05), alongZ(-1.9, top + 0.42, 0));
    for (const sz of [-1, 1]) {
      rig.add('rigPaint', Y, lathe([[0.32, 0], [0.42, 0.08], [0.42, 0.5], [0.3, 0.62], [0, 0.62]], q.seg(20)), mat(-1.9, top + 0.42, sz * 3.7, sz > 0 ? HALF_PI : -HALF_PI, 0, 0));
      rig.add('rigSteel', Y, bbox(0.3, 0.3, 0.03, 0.01), mat(-1.9, top + 0.42, sz * 4.33), { tint: [0.05, 0.08, 0.1] });
    }
    rig.add('rigPaint', Y, bbox(1.1, 0.5, 1.2, 0.1, q.bs), mat(-1.9, top + 0.22, 0));
  }
  // rear ammunition hoist trunk
  rig.add('rigPaint', Y, bbox(0.8 * s, 1.0 * s, 1.5 * s, 0.1, q.bs), mat(prof[prof.length - 1][0] - 0.25 * s, top * 0.5, 0));
  // pitch: mantlet + barrels
  const P = rig.bone(Y, heavy ? 2.95 : 1.98, heavy ? 1.78 : 1.2, 0);
  rig.add('rigPaint', P, bbox(0.75 * s, 1.08 * s, W * 0.72, 0.2 * s, q.bs), mat(0.22 * s, 0, 0));
  const it = inst(slot, heavy ? 'heavyGun' : 'coastalGun', B, Y, P, {
    elevMin: -0.08,
    elevMax: heavy ? 0.78 : 0.7,
    rest: 0.02,
    yawRate: heavy ? 0.55 : 0.85,
    pitchRate: heavy ? 0.45 : 0.7,
    recoil: heavy ? 0.85 : 0.55,
    salvo: true,
  });
  const L = heavy ? 10.2 : 6.1;
  const st: [number, number][] = heavy
    ? [[0, 0.42], [0.7, 0.42], [0.78, 0.38], [2.6, 0.36], [2.7, 0.33], [9.4, 0.25], [9.55, 0.29], [10.2, 0.29]]
    : [[0, 0.27], [0.5, 0.27], [0.56, 0.24], [1.5, 0.23], [1.58, 0.21], [5.3, 0.165], [5.38, 0.2], [6.1, 0.2]];
  const bore = heavy ? 0.16 : 0.09;
  for (let i = 0; i < nb; i++) {
    const z = (i - (nb - 1) / 2) * spacing * (heavy ? 1 : 2) * (heavy ? 1 : 1);
    const zz = heavy ? z : (i === 0 ? -spacing : spacing);
    // mantlet collar
    rig.add('rigPaint', P, lathe([[0.4 * s, 0], [0.42 * s, 0.1], [0.36 * s, 0.55 * s], [0, 0.6 * s]], q.seg(24)), alongX(0.45 * s, 0, zz));
    const Bi = rig.bone(P, 0.55 * s, 0, zz);
    rig.add('rigPaint', Bi, barrel(st, bore, 0.45 * s, q.seg(heavy ? 32 : 24)), alongX(0, 0, 0));
    // muzzle brake ports
    if (!heavy) {
      for (const sz of [-1, 1]) rig.add('rigSteel', Bi, bbox(0.3, 0.13, 0.05, 0.015), mat(L - 0.38, 0, sz * 0.18), { tint: DARK });
    }
    // canvas blast bag at the mantlet
    rig.add('rigPlain', Bi, ribbed(0.0, 0.5 * s, 0.3 * s, 0.03 * s, 0.12 * s, q.seg(20)), alongX(-0.05, 0, 0), { tint: CANVAS });
    it.barrels.push(Bi);
    it.barrelRest.push(0.55 * s);
    it.muzzleBone.push(Bi);
    it.muzzleLocal.push(new THREE.Vector3(L, 0, 0));
  }
  return it;
}

// ─────────────────────────────────────────────────────────────── AA gun (twin rapid fire)

function aaGun(c: TurretBuildCtx, slot: number, B: number): TurretInst {
  const { rig, q } = c;
  rig.add('rigPaint', B, ccyl(0.95, 0.16, q.seg(32), 0.04), mat(0, 0.08, 0));
  rig.add('rigPaint', B, ccyl(0.62, 0.8, q.seg(28), 0.05, 0.55), mat(0, 0.56, 0));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    rig.add('rigSteel', B, ccyl(0.04, 0.08, 8, 0.01), mat(Math.cos(a) * 0.82, 0.19, Math.sin(a) * 0.82));
  }
  const Y = rig.bone(B, 0, 0, 0);
  rig.add('rigSteel', Y, ccyl(1.3, 0.12, q.seg(40), 0.03), mat(0, 1.0, 0));
  // side frames (trunnion plates)
  const plate: [number, number][] = [[-0.62, 1.04], [0.7, 1.04], [0.48, 1.98], [-0.28, 1.98], [-0.5, 1.6]];
  for (const sz of [-1, 1]) {
    rig.add('rigPaint', Y, extrude(plate, 0.1, 0.025, 1), mat(0, 0, sz * 0.66));
    rig.add('rigSteel', Y, ccyl(0.13, 0.08, q.seg(16), 0.02), alongZ(0.08, 1.65, sz * 0.73));
    // ready-use ammunition boxes
    rig.add('rigPaint', Y, bbox(0.55, 0.42, 0.32, 0.04, q.bs), mat(-0.62, 1.32, sz * 0.98));
    rig.add('rigSteel', Y, bbox(0.5, 0.04, 0.28, 0.01), mat(-0.62, 1.55, sz * 0.98));
  }
  // gunner seats + sight post
  for (const sz of [-1, 1]) {
    rig.add('rigSteel', Y, ccyl(0.03, 0.55, 8, 0.01), mat(-0.75, 1.34, sz * 0.42));
    rig.add('rigPlain', Y, bbox(0.32, 0.06, 0.3, 0.025), mat(-0.75, 1.62, sz * 0.42), { tint: [0.12, 0.12, 0.12] });
  }
  // fire-control radar dish on a mast
  rig.add('rigSteel', Y, ccyl(0.04, 0.9, 8, 0.01), mat(-0.9, 1.5, 0));
  rig.add('rigPlain', Y, sphere(0.34, q.seg(20), q.seg(10), Math.PI * 0.32), mat(-0.82, 2.0, 0, 0, 0, -HALF_PI), { tint: [0.82, 0.84, 0.84] });
  rig.add('rigSteel', Y, ccyl(0.025, 0.36, 6, 0.008), mat(-0.62, 2.0, 0, 0, 0, HALF_PI));
  const P = rig.bone(Y, 0.08, 1.65, 0);
  rig.add('rigPaint', P, bbox(1.5, 0.36, 0.92, 0.08, q.bs), mat(0.2, 0, 0));
  rig.add('rigPaint', P, bbox(0.7, 0.3, 0.5, 0.06, q.bs), mat(-0.45, -0.22, 0));
  // shield plate in front of the cradle
  rig.add('rigPaint', P, bbox(0.06, 0.62, 1.12, 0.03), mat(0.95, 0.06, 0, 0, 0, -0.12));
  const it = inst(slot, 'aaGun', B, Y, P, {
    elevMin: -0.1,
    elevMax: 1.45,
    rest: 0.28,
    yawRate: 1.7,
    pitchRate: 1.4,
    recoil: 0.14,
    salvo: false,
  });
  for (const sz of [-1, 1]) {
    // recuperator under each barrel
    rig.add('rigSteel', P, ccyl(0.06, 1.1, q.seg(12), 0.015), alongX(0.4, -0.16, sz * 0.27));
    const Bi = rig.bone(P, 0.95, 0.07, sz * 0.27);
    rig.add('rigSteel', Bi, ribbed(0, 1.15, 0.085, 0.018, 0.09, q.seg(14)), alongX(0, 0, 0));
    rig.add(
      'rigSteel',
      Bi,
      barrel([[0, 0.055], [1.1, 0.055], [2.85, 0.05], [2.9, 0.07], [3.12, 0.08]], 0.03, 0.2, q.seg(14)),
      alongX(0, 0, 0),
    );
    it.barrels.push(Bi);
    it.barrelRest.push(0.95);
    it.muzzleBone.push(Bi);
    it.muzzleLocal.push(new THREE.Vector3(3.12, 0, 0));
  }
  return it;
}

// ─────────────────────────────────────────────────────────────── CIWS (radome + gatling)

function ciws(c: TurretBuildCtx, slot: number, B: number): TurretInst {
  const { rig, q } = c;
  rig.add('rigPaint', B, ccyl(0.95, 0.16, q.seg(32), 0.04), mat(0, 0.08, 0));
  rig.add('rigPaint', B, ccyl(0.75, 0.86, q.seg(28), 0.05), mat(0, 0.59, 0));
  const Y = rig.bone(B, 0, 0, 0);
  rig.add('rigPaint', Y, ccyl(0.9, 0.12, q.seg(32), 0.03), mat(0, 1.08, 0));
  rig.add('rigPaint', Y, bbox(1.45, 0.95, 1.3, 0.12, q.bs), mat(-0.15, 1.6, 0));
  for (const sz of [-1, 1]) {
    rig.add('rigPaint', Y, bbox(0.6, 0.55, 0.04, 0.02), mat(-0.25, 1.6, sz * 0.66));
    rig.add('rigSteel', Y, bbox(0.05, 0.14, 0.03, 0.01), mat(-0.02, 1.6, sz * 0.69));
  }
  // radome (white, slightly pinched), sits on the mount
  rig.add(
    'rigPlain',
    Y,
    lathe(
      [[0, 2.06], [0.6, 2.06], [0.64, 2.12], [0.64, 2.62], [0.6, 2.86], [0.5, 3.04], [0.34, 3.16], [0.16, 3.22], [0, 3.24]],
      q.seg(32),
    ),
    mat(-0.3, 0, 0),
    { tint: [0.86, 0.87, 0.86] },
  );
  rig.add('rigPlain', Y, torus(0.62, 0.035, 6, q.seg(32)), mat(-0.3, 2.1, 0, HALF_PI, 0, 0), { tint: c.accent });
  const P = rig.bone(Y, 0.5, 1.55, 0);
  rig.add('rigSteel', P, bbox(0.85, 0.42, 0.5, 0.06, q.bs), mat(0.15, 0, 0));
  rig.add('rigPaint', P, bbox(0.55, 0.5, 0.3, 0.05, q.bs), mat(0.0, -0.2, 0.42));
  const S = rig.bone(P, 0.62, 0, 0);
  const it = inst(slot, 'ciws', B, Y, P, {
    elevMin: -0.35,
    elevMax: 1.45,
    rest: 0.12,
    yawRate: 2.4,
    pitchRate: 2.0,
    recoil: 0,
    salvo: true,
    spin: S,
  });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    rig.add('rigSteel', S, ccyl(0.032, 1.95, q.seg(10), 0.01), alongX(0.98, Math.cos(a) * 0.105, Math.sin(a) * 0.105));
  }
  rig.add('rigSteel', S, ccyl(0.05, 2.0, q.seg(10), 0.01), alongX(1.0, 0, 0));
  for (const x of [0.35, 1.25, 1.88]) rig.add('rigSteel', S, ccyl(0.16, 0.07, q.seg(18), 0.02), alongX(x, 0, 0));
  rig.add('rigSteel', S, lathe([[0.15, 0], [0.18, 0.05], [0.18, 0.22], [0, 0.22]], q.seg(18)), alongX(-0.1, 0, 0));
  it.muzzleBone.push(S);
  it.muzzleLocal.push(new THREE.Vector3(1.98, 0, 0));
  return it;
}

// ─────────────────────────────────────────────────────────────── box missile launcher

function missileBattery(c: TurretBuildCtx, slot: number, B: number): TurretInst {
  const { rig, q } = c;
  rig.add('rigPaint', B, ccyl(1.15, 0.18, q.seg(36), 0.05), mat(0, 0.09, 0));
  rig.add('rigPaint', B, ccyl(0.85, 0.72, q.seg(32), 0.05), mat(0, 0.54, 0));
  const Y = rig.bone(B, 0, 0, 0);
  rig.add('rigSteel', Y, ccyl(1.45, 0.18, q.seg(40), 0.04), mat(0, 0.99, 0));
  const bracket: [number, number][] = [[-0.9, 1.08], [0.9, 1.08], [0.45, 2.15], [-0.35, 2.15]];
  for (const sz of [-1, 1]) {
    rig.add('rigPaint', Y, extrude(bracket, 0.2, 0.04, 1), mat(0, 0, sz * 1.32));
    rig.add('rigSteel', Y, ccyl(0.2, 0.16, q.seg(16), 0.03), alongZ(0, 1.85, sz * 1.46));
  }
  // cable conduit + electronics box
  rig.add('rigPaint', Y, bbox(0.9, 0.6, 0.7, 0.06, q.bs), mat(-0.95, 1.42, 0));
  handRail(c, Y, [V3(-0.6, 1.2, 0.2), V3(-0.3, 1.5, 0.5), V3(0, 1.75, 0.9)], 0.05);
  const P = rig.bone(Y, 0, 1.85, 0);
  const it = inst(slot, 'missileBattery', B, Y, P, {
    elevMin: 0.05,
    elevMax: 1.2,
    rest: 0.42,
    yawRate: 1.0,
    pitchRate: 0.6,
    recoil: 0,
    salvo: true,
  });
  const LX = 4.1;
  rig.add('rigPaint', P, bbox(LX, 1.5, 2.36, 0.1, q.bs), mat(0.35, 0.32, 0));
  // stiffening ribs and rear exhaust grille
  for (let i = 0; i < 5; i++) {
    for (const sz of [-1, 1]) rig.add('rigPaint', P, bbox(0.07, 1.42, 0.05, 0.02), mat(-1.4 + i * 0.85, 0.32, sz * 1.2));
  }
  rig.add('rigSteel', P, bbox(0.05, 1.3, 2.1, 0.02), mat(0.35 - LX / 2 - 0.02, 0.32, 0), { tint: DARK });
  for (let i = 0; i < 6; i++) rig.add('rigSteel', P, bbox(0.07, 0.04, 2.0, 0.01), mat(0.35 - LX / 2 - 0.05, -0.2 + i * 0.2, 0));
  // front face: 2 x 4 cells with frangible covers
  const fx = 0.35 + LX / 2;
  rig.add('rigPlain', P, bbox(0.04, 1.42, 2.28, 0.02), mat(fx + 0.01, 0.32, 0), { tint: c.accent });
  for (let r = 0; r < 2; r++) {
    for (let k = 0; k < 4; k++) {
      const y = 0.32 + (r - 0.5) * 0.66;
      const z = (k - 1.5) * 0.53;
      rig.add('rigPlain', P, bbox(0.05, 0.56, 0.46, 0.03), mat(fx + 0.04, y, z), { tint: [0.72, 0.72, 0.68] });
      rig.add('rigSteel', P, ccyl(0.05, 0.03, 10, 0.01), alongX(fx + 0.06, y, z), { tint: DARK });
      it.muzzleBone.push(P);
      it.muzzleLocal.push(new THREE.Vector3(fx + 0.2, y, z));
    }
  }
  return it;
}

// ─────────────────────────────────────────────────────────────── torpedo door

/** Torpedo tube: armoured hinged door set in the face at local x = faceX. */
function torpedoTube(c: TurretBuildCtx, slot: number, B: number, faceX: number): TurretInst {
  const { rig, q } = c;
  rig.add('rigSteel', B, ccyl(0.48, faceX - 0.25, q.seg(24), 0.03), alongX(0.2, 0, 0));
  rig.add('rigSteel', B, lathe([[0.46, 0], [0.56, 0.06], [0.56, 0.24], [0.4, 0.3], [0, 0.3]], q.seg(24)), alongX(faceX - 0.32, 0, 0));
  const Y = rig.bone(B, 0, 0, 0);
  const P = rig.bone(Y, 0, 0, 0);
  const D = rig.bone(P, faceX + 0.08, 0.78, 0);
  rig.add('rigPaint', D, bbox(0.16, 1.5, 1.5, 0.06, q.bs), mat(0.02, -0.76, 0));
  for (const z of [-0.5, 0, 0.5]) rig.add('rigPaint', D, bbox(0.06, 1.3, 0.1, 0.02), mat(0.12, -0.76, z));
  rig.add('rigSteel', D, ccyl(0.07, 1.6, q.seg(12), 0.02), alongZ(0, 0, 0));
  rig.add('rigPlain', D, bbox(0.03, 0.12, 1.4, 0.01), mat(0.11, -1.36, 0), { tint: c.accent });
  const it = inst(slot, 'torpedoTube', B, Y, P, { elevMin: 0, elevMax: 0, rest: 0, recoil: 0, salvo: true, door: D });
  it.muzzleBone.push(B);
  it.muzzleLocal.push(new THREE.Vector3(faceX + 0.4, 0, 0));
  return it;
}

/**
 * Build one turret on the rig at fortress-space position `pos`, facing `facing` (Y rotation; 0 = +X).
 * `faceX` (torpedo only): distance from the slot to the outer face along the facing.
 */
export function buildTurret(c: TurretBuildCtx, slot: number, kind: FortressTurretKind, pos: THREE.Vector3, facing: number, faceX = 4.6): TurretInst {
  const B = c.rig.bone(0, pos.x, pos.y, pos.z, facing);
  switch (kind) {
    case 'coastalGun':
      return coastalGun(c, slot, B, false);
    case 'heavyGun':
      return coastalGun(c, slot, B, true);
    case 'aaGun':
      return aaGun(c, slot, B);
    case 'ciws':
      return ciws(c, slot, B);
    case 'missileBattery':
      return missileBattery(c, slot, B);
    case 'torpedoTube':
      return torpedoTube(c, slot, B, faceX);
  }
}

// ─────────────────────────────────────────────────────────────── animation state

const TAU = Math.PI * 2;
function wrap(a: number): number {
  a = ((a + Math.PI) % TAU + TAU) % TAU - Math.PI;
  return a;
}
function slew(cur: number, tgt: number, rate: number, dt: number): number {
  const d = tgt - cur;
  const m = rate * dt;
  if (Math.abs(d) <= m) return tgt;
  // ease in the last 10 %: slow down near the target
  const k = Math.min(1, Math.abs(d) / 0.15);
  return cur + Math.sign(d) * m * (0.35 + 0.65 * k);
}
function recoilCurve(t: number): number {
  if (t < 0) return 0;
  if (t < 0.045) return t / 0.045;
  return Math.exp(-(t - 0.045) * 7.5);
}

export class TurretSet {
  readonly items: (TurretInst | null)[] = [];
  private t = 0;
  /** Fortress destroyed: mounts are knocked askew, barrels droop, aiming is ignored. */
  private dead = false;
  private deadT = 0;
  /** Per slot: [tilt about X, tilt about Z, droop pitch, yaw offset] of the wrecked mount. */
  private readonly wreckPose: number[][] = [];

  constructor(
    private readonly rig: Rig,
    /** Rotation sense used when a turret swings to its own side (passes facing the camera). */
    private readonly yawSign: number,
  ) {}

  add(it: TurretInst): void {
    this.items[it.slot] = it;
    this.rig.bones[it.pitch].rotation.z = it.rest;
  }

  setActive(slot: number, on: boolean): void {
    const it = this.items[slot];
    if (!it) return;
    it.active = on;
    this.rig.bones[it.base].scale.setScalar(on ? 1 : 1e-4);
  }

  /** Destroyed state (collapse): wreck every mount; false restores the rest pose. */
  setDead(on: boolean): void {
    if (on === this.dead) return;
    this.dead = on;
    this.deadT = 0;
    for (const it of this.items) {
      if (!it) continue;
      const s = it.slot * 2.39996 + 0.7;
      const r = (k: number) => Math.sin(s * (k + 1) * 12.9898) * 0.5 + Math.cos(s * (k + 3) * 4.1414) * 0.5;
      const tube = it.kind === 'torpedoTube';
      this.wreckPose[it.slot] = [r(0) * 0.16, r(1) * 0.2, tube ? 0 : Math.max(it.elevMin, -0.14 - Math.abs(r(2)) * 0.1), tube ? 0 : r(3) * 0.6, it.tgtYaw];
      if (!on) {
        const b = this.rig.bones[it.base];
        b.rotation.x = 0;
        b.rotation.z = 0;
        it.tgtYaw = 0;
        it.tgtPitch = it.rest;
      }
    }
  }

  setAim(slot: number, aim: number, fired: number): void {
    const it = this.items[slot];
    if (!it || this.dead) return;
    const a = wrap(aim);
    const back = Math.abs(a) > HALF_PI;
    it.tgtYaw = it.kind === 'torpedoTube' ? 0 : back ? this.yawSign * Math.PI : 0;
    const e = back ? wrap(Math.PI - a) : a;
    it.tgtPitch = Math.min(it.elevMax, Math.max(it.elevMin, e));
    const f = Number.isFinite(fired) && fired >= 0 ? fired : 1e9;
    if (f < it.prevFired - 1e-4) {
      // a new shot since the last call
      const at = this.t - f;
      it.shots++;
      if (it.salvo) for (let i = 0; i < it.barrels.length; i++) it.fireT[i] = at;
      else if (it.barrels.length) it.fireT[it.shots % it.barrels.length] = at;
      it.lastShot = at;
    }
    it.prevFired = f;
  }

  update(dt: number): void {
    this.t += dt;
    const bones = this.rig.bones;
    if (this.dead) this.deadT += dt;
    for (const it of this.items) {
      if (!it || !it.active) continue;
      if (this.dead) {
        // knocked off its ring: tilt in over ~0.5 s, barrels sag, traverse drifts and stops
        const w = this.wreckPose[it.slot];
        const k = Math.min(1, this.deadT / 0.5);
        const e = k * k * (3 - 2 * k);
        bones[it.base].rotation.x = w[0] * e;
        bones[it.base].rotation.z = w[1] * e;
        it.tgtPitch = w[2];
        it.tgtYaw = w[4] + w[3] * e;
        it.lastShot = -1e9;
      }
      it.curYaw = slew(it.curYaw, it.tgtYaw, it.yawRate, dt);
      it.curPitch = slew(it.curPitch, it.tgtPitch, it.pitchRate, dt);
      bones[it.yaw].rotation.y = it.curYaw;
      bones[it.pitch].rotation.z = it.curPitch;
      for (let i = 0; i < it.barrels.length; i++) {
        bones[it.barrels[i]].position.x = it.barrelRest[i] - it.recoil * recoilCurve(this.t - it.fireT[i]);
      }
      if (it.spin >= 0) {
        const firing = this.t - it.lastShot < 0.4;
        it.spinVel += ((firing ? 55 : 0) - it.spinVel) * Math.min(1, dt * (firing ? 6 : 1.2));
        it.spinAng = (it.spinAng + it.spinVel * dt) % TAU;
        bones[it.spin].rotation.x = it.spinAng;
      }
      if (it.door >= 0) {
        const open = this.t - it.lastShot < 1.6;
        it.doorAng = slew(it.doorAng, open ? 1.25 : 0, open ? 3.5 : 1.2, dt);
        bones[it.door].rotation.z = it.doorAng;
      }
    }
  }

  muzzle(slot: number, index: number, outPos: THREE.Vector3, outDir?: THREE.Vector3): boolean {
    const it = this.items[slot];
    if (!it || !it.active || it.muzzleLocal.length === 0) return false;
    const n = it.muzzleLocal.length;
    const i = ((Math.floor(index) % n) + n) % n;
    const b = this.rig.bones[it.muzzleBone[i]];
    b.updateWorldMatrix(true, false);
    outPos.copy(it.muzzleLocal[i]).applyMatrix4(b.matrixWorld);
    if (outDir) outDir.set(1, 0, 0).transformDirection(b.matrixWorld);
    return true;
  }
}

export type { RigKey };
