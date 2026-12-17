/**
 * Team 1 — "Ember Sea Citadel" (original design): an offshore fortress standing on concrete caisson
 * cells and tapered shafts plus steel lattice jacket legs, carrying a heavy steel deck with gun towers,
 * a brutalist superstructure with a glazed command level, radomes, pedestal cranes, an octagonal
 * helideck, a burning flare boom and a sea-gate / sub-pen bastion caisson at the front (−X side).
 * Silhouette: flat deck + tall superstructure, towers and booms (no stepped pyramid).
 */
import * as THREE from 'three';
import { alongY, bbox, boulder, ccyl, lathe, mat, sphere, tetrapod, torus, unitStrut, V3 } from './geom';
import type { MaterialSet } from './matset';
import {
  AMBER,
  RED,
  WARM,
  WHITE,
  antennaMast,
  beam,
  bollard,
  gateBlock,
  kelp,
  ladder,
  lamp,
  latticeMast,
  radar,
  railing,
  stairs,
  windows,
  type Kit,
} from './props';
import type { SiteResult } from './azure';

export interface EmberCtx {
  lod: 0 | 1 | 2;
  mats: MaterialSet;
  group: THREE.Group;
  kit: Kit;
}

const DARK: [number, number, number] = [0.14, 0.14, 0.15];
const RUBBER: [number, number, number] = [0.05, 0.05, 0.05];
const ORANGE: [number, number, number] = [1.0, 0.36, 0.06];
const HP = Math.PI / 2;

/** Env seabed height near the citadel (approximation of the shared seabed profile). */
const seabed = (x: number) => -14 + 8.5 * THREE.MathUtils.smoothstep(x, 300, 352);

export function buildEmber(ctx: EmberCtx): SiteResult {
  const { kit } = ctx;
  const q = kit.q;
  const C = kit.b('concrete');
  const P = kit.b('paint');
  const S = kit.b('steel');
  const G = kit.b('galv');
  const A = kit.b('accent');
  const W = kit.b('plain');
  const breakBones: [number, number][] = [];
  const tube = (B: typeof S, a: THREE.Vector3, b: THREE.Vector3, r: number, show?: [number, number]) =>
    B.add(unitStrut(q.lod === 0 ? 12 : 8), alongY(a, b, r, r), { show });

  // ───────────────────────────────────────── bastion caisson: sea gate, sub pen, torpedo door (front = −X)
  const BX0 = 296.3;
  const BX1 = 310.5;
  const BZ0 = -11;
  const BZ1 = 4.4;
  const BY0 = -15.5;
  const BY1 = 4;
  const OZ0 = -5.6;
  const OZ1 = 1.6;
  // caisson + front slab with the sea gate and the sub pen (pen tunnel behind an open arcade, cutaway view)
  const FX = gateBlock(kit, { xFace: BX0, xBack: BX1, dir: -1, y0: BY0, y1: BY1, z0: BZ0, z1: BZ1, oz0: OZ0, oz1: OZ1, gate: [-2.6, 3.0], pen: [-12.8, -8.4], rMain: 1.4, r: 0.3 });
  const fx = (BX0 + FX) / 2;
  const fw = FX - BX0;
  for (const [y0, y1] of [
    [-2.6, 3.0],
    [-12.8, -8.4],
  ]) {
    C.add(bbox(fw, 0.2, OZ1 - OZ0, 0.02), mat(fx, y1 - 0.1, (OZ0 + OZ1) / 2), { tint: 0.45 });
    lamp(kit, V3(FX - 0.5, y1 - 0.45, (OZ0 + OZ1) / 2 - 2), WARM, { r: 0.12, night: 0.5 });
    lamp(kit, V3(FX - 0.5, y1 - 0.45, (OZ0 + OZ1) / 2 + 2), WARM, { r: 0.12, night: 0.5 });
    const zc = (OZ0 + OZ1) / 2;
    A.add(bbox(0.25, 0.35, OZ1 - OZ0 + 0.7, 0.05), mat(BX0 - 0.1, y1 + 0.17, zc));
    for (const z of [OZ0 - 0.17, OZ1 + 0.17]) A.add(bbox(0.25, y1 - y0, 0.35, 0.05), mat(BX0 - 0.1, (y0 + y1) / 2, z));
  }
  for (let i = 0; i < 6; i++) {
    for (const z of [OZ0 - 0.17, OZ1 + 0.17]) {
      const y = -0.4 + i * 0.6;
      if (i % 2) S.add(bbox(0.05, 0.3, 0.36, 0.01), mat(BX0 - 0.24, y, z), { tint: [0.08, 0.08, 0.08] });
      else A.add(bbox(0.05, 0.3, 0.36, 0.01), mat(BX0 - 0.24, y, z));
    }
  }
  S.add(bbox(0.3, 2.0, 2.0, 0.06), mat(BX0 - 0.02, -7, -1), { tint: [0.5, 0.5, 0.5] });
  for (const z of [-9.6, -7.4, 2.6]) {
    W.add(ccyl(0.32, 3.2, q.seg(16), 0.08), mat(BX0 - 0.35, 0.2, z), { tint: RUBBER });
  }
  // sloped glacis skirt along the front face of the bastion + livery band
  C.add(bbox(BX1 - BX0 - 1, 3.2, 1.6, 0.3), mat((BX0 + BX1) / 2 + 0.5, -0.4, BZ1 + 0.4, -0.35, 0, 0), { tint: 0.92 });
  A.add(bbox(BX1 - BX0 - 2.6, 0.55, 0.04, 0.02), mat((BX0 + BX1) / 2 + 0.8, 2.6, BZ1 + 0.02));
  for (const y of [-13.6, -6]) C.add(bbox(BX1 - BX0 - 2.8, 0.06, 0.06, 0.02), mat((BX0 + BX1) / 2 + 1, y, BZ1 + 0.01), { tint: 0.6 });
  ladder(kit, 303.4, -2.5, BY1 + 0.9, BZ1 + 0.3, 0);
  railing(kit, [V3(BX1 - 0.8, BY1, BZ1 - 0.3), V3(BX0 + 0.3, BY1, BZ1 - 0.3), V3(BX0 + 0.3, BY1, -1.6)], 1.0);
  for (const z of [-10.3, -4.0, 3.6]) bollard(kit, BX0 + 0.9, BY1, z);
  {
    const fl = V3(297.3, BY1, 3.6);
    G.add(unitStrut(6), alongY(fl, V3(fl.x, fl.y + 5.2, fl.z), 0.07, 0.07));
    P.add(bbox(0.5, 0.35, 0.6, 0.05), mat(fl.x - 0.2, fl.y + 5.25, fl.z, 0, 0, 0.5));
    lamp(kit, V3(fl.x - 0.45, fl.y + 5.1, fl.z), WHITE, { r: 0.16, dmg: 0.6 });
    beam(kit, V3(fl.x - 0.5, fl.y + 5.05, fl.z), V3(-0.75, -0.62, 0.1).normalize(), 16, 0.18, 4.5, WHITE, 0.05, 0.6);
    lamp(kit, V3(BX0 - 0.2, BY1 + 1.2, BZ1 - 0.2), [0.4, 8.0, 1.5], { r: 0.14, blink: 0.33, night: 0.3 });
    lamp(kit, V3(BX0 - 0.2, BY1 + 1.2, BZ0 + 0.2), RED, { r: 0.14, blink: 0.33, phase: 0.5, night: 0.3 });
  }

  // ───────────────────────────────────────── gun caisson tower (slot 0 on top, CIWS pillar)
  {
    const x = 311.8;
    const z = -1.2;
    const y0 = seabed(x) - 1;
    const seg = q.seg(64);
    C.add(lathe([[7.6, y0], [7.6, y0 + 3.2], [7.0, y0 + 4.2], [6.4, y0 + 5], [6.4, 7.6], [6.75, 8.2], [6.75, 9], [0, 9]], seg), mat(x, 0, z));
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      C.add(bbox(0.5, 9.5 - y0 - 6, 0.5, 0.1), mat(x + Math.sin(a) * 6.45, (y0 + 5 + 8.2) / 2, z + Math.cos(a) * 6.45, 0, a, 0), { tint: 0.94 });
    }
    S.add(lathe([[6.46, -1.2], [6.46, 1.8]], seg), mat(x, 0, z), { tint: [0.45, 0.42, 0.4] });
    A.add(lathe([[6.77, 8.35], [6.77, 8.85]], seg), mat(x, 0, z));
    railing(
      kit,
      Array.from({ length: 13 }, (_, i) => {
        const a = Math.PI * 0.15 + (i / 12) * Math.PI * 1.1;
        return V3(x + Math.sin(a) * 6.5, 9, z + Math.cos(a) * 6.5);
      }),
      1.0,
    );
    // CIWS pillar
    const px = 312;
    const pz = 4;
    C.add(lathe([[2.15, 8.5], [2.15, 12.6], [2.35, 12.9], [2.35, 14], [0, 14]], q.seg(48)), mat(px, 0, pz));
    A.add(lathe([[2.17, 11.8], [2.17, 12.1]], q.seg(48)), mat(px, 0, pz));
    ladder(kit, px - 2.3, 9, 14.6, pz, Math.PI / 2);
  }

  // ───────────────────────────────────────── main gravity base: caisson cells + tapered shafts
  const SHAFTS: [number, number][] = [
    [333, 0.2],
    [371, 0.2],
    [333, -17],
    [371, -17],
  ];
  for (const [sx, sz] of SHAFTS) {
    const y0 = seabed(sx) - 1.2;
    const seg = q.seg(56);
    // cell cluster around the shaft (domed tops), then the tapered shaft to the deck
    C.add(lathe([[5.6, y0], [5.6, y0 + 3.6], [5.0, y0 + 4.6], [3.6, y0 + 5.2], [3.3, y0 + 5.4], [2.75, 20.6], [3.1, 21.1], [0, 21.1]], seg), mat(sx, 0, sz));
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      const cx = sx + Math.sin(a) * 6.2;
      const cz = sz + Math.cos(a) * 6.2;
      if (cz > 3.6) continue;
      C.add(lathe([[3.4, y0], [3.4, y0 + 2.8], [2.9, y0 + 3.6], [1.6, y0 + 4.1], [0, y0 + 4.2]], q.seg(40)), mat(cx, 0, cz), { tint: 0.95 });
    }
    // steel ice / splash shield at the waterline, access ladder, mooring rings
    S.add(lathe([[3.2, -1.6], [3.25, -1.4], [3.12, 2.2], [3.06, 2.4]], seg), mat(sx, 0, sz), { tint: [0.5, 0.45, 0.4] });
    ladder(kit, sx, -1.5, 20.5, sz + 3.05, 0);
    for (const y of [6.5, 13.5]) C.add(torus(3.04 - (y - 2) * 0.016, 0.1, 6, seg), mat(sx, y, sz, HP, 0, 0), { tint: 0.9 });
  }
  // tubular bracing between shafts (horizontal + diagonals) — steel jacket style
  for (const z of [0.2, -17]) {
    for (const y of [8, 15]) tube(S, V3(336, y, z), V3(368, y, z), 0.45);
    tube(S, V3(335.6, 8.5, z), V3(368.4, 14.5, z), 0.38);
    tube(S, V3(335.6, 14.5, z), V3(368.4, 8.5, z), 0.38);
  }
  for (const x of [333, 371]) for (const y of [8, 15]) tube(S, V3(x, y, -14.2), V3(x, y, -2.6), 0.42);

  // steel lattice jacket at the far end (x 410–422) and under the helideck / cellar deck
  const jacket = (x0: number, x1: number, z0: number, z1: number, yt: number, levels: number[]) => {
    const corners: [number, number][] = [
      [x0, z0],
      [x1, z0],
      [x1, z1],
      [x0, z1],
    ];
    const yb = (x: number) => seabed(x) - 0.8;
    for (const [cx, cz] of corners) {
      tube(S, V3(cx, yb(cx), cz), V3(cx, yt, cz), 0.62);
      S.add(ccyl(1.1, 1.0, q.seg(20), 0.1), mat(cx, yb(cx) + 0.3, cz));
    }
    for (let li = 0; li < levels.length; li++) {
      const y = levels[li];
      for (let i = 0; i < 4; i++) {
        const [ax, az] = corners[i];
        const [bx, bz] = corners[(i + 1) % 4];
        tube(S, V3(ax, y, az), V3(bx, y, bz), 0.3);
        if (li < levels.length - 1) {
          const y2 = levels[li + 1];
          // X bracing on each face
          tube(S, V3(ax, y + 0.4, az), V3(bx, y2 - 0.4, bz), 0.22);
          tube(S, V3(bx, y + 0.4, bz), V3(ax, y2 - 0.4, az), 0.22);
        }
      }
    }
  };
  jacket(411, 421, -22, 3.2, 21, [seabed(416) + 0.5, 1.5, 8, 14.5, 21]);
  jacket(321, 329, -7.5, 2.8, 16.4, [seabed(325) + 0.5, 1.5, 8.5, 16.4]);

  // ───────────────────────────────────────── cellar deck (slot 1) on the small jacket
  {
    const x0 = 314.5;
    const x1 = 331;
    const z0 = -9;
    const z1 = 4;
    P.add(bbox(x1 - x0, 0.7, z1 - z0, 0.08, q.bs), mat((x0 + x1) / 2, 16.65, (z0 + z1) / 2));
    for (const x of [x0 + 0.6, (x0 + x1) / 2, x1 - 0.6]) S.add(bbox(0.35, 0.9, z1 - z0 - 0.4, 0.04), mat(x, 15.9, (z0 + z1) / 2));
    // knee braces down to the caisson tower top
    for (const z of [z0 + 1.0, z1 - 1.0]) tube(S, V3(316.2, 9.2, z * 0.7), V3(319, 15.6, z), 0.22);
    railing(kit, [V3(x0 + 0.2, 17, z1 - 0.2), V3(x1 - 0.2, 17, z1 - 0.2)], 1.0);
    railing(kit, [V3(x0 + 0.2, 17, z0 + 0.2), V3(x0 + 0.2, 17, z1 - 0.2)], 1.0);
    stairs(kit, V3(317, 9.05, -6.2), V3(321.4, 17.0, -7.4), 1.1);
    stairs(kit, V3(327.2, 17.0, -7.6), V3(331.4, 23.95, -7.6), 1.1);
  }

  // ───────────────────────────────────────── main deck
  const MX0 = 325;
  const MX1 = 422.5;
  const MZ0 = -24;
  const MZ1 = 5.6;
  const MY = 24;
  {
    const cx = (MX0 + MX1) / 2;
    const cz = (MZ0 + MZ1) / 2;
    P.add(bbox(MX1 - MX0, 3.0, MZ1 - MZ0, 0.15, q.bs), mat(cx, MY - 1.5, cz));
    // edge girder + stiffeners on the visible front face
    S.add(bbox(MX1 - MX0 + 0.2, 0.5, 0.3, 0.05), mat(cx, MY - 2.8, MZ1 + 0.1));
    for (let x = MX0 + 1.5; x < MX1; x += 2.6) P.add(bbox(0.16, 2.4, 0.14, 0.03), mat(x, MY - 1.5, MZ1 + 0.07));
    A.add(bbox(MX1 - MX0 - 1, 0.42, 0.04, 0.02), mat(cx, MY - 0.55, MZ1 + 0.16));
    // walkway with grating below the deck edge + pipes
    P.add(bbox(MX1 - MX0 - 2, 0.12, 1.3, 0.02), mat(cx, MY - 3.1, MZ1 + 0.7), { tint: 0.7 });
    railing(kit, [V3(MX0 + 1.5, MY - 3.05, MZ1 + 1.3), V3(MX1 - 1.5, MY - 3.05, MZ1 + 1.3)], 1.0);
    for (const [y, z, r, t] of [
      [MY - 2.2, MZ1 + 0.55, 0.28, [0.55, 0.5, 0.42]],
      [MY - 1.6, MZ1 + 0.5, 0.2, [0.35, 0.36, 0.38]],
    ] as [number, number, number, [number, number, number]][]) {
      S.add(ccyl(r, MX1 - MX0 - 4, q.seg(14), 0.03), mat(cx, y, z, 0, 0, HP), { tint: t });
    }
    // deck perimeter railing + deck furniture
    railing(kit, [V3(MX0 + 0.3, MY, MZ1 - 0.25), V3(MX0 + 2.4, MY, MZ1 - 0.25)], 1.05);
    railing(kit, [V3(336.5, MY, MZ1 - 0.25), V3(345.5, MY, MZ1 - 0.25)], 1.05);
    railing(kit, [V3(359, MY, MZ1 - 0.25), V3(MX1 - 0.3, MY, MZ1 - 0.25), V3(MX1 - 0.3, MY, MZ0 + 0.3)], 1.05);
    for (let i = 0; i < 6; i++) {
      const x = 362 + i * 2.6;
      W.add(torus(0.36, 0.08, 6, 16), mat(x, MY + 0.8, MZ1 - 0.14), { tint: ORANGE });
    }
    // containers / stores on the rear deck
    const ct: [number, number, number][] = [
      [0.55, 0.16, 0.1],
      [0.18, 0.3, 0.42],
      [0.6, 0.6, 0.58],
      [0.42, 0.33, 0.12],
    ];
    for (let i = 0; i < 7; i++) {
      const x = 404 + (i % 3) * 6.3;
      const z = -20.5 + Math.floor(i / 3) * 2.7;
      const lvl = i === 6 ? 1 : 0;
      W.add(bbox(6.0, 2.55, 2.4, 0.06, q.bs), mat(x, MY + 1.3 + lvl * 2.6, z), { tint: ct[i % ct.length] });
      for (let k = -2; k <= 2; k++) W.add(bbox(0.06, 2.3, 2.42, 0.01), mat(x + k * 1.1, MY + 1.3 + lvl * 2.6, z), { tint: ct[i % ct.length].map((v) => v * 0.8) as [number, number, number] });
    }
    // deck floodlights on posts
    for (const x of [348, 392, 418]) {
      const p = V3(x, MY, MZ1 - 0.8);
      G.add(unitStrut(6), alongY(p, V3(x, MY + 6, p.z), 0.08, 0.08));
      P.add(bbox(0.6, 0.4, 0.5, 0.06), mat(x, MY + 6.1, p.z + 0.25, 0.4, 0, 0));
      lamp(kit, V3(x, MY + 5.95, p.z + 0.5), WHITE, { r: 0.14 });
      beam(kit, V3(x, MY + 5.9, p.z + 0.55), V3(0, -0.8, 0.6).normalize(), 16, 0.2, 4.5, WHITE, 0.03, 0.6);
    }
  }

  // ───────────────────────────────────────── helideck (octagonal, cantilevered over the cellar deck)
  {
    const x = 318.8;
    const z = -1.4;
    const y = 26.6;
    const R = 6.4;
    P.add(lathe([[R, -0.55], [R, 0], [0, 0]], 8), mat(x, y, z, 0, Math.PI / 8, 0), { tint: [0.28, 0.3, 0.3] });
    P.add(lathe([[R - 0.3, -1.3], [R - 0.3, -0.55], [0, -0.55]], 8), mat(x, y, z, 0, Math.PI / 8, 0), { tint: 0.6 });
    W.add(torus(3.1, 0.14, 4, q.seg(48)), mat(x, y + 0.01, z, HP, 0, 0, 1, 1, 0.08), { tint: [0.95, 0.75, 0.15] });
    W.add(bbox(0.35, 0.03, 2.6, 0.01), mat(x - 0.9, y + 0.01, z), { tint: 0.92 });
    W.add(bbox(0.35, 0.03, 2.6, 0.01), mat(x + 0.9, y + 0.01, z), { tint: 0.92 });
    W.add(bbox(1.5, 0.03, 0.35, 0.01), mat(x, y + 0.01, z), { tint: 0.92 });
    // truss supports to the main deck end and the cellar deck
    for (const zz of [z - 4, z + 4]) {
      tube(S, V3(x + 4.5, y - 1.3, zz), V3(MX0 + 0.5, MY - 2.5, zz), 0.22);
      tube(S, V3(x + 1, y - 1.3, zz), V3(326, 17.4, zz * 0.8), 0.24);
      tube(S, V3(x - 3.5, y - 1.3, zz), V3(326, 17.4, zz * 0.8), 0.2);
    }
    // perimeter net outriggers + lights
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      if (Math.sin(a) > 0.85) continue; // gap toward the main deck
      const p = V3(x + Math.sin(a) * R, y - 0.1, z + Math.cos(a) * R);
      G.add(unitStrut(5), alongY(p, V3(x + Math.sin(a) * (R + 1.3), y - 0.35, z + Math.cos(a) * (R + 1.3)), 0.025, 0.025));
      if (i % 2 === 0) lamp(kit, V3(p.x, y + 0.08, p.z), [0.5, 6.5, 1.6], { r: 0.08, night: 0.8, dmg: 0.5 + i * 0.02 });
    }
  }

  // ───────────────────────────────────────── gun towers on the deck (slots 5 and 7)
  {
    const towers: [number, number, number, number][] = [
      [340, -2, 4.3, 29],
      [352, 0, 6.2, 33],
    ];
    for (const [x, z, r, top] of towers) {
      const seg = q.seg(64);
      C.add(lathe([[r + 0.35, MY - 0.2], [r + 0.35, MY + 0.6], [r, MY + 1.0], [r, top - 1.2], [r + 0.2, top - 0.9], [r + 0.2, top], [0, top]], seg), mat(x, 0, z));
      A.add(lathe([[r + 0.02, top - 2.4], [r + 0.02, top - 2.0]], seg), mat(x, 0, z));
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        C.add(bbox(0.4, top - MY - 2.4, 0.35, 0.08), mat(x + Math.sin(a) * (r + 0.12), (MY + 1 + top - 1.3) / 2, z + Math.cos(a) * (r + 0.12), 0, a, 0), { tint: 0.93 });
      }
      S.add(bbox(1.2, 2.2, 0.15, 0.04), mat(x, MY + 2.1, z + r + 0.02), { tint: DARK });
      lamp(kit, V3(x - 0.9, MY + 3.5, z + r + 0.2), WARM, { r: 0.09 });
    }
    stairs(kit, V3(344.6, MY, 3.9), V3(347.4, 33.0, 3.9), 1.1);
  }

  // ───────────────────────────────────────── superstructure (brutalist, glazed command level)
  {
    const x0 = 364;
    const x1 = 402;
    const z0 = -21;
    const z1 = -2.5;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    // two accommodation floors with recessed window bands
    C.add(bbox(x1 - x0, 10.2, z1 - z0, 0.35, q.bs), mat(cx, MY + 5.1, cz));
    for (const y of [MY + 2.3, MY + 6.4]) {
      windows(kit, cx, y, z1 + 0.04, 0, 14, 1.6, 1.25, 1.0, 0.55);
      C.add(bbox(x1 - x0 + 0.4, 0.3, 0.8, 0.06), mat(cx, y - 1.05, z1 + 0.25), { tint: 0.95 });
    }
    A.add(bbox(x1 - x0 + 0.04, 0.5, z1 - z0 + 0.04, 0.05), mat(cx, MY + 9.6, cz));
    // command level: set back, continuous glazing, overhanging roof
    const bx0 = 370;
    const bx1 = 396;
    const bz0 = -18;
    const bz1 = -5;
    const by = MY + 10.2;
    const sh: [number, number] = [0, 0.93];
    C.add(bbox(bx1 - bx0, 1.2, bz1 - bz0, 0.2), mat((bx0 + bx1) / 2, by + 0.6, (bz0 + bz1) / 2), { show: sh });
    kit.b('glass').add(bbox(bx1 - bx0 - 0.4, 2.6, bz1 - bz0 - 0.4, 0.05), mat((bx0 + bx1) / 2, by + 2.5, (bz0 + bz1) / 2), { show: sh, extra: { aWin: [0.9] } });
    for (let x = bx0 + 0.2; x <= bx1 - 0.2; x += 1.8) P.add(bbox(0.12, 2.6, 0.12, 0.02), mat(x, by + 2.5, bz1 - 0.2), { show: sh });
    C.add(bbox(bx1 - bx0 + 2.4, 0.7, bz1 - bz0 + 2.4, 0.18), mat((bx0 + bx1) / 2, by + 4.15, (bz0 + bz1) / 2), { show: sh });
    // bridge wings
    for (const x of [bx0 - 2.5, bx1 + 2.5]) {
      P.add(bbox(4, 0.3, 3, 0.05), mat(x, by + 1.25, bz1 - 1.5), { show: sh });
      railing(kit, [V3(x - 2, by + 1.4, bz1), V3(x + 2, by + 1.4, bz1)], 1.0, 'galv', sh);
    }
    // roof: radar on a short mast, radome, antennas
    const roofY = by + 4.5;
    const rm = latticeMast(kit, V3(376, roofY, -11.5), 5.5, 2.4, 1.2, 'galv', [0, 0.93]);
    breakBones.push([radar(kit, rm, 0.85, 0.55, [0, 0.93]), 0.93]);
    // the glazed command level caves in (with its roof radar mast)
    kit.falls.push([0.93, (bx0 + bx1) / 2, by, (bz0 + bz1) / 2, 2]);
    P.add(ccyl(1.6, 1.2, q.seg(24), 0.1), mat(389, roofY + 0.6, -11.5), { show: sh });
    W.add(sphere(2.9, q.seg(36), q.seg(24)), mat(389, roofY + 3.6, -11.5), { tint: [0.9, 0.9, 0.88], show: sh });
    antennaMast(kit, V3(394, roofY, -7), 7, sh);
    antennaMast(kit, V3(372, roofY, -7), 5, sh);
    lamp(kit, V3(389, roofY + 6.7, -11.5), RED, { blink: 0.9, r: 0.12, night: 0.4, show: sh });
    // collapsed command level (ruin)
    C.add(bbox(bx1 - bx0 - 3, 2.2, bz1 - bz0 - 2, 0.3), mat((bx0 + bx1) / 2, by + 0.8, (bz0 + bz1) / 2, 0.06, 0.04, -0.05), { tint: [0.3, 0.28, 0.26], show: [0.93, 2] });
    // lifeboats on davits along the front
    for (const x of [367.5, 398.5]) {
      W.add(lathe([[0, -2.2], [0.6, -2.0], [1.0, -1.2], [1.08, 0], [1.0, 1.2], [0.6, 2.0], [0, 2.2]], q.seg(18)), mat(x, MY + 4.6, z1 + 1.6, 0, 0, HP, 1, 1, 0.85), { tint: ORANGE });
      for (const dx of [-1.5, 1.5]) {
        S.add(bbox(0.2, 2.6, 0.2, 0.03), mat(x + dx, MY + 5.8, z1 + 0.5));
        S.add(bbox(0.18, 0.18, 1.6, 0.03), mat(x + dx, MY + 7.0, z1 + 1.2));
      }
    }
    // external stair tower
    C.add(bbox(3.2, 10.2, 3.2, 0.25, q.bs), mat(x0 - 1.6, MY + 5.1, -12));
    windows(kit, x0 - 1.6, MY + 5, -10.36, 0, 1, 0.9, 6.5, 0, 0.8);
  }

  // ───────────────────────────────────────── pedestal cranes
  const crane = (x: number, z: number, tip: THREE.Vector3, show: [number, number]) => {
    const y = MY;
    P.add(ccyl(1.2, 4.5, q.seg(24), 0.08), mat(x, y + 2.25, z), { show });
    P.add(ccyl(1.6, 0.5, q.seg(24), 0.06), mat(x, y + 4.7, z), { show });
    W.add(bbox(2.6, 2.2, 2.2, 0.12, q.bs), mat(x + 0.6, y + 6.1, z + 1.5), { tint: ORANGE, show });
    kit.b('glass').add(bbox(0.06, 1.0, 1.7, 0.02), mat(x + 1.92, y + 6.4, z + 1.5), { show, extra: { aWin: [0.7] } });
    // A-frame
    tube(S, V3(x - 0.9, y + 5, z - 0.8), V3(x - 0.3, y + 9.5, z), 0.16, show);
    tube(S, V3(x - 0.9, y + 5, z + 0.8), V3(x - 0.3, y + 9.5, z), 0.16, show);
    // lattice boom: 4 chords + bracing from the heel to the tip
    const heel = V3(x + 0.6, y + 5.4, z);
    const ax = tip.clone().sub(heel);
    const len = ax.length();
    ax.normalize();
    const side = new THREE.Vector3(0, 1, 0).cross(ax).normalize();
    const up = ax.clone().cross(side).normalize();
    const pts: THREE.Vector3[][] = [];
    for (const [s1, s2] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const chord: THREE.Vector3[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        const w = 0.55 * (1 - t * 0.55);
        chord.push(heel.clone().addScaledVector(ax, len * t).addScaledVector(side, s1 * w).addScaledVector(up, s2 * w));
      }
      pts.push(chord);
    }
    for (let c = 0; c < 4; c++) {
      for (let i = 0; i < 8; i++) {
        tube(P, pts[c][i], pts[c][i + 1], 0.09, show);
        tube(P, pts[c][i], pts[(c + 1) % 4][i + 1], 0.045, show);
      }
    }
    // luffing wire + hook block
    G.add(unitStrut(5), alongY(V3(x - 0.3, y + 9.5, z), tip, 0.03, 0.03), { show });
    G.add(unitStrut(5), alongY(tip, tip.clone().setY(tip.y - 9), 0.025, 0.025), { show });
    S.add(bbox(0.5, 0.8, 0.4, 0.08), mat(tip.x, tip.y - 9.3, tip.z), { tint: [0.8, 0.55, 0.1], show });
    lamp(kit, tip.clone().setY(tip.y + 0.4), RED, { blink: 0.6, r: 0.1, night: 0.5, show });
    // fallen boom after collapse
    tube(P, heel.clone().setY(y + 0.6), tip.clone().setY(y + 0.8).lerp(heel, 0.3), 0.5, [show[1], 2]);
  };
  crane(345, -19, V3(331, 44, -14), [0, 0.9]);
  crane(408, 1.5, V3(394, 43, 1.5), [0, 0.94]);
  kit.falls.push([0.9, 345, MY, -19, 1], [0.94, 408, MY, 1.5, 1]);

  // ───────────────────────────────────────── radome tower at the far end
  {
    // stands until the citadel falls, then topples over the side
    const top = latticeMast(kit, V3(416, MY, -15), 12, 4.2, 2.0, 'galv', [0, 1]);
    P.add(ccyl(1.8, 0.4, q.seg(28), 0.06), mat(top.x, top.y + 0.2, top.z), { show: [0, 1] });
    W.add(sphere(2.8, q.seg(36), q.seg(24)), mat(top.x, top.y + 2.9, top.z), { tint: [0.9, 0.9, 0.88], show: [0, 1] });
    lamp(kit, V3(top.x, top.y + 5.9, top.z), RED, { blink: 0.7, r: 0.12, night: 0.4, show: [0, 1] });
    kit.falls.push([1, 416, MY, -15, -1]);
  }

  // ───────────────────────────────────────── flare boom with burning flame (+ smoke locator)
  {
    const base = V3(421.5, MY - 0.5, -9);
    const tip = V3(434, 47, -9);
    const ax = tip.clone().sub(base);
    const len = ax.length();
    ax.normalize();
    const side = V3(0, 0, 1);
    const up = ax.clone().cross(side).normalize();
    const chords: THREE.Vector3[][] = [];
    for (const [s1, s2] of [
      [-1, -1],
      [1, -1],
      [0, 1],
    ]) {
      const c: THREE.Vector3[] = [];
      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        const w = 1.3 * (1 - t * 0.6);
        c.push(base.clone().addScaledVector(ax, len * t).addScaledVector(side, s1 * w).addScaledVector(up, (s2 - 0.3) * w));
      }
      chords.push(c);
    }
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 10; i++) {
        tube(G, chords[c][i], chords[c][i + 1], 0.14, [0, 0.96]);
        tube(G, chords[c][i], chords[(c + 1) % 3][i + 1], 0.06, [0, 0.96]);
        if (c === 0 && i === 0) kit.falls.push([0.96, base.x, base.y, base.z, -1]);
      }
    }
    // flare tip + flame (flickering emissive lobes, always on)
    S.add(ccyl(0.45, 1.6, q.seg(16), 0.05), mat(tip.x, tip.y + 0.6, tip.z), { show: [0, 0.96] });
    const flames: [number, number, number, number, number][] = [
      // dx, dy, r, freq, phase
      [0, 2.3, 1.2, 0, 0],
      [0.3, 3.4, 1.0, 7.3, 0.1],
      [-0.4, 3.9, 0.85, 9.1, 0.5],
      [0.6, 4.8, 0.7, 11.7, 0.3],
      [-0.2, 5.6, 0.55, 6.1, 0.8],
      [0.1, 1.6, 0.8, 13.3, 0.2],
    ];
    for (const [dx, dy, r, f, ph] of flames) {
      kit.b('lights').add(sphere(r, 12, 8), mat(tip.x + dx, tip.y + dy, tip.z, 0, 0, 0.15, 1, 1.9, 1), {
        tint: f === 0 ? [9, 4.4, 0.9] : [7, 2.6, 0.4],
        show: [0, 0.96],
        extra: { aLight: [f, ph, 0.97, 0] },
      });
    }
    kit.smoke.push(V3(tip.x + 0.5, tip.y + 7.5, tip.z));
    lamp(kit, V3(tip.x, tip.y - 1, tip.z + 1.2), RED, { blink: 0.5, r: 0.12, night: 0.4, show: [0, 0.96] });
  }

  // ───────────────────────────────────────── flag mast on the bastion
  // 12 m (vs 8.5 m on the Azure gate): the flag flies toward +x over the bastion, and at this height it
  // clears the coastal gun on the caisson tower, whose barrel would otherwise cross it from the camera.
  const pole = V3(298.6, BY1, -0.6);
  const POLE_H = 12;
  G.add(ccyl(0.09, POLE_H, 12, 0.02, 0.055), mat(pole.x, pole.y + POLE_H / 2, pole.z));
  G.add(sphere(0.13, 10, 8), mat(pole.x, pole.y + POLE_H + 0.05, pole.z));
  C.add(ccyl(0.5, 0.3, 16, 0.05), mat(pole.x, pole.y + 0.15, pole.z));

  // ───────────────────────────────────────── foundations: rubble mound + concrete armour units (tetrapods)
  const RB = kit.b('rock');
  const sm = THREE.MathUtils.smoothstep;
  const wetShade = (p: THREE.Vector3) => (p.y > 1.6 ? 1 : 0.52 + 0.48 * sm(p.y, -2.4, 1.6));
  const TP = tetrapod(q.lod === 0 ? 12 : q.lod === 1 ? 8 : 6); // LOD1/2: simplified leg profile
  const tq = new THREE.Quaternion();
  const te = new THREE.Euler();
  const tm = new THREE.Matrix4();
  const tsc = new THREE.Vector3();
  const tpos = new THREE.Vector3();
  let armourUnits = 0;
  const armour = (x: number, y: number, z: number, s: number) => {
    te.set(kit.rnd() * 6.283, kit.rnd() * 6.283, kit.rnd() * 6.283);
    tq.setFromEuler(te);
    tsc.set(s, s, s);
    tm.compose(tpos.set(x, y, z), tq, tsc);
    const k = 0.8 + kit.rnd() * 0.17;
    const sub = y < -0.8;
    C.add(TP, tm, { tint: sub ? [k * 0.64, k * 0.69, k * 0.6] : [k, k * 0.985, k * 0.95], shade: wetShade });
    armourUnits++;
  };
  const insideBastion = (x: number, z: number) => x < BX1 + 0.6 && z > BZ0 - 0.6 && z < BZ1 + 0.9;
  const nearLeg = (x: number, z: number) =>
    Math.hypot(x - 321, z - 2.8) < 1.7 || Math.hypot(x - 321, z + 7.5) < 1.7 || Math.hypot(x - 329, z - 2.8) < 1.7;
  {
    // rubble mound round the gun caisson tower, a near-flat shelf at −4.2 carrying a perched armour crest
    const cx = 311.8;
    const cz = -1.2;
    const y0 = seabed(cx) - 1;
    const PH0 = -1.45;
    const PH1 = Math.PI;
    RB.add(lathe([[12.8, y0 - 0.4], [11.6, y0 + 2.2], [10.1, -7.6], [9.3, -5.1], [8.6, -4.35], [6.2, -4.1]], q.seg(72), PH0, PH1 - PH0), mat(cx, 0, cz), {
      tint: [0.2, 0.19, 0.17],
      extra: { aRock: [0, 0.6] },
    });
    // armour: rings × layers, crest highest against the tower wall
    const rings: [number, number, number][] = [
      // radius, centre height, scale
      [7.25, -3.35, 1.62],
      [8.95, -3.45, 1.62],
      [10.55, -5.6, 1.7],
      [7.45, -1.25, 1.58],
      [9.1, -1.75, 1.58],
      [7.3, 0.75, 1.55],
      [8.75, 0.15, 1.5],
      [7.35, 2.55, 1.5],
    ];
    for (let ri = 0; ri < rings.length; ri++) {
      const [r, y, s] = rings[ri];
      const step = (2.35 * s) / 1.6 / r;
      const off = (ri % 2) * step * 0.5;
      for (let a = PH0 + 0.25 + off; a < 2.75; a += step * (0.92 + kit.rnd() * 0.16)) {
        const rr = r + (kit.rnd() - 0.5) * 0.5;
        const x = cx + Math.sin(a) * rr;
        const z = cz + Math.cos(a) * rr;
        if (z < -6.5 || insideBastion(x, z) || nearLeg(x, z)) continue;
        if (q.lod === 2 && (ri === 2 || ri === 4 || ri === 6)) continue;
        armour(x, y + (kit.rnd() - 0.5) * 0.35, z, s * (0.94 + kit.rnd() * 0.12));
      }
    }
    // loose blocks on the mound slope
    for (let i = 0; i < (q.lod === 2 ? 8 : 18); i++) {
      const a = -1.0 + kit.rnd() * 3.4;
      const r = 10.2 + kit.rnd() * 2.2;
      const x = cx + Math.sin(a) * r;
      const z = cz + Math.cos(a) * r;
      if (z < -6 || insideBastion(x, z)) continue;
      const t = (r - 10.1) / 2.7;
      const y = -7.6 + (y0 - 0.4 + 7.6) * t;
      const s = 0.7 + kit.rnd() * 0.9;
      RB.add(boulder(1 + (i % 7), q.lod === 0 ? 3 : 2, 0.3), mat(x, y + s * 0.35, z, kit.rnd() * 3, kit.rnd() * 6, 0, s * 1.3, s * 0.75, s), {
        tint: [0.15, 0.145, 0.13],
        extra: { aRock: [0, 0.65] },
      });
    }
  }
  {
    // toe berm of armour units along the front of the gravity base (seabed, two rows + a second layer)
    const rows: [number, number, number][] = [
      // z, layer lift, scale
      [7.6, 0, 1.55],
      [9.4, 0, 1.5],
      [8.5, 1.45, 1.45],
    ];
    for (let ri = 0; ri < rows.length; ri++) {
      if ((q.lod === 1 && ri === 2) || q.lod === 2) continue;
      const [zr, lift, s] = rows[ri];
      for (let x = 323 + (ri % 2) * 1.2; x < 423; x += 2.45 * (0.94 + kit.rnd() * 0.12)) {
        const z = zr + (kit.rnd() - 0.5) * 0.55;
        if (nearLeg(x, z)) continue;
        armour(x, seabed(x) + 0.42 * s + lift - 0.1, z, s * (0.94 + kit.rnd() * 0.12));
      }
    }
    // scour rock in front of the bastion and between the units
    for (let i = 0; i < 12; i++) {
      const x = i < 5 ? 299.5 + kit.rnd() * 5 : 322 + kit.rnd() * 100;
      const z = i < 5 ? 6 + kit.rnd() * 4.5 : 5.2 + kit.rnd() * 1.6;
      const s = 0.5 + kit.rnd() * 0.9;
      RB.add(boulder(1 + (i % 7), q.lod === 0 ? 3 : 2, 0.3), mat(x, seabed(x) + s * 0.2, z, kit.rnd() * 3, kit.rnd() * 6, 0, s * 1.3, s * 0.7, s), {
        tint: [0.13, 0.125, 0.115],
        extra: { aRock: [0, 0.7] },
      });
    }
  }
  // kelp in front of the armour (it grows on the rubble too)
  const nk = Math.round(26 * (q.lod === 0 ? 1 : q.lod === 1 ? 0.6 : 0.35));
  for (let i = 0; i < nk; i++) {
    const x = 300 + kit.rnd() * 118;
    const z = 10.9 + kit.rnd() * 0.7;
    const y0 = seabed(x) - 0.3;
    const len = Math.min(-y0 - 0.8, 2.5 + kit.rnd() * 5);
    if (len > 1) kelp(kit, x, z, y0, len);
  }

  // ───────────────────────────────────────── risers / J-tubes on the front shafts, anodes, boat landing
  for (const sx of [333, 371]) {
    const sz = 0.2;
    const yb = seabed(sx) - 1.2 + 5.4;
    const rAt = (y: number) => 3.3 - ((y - yb) * 0.55) / (20.6 - yb);
    for (const [a, rr] of [
      [-0.75, 0.34],
      [0.8, 0.26],
    ] as [number, number][]) {
      const ox = Math.sin(a);
      const oz = Math.cos(a);
      const off = rAt(0) + rr + 0.35;
      const top = V3(sx + ox * off, MY - 3.0, sz + oz * off);
      const bot = V3(sx + ox * off, yb - 0.2, sz + oz * off);
      S.add(unitStrut(q.seg(16)), alongY(bot, top, rr, rr), {
        tint: [0.62, 0.6, 0.55],
        shade: (p) => (p.y < 2.6 ? 0.32 : 1),
      });
      S.add(bbox(rr * 3.2, 0.9, rr * 3.2, 0.1), mat(bot.x, bot.y + 0.1, bot.z, 0, a, 0), { tint: 0.38 });
      for (let y = yb + 2; y < MY - 4; y += 3.2) {
        const r0 = rAt(y);
        const d = off - r0;
        S.add(bbox(0.18, 0.3, d + 0.1, 0.03), mat(sx + ox * (r0 + d / 2), y, sz + oz * (r0 + d / 2), 0, a, 0), { tint: [0.4, 0.4, 0.4] });
        S.add(torus(rr + 0.06, 0.07, 6, q.seg(12)), mat(sx + ox * off, y, sz + oz * off, HP, 0, 0), { tint: [0.35, 0.35, 0.35] });
      }
    }
  }
  {
    // boat landing on the east shaft
    const x = 371;
    const z = 3.9;
    const y = 1.35;
    G.add(bbox(4.6, 0.12, 1.9, 0.02), mat(x, y, z));
    for (const dx of [-2.1, 2.1]) {
      S.add(bbox(0.22, 0.3, 2.2, 0.03), mat(x + dx, y - 0.2, z - 0.25), { tint: [0.9, 0.62, 0.12] });
      W.add(ccyl(0.2, 5.2, q.seg(12), 0.06), mat(x + dx, y - 1.6, z + 1.05), { tint: RUBBER });
      tube(S, V3(x + dx, y - 0.3, z - 0.6), V3(x + dx, -2.4, 3.1), 0.12);
    }
    railing(kit, [V3(x - 2.2, y + 0.06, z + 0.85), V3(x - 0.8, y + 0.06, z + 0.85)], 1.0, 'galv');
    railing(kit, [V3(x + 0.8, y + 0.06, z + 0.85), V3(x + 2.2, y + 0.06, z + 0.85)], 1.0, 'galv');
  }
  {
    // sacrificial anodes on the submerged jacket legs
    const legs: [number, number][] = [
      [411, -22],
      [421, -22],
      [421, 3.2],
      [411, 3.2],
      [321, -7.5],
      [329, -7.5],
      [329, 2.8],
      [321, 2.8],
    ];
    for (const [lx, lz] of legs) {
      for (let y = -2.6; y > seabed(lx) + 1.2; y -= 2.8) {
        const side = lz > -5 ? 1 : -1;
        S.add(bbox(0.34, 1.7, 0.3, 0.05), mat(lx, y, lz + side * 0.95), { tint: [0.52, 0.53, 0.55] });
        for (const dy of [-0.65, 0.65]) S.add(bbox(0.08, 0.08, 0.45, 0.02), mat(lx, y + dy, lz + side * 0.72), { tint: 0.5 });
      }
    }
  }

  // ───────────────────────────────────────── anchors
  kit.damage.push(
    V3(303, 3.2, BZ1 + 0.5),
    V3(311.8, 7.5, 5.6),
    V3(312, 12.5, 6.3),
    V3(318, 17.4, 4.2),
    V3(320, 26.8, 3.8),
    V3(331, 24.6, 4.8),
    V3(340, 27.5, 2.6),
    V3(352, 31.5, 6.4),
    V3(338, MY - 1.5, MZ1 + 0.4),
    V3(371, 10, 3.6),
    V3(375, MY + 3.5, -2.0),
    V3(392, MY + 7.5, -2.0),
    V3(383, MY + 12, -4.6),
    V3(345, MY + 6, -17),
    V3(408, MY + 2, 3.8),
    V3(333, 12, 3.6),
    V3(400, MY - 1.5, MZ1 + 0.4),
    V3(416, MY + 6, -12.6),
  );
  kit.collapse.push(V3(304, 4.5, 0), V3(320, 27, -1), V3(352, 34, 0), V3(383, MY + 11, -11), V3(345, MY + 8, -18), V3(408, MY + 6, 1.5), V3(416, MY + 13, -15), V3(371, 14, 0.5));
  const scorchR = [5, 4.5, 3.5, 4, 5, 4.5, 4.5, 5.5, 6, 6, 6, 6.5, 5, 5];
  for (let i = 0; i < 14; i++) {
    const a = kit.damage[i];
    kit.scorch.push(new THREE.Vector4(a.x, a.y, a.z, scorchR[i]));
  }

  return {
    stats: { terrainMs: 0, terrainTris: 0 },
    flagTop: V3(pole.x, pole.y + POLE_H - 0.2, pole.z),
    torpedoFace: 301 - BX0,
    breakBones,
  };
}
