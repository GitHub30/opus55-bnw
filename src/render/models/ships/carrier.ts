/**
 * Aircraft carrier (≈320 m, 32 units) — original design: heavily flared hull under a wide overhanging
 * angled flight deck (layout in carrierDeck.ts, original markings in the 'flightDeck' texture), starboard
 * island with bridge, fixed arrays, lattice masts, rotating radars and an integrated funnel, three
 * deck-edge elevators, two bow catapults with blast deflectors, arresting wires, deck-edge catwalks,
 * sponsons with defensive weapons and parked strike drones (deck dressing).
 *
 * Mounts: 0 CIWS island + stern sponson (turret 2) · 1 SAM box launcher on the starboard quarter (launcher 2)
 *         · 2 catapult 0 launch point (1, direction +X).
 */
import { ShapeUtils, Vector2 } from '../../../gpu';
import type { ModelDesc } from '../../contracts';
import type { Lod } from '../geom/lod';
import type { NodeCtx } from '../geom/model';
import { box, cylinder, cylY, ellipsoid, emitGrid, polyArea, prism, quad, rbox } from '../geom/prims';
import { bitts, capstan, railing } from '../geom/arrays';
import { atlasUV } from '../textures';
import { CARRIER_DECK as CD } from './carrierDeck';
import { Ship } from './kit/ship';
import { accentBand, crane, door, flagstaff, funnel, house, liferafts, navLight, windows } from './kit/fittings';
import { boxLauncher, ciws, searchlight } from './kit/weapons';
import { arrayFace, eoDirector, latticeMast, mastTop, navRadar, platform, radar2D, radar3D, radome, whip, yardarm } from './kit/sensors';

/** Parked flying-wing strike drone (deck dressing; ≈ 1.3 units span). */
function parkedDrone(N: NodeCtx, x: number, y: number, z: number, rotY: number, s = 1): void {
  const D = N.asm.D;
  N.push();
  N.translate(x, y, z);
  N.rotY(rotY);
  N.scale(s, s, s);
  const plan = [0.62, 0, 0.05, -0.62, -0.18, -0.55, -0.14, -0.2, -0.36, 0, -0.14, 0.2, -0.18, 0.55, 0.05, 0.62];
  prism(N.m('panel'), plan, 0.06, 0.1, { r: 0.01, rs: D.bev(1), bevel: 0.012, bs: D.bev(1), bottomBevel: 0.012 });
  ellipsoid(N.m('panel'), 0.12, 0.1, 0, 0.42, 0.055, 0.13, D.pick(18, 10, 6), D.pick(8, 5, 3));
  if (D.mid) {
    rbox(N.m('darkSteel'), 0.3, 0.12, 0, 0.1, 0.02, 0.09, 0.008, 1);
    for (const [gx, gz] of [
      [0.3, 0],
      [-0.08, -0.16],
      [-0.08, 0.16],
    ]) {
      cylinder(N.m('darkSteel'), gx, 0.0, gz, gx, 0.07, gz, 0.006, 0.006, 6, 0);
      N.push();
      N.translate(gx, 0.018, gz);
      N.rotX(Math.PI / 2);
      N.translate(0, 0, -0.01);
      cylY(N.m('rubber'), 0.018, 0.018, 0.02, D.pick(10, 6, 4), 3);
      N.pop();
    }
  }
  N.pop();
}

export function buildCarrier(lod: Lod): ModelDesc {
  const S = new Ship('carrier', lod);
  const D = S.D;
  const N = S.H;
  const h = S.buildHull(
    {
      L: 31,
      B: 3.9,
      T: 1.05,
      D: 1.93,
      sheerFwd: 0,
      sheerAft: 0,
      rake: 1.5,
      stemExp: 0.7,
      forefoot: 2.6,
      pmbF: 0.62,
      pmbA: 0.3,
      entP: 2.0,
      entQ: 0.8,
      transomHB: 0.86,
      transomDeckHB: 0.95,
      transomY: -0.1,
      runStart: 0.3,
      runExp: 1.2,
      flareMid: 1.22,
      deckTaper: 0.7,
      deckP: 2,
      deckQ: 0.65,
      nMid: 8,
      nBow: 1.9,
      nStern: 3.5,
      mBow: 1.5,
      camber: 0.001,
      bootTop: 0.12,
    },
    { noDeck: true, stations: 760 },
  );
  const yTop = CD.y;
  const yBot = CD.y - CD.thick;

  // ── underwater
  S.sonarDome(2.4, 0.46, -0.6, 0.45);
  S.bilgeKeels(-6.5, 6.0, 0.13);
  for (const z of [-1.25, -0.5, 0.5, 1.25]) {
    const outer = Math.abs(z) > 1;
    S.propeller({ x: outer ? -12.9 : -13.6, y: -0.6, z, r: 0.3, shaftX: outer ? -9.5 : -10.2, blades: 5 });
  }
  for (const z of [-0.5, 0.5]) S.rudder(-14.35, z, 0.55, 0.5);
  S.markings(12.6, 1.25, 0.5);
  S.anchors(13.9, 1.55, 0.2);

  // ── flight deck slab: canonical outline, top with 0..1 UVs over the CD rect, edge walls
  let poly = CD.outline.slice();
  if (polyArea(poly) < 0) {
    const r: number[] = [];
    for (let i = poly.length / 2 - 1; i >= 0; i--) r.push(poly[i * 2], poly[i * 2 + 1]);
    poly = r;
  }
  prism(N.m('hull'), poly, yBot, yTop, { top: false, bottom: false, bevel: 0.012, bs: D.bev(1) });
  {
    const b = N.m('flightDeck');
    const n = poly.length / 2;
    const pts: Vector2[] = [];
    for (let i = 0; i < n; i++) pts.push(new Vector2(poly[i * 2], poly[i * 2 + 1]));
    // subdivide the deck into a grid-friendly triangulation by adding the outline only (flat top)
    const tris = ShapeUtils.triangulateShape(pts, []);
    const base = b.vc;
    for (const p of pts) b.v(p.x, yTop, p.y, 0, 1, 0, (p.x - CD.x0) / (CD.x1 - CD.x0), (p.y - CD.z0) / (CD.z1 - CD.z0));
    for (const [a, c, d] of tris) {
      const ny = (pts[d].x - pts[a].x) * (pts[c].y - pts[a].y) - (pts[c].x - pts[a].x) * (pts[d].y - pts[a].y);
      if (ny >= 0) b.tri(base + a, base + c, base + d);
      else b.tri(base + a, base + d, base + c);
    }
  }
  // sponson skirt: from the deck edge down to the flared hull side
  {
    const n = poly.length / 2;
    const yS = 1.35;
    const P = new Float64Array((n + 1) * 2 * 3);
    for (let i = 0; i <= n; i++) {
      const k = i % n;
      const x = poly[k * 2];
      const z = poly[k * 2 + 1];
      const xc = Math.max(h.xAft + 0.05, Math.min(h.xFwd - 0.6, x));
      const hz = h.halfBreadth(xc, yS) * 0.995;
      const q = i * 2 * 3;
      P[q] = x;
      P[q + 1] = yBot + 0.004;
      P[q + 2] = z;
      P[q + 3] = xc;
      P[q + 4] = yS;
      P[q + 5] = Math.sign(z || 1) * Math.min(Math.abs(z), hz);
    }
    emitGrid(N.m('hull'), P, n + 1, 2, { closedU: true, checkDegenerate: true });
  }

  // ── flight deck furniture
  // elevator edges
  for (const e of CD.elevators) {
    const t = 0.018;
    const y = yTop + 0.002;
    const g = N.m('darkSteel');
    box(g, (e.x0 + e.x1) / 2, y, e.z0, e.x1 - e.x0, 0.004, t);
    box(g, (e.x0 + e.x1) / 2, y, e.z1, e.x1 - e.x0, 0.004, t);
    box(g, e.x0, y, (e.z0 + e.z1) / 2, t, 0.004, e.z1 - e.z0);
    box(g, e.x1, y, (e.z0 + e.z1) / 2, t, 0.004, e.z1 - e.z0);
  }
  // catapult tracks, shuttles and jet-blast deflectors
  CD.catapults.forEach((c, i) => {
    box(N.m('darkSteel'), (c.x0 + c.x1) / 2, yTop + 0.002, c.z, c.x1 - c.x0, 0.004, 0.028);
    rbox(N.m('steel'), c.x0 + 0.15, yTop + 0.012, c.z, 0.12, 0.02, 0.05, 0.006, D.bev(1));
    // JBD panel raised behind the catapult start
    N.push();
    N.translate(c.x0 - 0.45, yTop, c.z);
    N.rotZ(-0.95);
    rbox(N.m('steel'), 0.0, 0.0, 0, 0.02, 0.36, 0.85, 0.006, D.bev(1));
    N.pop();
    if (D.mid) for (const dz of [-0.3, 0.3]) cylinder(N.m('darkSteel'), c.x0 - 0.62, yTop, c.z + dz, c.x0 - 0.38, yTop + 0.16, c.z + dz, 0.012, 0.012, 6, 0);
    if (i === 0) S.A.muzzle(2, N, [c.x1, yTop + 0.12, c.z], [1, 0, 0]);
  });
  // arresting wires across the angled deck
  {
    const ca = Math.cos(CD.angle);
    const sa = Math.sin(CD.angle);
    for (const sAlong of [3.0, 3.55, 4.1, 4.65]) {
      const cx = CD.landing.x0 + ca * sAlong;
      const cz = CD.landing.z0 + sa * sAlong;
      const px = -sa;
      const pz = ca;
      const w = CD.landing.width * 0.48;
      cylinder(N.m('steel'), cx - px * w, yTop + 0.01, cz - pz * w, cx + px * w, yTop + 0.01, cz + pz * w, 0.006, 0.006, D.pick(6, 4, 3), 0);
      if (D.mid) for (const e of [-1, 1]) rbox(N.m('darkSteel'), cx + px * w * e, yTop + 0.008, cz + pz * w * e, 0.05, 0.016, 0.05, 0.004, 1);
    }
  }
  // deck-edge catwalks + rails (outboard of the outline, just below the deck)
  if (D.mid) {
    const n = poly.length / 2;
    const off = 0.13;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = poly[i * 2];
      const az = poly[i * 2 + 1];
      const bx = poly[j * 2];
      const bz = poly[j * 2 + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const l = Math.hypot(dx, dz);
      if (l < 0.8 || Math.abs(dx) < 0.3) continue; // skip bow / stern edges
      const nx = dz / l;
      const nz = -dx / l;
      const yC = yBot - 0.06;
      const p0 = [ax + nx * off * 0.5, yC, az + nz * off * 0.5];
      const p1 = [bx + nx * off * 0.5, yC, bz + nz * off * 0.5];
      N.push();
      N.xf.alignY(p1[0] - p0[0], 0, p1[2] - p0[2], p0[0], p0[1], p0[2]);
      rbox(N.m('grating'), 0, l / 2, 0, off, l, 0.012, 0.003, 0);
      N.pop();
      railing(N, [ax + nx * off, yC + 0.006, az + nz * off, bx + nx * off, yC + 0.006, bz + nz * off], { h: 0.07, spacing: 0.15, rails: 2 });
      {
        const rot = Math.atan2(-dz, dx);
        for (let t = 0.6; t < l - 0.4; t += D.pick(1.1, 2.2, 9)) liferafts(N, ax + (dx / l) * t + nx * off * 0.5, yC + 0.006, az + (dz / l) * t + nz * off * 0.5, 2, rot);
      }
    }
  }
  // parked drones (deck dressing)
  const drones: [number, number, number][] = [
    [6.7, CD.catapults[0].z, 0],
    [-6.6, 2.55, -2.45],
    [-7.9, 2.6, -2.45],
    [-9.2, 2.62, -2.45],
    [10.0, -2.1, 2.35],
    [11.3, -1.85, 2.35],
    [-10.5, 2.62, -2.45],
    [12.6, -1.55, 2.35],
  ];
  const nDrones = D.pick(8, 4, 0);
  for (let i = 0; i < nDrones; i++) parkedDrone(N, drones[i][0], yTop, drones[i][1], drones[i][2], 1.25);

  // deck tractors and a deck crane near the island
  if (D.mid) {
    for (const [tx, tz] of [
      [-5.3, 1.6],
      [2.2, 2.6],
      [3.0, 2.65],
    ]) {
      rbox(N.m('yellow'), tx, yTop + 0.035, tz, 0.16, 0.05, 0.09, 0.012, D.bev(1));
      rbox(N.m('darkSteel'), tx - 0.03, yTop + 0.07, tz, 0.05, 0.03, 0.07, 0.006, 1);
    }
    crane(N, -5.6, yTop, 2.55, 1.2, Math.PI * 0.75);
  }
  // ── island
  const I = CD.island;
  const zc = (I.z0 + I.z1) / 2;
  const L1 = house(N, [I.x0, I.z0, I.x1, I.z0, I.x1, I.z1, I.x0, I.z1], yTop - 0.005, yTop + 0.5, { taper: 0.03 });
  const y2 = yTop + 0.95;
  const L2 = house(N, [I.x0 + 0.2, I.z0 + 0.05, 0.9, I.z0 + 0.05, 0.9, I.z1 - 0.04, I.x0 + 0.2, I.z1 - 0.04], yTop + 0.495, y2, { taper: 0.03 });
  // hull number on the island (starboard face) + bridge
  {
    const f = L2.walls[2];
    const [u0, v0, u1, v1] = atlasUV('num.carrier');
    const w = 1.3;
    const hh = 0.32;
    const s0 = f.w * 0.62 - w / 2;
    N.push();
    N.xf.frame(f.u[0], f.u[1], f.u[2], f.v[0], f.v[1], f.v[2], f.n[0], f.n[1], f.n[2], f.o[0], f.o[1], f.o[2]);
    quad(N.m('markings'), [s0, 0.06, 0.004], [s0 + w, 0.06, 0.004], [s0 + w, 0.06 + hh, 0.004], [s0, 0.06 + hh, 0.004], [u0, v0, u1, v0, u1, v1, u0, v1]);
    N.pop();
  }
  const y3 = y2 + 0.42;
  const B3 = house(N, [-1.0, I.z0 + 0.08, 0.62, I.z0 + 0.08, 0.88, I.z0 + 0.3, 0.88, I.z1 - 0.3, 0.62, I.z1 - 0.06, -1.0, I.z1 - 0.06], y2 - 0.005, y3, { taper: 0.035 });
  for (const i of [1, 2, 3]) windows(N, B3.walls[i], 0.03, B3.walls[i].w - 0.03, 0.2, 0.3, i === 2 ? 3 : 2);
  windows(N, B3.walls[0], 0.05, 1.3, 0.2, 0.3, 6);
  windows(N, B3.walls[4], B3.walls[4].w - 1.0, B3.walls[4].w - 0.05, 0.2, 0.3, 5);
  const y4 = y3 + 0.6;
  const A4 = house(N, [-0.55, zc - 0.38, 0.25, zc - 0.38, 0.6, zc - 0.05, 0.6, zc + 0.05, 0.25, zc + 0.38, -0.55, zc + 0.38, -0.85, zc + 0.08, -0.85, zc - 0.08], y3 - 0.005, y4, { taper: 0.06, r: 0.02 });
  for (const i of [1, 3, 5, 7]) arrayFace(N, A4.walls[i], A4.walls[i].w / 2, A4.walls[i].h * 0.5, Math.min(0.42, A4.walls[i].w * 0.9));
  const yM = latticeMast(N, -0.15, y4 - 0.01, zc, 1.0, 0.42, 0.22, 3);
  platform(N, -0.15, yM, zc, 0.38, 0.38, true);
  radar3D(S, N, 'radar.air', -0.15, yM + 0.01, zc, { w: 0.5, h: 0.22, speed: 1.9 });
  yardarm(N, -0.25, yM + 0.6, zc, 0.8);
  navRadar(S, N, 'radar.nav', 0.12, yM + 0.33, zc, 0.26, 3.2);
  platform(N, 0.12, yM + 0.32, zc, 0.14, 0.14, false);
  mastTop(N, -0.25, yM + 0.3, zc, 1.3);
  // primary flight control (aft) + funnel + aft mast with a long-range 2-D radar
  const PF = house(N, [-4.25, I.z0 + 0.1, -3.1, I.z0 + 0.1, -2.95, I.z0 + 0.25, -2.95, I.z1 - 0.2, -4.25, I.z1 - 0.08], y2 - 0.005, y2 + 0.38, { taper: 0.03 });
  windows(N, PF.walls[0], 0.06, PF.walls[0].w - 0.06, 0.18, 0.29, 4);
  windows(N, PF.walls[1], 0.02, PF.walls[1].w - 0.02, 0.18, 0.29, 1);
  windows(N, PF.walls[4], 0.06, PF.walls[4].w - 0.06, 0.18, 0.29, 3);
  funnel(S, { x: -2.0, z: zc, y0: y2 - 0.01, h: 0.85, l: 1.0, w: 0.6, rake: 0.22, pipes: 2 });
  const yAM = latticeMast(N, -3.6, y2 + 0.37, zc, 0.7, 0.34, 0.18, 2);
  platform(N, -3.6, yAM, zc, 0.32, 0.32, true);
  radar2D(S, N, 'radar.long', -3.6, yAM + 0.01, zc, 0.78, 0.26, 1.1);
  if (D.mid) {
    for (const dz of [-0.3, 0.3]) radome(N, 0.45, y4 - 0.04, zc + dz, 0.06, 0.035);
    eoDirector(N, 0.85, y3, zc, 0.05);
    searchlight(N, 0.9, y2, I.z0 + 0.15, -0.6);
    whip(N, -1.3, y2, I.z1 - 0.1, 0.9, 0.15);
    whip(N, -1.5, y2, I.z0 + 0.12, 0.9, -0.12);
    liferafts(N, -4.4, yTop + 0.5, I.z0 + 0.25, 3, 0);
    navLight(N, 0.95, y2 + 0.05, I.z0 + 0.06, 'navRed', 1.2);
    navLight(N, 0.95, y2 + 0.05, I.z1 - 0.06, 'navGreen', 1.2);
  }
  door(N, L1.walls[0], 1.2);
  door(N, L1.walls[0], 4.2);
  accentBand(N, L2.walls[3], 0.32, 0.04);
  // island CIWS (mount 0) on the forward end of level 1
  ciws(S, N, 'ciws.island', 1.15, yTop + 0.5, zc, 0, 1.5);

  // ── sponsons: stern CIWS (mount 0) port, SAM box launcher (mount 1) starboard
  const ySp = 1.72;
  for (const [sx, sz] of [
    [-15.0, -3.62],
    [-14.9, 3.45],
  ] as const) {
    rbox(N.m('hull'), sx, ySp - 0.04, sz, 0.62, 0.08, 0.5, 0.02, D.bev(2));
    // sponson support bracket down to the skirt
    N.push();
    N.translate(sx, ySp - 0.08, sz * 0.93);
    prism(N.m('hull'), [-0.25, -0.18, 0.25, -0.18, 0.05, 0.18, -0.05, 0.18], -0.35, 0, { taper: 0 });
    N.pop();
    if (D.mid) railing(N, [sx - 0.3, ySp, sz - 0.24 * Math.sign(sz), sx - 0.3, ySp, sz + 0.24 * Math.sign(sz), sx + 0.3, ySp, sz + 0.24 * Math.sign(sz)], { h: 0.07, spacing: 0.1 });
  }
  ciws(S, N, 'ciws.stern', -15.0, ySp, -3.62, 0, 1.5);
  boxLauncher(S, N, -14.9, ySp, 3.45, Math.PI * 0.85, 2, 1, 0.12, 0.42, 0.45, 1);

  // ── bow / stern fittings under the flight deck overhang
  if (D.mid) {
    for (const s of [1, -1]) capstan(N, 14.3, 1.93, s * 0.3, 0.07, 0.06);
    bitts(N, 14.6, 1.93, 0, Math.PI / 2, 1.3);
  }
  flagstaff(N, 15.9, yTop, 0, 0.3, 0.22, 'flag', -1);
  flagstaff(N, -15.7, yTop, 0.0, 0.5, 0.42, 'ensign', -1);
  if (D.mid) navLight(N, -15.72, yTop + 0.03, 0.4, 'navWhite', 1.3);

  S.fires([
    [12.5, yTop + 0.05, 0.4],
    [7.5, yTop + 0.05, -1.2],
    [0.0, y3 + 0.1, zc],
    [-2.0, y2 + 0.9, zc],
    [-3.0, yTop + 0.05, -2.0],
    [-9.5, yTop + 0.05, 0.8],
    [-13.5, yTop + 0.05, -1.8],
    [4.0, 1.6, -3.0],
  ]);
  return S.build();
}
