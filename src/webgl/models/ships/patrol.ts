/**
 * Patrol vessel (≈60 m, 6 units) — original fast patrol craft: fine entry with high flared bow, small
 * stealth gun forward, wide-windowed bridge with a raked mast and rotating radar, side exhaust stacks,
 * stern launching ramp with a RHIB.
 *
 * Mounts: 0 gun (turret 1).
 */
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import { box, cylinder, rbox } from '../geom/prims';
import { bitts, ladder, mushroomVent } from '../geom/arrays';
import { Ship } from './kit/ship';
import { accentBand, deckRails, door, flagstaff, house, lifebuoy, liferafts, mooring, navLight, rhib, windows, deckClutter, bulwark } from './kit/fittings';
import { mgMount, searchlight, stealthGun } from './kit/weapons';
import { eoDirector, mastTop, navRadar, platform, poleMast, radar3D, radome, whip, yardarm } from './kit/sensors';

export function buildPatrol(lod: Lod): ModelDesc {
  const S = new Ship('patrol', lod);
  const D = S.D;
  const N = S.H;
  S.buildHull(
    {
      L: 6,
      B: 0.9,
      T: 0.24,
      D: 0.5,
      sheerFwd: 0.2,
      sheerStart: 0.45,
      rake: 0.5,
      stemExp: 0.8,
      forefoot: 0.7,
      pmbF: 0.5,
      pmbA: 0.3,
      entP: 1.8,
      entQ: 0.85,
      transomHB: 0.9,
      transomDeckHB: 0.96,
      transomY: -0.05,
      runStart: 0.4,
      runExp: 1.3,
      flareMid: 1.1,
      deckTaper: 0.55,
      deckP: 2,
      deckQ: 0.75,
      nMid: 3.2,
      nBow: 1.5,
      nStern: 3.0,
      mBow: 1.6,
      bootTop: 0.04,
    },
    { stations: 120 },
  );
  const dk = (x: number, z = 0) => S.deckY(x, z);

  S.bilgeKeels(-1.0, 1.0, 0.035);
  for (const z of [-0.22, 0.22]) {
    S.propeller({ x: -2.55, y: -0.17, z, r: 0.12, shaftX: -1.3, blades: 5 });
    S.rudder(-2.8, z, 0.17, 0.16);
  }
  S.markings(2.0, 0.32, 0.14);
  S.anchors(2.45, 0.48, 0.06);
  deckRails(S, -2.6, 1.4, 0.01, 0.075);
  bulwark(S, 1.3, 3.0, 0.065);
  mooring(S, [2.55, 1.3, -1.8, -2.85], 0.6);
  if (D.mid) bitts(N, 2.4, dk(2.4), 0, Math.PI / 2, 0.6);

  stealthGun(S, N, 'gun', 1.78, dk(1.78), 0, 0, 0.56, true);

  // superstructure: deckhouse + bridge with a wide window band
  const b0 = S.baseY(-1.5, 1.25, 0.4);
  const y1 = dk(0) + 0.26;
  const L1 = house(N, [-1.5, -0.38, 0.95, -0.38, 1.25, -0.2, 1.25, 0.2, 0.95, 0.38, -1.5, 0.38], b0, y1, { taper: 0.03 });
  const y2 = y1 + 0.24;
  const L2 = house(N, [-0.4, -0.38, 0.72, -0.38, 1.02, -0.18, 1.02, 0.18, 0.72, 0.38, -0.4, 0.38], y1 - 0.005, y2, { taper: 0.05 });
  for (const i of [1, 2, 3]) windows(N, L2.walls[i], 0.025, L2.walls[i].w - 0.025, 0.1, 0.19, i === 2 ? 3 : 2);
  windows(N, L2.walls[0], 0.05, 0.6, 0.11, 0.19, 4);
  windows(N, L2.walls[4], L2.walls[4].w - 0.6, L2.walls[4].w - 0.05, 0.11, 0.19, 4);
  accentBand(N, L1.walls[5], 0.02, 0.022);
  // bridge wings with MG mounts
  for (const s of [1, -1]) {
    rbox(N.m('super'), 0.55, y1 + 0.16, s * 0.42, 0.2, 0.06, 0.12, 0.012, D.bev(2));
    if (D.mid) {
      mgMount(N, 0.6, y1 + 0.19, s * 0.45, s * 1.3);
      navLight(N, 0.65, y1 + 0.2, s * 0.47, s > 0 ? 'navGreen' : 'navRed', 0.7);
    }
  }
  // raked tripod-style mast
  const mx = -0.05;
  poleMast(N, mx, y2, 0, 0.75, 0.03, 0.014);
  if (D.mid) {
    for (const s of [1, -1]) cylinder(N.m('panel'), mx - 0.22, y2, s * 0.22, mx, y2 + 0.5, 0, 0.012, 0.01, 6, 0);
  }
  platform(N, mx, y2 + 0.42, 0, 0.24, 0.24, true);
  radar3D(S, N, 'radar.surf', mx, y2 + 0.43, 0, { w: 0.28, h: 0.1, speed: 2.8 });
  navRadar(S, N, 'radar.nav', 0.35, y2 + 0.02, 0, 0.22, 3.6);
  yardarm(N, mx, y2 + 0.62, 0, 0.36);
  mastTop(N, mx, y2 + 0.75, 0, 0.6);
  if (D.mid) {
    eoDirector(N, 0.75, y2, 0, 0.035);
    radome(N, -0.3, y2, 0.2, 0.035, 0.02);
    searchlight(N, 0.85, y2, -0.2, 0.2);
    whip(N, -0.35, y2, -0.25, 0.5, -0.1);
    mushroomVent(N, -1.1, y1, 0.2, 0.04, 0.02);
  }
  door(N, L1.walls[0], 0.6);
  door(N, L1.walls[4], L1.walls[4].w - 0.6);
  if (D.mid) ladder(N, [-0.9, y1, 0.3], [-1.05, b0, 0.3], 0.04, 0.025);
  // side exhaust stacks aft of the deckhouse
  for (const s of [1, -1] as const) {
    N.push();
    N.translate(-1.55, y1 - 0.06, s * 0.3);
    rbox(N.m('super'), 0, 0.04, 0, 0.14, 0.2, 0.08, 0.02, D.bev(2));
    N.pop();
    S.A.exhaust(N, [-1.55, y1 + 0.16, s * 0.3], [-0.4, 1, s * 0.2]);
    rbox(N.m('soot'), -1.55, y1 + 0.145, s * 0.3, 0.1, 0.012, 0.05, 0.004, 0);
    liferafts(N, -1.35, y1, s * 0.3, 1, 0);
    lifebuoy(N, 0.3, b0 + 0.13, s * 0.39, s);
  }
  // stern ramp + RHIB
  if (D.mid) {
    rbox(N.m('darkSteel'), -2.45, dk(-2.45) - 0.03, 0, 0.7, 0.02, 0.36, 0.004, 1);
    for (const s of [1, -1]) box(N.m('steel'), -2.2, dk(-2.2) + 0.06, s * 0.24, 0.5, 0.12, 0.015);
  }
  rhib(N, -2.3, dk(-2.3) - 0.01, 0, 0.62, 0, 'white');
  flagstaff(N, -2.95, dk(-2.95), 0, 0.3, 0.18, 'ensign', -1);
  flagstaff(N, 2.92, dk(2.92), 0, 0.14, 0.09, 'flag', -1);

  deckClutter(S, -1.4, 1.5, [[1.15, 1.45]]);

  S.fires([
    [2.1, dk(2.1) + 0.05, 0.1],
    [0.6, y2 + 0.03, 0.2],
    [-0.1, y2 + 0.4, 0],
    [-1.4, y1 + 0.05, -0.2],
    [-2.3, dk(-2.3) + 0.08, 0.15],
    [1.2, dk(1.2) + 0.04, -0.3],
  ]);
  return S.build();
}
