/**
 * Corvette (≈100 m, 10 units) — original stealth corvette: clean flared hull with bulwarked forecastle,
 * 76 mm-class gun, single faceted superstructure with an enclosed pyramid mast and rotating 3-D radar,
 * low funnel, amidships anti-ship canisters, hangar + helideck aft.
 *
 * Mounts: 0 gun (turret 1) · 1 anti-ship canisters (launcher 4) · 2 point-defence box launcher (launcher 2).
 */
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import { box, rbox } from '../geom/prims';
import { bitts, capstan, ladder, mushroomVent, railing } from '../geom/arrays';
import { Ship } from './kit/ship';
import { accentBand, davits, deckRails, door, flagstaff, funnel, house, lifebuoy, liferafts, mooring, navLight, rhib, windows, deckClutter, bulwark } from './kit/fittings';
import { boxLauncher, canisterRack, decoyLauncher, mgMount, searchlight, stealthGun } from './kit/weapons';
import { arrayFace, enclosedMast, eoDirector, mastTop, platform, radar3D, radome, whip, yardarm } from './kit/sensors';

export function buildCorvette(lod: Lod): ModelDesc {
  const S = new Ship('corvette', lod);
  const D = S.D;
  const N = S.H;
  S.buildHull({
    L: 10,
    B: 1.36,
    T: 0.38,
    D: 0.74,
    sheerFwd: 0.24,
    sheerStart: 0.55,
    rake: 0.72,
    stemExp: 0.9,
    forefoot: 0.95,
    pmbF: 0.52,
    pmbA: 0.3,
    entP: 1.9,
    entQ: 0.85,
    transomHB: 0.85,
    transomDeckHB: 0.92,
    transomY: -0.05,
    runStart: 0.32,
    runExp: 1.2,
    flareMid: 1.08,
    deckTaper: 0.56,
    deckP: 2.1,
    deckQ: 0.72,
    nMid: 5.5,
    nBow: 1.7,
    nStern: 3.6,
    mBow: 1.7,
    bootTop: 0.055,
  });
  const dk = (x: number, z = 0) => S.deckY(x, z);

  S.sonarDome(1.0, 0.13, -0.28, 0.3);
  S.bilgeKeels(-1.8, 1.6, 0.05);
  for (const z of [-0.3, 0.3]) {
    S.propeller({ x: -4.05, y: -0.26, z, r: 0.17, shaftX: -2.2, blades: 5 });
    S.rudder(-4.45, z * 0.9, 0.26, 0.24);
  }
  S.markings(3.35, 0.46, 0.2);
  S.anchors(3.95, 0.7, 0.09);
  deckRails(S, -4.94, 2.5, 0.012, 0.085);
  bulwark(S, 2.4, 5.0, 0.08);
  mooring(S, [4.1, 2.6, -2.8, -4.5], 0.8);
  if (D.mid) {
    for (const s of [1, -1]) capstan(N, 4.25, dk(4.25, s * 0.18), s * 0.18, 0.04, 0.04);
    bitts(N, 3.9, dk(3.9), 0, Math.PI / 2, 0.8);
  }

  // gun (mount 0)
  stealthGun(S, N, 'gun', 2.95, dk(2.95), 0, 0, 0.74, true);
  // point-defence box launcher (mount 2) on a raised plinth ahead of the bridge
  const b0 = S.baseY(-2.6, 2.35, 0.6);
  rbox(N.m('super'), 2.05, dk(2.05) + 0.07, 0, 0.4, 0.14, 0.42, 0.02, D.bev(2));
  boxLauncher(S, N, 2.05, dk(2.05) + 0.14, 0, 0, 2, 1, 0.1, 0.34, 0.32, 2);

  // superstructure
  const y1 = dk(0) + 0.32;
  const L1 = house(N, [-2.6, -0.6, 1.4, -0.6, 1.8, -0.3, 1.8, 0.3, 1.4, 0.6, -2.6, 0.6], b0, y1, { taper: 0.045 });
  const y2 = y1 + 0.3;
  const L2 = house(N, [-0.3, -0.5, 1.15, -0.5, 1.52, -0.22, 1.52, 0.22, 1.15, 0.5, -0.3, 0.5], y1 - 0.005, y2, { taper: 0.04 });
  for (const i of [1, 2, 3]) windows(N, L2.walls[i], 0.035, L2.walls[i].w - 0.035, 0.16, 0.25, 3);
  windows(N, L2.walls[0], 0.06, 0.48, 0.17, 0.24, 3);
  windows(N, L2.walls[4], L2.walls[4].w - 0.48, L2.walls[4].w - 0.06, 0.17, 0.24, 3);
  for (const s of [1, -1]) {
    rbox(N.m('super'), 1.0, y1 + 0.22, s * 0.58, 0.26, 0.08, 0.2, 0.016, D.bev(2));
    if (D.mid) {
      railing(N, [0.88, y1 + 0.26, s * 0.5, 0.88, y1 + 0.26, s * 0.68, 1.12, y1 + 0.26, s * 0.68, 1.12, y1 + 0.26, s * 0.5], { h: 0.06, spacing: 0.07 });
      navLight(N, 1.08, y1 + 0.28, s * 0.66, s > 0 ? 'navGreen' : 'navRed', 0.85);
    }
  }
  // enclosed pyramid mast with fixed array faces + rotating radar on top
  const yM = y2 + 0.72;
  const mastPoly = [0.05, -0.32, 0.75, -0.32, 0.95, -0.12, 0.95, 0.12, 0.75, 0.32, 0.05, 0.32, -0.15, 0.12, -0.15, -0.12];
  const LMast = house(N, mastPoly, y2 - 0.005, yM, { taper: 0.17, r: 0.015 });
  for (const i of [1, 3, 5, 7]) arrayFace(N, LMast.walls[i], LMast.walls[i].w / 2, LMast.walls[i].h * 0.42, 0.2);
  enclosedMast(N, 0.4, yM - 0.005, 0, 0.16, 0.2, 0.2, 0.03);
  platform(N, 0.4, yM + 0.16, 0, 0.32, 0.32, true);
  radar3D(S, N, 'radar.3d', 0.4, yM + 0.165, 0, { w: 0.36, h: 0.16, speed: 2.4 });
  if (D.mid) {
    N.push();
    yardarm(N, 0.25, yM + 0.4, 0, 0.44);
    N.pop();
  }
  mastTop(N, 0.25, yM + 0.33, 0, 0.75);
  if (D.mid) {
    eoDirector(N, 1.2, y2, 0, 0.04);
    for (const s of [1, -1]) {
      radome(N, -0.1, y2, s * 0.3, 0.045, 0.025);
      decoyLauncher(N, -0.55, y1, s * 0.48, s * Math.PI / 2);
      searchlight(N, 1.3, y1 + 0.25, s * 0.5, s * 0.4);
      mgMount(N, 1.05, y1 + 0.26, s * 0.62, s * 1.2);
      mushroomVent(N, -1.4, y1, s * 0.4, 0.05, 0.025);
    }
    whip(N, -0.9, y1, 0.45, 0.6, 0.1);
    whip(N, -0.9, y1, -0.45, 0.6, -0.1);
  }
  door(N, L1.walls[0], 1.0);
  door(N, L1.walls[4], L1.walls[4].w - 1.0);
  if (D.mid) ladder(N, [-0.45, y1, 0.42], [-0.6, b0, 0.42], 0.05, 0.03);
  accentBand(N, L2.walls[5], 0.02, 0.028);

  // low funnel
  funnel(S, { x: -1.35, y0: y1 - 0.01, h: 0.36, l: 0.56, w: 0.42, rake: 0.12, pipes: 2 });
  // anti-ship canisters (mount 1) on the 01 roof aft of the funnel, angled across
  canisterRack(S, N, -2.05, y1 - 0.005, 0.0, Math.PI / 2 - 0.3, 0.2, 1, 0.52);
  // boats
  for (const s of [1, -1] as const) {
    rhib(N, -0.5, dk(-0.5) + 0.2, s * 0.64, 0.55, 0, 'white');
    davits(N, -0.5, dk(-0.5, 0.6), s * 0.6, s, 0.55, 0.08, 0.34);
    liferafts(N, -2.45, y1, s * 0.47, 2, 0);
    lifebuoy(N, 0.6, b0 + 0.16, s * 0.6, s);
  }

  // hangar + helideck
  const yh = dk(-3.0) + 0.42;
  const LH = house(N, [-3.4, -0.6, -2.55, -0.6, -2.55, 0.6, -3.4, 0.6], S.baseY(-3.4, -2.55, 0.6), yh, { taper: 0.04 });
  {
    const f = LH.walls[3];
    N.push();
    N.xf.frame(f.u[0], f.u[1], f.u[2], f.v[0], f.v[1], f.v[2], f.n[0], f.n[1], f.n[2], f.o[0], f.o[1], f.o[2]);
    rbox(N.m('panel'), f.w / 2, 0.18, 0.006, f.w * 0.76, 0.34, 0.012, 0.006, D.bev(1));
    if (D.hi) for (let k = 1; k < 7; k++) box(N.m('darkSteel'), f.w / 2, 0.02 + k * 0.045, 0.013, f.w * 0.74, 0.004, 0.004);
    N.pop();
  }
  if (D.mid) eoDirector(N, -3.0, yh, 0, 0.04);
  S.deckDecal('helo', -4.15, 0, 1.15, 1.15, 0);
  if (D.mid) navLight(N, -4.95, dk(-4.95) + 0.05, 0, 'navWhite', 0.8);
  flagstaff(N, -4.95, dk(-4.95), 0, 0.36, 0.24, 'ensign', -1);
  flagstaff(N, 4.82, dk(4.82), 0, 0.2, 0.13, 'flag', -1);

  deckClutter(S, -2.5, 3.2, [[-1.0, 0.0], [2.45, 2.75]]);

  S.fires([
    [3.6, dk(3.6) + 0.06, 0.15],
    [2.0, dk(2.0) + 0.2, -0.2],
    [0.6, y2 + 0.05, 0.3],
    [0.4, yM, 0],
    [-1.4, y1 + 0.4, 0],
    [-3.0, yh + 0.02, -0.3],
    [-4.2, dk(-4.2) + 0.04, 0.25],
  ]);
  return S.build();
}
