/**
 * Destroyer (≈150 m, 15 units) — original multi-role design: flared stealth hull with knuckle, forward
 * 127 mm-class gun, 32-cell forward VLS, stepped bridge block with four fixed array faces and an enclosed
 * mast, single raked funnel, hangar + flight deck aft.
 *
 * Mounts (src/game/mounts.ts): 0 main gun (turret 1) · 1 VLS (8 muzzles) · 2 torpedo tubes (3, starboard)
 * · 3 CIWS on the hangar roof (turret 1).
 */
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import { box, rbox } from '../geom/prims';
import { ladder, mushroomVent, railing, capstan, bitts } from '../geom/arrays';
import { Ship } from './kit/ship';
import { accentBand, davits, deckRails, door, flagstaff, funnel, house, liferafts, mooring, navLight, rhib, windows, lifebuoy, deckClutter, bulwark } from './kit/fittings';
import { canisterRack, ciws, decoyLauncher, searchlight, stealthGun, torpedoTubes, vls, mgMount } from './kit/weapons';
import { arrayFace, enclosedMast, eoDirector, mastTop, navRadar, platform, poleMast, radome, whip, yardarm, sensorCluster } from './kit/sensors';

export function buildDestroyer(lod: Lod): ModelDesc {
  const S = new Ship('destroyer', lod);
  const D = S.D;
  const N = S.H;
  const h = S.buildHull({
    L: 15,
    B: 1.86,
    T: 0.52,
    D: 0.98,
    sheerFwd: 0.3,
    sheerStart: 0.55,
    rake: 1.0,
    stemExp: 0.9,
    forefoot: 1.4,
    pmbF: 0.52,
    pmbA: 0.3,
    entP: 1.9,
    entQ: 0.85,
    transomHB: 0.84,
    transomDeckHB: 0.9,
    transomY: -0.06,
    runStart: 0.3,
    runExp: 1.2,
    flareMid: 1.07,
    deckTaper: 0.56,
    deckP: 2.1,
    deckQ: 0.72,
    nMid: 6,
    nBow: 1.7,
    nStern: 3.6,
    mBow: 1.8,
    bootTop: 0.07,
  });
  const dk = (x: number, z = 0) => S.deckY(x, z);

  // ── underwater
  S.sonarDome(1.7, 0.2, -0.4, 0.3);
  S.bilgeKeels(-2.6, 2.4, 0.075);
  for (const z of [-0.42, 0.42]) {
    S.propeller({ x: -6.05, y: -0.36, z, r: 0.24, shaftX: -3.3, blades: 5 });
    S.rudder(-6.6, z * 0.9, 0.36, 0.34);
  }

  // ── hull markings, anchors, rails, mooring
  S.markings(5.15, 0.62, 0.26);
  S.anchors(6.05, 0.95, 0.12);
  deckRails(S, -7.42, 4.3, 0.014, 0.1);
  bulwark(S, 4.2, 7.5, 0.09);
  mooring(S, [6.2, 4.0, -4.0, -6.7], 1);
  if (D.mid) {
    capstan(N, 6.35, dk(6.35, 0.25), 0.25, 0.05, 0.05);
    capstan(N, 6.35, dk(6.35, -0.25), -0.25, 0.05, 0.05);
    bitts(N, 5.95, dk(5.95), 0, Math.PI / 2, 1);
  }

  // forecastle breakwater (V-shaped)
  {
    const x = 5.55;
    const y = dk(x) - 0.01;
    for (const s of [1, -1]) {
      N.push();
      N.translate(x, y, 0);
      N.rotY(s * 0.55);
      rbox(N.m('super'), -0.32, 0.06, s * 0.0, 0.025, 0.12, 0.0001 + 1.15, 0.008, D.bev(1));
      N.pop();
    }
  }

  // ── main gun + VLS
  stealthGun(S, N, 'gun', 4.75, dk(4.75), 0, 0, 1.1);
  vls(S, N, 3.55, 0, 4, 8, 0.13, 1, 8);

  // ── forward superstructure (bridge block)
  const b0 = S.baseY(-0.2, 3.05, 0.8);
  const y1 = dk(1.4) + 0.36;
  const L1 = house(N, [-0.2, -0.78, 2.45, -0.78, 3.05, -0.4, 3.05, 0.4, 2.45, 0.78, -0.2, 0.78], b0, y1, { taper: 0.05 });
  const y2 = y1 + 0.32;
  const L2 = house(N, [0.25, -0.62, 2.2, -0.62, 2.72, -0.28, 2.72, 0.28, 2.2, 0.62, 0.25, 0.62], y1 - 0.005, y2, { taper: 0.035 });
  // bridge windows on the three forward faces, window band on the sides
  for (const i of [1, 2, 3]) windows(N, L2.walls[i], 0.04, L2.walls[i].w - 0.04, 0.17, 0.27, i === 2 ? 4 : 3);
  windows(N, L2.walls[0], 0.06, 0.62, 0.18, 0.26, 4);
  windows(N, L2.walls[4], L2.walls[4].w - 0.62, L2.walls[4].w - 0.06, 0.18, 0.26, 4);
  // bridge wings
  for (const s of [1, -1]) {
    rbox(N.m('super'), 2.0, y1 + 0.24, s * 0.74, 0.34, 0.1, 0.28, 0.02, D.bev(2));
    if (D.mid) {
      railing(N, [1.85, y1 + 0.29, s * 0.62, 1.85, y1 + 0.29, s * 0.88, 2.15, y1 + 0.29, s * 0.88, 2.15, y1 + 0.29, s * 0.62], { h: 0.07, spacing: 0.08 });
      navLight(N, 2.1, y1 + 0.31, s * 0.86, s > 0 ? 'navGreen' : 'navRed', 1);
    }
  }
  // level 3: octagonal array house
  const y3 = y2 + 0.5;
  const oct = [0.98, -0.5, 1.82, -0.5, 2.2, -0.12, 2.2, 0.12, 1.82, 0.5, 0.98, 0.5, 0.6, 0.12, 0.6, -0.12];
  const L3 = house(N, oct, y2 - 0.005, y3, { taper: 0.06, r: 0.02 });
  for (const i of [1, 3, 5, 7]) arrayFace(N, L3.walls[i], L3.walls[i].w / 2, L3.walls[i].h * 0.5, 0.36);
  // enclosed mast on top
  enclosedMast(N, 1.38, y3 - 0.005, 0, 0.55, 0.42, 0.42, 0.13);
  const yM = y3 + 0.55;
  platform(N, 1.38, yM + 0.002, 0, 0.3, 0.3, true);
  navRadar(S, N, 'radar.nav', 1.38, yM + 0.02, 0, 0.28, 3.2);
  poleMast(N, 1.3, yM, 0, 0.75, 0.025, 0.012);
  yardarm(N, 1.3, yM + 0.42, 0, 0.5);
  mastTop(N, 1.3, yM + 0.75, 0, 1);
  if (D.mid) {
    radome(N, 1.62, y3, -0.22, 0.06, 0.03);
    radome(N, 1.62, y3, 0.22, 0.06, 0.03);
    eoDirector(N, 2.45, y2, 0, 0.05);
    eoDirector(N, 0.5, y2, 0.32, 0.045);
    decoyLauncher(N, 0.5, y1, -0.62, -Math.PI / 2);
    decoyLauncher(N, 0.5, y1, 0.62, Math.PI / 2);
    searchlight(N, 2.4, y1 + 0.3, 0.62, 0.4);
    searchlight(N, 2.4, y1 + 0.3, -0.62, -0.4);
    sensorCluster(N, 0.6, y2, -0.3, 1);
  }
  // doors and ladders on level 1
  door(N, L1.walls[0], 1.2);
  door(N, L1.walls[4], L1.walls[4].w - 1.2);
  for (const s of [1, -1]) liferafts(N, -0.05, y1, s * 0.66, 3, 0);
  door(N, L1.walls[5], 0.6);
  if (D.mid) ladder(N, [0.05, y1, 0.55], [-0.12, b0, 0.55], 0.06, 0.03);
  accentBand(N, L2.walls[5], 0.02, 0.03);

  // ── midships gap: anti-ship canisters (static) + torpedo tubes (mount 2)
  canisterRack(S, N, -0.62, dk(-0.62) - 0.005, -0.35, Math.PI / 2 - 0.25, 0.2);
  canisterRack(S, N, -0.62, dk(-0.62) - 0.005, 0.05, -Math.PI / 2 + 0.25, 0.2);
  torpedoTubes(S, N, -0.62, dk(-0.62), 0.66, 1, 2);
  mgMount(N, -0.25, dk(-0.25), -0.84, -Math.PI / 2);

  // ── aft superstructure: funnel casing + hangar
  const a0 = S.baseY(-4.95, -1.0, 0.72);
  const ya = dk(-2.5) + 0.36;
  const LA = house(N, [-3.0, -0.7, -1.0, -0.7, -1.0, 0.7, -3.0, 0.7], a0, ya, { taper: 0.04 });
  const yh = dk(-3.5) + 0.5;
  const LH = house(N, [-4.95, -0.78, -2.9, -0.78, -2.9, 0.78, -4.95, 0.78], a0, yh, { taper: 0.04 });
  funnel(S, { x: -1.75, y0: ya - 0.01, h: 0.72, l: 0.78, w: 0.5, rake: 0.18, pipes: 2 });
  // hangar door (aft face) with frame
  {
    const f = LH.walls[3];
    const hw = f.w;
    const N2 = N;
    N2.push();
    N2.xf.frame(f.u[0], f.u[1], f.u[2], f.v[0], f.v[1], f.v[2], f.n[0], f.n[1], f.n[2], f.o[0], f.o[1], f.o[2]);
    rbox(N2.m('panel'), hw / 2, 0.21, 0.006, hw * 0.78, 0.4, 0.012, 0.006, D.bev(1));
    if (D.hi) for (let k = 1; k < 8; k++) box(N2.m('darkSteel'), hw / 2, 0.02 + k * 0.05, 0.013, hw * 0.76, 0.004, 0.004);
    N2.pop();
  }
  door(N, LA.walls[0], 0.4);
  door(N, LA.walls[2], LA.walls[2].w - 0.4);
  // CIWS on the hangar roof (mount 3)
  ciws(S, N, 'ciws', -3.55, yh, 0, 3, 1.35);
  if (D.mid) {
    eoDirector(N, -2.6, ya, 0.4, 0.045);
    navRadar(S, N, 'radar.aft', -2.6, ya + 0.05, -0.4, 0.2, 2.6);
    rbox(N.m('super'), -2.6, ya + 0.025, -0.4, 0.08, 0.05, 0.08, 0.01, 1);
    whip(N, -1.2, ya, 0.6, 0.6, 0.1);
    whip(N, -1.2, ya, -0.6, 0.6, -0.1);
    for (const s of [1, -1]) {
      mushroomVent(N, -2.2, ya, s * 0.45, 0.06, 0.03);
      liferafts(N, -4.7, yh, s * 0.62, 4, 0);
    }
  }
  // boats on davits, both sides abreast the funnel casing
  for (const s of [1, -1] as const) {
    rhib(N, -2.0, dk(-2.0) + 0.24, s * 0.86, 0.72, 0, 'white');
    davits(N, -2.0, dk(-2.0, 0.78), s * 0.78, s, 0.72, 0.1, 0.42);
    lifebuoy(N, 0.8, b0 + 0.18, s * 0.79, s);
  }

  // ── flight deck aft
  S.deckDecal('helo', -6.2, 0, 1.55, 1.55, 0);
  if (D.mid) {
    for (const s of [1, -1]) {
      // safety nets along the flight-deck edges
      const pts = h.deckEdge(-7.35, -5.0, 6, -0.07, -0.03);
      N.push();
      if (s < 0) N.scale(1, 1, -1);
      for (let i = 0; i + 3 < pts.length; i += 3) {
        const x0 = pts[i], y0 = pts[i + 1], z0 = pts[i + 2];
        const x1 = pts[i + 3], y1n = pts[i + 4], z1 = pts[i + 5];
        rbox(N.m('grating'), (x0 + x1) / 2, (y0 + y1n) / 2, (z0 + z1) / 2, Math.abs(x1 - x0) + 0.01, 0.006, 0.12, 0.002, 0);
      }
      N.pop();
    }
    navLight(N, -7.38, dk(-7.38) + 0.06, 0, 'navWhite', 1);
  }
  flagstaff(N, -7.36, dk(-7.36), 0, 0.42, 0.3, 'ensign', -1);
  flagstaff(N, 7.25, dk(7.25), 0, 0.25, 0.16, 'flag', -1);

  // fires (damage locators)
  deckClutter(S, -4.8, 5.0, [[-2.5, -1.5], [-0.95, -0.25], [3.85, 4.15], [-4.15, -3.85]]);

  S.fires([
    [5.6, dk(5.6) + 0.08, 0.2],
    [3.4, dk(3.4) + 0.05, -0.3],
    [2.2, y2 + 0.05, 0.4],
    [1.2, y3 + 0.05, 0],
    [-1.75, ya + 0.7, 0],
    [-3.8, yh + 0.02, -0.3],
    [-6.0, dk(-6) + 0.04, 0.3],
    [-0.6, dk(-0.6) + 0.1, -0.5],
  ]);
  return S.build();
}
