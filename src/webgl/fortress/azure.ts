/**
 * Team 0 — "Azure Headland Bastion" (original design): a natural sedimentary headland with
 * reinforced-concrete works hugging the terrain — sea gate + submarine pen + torpedo door at the tip,
 * a harbour quay, cliff galleries, a cantilevered helicopter deck with a hangar portal, lighthouse,
 * radar lattice mast, control tower, vaulted hangar, tank farm, masts, floodlights, kelp and boulders.
 * Coordinates are world space (the fortress group stays at the origin).
 */
import * as THREE from 'three';
import { buildHeadland, turretFlats, type CutBox, type Flat, type HeadlandResult } from './headland';
import { alongY, bbox, boulder, ccyl, lathe, mat, sphere, torus, unitStrut, V3 } from './geom';
import type { MaterialSet } from './matset';
import {
  AMBER,
  RED,
  TEAL,
  WARM,
  WHITE,
  antennaMast,
  beam,
  bollard,
  gateBlock,
  boulders,
  kelp,
  ladder,
  lamp,
  latticeMast,
  lighthouse,
  radar,
  railing,
  stairs,
  tank,
  windows,
  type Kit,
} from './props';

export interface SiteResult {
  stats: { terrainMs: number; terrainTris: number };
  /** Flag pole top (flag hangs from here). */
  flagTop: THREE.Vector3;
  /** Outer face distance from the torpedo slot along the facing. */
  torpedoFace: number;
  /** Rig bones scaled away at high damage (radar antenna, …): [bone, damage threshold]. */
  breakBones: [number, number][];
}

export function azureFlats(): Flat[] {
  return [
    ...turretFlats(),
    // vaulted hangar apron on the plateau
    { x: -378, z: -24, y: 37.2, r: 0, hx: 15, hz: 9, blend: 6 },
    // radar station on the summit
    { x: -408, z: -60, y: 54, r: 6, blend: 7 },
    // lighthouse knoll near the tip
    { x: -307, z: -16, y: 7.6, r: 2.8, blend: 3.2 },
    // helipad shoulder above the sea gate
    { x: -327, z: -17, y: 25.4, r: 0, hx: 5.5, hz: 5.5, blend: 4 },
  ];
}

/** Cliff galleries (casemates): x0, x1, sill y, height, front z — each sits in a recess cut into the rock. */
const GALLERIES: [number, number, number, number, number][] = [
  [-358, -343, 16.5, 4.2, 6.1],
  [-386, -371, 25.5, 4.6, 7.5],
];
const GALLERY_DEPTH = 5.5;

export function azureCuts(): CutBox[] {
  return [
    // sea gate / sub pen complex at the tip
    { min: [-309.5, -16, -11.2], max: [-296, 4.8, 4.6], r: 0.6 },
    // casemate recesses (rock wraps the ends and overhangs the roof slab)
    ...GALLERIES.map(([x0, x1, y0, h, zf]): CutBox => ({ min: [x0 - 0.15, y0 - 0.25, zf - GALLERY_DEPTH - 0.1], max: [x1 + 0.15, y0 + h + 0.4, 12], r: 0.35 })),
  ];
}

export interface AzureCtx {
  lod: 0 | 1 | 2;
  mats: MaterialSet;
  group: THREE.Group;
  kit: Kit;
}

const DARK: [number, number, number] = [0.16, 0.16, 0.17];
const RUBBER: [number, number, number] = [0.05, 0.05, 0.05];

export function buildAzure(ctx: AzureCtx): SiteResult {
  const { kit, lod } = ctx;
  const head: HeadlandResult = buildHeadland({ lod, flats: azureFlats(), cuts: azureCuts() });
  const rock = new THREE.Mesh(head.geometry, ctx.mats.get('rock'));
  rock.name = 'azure.rock';
  rock.castShadow = true;
  rock.receiveShadow = true;
  rock.matrixAutoUpdate = false;
  rock.customDepthMaterial = ctx.mats.depth;
  ctx.group.add(rock);

  const C = kit.b('concrete');
  const P = kit.b('paint');
  const S = kit.b('steel');
  const G = kit.b('galv');
  const A = kit.b('accent');
  const W = kit.b('plain');
  const T = kit.b('asphalt');
  const q = kit.q;
  const breakBones: [number, number][] = [];

  /** Front face of the rock (largest z with solid rock) at (x, y), scanning from the cutaway plane. */
  const faceZ = (x: number, y: number, zMin = -40): number => {
    for (let z = 11.5; z > zMin; z -= 0.25) if (head.sdf(x, y, z) < 0) return z;
    return zMin;
  };
  /** Ground height at (x, z) by scanning the final field downward. */
  const ground = (x: number, z: number, yTop = 70): number => {
    for (let y = yTop; y > -30; y -= 0.25) if (head.sdf(x, y, z) < 0) return y;
    return -30;
  };

  // ───────────────────────────────────────── sea gate / sub pen block at the tip
  const GX0 = -310.0;
  const GX1 = -296.3;
  const GZ0 = -11.0;
  const GZ1 = 4.4;
  const GY0 = -15.5;
  const GY1 = 4.0;
  // main block + front slab with the surface gate (y∈[-2.6,3]) and the sub pen (y∈[-14,-8.6]), z∈[-5.6,1.6];
  // the pen tunnel runs back into the block behind an open arcade (reads in the cutaway side view)
  const OZ0 = -5.6;
  const OZ1 = 1.6;
  const FX = gateBlock(kit, { xFace: GX1, xBack: GX0, dir: 1, y0: GY0, y1: GY1, z0: GZ0, z1: GZ1, oz0: OZ0, oz1: OZ1, gate: [-2.6, 3.0], pen: [-12.8, -8.4], rMain: 0.3, r: 0.22 });
  const fx = (FX + GX1) / 2;
  const fw = GX1 - FX;
  const OPEN: [number, number][] = [
    [-2.6, 3.0],
    [-12.8, -8.4],
  ];
  for (const [y0, y1] of OPEN) {
    // soffit + lamps inside the opening
    C.add(bbox(fw, 0.2, OZ1 - OZ0, 0.02), mat(fx, y1 - 0.1, (OZ0 + OZ1) / 2), { tint: 0.45 });
    lamp(kit, V3(FX + 0.5, y1 - 0.45, (OZ0 + OZ1) / 2 - 2), WARM, { r: 0.12, night: 0.5 });
    lamp(kit, V3(FX + 0.5, y1 - 0.45, (OZ0 + OZ1) / 2 + 2), WARM, { r: 0.12, night: 0.5 });
    // portal frame (accent steel) on the +X face
    const zc = (OZ0 + OZ1) / 2;
    A.add(bbox(0.25, 0.35, OZ1 - OZ0 + 0.7, 0.05), mat(GX1 + 0.1, y1 + 0.17, zc));
    for (const z of [OZ0 - 0.17, OZ1 + 0.17]) A.add(bbox(0.25, y1 - y0, 0.35, 0.05), mat(GX1 + 0.1, (y0 + y1) / 2, z));
  }
  // hazard chevrons on the gate jambs above water
  for (let i = 0; i < 6; i++) {
    for (const z of [OZ0 - 0.17, OZ1 + 0.17]) {
      const y = -0.4 + i * 0.6;
      if (i % 2) S.add(bbox(0.05, 0.3, 0.36, 0.01), mat(GX1 + 0.24, y, z), { tint: [0.08, 0.08, 0.08] });
      else A.add(bbox(0.05, 0.3, 0.36, 0.01), mat(GX1 + 0.24, y, z));
    }
  }
  // torpedo door surround (the door itself is on the rig)
  S.add(bbox(0.3, 2.0, 2.0, 0.06), mat(GX1 + 0.02, -7, -1), { tint: [0.5, 0.5, 0.5] });
  // fenders along the +X face and the +Z face at the waterline
  for (const z of [-9.6, -7.4, 2.6]) {
    W.add(ccyl(0.32, 3.2, q.seg(16), 0.08), mat(GX1 + 0.35, 0.2, z), { tint: RUBBER });
    S.add(bbox(0.3, 0.12, 0.5, 0.02), mat(GX1 + 0.2, 1.8, z));
  }
  for (let i = 0; i < 4; i++) {
    const x = -308.6 + i * 3.6;
    W.add(ccyl(0.36, 3.0, q.seg(16), 0.08), mat(x, 0.1, GZ1 + 0.38, 0, 0, Math.PI / 2), { tint: RUBBER });
  }
  // +Z face: construction joints, livery band, spouts, ladder
  for (const y of [-13.6, -6, 0.6]) C.add(bbox(GX1 - GX0 - 0.4, 0.06, 0.06, 0.02), mat((GX0 + GX1) / 2, y, GZ1 + 0.01), { tint: 0.6 });
  A.add(bbox(GX1 - GX0 - 0.8, 0.55, 0.04, 0.02), mat((GX0 + GX1) / 2, 2.6, GZ1 + 0.02));
  A.add(bbox(0.04, 0.55, GZ1 - GZ0 - 0.8, 0.02), mat(GX1 + 0.02, 2.6, (GZ0 + GZ1) / 2 - 0.2));
  for (const x of [-307.5, -301]) S.add(ccyl(0.12, 0.5, 10, 0.02), mat(x, 3.3, GZ1 + 0.25, Math.PI / 2, 0, 0));
  ladder(kit, -305.6, -2.5, GY1 + 0.9, GZ1 + 0.3, 0);
  // roof: railing, hatches, vents, davit crane, bollards
  railing(kit, [V3(GX0 + 0.6, GY1, GZ1 - 0.3), V3(GX1 - 0.3, GY1, GZ1 - 0.3), V3(GX1 - 0.3, GY1, -1.6)], 1.0);
  for (const [x, z] of [
    [-298.2, 2.2],
    [-308.6, 2.9],
  ]) {
    C.add(bbox(1.4, 0.35, 1.4, 0.08), mat(x, GY1 + 0.17, z), { tint: 0.85 });
    P.add(bbox(1.0, 0.12, 1.0, 0.04), mat(x, GY1 + 0.4, z));
  }
  P.add(ccyl(0.3, 1.0, q.seg(14), 0.03), mat(-299.0, GY1 + 0.5, -9.5));
  P.add(ccyl(0.42, 0.1, q.seg(14), 0.02), mat(-299.0, GY1 + 1.05, -9.5));
  P.add(ccyl(0.25, 3.2, q.seg(14), 0.03), mat(-297.6, GY1 + 1.6, -9.9));
  P.add(bbox(3.4, 0.3, 0.3, 0.06), mat(-296.4, GY1 + 3.0, -9.9, 0, 0, -0.18));
  G.add(unitStrut(5), alongY(V3(-294.9, GY1 + 2.7, -9.9), V3(-294.9, GY1 - 1.5, -9.9), 0.015, 0.015));
  S.add(bbox(0.3, 0.35, 0.22, 0.05), mat(-294.9, GY1 - 1.6, -9.9));
  for (const z of [-10.3, -4.0, 3.6]) bollard(kit, -297.2, GY1, z);
  // floodlight on the gate roof + pier-head navigation lights
  const fl = V3(-297.3, GY1, 3.6);
  G.add(unitStrut(6), alongY(fl, V3(fl.x, fl.y + 5.2, fl.z), 0.07, 0.07));
  P.add(bbox(0.5, 0.35, 0.6, 0.05), mat(fl.x + 0.2, fl.y + 5.25, fl.z, 0, 0, -0.5));
  lamp(kit, V3(fl.x + 0.45, fl.y + 5.1, fl.z), WHITE, { r: 0.16, dmg: 0.6 });
  beam(kit, V3(fl.x + 0.5, fl.y + 5.05, fl.z), V3(0.75, -0.62, 0.1).normalize(), 16, 0.18, 4.5, WHITE, 0.05, 0.6);
  lamp(kit, V3(GX1 + 0.2, GY1 + 1.2, GZ1 - 0.2), [0.4, 8.0, 1.5], { r: 0.14, blink: 0.33, night: 0.3 });
  lamp(kit, V3(GX1 + 0.2, GY1 + 1.2, GZ0 + 0.2), RED, { r: 0.14, blink: 0.33, phase: 0.5, night: 0.3 });

  // ───────────────────────────────────────── harbour quay along the cliff foot
  const QX0 = -336;
  const QX1 = GX0 + 0.2;
  const QZ1 = 7.7;
  const QY = 2.1;
  C.add(bbox(QX1 - QX0, QY + 10, 4.6, 0.25, q.bs), mat((QX0 + QX1) / 2, (QY - 10) / 2, QZ1 - 2.3));
  C.add(bbox(QX1 - QX0 + 0.2, 0.3, 0.9, 0.08), mat((QX0 + QX1) / 2, QY + 0.1, QZ1 - 0.35), { tint: 1.08 });
  for (let x = QX0 + 4; x < QX1; x += 4) C.add(bbox(0.05, 9.6, 0.05, 0.01), mat(x, -3.0, QZ1 + 0.01), { tint: 0.62 });
  for (let x = QX0 + 2; x < QX1 - 1; x += 5.2) {
    bollard(kit, x, QY + 0.25, QZ1 - 0.55);
    W.add(ccyl(0.3, 2.6, q.seg(16), 0.08), mat(x + 1.6, 0.3, QZ1 + 0.32), { tint: RUBBER });
  }
  ladder(kit, -318.5, -2.2, QY + 0.9, QZ1 + 0.12, 0);
  ladder(kit, -331.2, -2.2, QY + 0.9, QZ1 + 0.12, 0);
  for (const x of [-314, -326]) {
    const p = V3(x, QY + 0.25, QZ1 - 1.2);
    G.add(unitStrut(6), alongY(p, V3(x, QY + 4.4, p.z), 0.06, 0.06));
    G.add(unitStrut(6), alongY(V3(x, QY + 4.3, p.z), V3(x, QY + 4.3, p.z + 0.7), 0.04, 0.04));
    P.add(bbox(0.4, 0.14, 0.32, 0.04), mat(x, QY + 4.26, p.z + 0.75));
    lamp(kit, V3(x, QY + 4.15, p.z + 0.78), WARM, { r: 0.1 });
    beam(kit, V3(x, QY + 4.1, p.z + 0.78), V3(0, -1, 0.15).normalize(), 5, 0.1, 2.2, WARM, 0.04, 0.7);
  }
  stairs(kit, V3(-316.6, QY + 0.1, 5.2), V3(-311.9, 8.95, 3.3), 1.3);

  // ───────────────────────────────────────── CIWS tower beside the coastal gun
  {
    const x = -312;
    const z = 4;
    const top = 14;
    const base = Math.min(ground(x, z + 2.2), 8);
    C.add(lathe([[2.15, base - 1], [2.15, top - 1.4], [2.35, top - 1.1], [2.35, top], [0, top]], q.seg(48)), mat(x, 0, z));
    S.add(bbox(0.8, 1.85, 0.08, 0.03), mat(x, base + 1.05, z + 2.16), { tint: DARK });
    A.add(lathe([[2.17, top - 2.2], [2.17, top - 1.9]], q.seg(48)), mat(x, 0, z));
  }

  // ───────────────────────────────────────── helicopter deck (cantilevered) + hangar portal
  const DX0 = -327.6;
  const DX1 = -320.2;
  const DZ0 = -8.5;
  const DZ1 = 4.6;
  const DY = 21.4;
  {
    const cx = (DX0 + DX1) / 2;
    const cz = (DZ0 + DZ1) / 2;
    C.add(bbox(DX1 - DX0, 0.6, DZ1 - DZ0, 0.12, q.bs), mat(cx, DY - 0.3, cz));
    for (const x of [DX0 + 0.6, cx, DX1 - 0.6]) {
      S.add(bbox(0.35, 0.8, DZ1 - DZ0 - 0.6, 0.04), mat(x, DY - 1.0, cz));
      const zr = faceZ(x, DY - 6) - 0.4;
      S.add(unitStrut(8), alongY(V3(x, DY - 6.5, zr), V3(x, DY - 1.3, DZ1 - 1.0), 0.16, 0.16));
      S.add(ccyl(0.3, 0.2, 12, 0.03), mat(x, DY - 6.5, zr));
    }
    for (const z of [DZ1 - 1.0, cz]) S.add(bbox(DX1 - DX0 - 0.5, 0.5, 0.3, 0.04), mat(cx, DY - 0.85, z));
    // markings: touchdown ring + H, edge stripe
    W.add(torus(2.7, 0.12, 4, q.seg(48)), mat(cx, DY + 0.01, cz + 1.6, Math.PI / 2, 0, 0, 1, 1, 0.08), { tint: [0.9, 0.78, 0.25] });
    W.add(bbox(0.35, 0.03, 2.6, 0.01), mat(cx - 0.9, DY + 0.01, cz + 1.6), { tint: 0.92 });
    W.add(bbox(0.35, 0.03, 2.6, 0.01), mat(cx + 0.9, DY + 0.01, cz + 1.6), { tint: 0.92 });
    W.add(bbox(1.5, 0.03, 0.35, 0.01), mat(cx, DY + 0.01, cz + 1.6), { tint: 0.92 });
    A.add(bbox(DX1 - DX0, 0.08, 0.3, 0.02), mat(cx, DY + 0.02, DZ1 - 0.2));
    // safety net outriggers on three sides
    const net = (a: THREE.Vector3, b: THREE.Vector3) => {
      const n = Math.max(2, Math.round(a.distanceTo(b) / 1.2));
      for (let i = 0; i <= n; i++) {
        const p = a.clone().lerp(b, i / n);
        const out = p.clone();
        if (Math.abs(p.z - DZ1) < 0.01) out.z += 1.2;
        else out.x += p.x < cx ? -1.2 : 1.2;
        out.y -= 0.25;
        G.add(unitStrut(5), alongY(p, out, 0.025, 0.025));
      }
      const a2 = a.clone();
      const b2 = b.clone();
      if (Math.abs(a.z - DZ1) < 0.01) {
        a2.z += 1.2;
        b2.z += 1.2;
      } else {
        a2.x += a.x < cx ? -1.2 : 1.2;
        b2.x += b.x < cx ? -1.2 : 1.2;
      }
      a2.y -= 0.25;
      b2.y -= 0.25;
      G.add(unitStrut(5), alongY(a2, b2, 0.03, 0.03));
    };
    net(V3(DX0, DY, DZ1), V3(DX1, DY, DZ1));
    net(V3(DX0, DY, -3), V3(DX0, DY, DZ1));
    net(V3(DX1, DY, -3), V3(DX1, DY, DZ1));
    for (let i = 0; i <= 6; i++) {
      const x = DX0 + 0.2 + ((DX1 - DX0 - 0.4) * i) / 6;
      lamp(kit, V3(x, DY + 0.08, DZ1 - 0.15), TEAL, { r: 0.08, night: 0.8, dmg: 0.5 + i * 0.03 });
    }
    // hangar portal block in the slope behind the deck (door faces +Z)
    const HZ = DZ0 + 0.2;
    C.add(bbox(10.2, 7.4, 5, 0.3, q.bs), mat(cx, DY + 2.9, HZ - 2.5));
    C.add(bbox(11, 0.6, 5.6, 0.15), mat(cx, DY + 6.7, HZ - 2.4), { tint: 0.95 });
    S.add(bbox(7.0, 5.0, 0.2, 0.05), mat(cx, DY + 2.5, HZ + 0.05), { tint: [0.55, 0.57, 0.58] });
    for (let i = 1; i < 5; i++) P.add(bbox(6.9, 0.08, 0.08, 0.02), mat(cx, DY + i, HZ + 0.18));
    for (const x of [cx - 1.75, cx, cx + 1.75]) P.add(bbox(0.06, 4.9, 0.06, 0.02), mat(x, DY + 2.5, HZ + 0.18));
    A.add(bbox(7.6, 0.35, 0.08, 0.02), mat(cx, DY + 5.25, HZ + 0.12));
    lamp(kit, V3(cx - 3.8, DY + 5.6, HZ + 0.3), WARM, { r: 0.12 });
    lamp(kit, V3(cx + 3.8, DY + 5.6, HZ + 0.3), WARM, { r: 0.12 });
    beam(kit, V3(cx, DY + 6.4, HZ + 0.4), V3(0, -0.55, 1).normalize(), 12, 0.2, 4.8, WARM, 0.035, 0.55);
    windows(kit, cx + 4.3, DY + 3.0, HZ + 0.02, 0, 1, 0.8, 1.1, 0, 0.9);
    antennaMast(kit, V3(cx + 4.2, DY + 6.4, HZ - 3.5), 6);
  }

  // ───────────────────────────────────────── cliff galleries (casemates with embrasures)
  const gallery = ([x0, x1, y0, h, zf]: [number, number, number, number, number]) => {
    const yc = y0 + h / 2;
    const d = GALLERY_DEPTH;
    const cx = (x0 + x1) / 2;
    C.add(bbox(x1 - x0, h, d, 0.25, q.bs), mat(cx, yc, zf - d / 2));
    C.add(bbox(x1 - x0 + 0.6, 0.45, d + 0.5, 0.12), mat(cx, y0 + h + 0.1, zf - d / 2 + 0.25), { tint: 0.94 });
    const n = Math.max(2, Math.round((x1 - x0) / 3.6));
    for (let i = 0; i < n; i++) {
      const x = x0 + ((i + 0.5) * (x1 - x0)) / n;
      S.add(bbox(1.8, 0.6, 0.3, 0.06), mat(x, yc + 0.25, zf), { tint: [0.05, 0.05, 0.055] });
      C.add(bbox(2.4, 0.18, 0.6, 0.05), mat(x, yc + 0.68, zf + 0.12), { tint: 0.9 });
    }
    A.add(bbox(x1 - x0 - 0.4, 0.22, 0.04, 0.01), mat(cx, y0 + 0.5, zf + 0.01));
    lamp(kit, V3(x0 + 0.6, y0 + h - 0.4, zf + 0.2), WARM, { r: 0.09 });
    // set INTO the cliff (recess cut in the SDF): a sill slab, rubble cheeks where the face recedes
    C.add(bbox(x1 - x0 + 0.2, 0.35, 1.0, 0.1), mat(cx, y0 + 0.08, zf - 0.35), { tint: 0.9 });
    const RB = kit.b('rock');
    for (const [ex, sx] of [
      [x0 - 0.6, -1],
      [x1 + 0.6, 1],
    ] as [number, number][]) {
      // rubble cheeks only where the cliff recedes behind the gallery front (the end would stand proud)
      if (faceZ(ex + sx * 1.2, yc) > zf - 1.2) continue;
      for (let i = 0; i < 3; i++) {
        const s = 0.75 + kit.rnd() * 0.35;
        RB.add(
          boulder(2 + ((i + (sx > 0 ? 3 : 0)) % 7), q.lod === 0 ? 3 : 2, 0.34),
          mat(ex + sx * i * 0.9, y0 + h * (0.25 + i * 0.28), zf - d * 0.45 - i * 0.6, kit.rnd() * 3, kit.rnd() * 6, kit.rnd() * 3, 2.3 * s, h * 0.5 * s, d * 0.62 * s),
          { tint: [0.17 * s, 0.158 * s, 0.14 * s], extra: { aRock: [i === 2 ? 0.6 : 0.15, 0.7] } },
        );
      }
    }
    return zf;
  };
  const g1 = gallery(GALLERIES[0]);
  const g2 = gallery(GALLERIES[1]);
  stairs(kit, V3(-342.2, 20.7, g1 - 1.5), V3(-338.3, 28.95, -1.2), 1.2);
  stairs(kit, V3(-333.2, 24.0, -0.6), V3(-336.9, 28.98, -2.4), 1.2);
  stairs(kit, V3(-343.4, 29.0, -3.4), V3(-347.2, 32.98, -2.6), 1.2);

  // ───────────────────────────────────────── lighthouse near the tip
  const lhBase = V3(-307, 7.4, -16);
  // the lighthouse stands until the fortress falls, then topples seaward (stump remains)
  const lh = lighthouse(kit, lhBase, 14.5, [0, 1]);
  breakBones.push([lh.bone, 1]);
  kit.falls.push([1, lhBase.x, lhBase.y - 0.4, lhBase.z, -1]);
  C.add(ccyl(3.4, 1.2, q.seg(40), 0.1), mat(lhBase.x, lhBase.y - 0.2, lhBase.z));
  W.add(lathe([[2.4, -1], [2.4, 3.2], [2.1, 4.0], [1.9, 3.1], [1.7, 4.4], [0, 4.4]], q.seg(28)), mat(lhBase.x, lhBase.y, lhBase.z), { tint: [0.35, 0.33, 0.3], show: [1, 2] });

  // ───────────────────────────────────────── radar station: plinth + lattice mast + antenna
  {
    const x = -347;
    const z = -19;
    const y = ground(x, z) - 0.3;
    C.add(bbox(6.5, 1.2, 6.5, 0.15), mat(x, y + 0.3, z));
    const top = latticeMast(kit, V3(x, y + 0.9, z), 11.5, 3.4, 1.5, 'galv', [0, 0.95]);
    breakBones.push([radar(kit, top, 1.0, 0.55, [0, 0.95]), 0.95]);
    kit.falls.push([0.95, x, y + 0.9, z, 1]);
    P.add(bbox(3.2, 2.6, 2.6, 0.12, q.bs), mat(x + 4.6, y + 2.1, z + 1.2));
    C.add(bbox(3.6, 3.2, 3.0, 0.12), mat(x + 4.6, y - 0.75, z + 1.2), { aoBase: y - 2.3, aoHeight: 2.2, aoMin: 0.6 });
    windows(kit, x + 4.6, y + 2.4, z + 2.52, 0, 2, 0.7, 0.6, 0.5, 0.8);
    antennaMast(kit, V3(x + 5.6, y + 3.4, z + 0.6), 5.5);
    lamp(kit, V3(top.x, top.y + 2.6, top.z), RED, { blink: 0.8, r: 0.12, night: 0.5, dmg: 0.95 });
  }

  // ───────────────────────────────────────── control tower near the plateau edge
  {
    const x = -368;
    const z = -9.5;
    const y = ground(x, z) - 0.5;
    const shaftH = 15;
    const sh: [number, number] = [0, 0.94];
    const cab: [number, number] = [0, 0.92];
    kit.falls.push([0.92, x + 2.2, y + shaftH, z, -1], [0.94, x - 2.3, y + 1.5, z, 1]);
    C.add(bbox(4.6, shaftH, 4.6, 0.35, q.bs), mat(x, y + shaftH / 2, z), { show: sh });
    for (let i = 1; i < 5; i++) windows(kit, x, y + i * 3.1, z + 2.32, 0, 2, 0.8, 1.0, 0.8, 0.5, sh);
    A.add(bbox(4.64, 0.5, 4.64, 0.06), mat(x, y + shaftH - 1.0, z), { show: sh });
    const cy = y + shaftH;
    C.add(lathe([[2.4, 0], [3.4, 0.6], [3.5, 0.9], [0, 0.9]], q.seg(16)), mat(x, cy, z), { show: sh });
    kit.b('glass').add(lathe([[3.3, 0.9], [3.65, 3.2]], 8), mat(x, cy, z, 0, Math.PI / 8, 0), { show: cab, extra: { aWin: [0.95] } });
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      P.add(unitStrut(5), alongY(V3(x + Math.sin(a) * 3.3, cy + 0.9, z + Math.cos(a) * 3.3), V3(x + Math.sin(a) * 3.65, cy + 3.2, z + Math.cos(a) * 3.65), 0.07, 0.07), { show: cab });
    }
    P.add(lathe([[3.9, 3.2], [3.9, 3.55], [3.4, 3.75], [0, 3.8]], q.seg(16)), mat(x, cy, z), { tint: [0.75, 0.77, 0.78], show: cab });
    railing(
      kit,
      Array.from({ length: 9 }, (_, i) => {
        const a = (i / 8) * Math.PI * 2;
        return V3(x + Math.sin(a) * 3.6, cy + 3.8, z + Math.cos(a) * 3.6);
      }),
      0.9,
      'galv',
      cab,
    );
    antennaMast(kit, V3(x - 1, cy + 3.8, z), 5, cab);
    P.add(ccyl(0.08, 3.0, 8, 0.01), mat(x + 1.5, cy + 5.3, z + 0.5), { show: cab });
    P.add(sphere(0.5, 14, 10), mat(x + 1.5, cy + 7.0, z + 0.5), { tint: [0.92, 0.92, 0.9], show: cab });
    // broken stump left standing once the shaft has toppled
    C.add(bbox(4.6, 3.2, 4.6, 0.3), mat(x, y + 1.6, z, 0.05, 0.1, -0.08), { tint: [0.3, 0.28, 0.26], show: [0.94, 2] });
    // two-storey operations block at the foot
    C.add(bbox(9, 5.5, 6, 0.3, q.bs), mat(x - 6.2, y + 2.75, z + 0.8));
    windows(kit, x - 6.2, y + 1.6, z + 3.82, 0, 5, 1.0, 1.0, 0.55, 0.6);
    windows(kit, x - 6.2, y + 4.0, z + 3.82, 0, 5, 1.0, 1.0, 0.55, 0.6);
    A.add(bbox(9.04, 0.3, 6.04, 0.04), mat(x - 6.2, y + 5.3, z + 0.8));
    for (const dx of [-8.8, -4]) P.add(bbox(1.4, 0.8, 1.0, 0.08), mat(x + dx, y + 5.9, z + 0.6));
  }

  // ───────────────────────────────────────── vaulted hangar on the plateau
  {
    const x0 = -392;
    const x1 = -370;
    const z = -24;
    const y = 37.2;
    const R = 6.6;
    const L = x1 - x0;
    const seg = q.seg(40);
    const vault = new THREE.CylinderGeometry(R, R, L, seg, 1, true, 0, Math.PI);
    vault.deleteAttribute('uv');
    C.add(vault, mat((x0 + x1) / 2, y - 1.2, z, 0, 0, Math.PI / 2), { tint: 0.96 });
    vault.dispose();
    for (let x = x0 + 1; x < x1; x += 3.2) C.add(torus(R + 0.08, 0.14, 5, seg, Math.PI), mat(x, y - 1.2, z, 0, Math.PI / 2, 0), { tint: 0.9 });
    const disc = new THREE.CircleGeometry(R, seg, 0, Math.PI);
    disc.deleteAttribute('uv');
    C.add(disc, mat(x0 + 0.01, y - 1.2, z, 0, -Math.PI / 2, 0), { tint: 0.85 });
    C.add(disc, mat(x1 - 0.01, y - 1.2, z, 0, Math.PI / 2, 0), { tint: 0.85 });
    disc.dispose();
    S.add(bbox(0.2, 5.0, 8.6, 0.04), mat(x1 + 0.05, y + 1.3, z), { tint: [0.5, 0.52, 0.53] });
    A.add(bbox(0.1, 0.4, 9.2, 0.02), mat(x1 + 0.1, y + 4.0, z));
    lamp(kit, V3(x1 + 0.3, y + 4.6, z - 4.8), WARM, { r: 0.12 });
    lamp(kit, V3(x1 + 0.3, y + 4.6, z + 4.8), WARM, { r: 0.12 });
    T.add(bbox(12, 0.25, 16, 0.05), mat(x1 + 6, y + 0.02, z));
    W.add(bbox(10, 0.03, 0.25, 0.01), mat(x1 + 6, y + 0.16, z), { tint: [0.9, 0.78, 0.25] });
  }

  // ───────────────────────────────────────── tank farm near the plateau edge
  {
    const y = 39.4;
    C.add(bbox(16, 2.6, 10.5, 0.15), mat(-385, y - 1.3, -4.8));
    C.add(bbox(16.4, 0.7, 0.3, 0.06), mat(-385, y + 0.35, 0.3), { tint: 0.92 });
    tank(kit, -381.5, y, -4.2, 2.5, 5.2);
    tank(kit, -388.5, y, -5.4, 3.0, 6.0, [0, 0.93]);
    kit.falls.push([0.93, -388.5, y, -5.4, 2]);
    S.add(ccyl(0.2, 7.5, 10, 0.02), mat(-385, y + 0.6, -0.6, 0, 0, Math.PI / 2));
    W.add(boulder(3, 2, 0.4), mat(-388.5, y + 0.5, -5.4, 0, 0, 0, 3.4, 1.4, 3.1), { tint: [0.25, 0.24, 0.23], show: [0.93, 2] });
    lamp(kit, V3(-377.2, y + 3.2, 0.2), AMBER, { r: 0.1, blink: 0.25 });
  }

  // ───────────────────────────────────────── antenna masts + floodlights on the ridge
  antennaMast(kit, V3(-337, ground(-337, -18) - 0.2, -18), 9);
  antennaMast(kit, V3(-398, ground(-398, -12) - 0.2, -12), 12);
  for (const [x, z, dx] of [
    [-341, 1.5, 0.5],
    [-360, 1.0, -0.4],
  ] as [number, number, number][]) {
    const y = ground(x, z);
    G.add(unitStrut(6), alongY(V3(x, y - 0.2, z), V3(x, y + 6, z), 0.08, 0.08));
    P.add(bbox(0.6, 0.4, 0.5, 0.06), mat(x + dx * 0.4, y + 6.1, z + 0.2, 0.4, 0, 0));
    lamp(kit, V3(x + dx * 0.5, y + 5.95, z + 0.45), WHITE, { r: 0.14 });
    beam(kit, V3(x + dx * 0.5, y + 5.9, z + 0.5), V3(dx, -0.7, 0.8).normalize(), 18, 0.2, 5, WHITE, 0.03, 0.65);
  }

  // ───────────────────────────────────────── flag on the gate roof
  const pole = V3(-298.6, GY1, -0.6);
  G.add(ccyl(0.07, 8.5, 10, 0.02, 0.05), mat(pole.x, pole.y + 4.25, pole.z));
  G.add(sphere(0.12, 10, 8), mat(pole.x, pole.y + 8.55, pole.z));
  C.add(ccyl(0.45, 0.3, 16, 0.05), mat(pole.x, pole.y + 0.15, pole.z));

  // ───────────────────────────────────────── waterline boulders + kelp (cutaway band)
  const RB = kit.b('rock');
  const nb = lod === 0 ? 1 : lod === 1 ? 0.6 : 0.35;
  for (let x = -420; x < -312; x += 7) {
    if (kit.rnd() > 0.75) continue;
    const z = Math.min(11.0, faceZ(x, -0.5) + 1.2 + kit.rnd() * 1.5);
    boulders(kit, RB, x, -1.4, z, Math.round(3 * nb + 1), 4, 1.1);
  }
  const seabed = (x: number) => -14 + 8.5 * THREE.MathUtils.smoothstep(-x, 300, 352);
  const nk = Math.round(34 * nb);
  for (let i = 0; i < nk; i++) {
    const x = -428 + kit.rnd() * 116;
    const z = 8.2 + kit.rnd() * 3.0;
    let y0 = seabed(x) - 0.3;
    for (let y = -1.2; y > y0; y -= 0.3)
      if (head.sdf(x, y, z) < 0) {
        y0 = y - 0.2;
        break;
      }
    const len = Math.min(-y0 - 0.6, 3 + kit.rnd() * 6);
    if (len > 1) kelp(kit, x, z, y0, len);
  }

  // ───────────────────────────────────────── anchors (damage fires, collapse blasts, scorch)
  const fz = (x: number, y: number) => faceZ(x, y) + 0.6;
  kit.damage.push(
    V3(-303, 3.2, GZ1 + 0.4),
    V3(-322, QY + 0.6, QZ1 - 0.8),
    V3(-309, 9.6, 4.2),
    V3(-312, 12.5, 6.3),
    V3(-318, 17.6, -0.2),
    V3(-324, DY + 0.3, 3.4),
    V3(-331, 24.6, 4.7),
    V3(-324, DY + 3.5, DZ0 + 0.6),
    V3(-340, 29.6, 1.4),
    V3(-350, 18.5, g1 + 0.2),
    V3(-352, 33.6, 4.8),
    V3(-338, 12, fz(-338, 12)),
    V3(-368, 45, -6.6),
    V3(-385, 42, -0.6),
    V3(-378, 27.5, g2 + 0.2),
    V3(-307, 14, -13.8),
    V3(-361, 27, fz(-361, 27)),
    V3(-347, 43.5, -16),
  );
  kit.collapse.push(
    V3(-303, 3.5, 1.5),
    V3(-324, 22, 1),
    V3(-352, 34.5, 1),
    V3(-368, 50, -9),
    V3(-386, 42, -4),
    V3(-347, 50, -19),
    V3(-307, 20, -16),
    V3(-336, 27, 0),
  );
  const scorchR = [5, 4.5, 4.5, 3.5, 4, 5, 4, 4.5, 4.5, 5.5, 5.5, 6, 5, 5];
  for (let i = 0; i < 14; i++) {
    const a = kit.damage[i];
    kit.scorch.push(new THREE.Vector4(a.x, a.y, a.z, scorchR[i]));
  }

  return {
    stats: { terrainMs: head.stats.ms, terrainTris: head.stats.triangles },
    flagTop: V3(pole.x, pole.y + 8.3, pole.z),
    torpedoFace: GX1 + 301,
    breakBones,
  };
}
