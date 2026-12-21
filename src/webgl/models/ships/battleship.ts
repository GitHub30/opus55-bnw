/**
 * Battleship (≈270 m, 27 units) — original modern heavy surface combatant: long flush-decked hull with a
 * pronounced flared bow, three triple heavy turrets (A + superfiring B forward, C aft), a stepped armoured
 * tower carrying fixed arrays and a lattice mast, large raked funnel, aft tower with a rotating radar,
 * twin dual-purpose secondary turrets on both beams, four CIWS, VLS banks and a stern helicopter deck.
 *
 * Mounts: 0 turret A (3) · 1 turret B (3) · 2 turret C (3) · 3 secondary twins (2 × 2, both sides)
 *         · 4 CIWS cluster (4 × 1).
 * Note: yaw rest rotation is 0 for every turret (barrels toward +X), so turret C rests facing forward
 * over the quarterdeck; its barrels clear the aft superstructure.
 */
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import { rbox } from '../geom/prims';
import { bitts, capstan, ladder, louvreBox, mushroomVent, railing } from '../geom/arrays';
import { Ship } from './kit/ship';
import { accentBand, crane, davits, deckRails, door, flagstaff, funnel, house, lifebuoy, liferafts, mooring, navLight, rhib, windows, deckClutter, bulwark } from './kit/fittings';
import { ciws, decoyLauncher, heavyTriple, mgMount, searchlight, twinDP, vls } from './kit/weapons';
import { arrayFace, dishDirector, eoDirector, latticeMast, mastTop, navRadar, platform, radar2D, radar3D, radome, sensorCluster, whip, yardarm } from './kit/sensors';

export function buildBattleship(lod: Lod): ModelDesc {
  const S = new Ship('battleship', lod);
  const D = S.D;
  const N = S.H;
  S.buildHull({
    L: 27,
    B: 3.5,
    T: 0.95,
    D: 1.36,
    sheerFwd: 0.5,
    sheerStart: 0.5,
    sheerAft: 0.05,
    rake: 1.7,
    stemExp: 0.78,
    forefoot: 2.6,
    pmbF: 0.6,
    pmbA: 0.3,
    entP: 2.0,
    entQ: 0.85,
    transomHB: 0.8,
    transomDeckHB: 0.86,
    transomY: -0.12,
    runStart: 0.3,
    runExp: 1.25,
    flareMid: 1.05,
    deckTaper: 0.58,
    deckP: 2.0,
    deckQ: 0.75,
    nMid: 7,
    nBow: 1.8,
    nStern: 3.4,
    mBow: 2.0,
    bootTop: 0.1,
  });
  const dk = (x: number, z = 0) => S.deckY(x, z);

  // ── underwater
  S.sonarDome(2.6, 0.42, -0.62, 0.4);
  S.bilgeKeels(-5.5, 5.0, 0.12);
  for (const z of [-1.0, -0.42, 0.42, 1.0]) {
    const outer = Math.abs(z) > 0.7;
    S.propeller({ x: outer ? -11.5 : -12.15, y: -0.6, z, r: 0.27, shaftX: outer ? -8.4 : -9.0, blades: 4 });
  }
  for (const z of [-0.42, 0.42]) S.rudder(-12.85, z, 0.5, 0.45);

  // ── hull fittings
  S.markings(10.2, 0.92, 0.42);
  S.anchors(11.4, 1.5, 0.19);
  deckRails(S, -13.42, 9.6, 0.016, 0.11);
  bulwark(S, 9.5, 13.5, 0.12);
  mooring(S, [12.0, 9.8, -9.6, -12.8], 1.4);
  if (D.mid) {
    for (const s of [1, -1]) capstan(N, 11.9, dk(11.9, s * 0.42), s * 0.42, 0.08, 0.07);
    bitts(N, 11.2, dk(11.2), 0, Math.PI / 2, 1.4);
    // breakwater ahead of turret A
    for (const s of [1, -1]) {
      N.push();
      N.translate(10.1, dk(10.1) - 0.01, 0);
      N.rotY(s * 0.6);
      rbox(N.m('super'), -0.55, 0.08, 0, 0.03, 0.16, 1.75, 0.01, D.bev(1));
      N.pop();
    }
  }

  // ── main battery
  const sA = 1.12;
  heavyTriple(S, N, 'turretA', 8.5, dk(8.5), dk(8.5) + 0.08, 0, 0, sA);
  heavyTriple(S, N, 'turretB', 5.7, dk(5.7), dk(5.7) + 0.66, 0, 1, sA);
  heavyTriple(S, N, 'turretC', -8.7, dk(-8.7), dk(-8.7) + 0.08, 0, 2, sA);

  // ── VLS banks (static) fore and aft of the superstructure
  vls(S, N, 4.45, 0, 4, 12, 0.13);
  vls(S, N, -5.75, 0, 6, 12, 0.13);

  // ── superstructure base (01 level)
  const b0 = S.baseY(-4.9, 4.15, 1.35);
  const y1 = dk(0) + 0.44;
  const L1 = house(N, [-4.9, -1.32, 3.6, -1.32, 4.15, -0.85, 4.15, 0.85, 3.6, 1.32, -4.9, 1.32], b0, y1, { taper: 0.05, r: 0.03 });
  door(N, L1.walls[0], 2.2);
  door(N, L1.walls[0], 5.6);
  door(N, L1.walls[4], L1.walls[4].w - 2.2);
  door(N, L1.walls[4], L1.walls[4].w - 5.6);
  for (const s of [1, -1] as const) lifebuoy(N, 2.8, b0 + 0.22, s * 1.33, s);

  // forward tower (stepped, armoured look)
  const y2 = y1 + 0.5;
  const T2 = house(N, [1.0, -0.98, 3.4, -0.98, 3.95, -0.55, 3.95, 0.55, 3.4, 0.98, 1.0, 0.98], y1 - 0.005, y2, { taper: 0.05 });
  const y3 = y2 + 0.46;
  const T3 = house(N, [1.25, -0.86, 3.2, -0.86, 3.7, -0.42, 3.7, 0.42, 3.2, 0.86, 1.25, 0.86], y2 - 0.005, y3, { taper: 0.045 });
  const y4 = y3 + 0.42;
  const T4 = house(N, [1.5, -0.74, 3.0, -0.74, 3.48, -0.32, 3.48, 0.32, 3.0, 0.74, 1.5, 0.74], y3 - 0.005, y4, { taper: 0.04 });
  for (const i of [1, 2, 3]) windows(N, T4.walls[i], 0.04, T4.walls[i].w - 0.04, 0.2, 0.3, 4);
  windows(N, T4.walls[0], 0.08, 0.95, 0.21, 0.29, 5);
  windows(N, T4.walls[4], T4.walls[4].w - 0.95, T4.walls[4].w - 0.08, 0.21, 0.29, 5);
  for (const i of [1, 2, 3]) windows(N, T3.walls[i], 0.05, T3.walls[i].w - 0.05, 0.22, 0.29, i === 2 ? 4 : 3);
  for (const s of [1, -1]) {
    rbox(N.m('super'), 2.7, y3 + 0.25, s * 0.96, 0.44, 0.1, 0.34, 0.02, D.bev(2));
    if (D.mid) {
      railing(N, [2.5, y3 + 0.3, s * 0.82, 2.5, y3 + 0.3, s * 1.12, 2.9, y3 + 0.3, s * 1.12, 2.9, y3 + 0.3, s * 0.82], { h: 0.07, spacing: 0.08 });
      navLight(N, 2.86, y3 + 0.32, s * 1.1, s > 0 ? 'navGreen' : 'navRed', 1.2);
    }
  }
  // array level
  const y5 = y4 + 0.72;
  const T5 = house(N, [1.75, -0.62, 2.75, -0.62, 3.2, -0.16, 3.2, 0.16, 2.75, 0.62, 1.75, 0.62, 1.3, 0.16, 1.3, -0.16], y4 - 0.005, y5, { taper: 0.07, r: 0.02 });
  for (const i of [1, 3, 5, 7]) arrayFace(N, T5.walls[i], T5.walls[i].w / 2, T5.walls[i].h * 0.5, 0.5);
  const yM = latticeMast(N, 2.25, y5 - 0.01, 0, 1.05, 0.52, 0.26, 3);
  platform(N, 2.25, yM, 0, 0.44, 0.44, true);
  radar3D(S, N, 'radar.air', 2.25, yM + 0.01, 0, { w: 0.5, h: 0.22, speed: 1.9 });
  const yM2 = latticeMast(N, 2.15, yM + 0.3, 0, 0.6, 0.16, 0.08, 2);
  yardarm(N, 2.15, yM + 0.66, 0, 0.8);
  navRadar(S, N, 'radar.nav', 2.45, yM + 0.33, 0, 0.28, 3.3);
  platform(N, 2.45, yM + 0.32, 0, 0.14, 0.14, false);
  mastTop(N, 2.15, yM2, 0, 1.2);
  if (D.mid) {
    for (const s of [1, -1]) {
      dishDirector(N, 1.45, y4, s * 0.5, 0.1, s * 0.3);
      radome(N, 2.75, y5, s * 0.36, 0.07, 0.04);
      eoDirector(N, 3.35, y4, s * 0.45, 0.055);
      decoyLauncher(N, 1.2, y2, s * 0.9, s * Math.PI / 2);
      searchlight(N, 3.5, y3 + 0.3, s * 0.76, s * 0.4);
      mgMount(N, 3.55, y2, s * 0.86, s * 1.2);
    }
    sensorCluster(N, 1.55, y3, 0.6, 1.2);
    whip(N, 1.45, y3, -0.7, 1.0, -0.12);
  }
  door(N, T2.walls[5], 0.6);
  if (D.mid) ladder(N, [1.2, y2, 0.85], [0.95, y1, 0.85], 0.06, 0.03);
  accentBand(N, T4.walls[5], 0.03, 0.04);

  // funnel + midships deckhouse
  const y1b = y1 + 0.36;
  const LM = house(N, [-2.0, -0.85, 0.95, -0.85, 0.95, 0.85, -2.0, 0.85], y1 - 0.005, y1b, { taper: 0.04 });
  funnel(S, { x: -0.6, y0: y1b - 0.01, h: 1.3, l: 1.35, w: 0.95, rake: 0.32, pipes: 3 });
  door(N, LM.walls[0], 0.5);
  door(N, LM.walls[2], LM.walls[2].w - 0.5);
  if (D.mid) {
    louvreBox(N, 0.55, y1b, 0, 0.34, 0.12, 0.4);
    for (const s of [1, -1]) mushroomVent(N, -1.7, y1b, s * 0.55, 0.07, 0.035);
  }
  // secondary twins (mount 3) on both beams, boats + cranes
  for (const s of [1, -1] as const) {
    twinDP(S, N, `sec${s > 0 ? 'S' : 'P'}`, 0.3, y1, s * 1.05, 3, 1.15);
    rhib(N, -2.95, y1 + 0.02, s * 1.05, 0.9, 0, 'white');
    liferafts(N, -1.6, y1, s * 1.15, 5, 0);
  }
  if (D.mid) {
    crane(N, -2.3, y1, 0.55, 1.1, Math.PI * 0.65);
    crane(N, -2.3, y1, -0.55, 1.1, -Math.PI * 0.65);
  }

  // aft tower
  const ya2 = y1 + 0.46;
  const LA = house(N, [-4.5, -0.82, -3.0, -0.82, -2.6, -0.45, -2.6, 0.45, -3.0, 0.82, -4.5, 0.82], y1 - 0.005, ya2, { taper: 0.045 });
  const ya3 = ya2 + 0.34;
  house(N, [-4.2, -0.6, -3.1, -0.6, -2.85, -0.3, -2.85, 0.3, -3.1, 0.6, -4.2, 0.6], ya2 - 0.005, ya3, { taper: 0.04 });
  door(N, LA.walls[0], 0.7);
  const yAM = latticeMast(N, -3.6, ya3 - 0.01, 0, 0.95, 0.42, 0.2, 3);
  platform(N, -3.6, yAM, 0, 0.36, 0.36, true);
  radar2D(S, N, 'radar.long', -3.6, yAM + 0.01, 0, 0.78, 0.26, 1.2);
  mastTop(N, -3.6, yAM + 0.32, 0, 1.0);
  if (D.mid) {
    for (const s of [1, -1]) {
      dishDirector(N, -4.3, ya3, s * 0.38, 0.09, Math.PI + s * 0.3);
      eoDirector(N, -2.95, ya3, s * 0.3, 0.05);
    }
  }

  // CIWS cluster (mount 4): four corners of the 01 level
  ciws(S, N, 'ciws.fs', 3.55, y1, 1.08, 4, 1.45);
  ciws(S, N, 'ciws.fp', 3.55, y1, -1.08, 4, 1.45);
  ciws(S, N, 'ciws.as', -4.45, y1, 1.08, 4, 1.45);
  ciws(S, N, 'ciws.ap', -4.45, y1, -1.08, 4, 1.45);

  // stern: helicopter deck, cranes, boats on davits
  S.deckDecal('helo', -11.6, 0, 2.0, 2.0, 0);
  for (const s of [1, -1] as const) {
    davits(N, -6.9, dk(-6.9, 1.6), s * 1.6, s, 0.8, 0.12, 0.5);
    rhib(N, -6.9, dk(-6.9) + 0.3, s * 1.7, 0.8, 0, 'white');
  }
  if (D.mid) {
    crane(N, -10.0, dk(-10.0, 1.2), 1.25, 1.3, Math.PI * 0.85);
    navLight(N, -13.45, dk(-13.45) + 0.06, 0, 'navWhite', 1.2);
    railing(N, [-13.3, dk(-13.3) + 0.01, -1.2, -13.3, dk(-13.3) + 0.01, 1.2], { h: 0.1 });
  }
  flagstaff(N, -13.42, dk(-13.42), 0, 0.62, 0.48, 'ensign', -1);
  flagstaff(N, 13.15, dk(13.15), 0, 0.34, 0.24, 'flag', -1);

  deckClutter(S, -9.6, 10.0, [[-7.5, -6.3], [9.65, 9.95], [-9.75, -9.45]]);

  S.fires([
    [11.0, dk(11.0) + 0.1, 0.3],
    [7.1, dk(7.1) + 0.08, -0.9],
    [2.6, y4 + 0.05, 0.6],
    [2.25, y5 + 0.2, 0],
    [-0.6, y1b + 1.25, 0],
    [-3.6, ya3 + 0.1, 0.3],
    [-6.5, dk(-6.5) + 0.06, -1.0],
    [-11.0, dk(-11.0) + 0.05, 0.6],
  ]);
  return S.build();
}
