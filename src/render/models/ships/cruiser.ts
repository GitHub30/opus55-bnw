/**
 * Cruiser (≈190 m, 19 units) — original large surface combatant: long forecastle with a 127 mm-class gun,
 * two 64-cell VLS fields, a tall block superstructure carrying four large fixed array faces and an
 * integrated mast, twin raked funnels, amidships anti-ship canisters, hangar and flight deck aft.
 *
 * Mounts: 0 canister launchers (8, two quad racks) · 1 VLS (12, fore + aft fields) · 2 bow gun (turret 1)
 *         · 3 CIWS fore + aft (turret 2).
 */
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import { box, rbox } from '../geom/prims';
import { bitts, capstan, ladder, louvreBox, mushroomVent, railing } from '../geom/arrays';
import { Ship } from './kit/ship';
import { accentBand, crane, davits, deckRails, door, flagstaff, funnel, house, lifebuoy, liferafts, mooring, navLight, rhib, windows, deckClutter, bulwark } from './kit/fittings';
import { canisterRack, ciws, decoyLauncher, mgMount, searchlight, stealthGun, torpedoTubes, vls } from './kit/weapons';
import { arrayFace, eoDirector, latticeMast, mastTop, navRadar, platform, radar3D, radome, sensorCluster, whip, yardarm } from './kit/sensors';

export function buildCruiser(lod: Lod): ModelDesc {
  const S = new Ship('cruiser', lod);
  const D = S.D;
  const N = S.H;
  S.buildHull({
    L: 19,
    B: 2.3,
    T: 0.66,
    D: 1.12,
    sheerFwd: 0.36,
    sheerStart: 0.5,
    rake: 1.3,
    stemExp: 0.85,
    forefoot: 1.8,
    pmbF: 0.54,
    pmbA: 0.3,
    entP: 1.9,
    entQ: 0.85,
    transomHB: 0.84,
    transomDeckHB: 0.88,
    transomY: -0.08,
    runStart: 0.3,
    runExp: 1.2,
    flareMid: 1.08,
    deckTaper: 0.55,
    deckP: 2.1,
    deckQ: 0.72,
    nMid: 6.5,
    nBow: 1.7,
    nStern: 3.6,
    mBow: 1.9,
    bootTop: 0.08,
  });
  const dk = (x: number, z = 0) => S.deckY(x, z);

  // ── underwater
  S.sonarDome(2.1, 0.26, -0.52, 0.3);
  S.bilgeKeels(-3.2, 3.0, 0.09);
  for (const z of [-0.52, 0.52]) {
    S.propeller({ x: -7.7, y: -0.46, z, r: 0.3, shaftX: -4.4, blades: 5 });
    S.rudder(-8.35, z * 0.92, 0.44, 0.42);
  }

  // ── hull fittings
  S.markings(6.4, 0.72, 0.32);
  S.anchors(7.7, 1.12, 0.14);
  deckRails(S, -9.42, 5.7, 0.014, 0.1);
  bulwark(S, 5.6, 9.5, 0.1);
  mooring(S, [7.9, 5.0, -5.0, -8.6], 1.1);
  if (D.mid) {
    for (const s of [1, -1]) capstan(N, 8.15, dk(8.15, s * 0.3), s * 0.3, 0.06, 0.06);
    bitts(N, 7.6, dk(7.6), 0, Math.PI / 2, 1.1);
  }

  // ── forecastle: gun (mount 2) + forward VLS field (mount 1, 6 muzzles)
  stealthGun(S, N, 'gun', 6.95, dk(6.95), 0, 2, 1.15);
  vls(S, N, 5.15, 0, 8, 8, 0.13, 1, 6);

  // ── forward superstructure
  const b0 = S.baseY(0.2, 4.25, 1.0);
  const y1 = dk(2.2) + 0.4;
  const L1 = house(N, [0.2, -0.98, 3.6, -0.98, 4.25, -0.55, 4.25, 0.55, 3.6, 0.98, 0.2, 0.98], b0, y1, { taper: 0.04 });
  const y2 = y1 + 0.36;
  const L2 = house(N, [0.6, -0.86, 3.25, -0.86, 3.9, -0.42, 3.9, 0.42, 3.25, 0.86, 0.6, 0.86], y1 - 0.005, y2, { taper: 0.04 });
  const y3 = y2 + 0.34;
  const L3 = house(N, [0.9, -0.72, 3.0, -0.72, 3.55, -0.3, 3.55, 0.3, 3.0, 0.72, 0.9, 0.72], y2 - 0.005, y3, { taper: 0.035 });
  for (const i of [1, 2, 3]) windows(N, L3.walls[i], 0.04, L3.walls[i].w - 0.04, 0.19, 0.29, i === 2 ? 4 : 4);
  windows(N, L3.walls[0], 0.08, 0.8, 0.2, 0.28, 5);
  windows(N, L3.walls[4], L3.walls[4].w - 0.8, L3.walls[4].w - 0.08, 0.2, 0.28, 5);
  // bridge wings
  for (const s of [1, -1]) {
    rbox(N.m('super'), 2.7, y2 + 0.24, s * 0.97, 0.4, 0.1, 0.24, 0.02, D.bev(2));
    if (D.mid) {
      railing(N, [2.5, y2 + 0.29, s * 0.86, 2.5, y2 + 0.29, s * 1.08, 2.9, y2 + 0.29, s * 1.08, 2.9, y2 + 0.29, s * 0.86], { h: 0.07, spacing: 0.08 });
      navLight(N, 2.85, y2 + 0.31, s * 1.06, s > 0 ? 'navGreen' : 'navRed', 1.1);
    }
  }
  // array deckhouse (large faces) on top of the bridge
  const y4 = y3 + 0.62;
  const L4 = house(N, [1.25, -0.62, 2.35, -0.62, 2.85, -0.12, 2.85, 0.12, 2.35, 0.62, 1.25, 0.62, 0.75, 0.12, 0.75, -0.12], y3 - 0.005, y4, { taper: 0.07, r: 0.02 });
  for (const i of [1, 3, 5, 7]) arrayFace(N, L4.walls[i], L4.walls[i].w / 2, L4.walls[i].h * 0.5, 0.52);
  // integrated mast: tapered lattice → platforms → radar
  const yM = latticeMast(N, 1.8, y4 - 0.01, 0, 0.9, 0.5, 0.26, 3);
  platform(N, 1.8, yM, 0, 0.42, 0.42, true);
  radar3D(S, N, 'radar.air', 1.8, yM + 0.01, 0, { w: 0.48, h: 0.22, speed: 2.0 });
  const yM2 = latticeMast(N, 1.72, yM + 0.3, 0, 0.55, 0.16, 0.08, 2);
  yardarm(N, 1.72, yM + 0.62, 0, 0.7);
  navRadar(S, N, 'radar.nav', 1.95, yM + 0.33, 0, 0.26, 3.4);
  platform(N, 1.95, yM + 0.32, 0, 0.14, 0.14, false);
  mastTop(N, 1.72, yM2, 0, 1.1);
  if (D.mid) {
    for (const s of [1, -1]) {
      radome(N, 2.35, y4, s * 0.38, 0.07, 0.04);
      eoDirector(N, 3.25, y3, s * 0.45, 0.05);
      decoyLauncher(N, 0.7, y2, s * 0.76, s * Math.PI / 2);
      searchlight(N, 3.4, y2 + 0.3, s * 0.82, s * 0.4);
      mushroomVent(N, 1.0, y1, s * 0.85, 0.06, 0.03);
    }
    sensorCluster(N, 1.1, y3, 0.45, 1.1);
    whip(N, 0.95, y3, -0.55, 0.9, -0.12);
  }
  for (const s of [1, -1]) liferafts(N, 0.35, y1, s * 0.84, 3, 0);
  door(N, L1.walls[0], 1.6);
  door(N, L1.walls[4], L1.walls[4].w - 1.6);
  door(N, L2.walls[5], 0.5);
  if (D.mid) ladder(N, [0.45, y1, 0.75], [0.25, b0, 0.75], 0.06, 0.03);
  accentBand(N, L3.walls[5], 0.03, 0.035);
  // forward CIWS on a raised platform before the bridge (mount 3)
  rbox(N.m('super'), 4.55, (b0 + y1) / 2 - 0.02, 0, 0.42, y1 - b0, 0.48, 0.03, D.bev(2));
  ciws(S, N, 'ciws.fwd', 4.55, y1 - 0.02, 0, 3, 1.4);

  // ── midships: funnels, boats, canisters (mount 0), torpedo tubes
  const m0 = S.baseY(-3.65, 0.25, 0.9);
  const ym = dk(-1.5) + 0.42;
  const LM = house(N, [-3.65, -0.86, 0.25, -0.86, 0.25, 0.86, -3.65, 0.86], m0, ym, { taper: 0.035 });
  funnel(S, { x: -0.55, y0: ym - 0.01, h: 0.85, l: 0.82, w: 0.62, rake: 0.2, pipes: 2 });
  funnel(S, { x: -2.25, y0: ym - 0.01, h: 0.78, l: 0.82, w: 0.62, rake: 0.2, pipes: 2 });
  canisterRack(S, N, -1.4, ym - 0.005, -0.45, Math.PI / 2 - 0.2, 0.22, 0, 0.66);
  canisterRack(S, N, -1.4, ym - 0.005, 0.45, -Math.PI / 2 + 0.2, 0.22, 0, 0.66);
  for (const s of [1, -1] as const) {
    rhib(N, -2.95, dk(-2.95) + 0.28, s * 1.03, 0.85, 0, 'white');
    davits(N, -2.95, dk(-2.95, 0.95), s * 0.95, s, 0.85, 0.12, 0.48);
    torpedoTubes(S, N, 0.6, dk(0.6), s * 0.85, s, -1);
    liferafts(N, -3.45, ym, s * 0.72, 3, 0);
    lifebuoy(N, -0.2, m0 + 0.2, s * 0.87, s);
    mgMount(N, 0.45, dk(0.45), s * 1.0, s * Math.PI / 2);
  }
  if (D.mid) {
    louvreBox(N, -1.4, ym, 0, 0.3, 0.12, 0.25);
    eoDirector(N, -3.3, ym, 0.45, 0.05);
    whip(N, -2.9, ym, 0.75, 0.8, 0.12);
    whip(N, -2.9, ym, -0.75, 0.8, -0.12);
  }
  door(N, LM.walls[0], 1.2);
  door(N, LM.walls[2], LM.walls[2].w - 1.2);

  // ── aft superstructure: main mast + hangar, aft CIWS (mount 3)
  const yh = dk(-5.9) + 0.58;
  const LH = house(N, [-7.0, -0.95, -4.75, -0.95, -4.75, 0.95, -7.0, 0.95], S.baseY(-7.0, -4.75, 0.95), yh, { taper: 0.04 });
  {
    const f = LH.walls[3];
    N.push();
    N.xf.frame(f.u[0], f.u[1], f.u[2], f.v[0], f.v[1], f.v[2], f.n[0], f.n[1], f.n[2], f.o[0], f.o[1], f.o[2]);
    for (const c of [0.27, 0.73]) {
      rbox(N.m('panel'), f.w * c, 0.24, 0.006, f.w * 0.4, 0.46, 0.012, 0.006, D.bev(1));
      if (D.hi) for (let k = 1; k < 9; k++) box(N.m('darkSteel'), f.w * c, 0.02 + k * 0.05, 0.013, f.w * 0.38, 0.004, 0.004);
    }
    N.pop();
  }
  ciws(S, N, 'ciws.aft', -6.35, yh, 0, 3, 1.4);
  const yAM = latticeMast(N, -5.25, yh - 0.01, 0, 1.0, 0.36, 0.18, 3);
  platform(N, -5.25, yAM, 0, 0.3, 0.3, true);
  radar3D(S, N, 'radar.surf', -5.25, yAM + 0.01, 0, { w: 0.34, h: 0.14, speed: 2.6 });
  mastTop(N, -5.25, yAM + 0.3, 0, 0.9);
  if (D.mid) {
    crane(N, -7.3, dk(-7.3, 0.8), 0.8, 0.9, Math.PI * 0.8);
    for (const s of [1, -1]) liferafts(N, -6.85, yh, s * 0.8, 3, 0);
  }
  // aft VLS field (6 muzzles) between the midships house and the hangar
  vls(S, N, -4.2, 0, 4, 8, 0.13, 1, 6);

  // ── flight deck
  S.deckDecal('helo', -8.3, 0, 1.6, 1.6, 0);
  if (D.mid) navLight(N, -9.45, dk(-9.45) + 0.06, 0, 'navWhite', 1);
  flagstaff(N, -9.44, dk(-9.44), 0, 0.5, 0.36, 'ensign', -1);
  flagstaff(N, 9.15, dk(9.15), 0, 0.28, 0.18, 'flag', -1);

  deckClutter(S, -6.9, 6.6, [[-3.5, -2.4], [0.25, 0.95], [4.85, 5.15], [-5.15, -4.85]]);

  S.fires([
    [7.4, dk(7.4) + 0.08, 0.2],
    [5.1, dk(5.1) + 0.05, -0.4],
    [2.8, y3 + 0.05, 0.5],
    [1.8, y4 + 0.1, 0],
    [-1.4, ym + 0.9, 0],
    [-2.9, ym + 0.05, -0.6],
    [-6.0, yh + 0.05, 0.4],
    [-8.6, dk(-8.6) + 0.05, -0.3],
  ]);
  return S.build();
}
