/**
 * Weapon fits. Turrets create the node chain required by src/game/mounts.ts:
 *   yaw (kind 'yaw', mount m, rest rotation 0 = barrels toward +X)
 *     └ pitch (kind 'pitch', mount m, rotates about local +Z, + = muzzle up)
 *         └ barrel i (kind 'recoil', mount m, recoils along local −X)
 * Muzzle locators are placed at the barrel tips in the recoil node frame, direction +X.
 * Launchers / VLS / tubes are static geometry with muzzle locators at cells / tube mouths.
 */
import type { NodeCtx } from '../../geom/model';
import { box, cylinder, cylY, lathe, prism, rbox, sphere } from '../../geom/prims';
import { railing } from '../../geom/arrays';
import type { Ship, V3 } from './ship';

/** Lathe a barrel profile [r, x, …] along +X in the current frame. */
export function barrel(N: NodeCtx, prof: readonly number[], segs: number, mat = 'gunmetal'): void {
  N.push();
  N.rotZ(-Math.PI / 2);
  lathe(N.m(mat), prof, segs, { crease: 35 });
  N.pop();
}

interface TurretNodes {
  yaw: NodeCtx;
  pitch: NodeCtx;
  barrels: NodeCtx[];
}
function turretNodes(S: Ship, parent: NodeCtx, name: string, pos: V3, mount: number, pitchPos: V3, barrelPos: readonly V3[]): TurretNodes {
  const A = S.A;
  const yaw = A.node(`${name}.yaw`, parent.index, 'yaw', pos, { mount });
  const pitch = A.node(`${name}.pitch`, yaw.index, 'pitch', pitchPos, { mount });
  const barrels = barrelPos.map((p, i) => A.node(`${name}.barrel${i}`, pitch.index, 'recoil', p, { mount }));
  return { yaw, pitch, barrels };
}

/** Medium stealth gun (127 mm at s = 1, 76 mm-like at s ≈ 0.72). Returns the yaw node. */
export function stealthGun(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, mount: number, s = 1, short = false): NodeCtx {
  const D = S.D;
  const segs = D.pick(24, 12, 8);
  // fixed deck ring
  parent.push();
  parent.translate(x, y - 0.01 * s, z);
  cylY(parent.m('darkSteel'), 0.17 * s, 0.165 * s, 0.03 * s, segs, 2);
  parent.pop();
  const T = turretNodes(S, parent, name, [x, y + 0.02 * s, z], mount, [0.2 * s, 0.11 * s, 0], [[0, 0, 0]]);
  const Y = T.yaw;
  // faceted shield
  const poly = [-0.3, -0.16, 0.08, -0.16, 0.28, -0.07, 0.28, 0.07, 0.08, 0.16, -0.3, 0.16].map((v) => v * s);
  prism(Y.m('super'), poly, 0, 0.22 * s, { r: 0.012 * s, rs: D.bev(2), bevel: 0.014 * s, bs: D.bev(2), taper: 0.055 * s });
  // barrel slot in the nose
  rbox(Y.m('grating'), 0.255 * s, 0.11 * s, 0, 0.04 * s, 0.1 * s, 0.07 * s, 0.01 * s, D.bev(1));
  if (D.mid) {
    // roof hatch, vents, rear access door, ammunition hoist hood
    rbox(Y.m('super'), -0.12 * s, 0.225 * s, 0.04 * s, 0.1 * s, 0.012 * s, 0.07 * s, 0.004 * s, D.bev(1));
    rbox(Y.m('super'), -0.2 * s, 0.11 * s, -0.152 * s, 0.07 * s, 0.11 * s, 0.01 * s, 0.003 * s, D.bev(1));
    rbox(Y.m('darkSteel'), 0.02 * s, 0.228 * s, -0.05 * s, 0.03 * s, 0.01 * s, 0.03 * s, 0.003 * s, D.bev(1));
  }
  // mantlet on the pitch node
  rbox(T.pitch.m('super'), 0.03 * s, 0, 0, 0.08 * s, 0.07 * s, 0.06 * s, 0.012 * s, D.bev(2));
  const L = (short ? 0.42 : 0.64) * s;
  const r0 = 0.02 * s;
  const prof = short
    ? [0, -0.02 * s, r0 * 1.1, -0.02 * s, r0, 0.05 * s, r0 * 0.75, 0.08 * s, r0 * 0.62, L - 0.09 * s, r0 * 0.95, L - 0.085 * s, r0 * 0.95, L - 0.01 * s, r0 * 0.7, L, r0 * 0.38, L]
    : [0, -0.02 * s, r0 * 1.15, -0.02 * s, r0 * 1.15, 0.06 * s, r0 * 0.8, 0.075 * s, r0 * 0.72, 0.3 * s, r0 * 0.88, 0.33 * s, r0 * 0.88, 0.4 * s, r0 * 0.66, 0.43 * s, r0 * 0.6, L - 0.02 * s, r0 * 0.72, L - 0.012 * s, r0 * 0.72, L, r0 * 0.4, L];
  const B = T.barrels[0];
  barrel(B, prof, segs);
  B.push();
  B.translate(L - 0.002 * s, 0, 0);
  B.rotZ(-Math.PI / 2);
  cylY(B.m('soot'), r0 * 0.4, r0 * 0.4, 0.003 * s, segs, 2);
  B.pop();
  S.A.muzzle(mount, B, [L, 0, 0], [1, 0, 0]);
  return Y;
}

/** 30 mm autocannon on a pedestal with an EO sight. */
export function autocannon(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, mount: number, s = 1): void {
  const D = S.D;
  const segs = D.pick(16, 10, 6);
  parent.push();
  parent.translate(x, y, z);
  lathe(parent.m('super'), [0.06 * s, 0, 0.055 * s, 0.035 * s, 0.045 * s, 0.05 * s, 0, 0.05 * s], segs, { crease: 40 });
  parent.pop();
  const T = turretNodes(S, parent, name, [x, y + 0.05 * s, z], mount, [0.01 * s, 0.05 * s, 0], [[0.02 * s, 0, 0]]);
  rbox(T.yaw.m('super'), 0, 0.03 * s, 0, 0.1 * s, 0.06 * s, 0.09 * s, 0.012 * s, D.bev(2));
  // EO sight box on the side
  rbox(T.yaw.m('super'), -0.01 * s, 0.07 * s, 0.065 * s, 0.05 * s, 0.035 * s, 0.03 * s, 0.006 * s, D.bev(1));
  if (D.mid) rbox(T.yaw.m('glass'), 0.016 * s, 0.072 * s, 0.065 * s, 0.003 * s, 0.018 * s, 0.018 * s, 0.002 * s, 0);
  rbox(T.pitch.m('super'), 0.02 * s, 0, 0, 0.11 * s, 0.045 * s, 0.06 * s, 0.01 * s, D.bev(2));
  const L = 0.27 * s;
  const r = 0.0065 * s;
  barrel(T.barrels[0], [0, 0, r * 1.6, 0, r * 1.6, 0.05 * s, r, 0.06 * s, r, L - 0.03 * s, r * 1.35, L - 0.028 * s, r * 1.35, L, r * 0.55, L], segs);
  S.A.muzzle(mount, T.barrels[0], [L, 0, 0], [1, 0, 0]);
}

/** Heavy triple turret (battleship main battery). Barbette from deck up to y. */
export function heavyTriple(S: Ship, parent: NodeCtx, name: string, x: number, yDeck: number, y: number, z: number, mount: number, s = 1): NodeCtx {
  const D = S.D;
  const segs = D.pick(40, 20, 10);
  // barbette (static)
  parent.push();
  parent.translate(x, yDeck - 0.02, z);
  lathe(parent.m('super'), [0.6 * s, 0, 0.6 * s, y - yDeck + 0.02, 0.57 * s, y - yDeck + 0.04, 0, y - yDeck + 0.04], segs, { crease: 40 });
  parent.pop();
  const bz = 0.27 * s;
  const T = turretNodes(S, parent, name, [x, y, z], mount, [0.8 * s, 0.17 * s, 0], [
    [0, 0, -bz],
    [0, 0, 0],
    [0, 0, bz],
  ]);
  const Y = T.yaw;
  const poly = [-0.78, -0.58, 0.48, -0.6, 0.94, -0.36, 0.94, 0.36, 0.48, 0.6, -0.78, 0.58].map((v) => v * s);
  prism(Y.m('super'), poly, 0.0, 0.4 * s, { r: 0.03 * s, rs: D.bev(3), bevel: 0.03 * s, bs: D.bev(3), taper: 0.09 * s });
  // ports for the barrels (dark recesses in the face)
  for (const zz of [-bz, 0, bz]) rbox(Y.m('grating'), 0.9 * s, 0.17 * s, zz, 0.06 * s, 0.14 * s, 0.13 * s, 0.02 * s, D.bev(1));
  if (D.mid) {
    // rangefinder hoods / sensor ears, roof hatches, periscope hoods, ventilators
    for (const side of [1, -1]) {
      rbox(Y.m('super'), -0.45 * s, 0.33 * s, side * 0.58 * s, 0.26 * s, 0.14 * s, 0.14 * s, 0.03 * s, D.bev(2));
      if (D.hi) rbox(Y.m('glass'), -0.32 * s, 0.34 * s, side * 0.58 * s, 0.005 * s, 0.05 * s, 0.07 * s, 0.002, 0);
    }
    rbox(Y.m('super'), -0.3 * s, 0.415 * s, 0, 0.3 * s, 0.03 * s, 0.4 * s, 0.01 * s, D.bev(1));
    if (D.hi) {
      for (const zz of [-0.32, 0.32]) rbox(Y.m('super'), 0.25 * s, 0.415 * s, zz * s, 0.12 * s, 0.035 * s, 0.1 * s, 0.012 * s, 2);
      for (const zz of [-0.15, 0.15]) cylinder(Y.m('darkSteel'), -0.62 * s, 0.4 * s, zz * s, -0.62 * s, 0.47 * s, zz * s, 0.018 * s, 0.018 * s, 10, 2);
      railing(Y, [-0.7 * s, 0.4 * s, -0.4 * s, -0.7 * s, 0.4 * s, 0.4 * s], { h: 0.07, spacing: 0.1 });
    }
  }
  const L = 1.95 * s;
  const r0 = 0.06 * s;
  for (const B of T.barrels) {
    // blast bag where the barrel leaves the face
    if (D.mid) {
      B.push();
      B.rotZ(-Math.PI / 2);
      lathe(B.m('canvas'), [r0 * 1.7, 0.08 * s, r0 * 1.95, 0.11 * s, r0 * 1.7, 0.14 * s, r0 * 1.85, 0.17 * s, r0 * 1.4, 0.21 * s, r0 * 1.02, 0.23 * s], segs >> 1, { crease: 60 });
      B.pop();
    }
    barrel(B, [0, 0, r0 * 1.2, 0, r0 * 1.2, 0.2 * s, r0, 0.24 * s, r0 * 0.96, 0.6 * s, r0 * 0.78, 0.66 * s, r0 * 0.68, L - 0.08 * s, r0 * 0.74, L - 0.05 * s, r0 * 0.74, L, r0 * 0.42, L], segs);
    B.push();
    B.translate(L - 0.002, 0, 0);
    B.rotZ(-Math.PI / 2);
    cylY(B.m('soot'), r0 * 0.43, r0 * 0.43, 0.004, segs >> 1, 2);
    B.pop();
    S.A.muzzle(mount, B, [L, 0, 0], [1, 0, 0]);
  }
  return Y;
}

/** Twin dual-purpose secondary turret. */
export function twinDP(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, mount: number, s = 1): void {
  const D = S.D;
  const segs = D.pick(18, 10, 6);
  parent.push();
  parent.translate(x, y - 0.02, z);
  cylY(parent.m('super'), 0.2 * s, 0.2 * s, 0.04 * s, segs, 2);
  parent.pop();
  const T = turretNodes(S, parent, name, [x, y + 0.02 * s, z], mount, [0.2 * s, 0.1 * s, 0], [
    [0, 0, -0.06 * s],
    [0, 0, 0.06 * s],
  ]);
  const poly = [-0.26, -0.19, 0.1, -0.19, 0.27, -0.1, 0.27, 0.1, 0.1, 0.19, -0.26, 0.19].map((v) => v * s);
  prism(T.yaw.m('super'), poly, 0, 0.19 * s, { r: 0.012 * s, rs: D.bev(2), bevel: 0.014 * s, bs: D.bev(2), taper: 0.05 * s });
  rbox(T.yaw.m('grating'), 0.25 * s, 0.1 * s, 0, 0.03 * s, 0.07 * s, 0.2 * s, 0.01 * s, D.bev(1));
  if (D.mid) rbox(T.yaw.m('super'), -0.1 * s, 0.2 * s, 0, 0.12 * s, 0.025 * s, 0.14 * s, 0.008 * s, D.bev(1));
  const L = 0.55 * s;
  const r0 = 0.016 * s;
  for (const B of T.barrels) {
    barrel(B, [0, -0.02 * s, r0 * 1.3, -0.02 * s, r0 * 1.3, 0.06 * s, r0, 0.08 * s, r0 * 0.85, L - 0.04 * s, r0 * 1.05, L - 0.035 * s, r0 * 1.05, L, r0 * 0.45, L], segs);
    S.A.muzzle(mount, B, [L, 0, 0], [1, 0, 0]);
  }
}

/** Close-in weapon system: squat sensor turret + 6-barrel gatling. */
export function ciws(S: Ship, parent: NodeCtx, name: string, x: number, y: number, z: number, mount: number, s = 1): void {
  const D = S.D;
  const segs = D.pick(20, 12, 6);
  parent.push();
  parent.translate(x, y, z);
  lathe(parent.m('super'), [0.085 * s, 0, 0.085 * s, 0.05 * s, 0.07 * s, 0.06 * s, 0, 0.06 * s], segs, { crease: 40 });
  parent.pop();
  const T = turretNodes(S, parent, name, [x, y + 0.06 * s, z], mount, [0.02 * s, 0.075 * s, 0], [[0.03 * s, 0, 0]]);
  const Y = T.yaw;
  // body
  prism(Y.m('super'), [-0.09, -0.07, 0.05, -0.07, 0.08, -0.04, 0.08, 0.04, 0.05, 0.07, -0.09, 0.07].map((v) => v * s), 0, 0.1 * s, {
    r: 0.01 * s,
    rs: D.bev(2),
    bevel: 0.01 * s,
    bs: D.bev(2),
    taper: 0.015 * s,
  });
  // sensor pod above with a small dome
  rbox(Y.m('super'), -0.03 * s, 0.135 * s, 0, 0.07 * s, 0.07 * s, 0.075 * s, 0.015 * s, D.bev(2));
  Y.push();
  Y.translate(-0.03 * s, 0.17 * s, 0);
  lathe(Y.m('radome'), [0.036 * s, 0, 0.036 * s, 0.03 * s, 0.026 * s, 0.05 * s, 0, 0.058 * s], segs, { crease: 70 });
  Y.pop();
  if (D.mid) rbox(Y.m('darkSteel'), -0.06 * s, 0.06 * s, 0.075 * s, 0.06 * s, 0.05 * s, 0.02 * s, 0.006 * s, D.bev(1));
  // gun body + barrel cluster
  rbox(T.pitch.m('gunmetal'), -0.01 * s, 0, 0, 0.09 * s, 0.045 * s, 0.045 * s, 0.01 * s, D.bev(1));
  const B = T.barrels[0];
  const L = 0.2 * s;
  const n = D.pick(6, 6, 0);
  const rb = 0.0045 * s;
  const rc = 0.011 * s;
  const bs = D.pick(8, 5, 4);
  if (n) {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      cylinder(B.m('gunmetal'), 0, Math.cos(a) * rc, Math.sin(a) * rc, L, Math.cos(a) * rc, Math.sin(a) * rc, rb, rb, bs, 2);
    }
    B.push();
    B.translate(L * 0.72, 0, 0);
    B.rotZ(-Math.PI / 2);
    cylY(B.m('gunmetal'), rc * 1.55, rc * 1.55, 0.012 * s, bs * 2, 3);
    B.pop();
  } else {
    barrel(B, [rc * 1.4, 0, rc * 1.4, L, 0, L], 6);
  }
  S.A.muzzle(mount, B, [L, 0, 0], [1, 0, 0]);
}

/** Flush vertical launch cells: grid cols (along X) × rows (along Z) at deck height. */
export function vls(S: Ship, N: NodeCtx, x: number, z: number, cols: number, rows: number, cell: number, mount = -1, muzzles = 0): void {
  const D = S.D;
  const y = S.deckY(x, z);
  const W = cols * cell + 0.04;
  const Dz = rows * cell + 0.04;
  rbox(N.m('darkSteel'), x, y + 0.004, z, W, 0.012, Dz, 0.004, D.bev(1));
  const hw = cell * 0.86;
  const picks: number[] = [];
  if (mount >= 0 && muzzles > 0) {
    const total = cols * rows;
    for (let k = 0; k < muzzles; k++) picks.push(Math.floor(((k + 0.5) * total) / muzzles));
  }
  let idx = 0;
  for (let i = 0; i < cols; i++) {
    for (let j = 0; j < rows; j++) {
      const cx = x - (cols * cell) / 2 + cell * (i + 0.5);
      const cz = z - (rows * cell) / 2 + cell * (j + 0.5);
      if (D.lod < 2) {
        rbox(N.m('deck'), cx, y + 0.012, cz, hw, 0.006, hw, 0.004, D.bev(1));
        if (D.hi) box(N.m('darkSteel'), cx - hw * 0.42, y + 0.016, cz, 0.006, 0.004, hw * 0.7);
      }
      if (picks.includes(idx)) S.A.muzzle(mount, N, [cx, y + 0.02, cz], [0, 1, 0]);
      idx++;
    }
  }
  if (D.lod === 2) rbox(N.m('deck'), x, y + 0.012, z, W - 0.02, 0.006, Dz - 0.02, 0.004, 0);
}

/** Angled anti-ship missile canisters (2 × 2 stack per rack) on a frame. Optional muzzles. */
export function canisterRack(S: Ship, N: NodeCtx, x: number, y: number, z: number, rotY: number, elev: number, mount = -1, len = 0.62): void {
  const D = S.D;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  // support frame
  const b = N.m('steel');
  for (const zz of [-0.075, 0.075]) {
    box(b, -len * 0.3, 0.04, zz, 0.025, 0.08, 0.02);
    box(b, len * 0.25, 0.04 + Math.tan(elev) * len * 0.55 * 0.5, zz, 0.025, 0.08 + Math.tan(elev) * len * 0.55, 0.02);
  }
  N.push();
  N.translate(-len * 0.45, 0.085, 0);
  N.rotZ(elev);
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 2; c++) {
      const cy = r * 0.078;
      const cz = (c - 0.5) * 0.078;
      rbox(N.m('panel'), len / 2, cy, cz, len, 0.072, 0.072, 0.008, D.bev(2));
      if (D.mid) {
        rbox(N.m('darkSteel'), len + 0.004, cy, cz, 0.012, 0.064, 0.064, 0.006, D.bev(1));
        rbox(N.m('darkSteel'), -0.004, cy, cz, 0.012, 0.064, 0.064, 0.006, D.bev(1));
      }
      if (D.hi) for (const t of [0.2, 0.5, 0.8]) box(N.m('panel'), len * t, cy, cz, 0.012, 0.076, 0.076);
      if (mount >= 0) S.A.muzzle(mount, N, [len + 0.012, cy, cz], [1, 0, 0]);
    }
  }
  N.pop();
  N.pop();
}

/** Trainable box launcher (cols × rows cells) on a pedestal; elev = fixed elevation. */
export function boxLauncher(S: Ship, N: NodeCtx, x: number, y: number, z: number, rotY: number, cols: number, rows: number, cell: number, len: number, elev: number, mount = -1): void {
  const D = S.D;
  const segs = D.pick(16, 10, 6);
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  lathe(N.m('super'), [cell * 1.6, 0, cell * 1.4, cell * 0.9, cell * 1.2, cell * 1.0, 0, cell * 1.0], segs, { crease: 40 });
  rbox(N.m('super'), 0, cell * 1.1, 0, cell * 1.2, cell * 0.4, cols * cell + 0.04, 0.008, D.bev(1));
  N.push();
  N.translate(-len * 0.35, cell * 1.35 + (rows * cell) / 2, 0);
  N.rotZ(elev);
  rbox(N.m('panel'), len / 2, 0, 0, len, rows * cell + 0.02, cols * cell + 0.02, 0.012, D.bev(2));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cy = (r - (rows - 1) / 2) * cell;
      const cz = (c - (cols - 1) / 2) * cell;
      rbox(N.m('darkSteel'), len + 0.003, cy, cz, 0.008, cell * 0.82, cell * 0.82, 0.004, D.bev(1));
      if (mount >= 0) S.A.muzzle(mount, N, [len + 0.01, cy, cz], [1, 0, 0]);
    }
  }
  N.pop();
  N.pop();
}

/** Triple torpedo tube mount on side s, tubes angled outboard. Optional muzzles. */
export function torpedoTubes(S: Ship, N: NodeCtx, x: number, y: number, z: number, side: 1 | -1, mount = -1): void {
  const D = S.D;
  const segs = D.pick(14, 8, 6);
  N.push();
  N.translate(x, y, z);
  N.rotY(-side * 1.0);
  cylY(N.m('darkSteel'), 0.08, 0.08, 0.025, segs, 2);
  const L = 0.32;
  for (let i = 0; i < 3; i++) {
    const zz = (i - 1) * 0.045;
    N.push();
    N.translate(-L * 0.4, 0.06, zz);
    N.rotZ(-Math.PI / 2);
    lathe(N.m('panel'), [0, 0, 0.02, 0, 0.02, L * 0.85, 0.023, L * 0.86, 0.023, L * 0.95, 0.021, L, 0.015, L], segs, { crease: 40 });
    N.pop();
    if (mount >= 0) S.A.muzzle(mount, N, [L * 0.6 + 0.005, 0.06, zz], [1, 0, 0]);
  }
  rbox(N.m('panel'), 0, 0.035, 0, 0.2, 0.025, 0.15, 0.006, D.bev(1));
  N.pop();
}

/** Decoy launcher (2 × 3 tubes) at (x, y, z) facing rotY. */
export function decoyLauncher(N: NodeCtx, x: number, y: number, z: number, rotY: number): void {
  const D = N.asm.D;
  if (D.lod === 2) return;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  rbox(N.m('super'), 0, 0.025, 0, 0.07, 0.05, 0.09, 0.008, D.bev(1));
  if (D.hi) {
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 3; c++) {
        N.push();
        N.translate(0.02, 0.06 + r * 0.03, (c - 1) * 0.028);
        N.rotZ(-0.7);
        cylY(N.m('darkSteel'), 0.011, 0.011, 0.05, 8, 2);
        N.pop();
      }
    }
  } else rbox(N.m('darkSteel'), 0.02, 0.07, 0, 0.05, 0.05, 0.08, 0.006, 1);
  N.pop();
}

/** Simple naval searchlight on a bracket. */
export function searchlight(N: NodeCtx, x: number, y: number, z: number, rotY: number): void {
  const D = N.asm.D;
  if (!D.mid) return;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  cylY(N.m('darkSteel'), 0.006, 0.006, 0.03, 6, 0);
  N.translate(0, 0.045, 0);
  N.rotZ(-Math.PI / 2);
  lathe(N.m('panel'), [0.018, -0.02, 0.022, -0.01, 0.022, 0.02, 0.019, 0.024, 0, 0.024], D.pick(14, 8, 6), { crease: 40 });
  cylY(N.m('lamp'), 0.016, 0.016, 0.025, D.pick(14, 8, 6), 2);
  N.pop();
}

/** Machine-gun mount on a pintle (static detail). */
export function mgMount(N: NodeCtx, x: number, y: number, z: number, rotY: number): void {
  const D = N.asm.D;
  if (!D.mid) return;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  cylY(N.m('darkSteel'), 0.006, 0.005, 0.07, 6, 0);
  rbox(N.m('gunmetal'), 0.01, 0.08, 0, 0.06, 0.018, 0.014, 0.004, 1);
  cylinder(N.m('gunmetal'), 0.04, 0.082, 0, 0.12, 0.082, 0, 0.003, 0.003, 6, 2);
  rbox(N.m('super'), 0.0, 0.085, 0, 0.004, 0.04, 0.05, 0.002, 0);
  sphere(N.m('darkSteel'), -0.02, 0.08, 0.012, 0.008, 6);
  N.pop();
}
