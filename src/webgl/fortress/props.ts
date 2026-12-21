/**
 * Shared fortress props (both teams): emplacements, railings, stairs, lamps, floodlights, masts,
 * radar, lighthouse, tanks, windows, ladders, bollards, kelp… All static pieces go into per-material
 * batches; moving parts (radar antenna, lighthouse optic) go onto the skinned rig as spinners.
 */
import * as THREE from 'three';
import type { FortressTurretKind } from '../../game/ids';
import { Batch, alongY, bbox, boulder, ccyl, lathe, mat, sphere, torus, tubePath, unitStrut, V3, type AddOpts, type RGB } from './geom';
import type { MatKey } from './matset';
import type { Rig } from './rig';
import type { Q } from './turrets';

export interface Spinner {
  bone: number;
  axis: 'x' | 'y' | 'z';
  speed: number;
  /** Stops (spins down) once damage reaches this. */
  stopAt: number;
  ang: number;
  vel: number;
}

export interface Kit {
  b(k: MatKey): Batch;
  q: Q;
  rig: Rig;
  team: 0 | 1;
  /** +1 for team 0 (enemy toward +X), −1 for team 1. */
  fx: number;
  accent: RGB;
  spinners: Spinner[];
  damage: THREE.Vector3[];
  collapse: THREE.Vector3[];
  scorch: THREE.Vector4[];
  smoke: THREE.Vector3[];
  /**
   * Collapse registry: breakable structures (pieces with show [0, th], th ∈ [0.9, 1]) fall about a pivot when
   * damage passes th. One entry per threshold: [th, pivotX, pivotY, pivotZ, mode] — mode ±1 topple (+1: top
   * falls toward −X), 2 sink straight down, 0 vanish.
   */
  falls: [number, number, number, number, number][];
  rnd(): number;
}

const HALF_PI = Math.PI / 2;
export const WARM: RGB = [6.0, 4.6, 2.9];
export const RED: RGB = [9.0, 0.7, 0.35];
export const WHITE: RGB = [6.5, 6.6, 6.2];
export const TEAL: RGB = [0.6, 6.5, 5.2];
export const AMBER: RGB = [8.0, 3.9, 0.6];

// ─────────────────────────────────────────────────────────────── lights

export interface LampOpts {
  /** Blink frequency (Hz), 0 = steady. */
  blink?: number;
  phase?: number;
  /** Damage at which the light fails (flickers ~0.2 before). */
  dmg?: number;
  /** 1 = only at night (dim at day), 0 = always on. */
  night?: number;
  r?: number;
  show?: [number, number];
}

export function lamp(k: Kit, p: THREE.Vector3, color: RGB, o: LampOpts = {}): void {
  const r = o.r ?? 0.12;
  k.b('lights').add(sphere(r, 10, 6), mat(p.x, p.y, p.z), {
    tint: color,
    show: o.show,
    extra: { aLight: [o.blink ?? 0, o.phase ?? k.rnd(), o.dmg ?? 0.55 + k.rnd() * 0.35, o.night ?? 1] },
  });
}

/** Additive light cone from `p` along `dir` (night only). */
export function beam(k: Kit, p: THREE.Vector3, dir: THREE.Vector3, len: number, r0: number, r1: number, color: RGB, strength = 0.06, dmg = 0.8): void {
  const g = new THREE.CylinderGeometry(r1, r0, 1, 16, 6, true);
  g.deleteAttribute('uv');
  const end = p.clone().addScaledVector(dir, len);
  const m = alongY(p, end);
  k.b('beams').add(g, m, {
    tint: [color[0] * strength, color[1] * strength, color[2] * strength],
    shade: (v) => {
      const t = Math.min(1, v.distanceTo(p) / len);
      return Math.pow(1 - t, 1.6);
    },
    extra: { aLight: [1, 0, dmg, 1] },
  });
  g.dispose();
}

// ─────────────────────────────────────────────────────────────── railings / stairs / ladders

/** Handrail along a polyline (posts + top and knee rails). */
export function railing(k: Kit, pts: THREE.Vector3[], h = 1.05, key: MatKey = 'galv', show?: [number, number]): void {
  const B = k.b(key);
  const post = unitStrut(k.q.lod === 0 ? 8 : 6);
  const o: AddOpts = { show };
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = a.distanceTo(b);
    const n = Math.max(1, Math.ceil(len / (k.q.lod === 0 ? 1.6 : k.q.lod === 1 ? 2.0 : 2.8)));
    for (let j = 0; j <= n; j++) {
      if (i > 0 && j === 0) continue;
      const p = a.clone().lerp(b, j / n);
      B.add(post, alongY(p, p.clone().setY(p.y + h), 0.024, 0.024), o);
    }
    for (const hh of k.q.lod === 2 ? [h] : [h, h * 0.5]) {
      B.add(post, alongY(a.clone().setY(a.y + hh), b.clone().setY(b.y + hh), 0.022, 0.022), o);
    }
  }
}

/** Straight concrete stair flight from `a` (bottom) to `b` (top), with stringer and railings. */
export function stairs(k: Kit, a: THREE.Vector3, b: THREE.Vector3, w = 1.3, show?: [number, number]): void {
  const C = k.b('concrete');
  const dir = b.clone().sub(a);
  const rise = dir.y;
  const run = Math.hypot(dir.x, dir.z);
  const ang = Math.atan2(-dir.z, dir.x);
  const n = Math.max(2, Math.round(rise / (k.q.lod === 0 ? 0.2 : k.q.lod === 1 ? 0.24 : 0.36)));
  const tread = run / n;
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    const x = a.x + dir.x * t;
    const z = a.z + dir.z * t;
    const y = a.y + rise * ((i + 1) / n) - 0.1;
    C.add(bbox(tread + 0.04, 0.2, w, 0.025), mat(x, y, z, 0, ang, 0), { show });
  }
  // solid stringer block under the flight (sunk into the slope)
  const mid = a.clone().add(b).multiplyScalar(0.5);
  const slope = Math.atan2(rise, run);
  C.add(bbox(Math.hypot(run, rise), 0.7, w + 0.1, 0.06), mat(mid.x, mid.y - 0.55, mid.z, 0, ang, slope), { show });
  // railings on both sides
  const side = new THREE.Vector3(-Math.sin(ang), 0, -Math.cos(ang)).multiplyScalar(w / 2 - 0.05);
  for (const sg of [-1, 1]) {
    const o = side.clone().multiplyScalar(sg);
    railing(k, [a.clone().add(o), b.clone().add(o)], 0.95, 'galv', show);
  }
}

export function ladder(k: Kit, x: number, y0: number, y1: number, z: number, ry = 0): void {
  const G = k.b('galv');
  const s = unitStrut(6);
  const cx = Math.cos(ry);
  const sz = Math.sin(ry);
  for (const o of [-0.22, 0.22]) {
    G.add(s, alongY(V3(x - sz * o, y0, z + cx * o), V3(x - sz * o, y1, z + cx * o), 0.025, 0.025));
  }
  const rs = k.q.lod === 0 ? 0.3 : k.q.lod === 1 ? 0.36 : 0.6;
  for (let y = y0 + rs; y < y1; y += rs) {
    G.add(s, alongY(V3(x + sz * 0.22, y, z - cx * 0.22), V3(x - sz * 0.22, y, z + cx * 0.22), 0.016, 0.016));
  }
}

export function bollard(k: Kit, x: number, y: number, z: number): void {
  k.b('steel').add(lathe([[0.2, 0], [0.2, 0.28], [0.17, 0.34], [0.26, 0.44], [0.24, 0.5], [0, 0.52]], k.q.seg(16)), mat(x, y, z));
}

// ─────────────────────────────────────────────────────────────── emplacement (static pad + parapet)

const PAD_R: Record<FortressTurretKind, number> = {
  coastalGun: 3.7,
  heavyGun: 5.3,
  aaGun: 2.8,
  ciws: 2.25,
  missileBattery: 3.5,
  torpedoTube: 0,
};

/** Concrete gun pad with a horseshoe parapet open toward the facing direction. */
export function emplacement(k: Kit, kind: FortressTurretKind, x: number, y: number, z: number, facing: number, slot: number, foundation = true): void {
  const R = PAD_R[kind];
  if (R <= 0) return;
  const C = k.b('concrete');
  const seg = k.q.seg(kind === 'heavyGun' ? 72 : 56);
  // slab (top flush with the slot height) and a buried footing skirt
  C.add(ccyl(R, 1.0, seg, 0.1), mat(x, y - 0.5, z));
  // battered foundation drum (reads as a bastion base where the pad overhangs the slope)
  if (kind !== 'ciws' && foundation) {
    const dep = kind === 'heavyGun' ? 9 : 7;
    C.add(lathe([[R - 0.1, -0.95], [R + 0.12, -1.25], [R + 0.3, -1.6], [R + 0.3 + dep * 0.16, -dep], [0, -dep]], seg), mat(x, y, z), { tint: 0.9, aoBase: y - dep, aoHeight: dep * 0.8, aoMin: 0.55 });
  }
  // steel ring plate around the turret race
  if (kind !== 'ciws') k.b('steel').add(torus(R * 0.7, 0.05, 6, seg), mat(x, y + 0.01, z, HALF_PI, 0, 0));
  // parapet (horseshoe, opening of `open` rad centred on the facing)
  const ph = kind === 'heavyGun' ? 1.25 : kind === 'ciws' ? 0.55 : kind === 'aaGun' ? 0.75 : 0.9;
  const th = kind === 'heavyGun' ? 0.85 : 0.55;
  const open = kind === 'heavyGun' ? 2.0 : kind === 'aaGun' ? 2.4 : 2.1;
  // lathe phi = 0 is +Z, increasing toward +X; facing angle f (0 = +X) → phi centre = π/2 − f
  const phiC = HALF_PI + facing;
  const phi0 = phiC + open / 2;
  const prof: [number, number][] = [
    [R + th, -0.3],
    [R + th, ph - 0.22],
    [R + th - 0.14, ph],
    [R + 0.12, ph],
    [R, ph - 0.12],
    [R, 0],
  ];
  C.add(lathe(prof, seg, phi0, Math.PI * 2 - open), mat(x, y, z));
  // end caps of the horseshoe
  for (const ph2 of [phi0, phi0 + Math.PI * 2 - open]) {
    const cx = x + Math.sin(ph2) * (R + th / 2);
    const cz = z + Math.cos(ph2) * (R + th / 2);
    C.add(bbox(th + 0.05, ph + 0.3, 0.32, 0.08), mat(cx, y + ph / 2 - 0.15, cz, 0, ph2 + HALF_PI, 0));
  }
  // ready-ammunition lockers behind the parapet
  const back = facing + Math.PI;
  for (const off of [-0.55, 0.55]) {
    const a = back + off;
    const rr = R + th + 0.55;
    k.b('paint').add(bbox(0.9, 0.75, 0.6, 0.05, k.q.bs), mat(x + Math.cos(a) * rr, y + 0.25, z - Math.sin(a) * rr, 0, a, 0), { aoBase: y - 0.2, aoHeight: 0.8 });
  }
  // railing along the open front edge
  const pts: THREE.Vector3[] = [];
  const n = 6;
  for (let i = 0; i <= n; i++) {
    const ph2 = phi0 - (open * i) / n;
    pts.push(V3(x + Math.sin(ph2) * (R - 0.12), y, z + Math.cos(ph2) * (R - 0.12)));
  }
  railing(k, pts, 0.95);
  // post lamp at the rear
  const la = back;
  const lp = V3(x + Math.cos(la) * (R + th + 0.25), y, z - Math.sin(la) * (R + th + 0.25));
  k.b('galv').add(unitStrut(6), alongY(lp, lp.clone().setY(y + 2.2), 0.04, 0.04));
  lamp(k, lp.clone().setY(y + 2.25), WARM, { r: 0.1, dmg: 0.45 + slot * 0.05 });
}

// ─────────────────────────────────────────────────────────────── masts, radar, lighthouse

/** Square lattice tower from `base` to height h; returns the top centre. */
export function latticeMast(k: Kit, base: THREE.Vector3, h: number, w0: number, w1: number, key: MatKey = 'galv', show?: [number, number]): THREE.Vector3 {
  const G = k.b(key);
  const s = unitStrut(k.q.lod === 0 ? 8 : 5);
  const levels = Math.max(3, Math.round(h / 2.2));
  const corner = (lv: number, i: number) => {
    const t = lv / levels;
    const w = (w0 + (w1 - w0) * t) / 2;
    const sx = i === 0 || i === 3 ? -1 : 1;
    const sz = i < 2 ? -1 : 1;
    return V3(base.x + sx * w, base.y + h * t, base.z + sz * w);
  };
  const o: AddOpts = { show };
  for (let lv = 0; lv < levels; lv++) {
    for (let i = 0; i < 4; i++) {
      const a = corner(lv, i);
      const b = corner(lv + 1, i);
      G.add(s, alongY(a, b, 0.07, 0.07), o);
      const c = corner(lv + 1, (i + 1) % 4);
      const d = corner(lv, (i + 1) % 4);
      G.add(s, alongY(b, c, 0.04, 0.04), o);
      // X bracing
      G.add(s, alongY(a, c, 0.03, 0.03), o);
      G.add(s, alongY(d, b, 0.03, 0.03), o);
    }
  }
  return V3(base.x, base.y + h, base.z);
}

/** Air-search radar: platform + rotating open-frame reflector (spinner on the rig). */
export function radar(k: Kit, top: THREE.Vector3, size = 1, stopAt = 0.55, show?: [number, number]): number {
  const { rig, q } = k;
  const P = k.b('paint');
  P.add(ccyl(1.5 * size, 0.18, q.seg(32), 0.04), mat(top.x, top.y + 0.09, top.z), { show });
  railing(
    k,
    Array.from({ length: 13 }, (_, i) => {
      const a = (i / 12) * Math.PI * 2;
      return V3(top.x + Math.cos(a) * 1.42 * size, top.y + 0.18, top.z + Math.sin(a) * 1.42 * size);
    }),
    0.9,
    'galv',
    show,
  );
  P.add(ccyl(0.45 * size, 0.7, q.seg(20), 0.04), mat(top.x, top.y + 0.5, top.z), { show });
  const base = rig.bone(0, top.x, top.y + 0.85, top.z);
  const sp = rig.bone(base, 0, 0, 0);
  // reflector: curved frame of tubes (parabolic in plan, flat in elevation)
  const W = 4.2 * size;
  const H = 1.35 * size;
  const curve = (u: number) => 0.55 * size * u * u;
  const cols = q.lod === 0 ? 9 : 6;
  for (let i = 0; i <= cols; i++) {
    const u = (i / cols) * 2 - 1;
    const z = u * W * 0.5;
    const x = curve(u) - 0.3 * size;
    rig.add('rigSteel', sp, ccyl(0.035, H, 6, 0.01), mat(x, 0.75 * size, z));
  }
  for (let j = 0; j <= 4; j++) {
    const y = 0.75 * size - H / 2 + (H * j) / 4;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= 8; i++) {
      const u = (i / 8) * 2 - 1;
      pts.push(V3(curve(u) - 0.3 * size, y, u * W * 0.5));
    }
    rig.add('rigSteel', sp, tubePath(pts, 0.028, 5, 2), null);
  }
  // feed horn boom
  rig.add('rigPaint', sp, bbox(1.3 * size, 0.12, 0.12, 0.03), mat(0.35 * size, 0.75 * size, 0));
  rig.add('rigPaint', sp, bbox(0.25, 0.35, 0.3, 0.05), mat(1.0 * size, 0.75 * size, 0));
  rig.add('rigPaint', sp, ccyl(0.3 * size, 0.35, q.seg(16), 0.04), mat(0, 0.1, 0));
  k.spinners.push({ bone: sp, axis: 'y', speed: 1.25, stopAt, ang: k.rnd() * 6, vel: 1.25 });
  return sp;
}

/** Whip / HF antenna mast with guy wires. */
export function antennaMast(k: Kit, base: THREE.Vector3, h: number, show?: [number, number]): void {
  const G = k.b('galv');
  const s = unitStrut(6);
  G.add(ccyl(0.09, h * 0.55, 8, 0.01, 0.06), mat(base.x, base.y + h * 0.275, base.z), { show });
  G.add(s, alongY(base.clone().setY(base.y + h * 0.55), base.clone().setY(base.y + h), 0.03, 0.03), { show });
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const yb = base.y + h * 0.5;
    G.add(s, alongY(V3(base.x, yb, base.z), V3(base.x + Math.cos(a) * h * 0.35, base.y - 0.2, base.z + Math.sin(a) * h * 0.35), 0.008, 0.008), { show });
    G.add(s, alongY(V3(base.x - 0.6, base.y + h * (0.6 + i * 0.12), base.z), V3(base.x + 0.6, base.y + h * (0.6 + i * 0.12), base.z), 0.015, 0.015), { show });
  }
  lamp(k, V3(base.x, base.y + h + 0.08, base.z), RED, { blink: 0.5, r: 0.09, night: 0.6 });
}

/** Lighthouse: tapered tower, daymark band, gallery, lantern with rotating optic + beams. */
export function lighthouse(k: Kit, base: THREE.Vector3, h: number, show: [number, number]): { top: THREE.Vector3; bone: number } {
  const { q, rig } = k;
  const P = k.b('plain');
  const seg = q.seg(40);
  const rb = 2.0;
  const rt = 1.35;
  P.add(lathe([[rb + 0.4, -1.5], [rb + 0.4, 0.4], [rb, 0.5], [rt, h], [0, h]], seg), mat(base.x, base.y, base.z), { tint: [0.92, 0.91, 0.88], show, aoBase: base.y, aoHeight: 3, aoMin: 0.6 });
  // daymark band (team accent) and a dark plinth band
  for (const [y0, y1, tint] of [
    [h * 0.42, h * 0.58, k.accent],
    [0.2, 1.0, [0.3, 0.3, 0.3] as RGB],
  ] as [number, number, RGB][]) {
    const r0 = rb + (rt - rb) * (y0 / h) + 0.015;
    const r1 = rb + (rt - rb) * (y1 / h) + 0.015;
    P.add(lathe([[r0, y0], [r1, y1]], seg), mat(base.x, base.y, base.z), { tint, show });
  }
  // windows up the tower
  for (let i = 0; i < 3; i++) {
    const y = h * (0.22 + i * 0.22);
    const r = rb + (rt - rb) * (y / h);
    const a = Math.PI / 2 - 0.3 * i;
    k.b('glass').add(bbox(0.05, 0.7, 0.42, 0.02), mat(base.x + Math.sin(a) * r, base.y + y, base.z + Math.cos(a) * r, 0, a + HALF_PI, 0), { show, extra: { aWin: [0.6] } });
  }
  // gallery + railing
  const top = base.y + h;
  P.add(ccyl(rt + 0.75, 0.22, seg, 0.04), mat(base.x, top + 0.11, base.z), { tint: [0.85, 0.85, 0.83], show });
  railing(
    k,
    Array.from({ length: 17 }, (_, i) => {
      const a = (i / 16) * Math.PI * 2;
      return V3(base.x + Math.cos(a) * (rt + 0.68), top + 0.22, base.z + Math.sin(a) * (rt + 0.68));
    }),
    0.95,
    'paint',
    show,
  );
  // lantern room: glazing, astragals, domed roof, vent ball
  const lr = rt * 0.72;
  k.b('glass').add(ccyl(lr, 1.7, seg, 0.02), mat(base.x, top + 1.1, base.z), { show, extra: { aWin: [0.25] } });
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    k.b('paint').add(bbox(0.05, 1.72, 0.05, 0.01), mat(base.x + Math.cos(a) * (lr + 0.02), top + 1.1, base.z + Math.sin(a) * (lr + 0.02)), { show });
  }
  k.b('paint').add(lathe([[lr + 0.15, 0], [lr + 0.12, 0.12], [lr * 0.7, 0.55], [0.2, 0.85], [0, 0.88]], seg), mat(base.x, top + 1.95, base.z), { tint: [0.4, 0.42, 0.42], show });
  k.b('paint').add(sphere(0.2, 12, 8), mat(base.x, top + 2.95, base.z), { show });
  // rotating optic (rig) — lens drum + two lamps
  const B = rig.bone(0, base.x, top + 1.1, base.z);
  const O = rig.bone(B, 0, 0, 0);
  rig.add('rigPlain', O, ccyl(0.45, 0.9, q.seg(16), 0.05), null, { tint: [0.9, 0.85, 0.6] });
  rig.add('rigSteel', O, ccyl(0.12, 1.4, 8, 0.02), null);
  k.spinners.push({ bone: O, axis: 'y', speed: 0.9, stopAt: 0.92, ang: 0, vel: 0.9 });
  lamp(k, V3(base.x, top + 1.1, base.z), [9, 8.5, 6.5], { r: 0.5, night: 1, dmg: 0.92, show });
  return { top: V3(base.x, top + 1.1, base.z), bone: B };
}

/** Vertical fuel / water tank with roof cone, ladder and pipe stub. */
export function tank(k: Kit, x: number, y: number, z: number, r: number, h: number, show?: [number, number]): void {
  const seg = k.q.seg(48);
  const P = k.b('paint');
  P.add(lathe([[r, 0], [r, h], [r * 0.98, h + 0.08], [r * 0.2, h + r * 0.22], [0, h + r * 0.24]], seg), mat(x, y, z), { tint: [0.86, 0.87, 0.86], show, aoBase: y, aoHeight: 1.4, aoMin: 0.62 });
  for (let i = 1; i < 4; i++) P.add(torus(r + 0.01, 0.03, 4, seg), mat(x, y + (h * i) / 4, z, HALF_PI, 0, 0), { tint: [0.7, 0.7, 0.7], show });
  k.b('plain').add(lathe([[r + 0.015, h * 0.62], [r + 0.015, h * 0.72]], seg), mat(x, y, z), { tint: k.accent, show });
  ladder(k, x + r + 0.25, y, y + h + 0.2, z, 0);
  railing(
    k,
    Array.from({ length: 7 }, (_, i) => {
      const a = -0.9 + (i / 6) * 1.8;
      return V3(x + Math.cos(a) * r * 0.92, y + h + 0.05, z + Math.sin(a) * r * 0.92);
    }),
    0.9,
    'galv',
    show,
  );
  k.b('steel').add(ccyl(0.18, 1.6, 10, 0.02), mat(x - r - 0.5, y + 0.5, z, 0, 0, HALF_PI), { show });
}

/** Window band of glass panes on a face (normal = facing direction angle `a`, 0 = +Z). */
export function windows(k: Kit, cx: number, cy: number, cz: number, a: number, count: number, w: number, h: number, gap: number, litRate = 0.55, show?: [number, number]): void {
  const total = count * w + (count - 1) * gap;
  const tx = Math.cos(a);
  const tz = -Math.sin(a);
  for (let i = 0; i < count; i++) {
    const o = -total / 2 + w / 2 + i * (w + gap);
    const lit = k.rnd() < litRate ? 0.55 + k.rnd() * 0.45 : 0;
    k.b('glass').add(bbox(w, h, 0.06, 0.015), mat(cx + tx * o, cy, cz + tz * o, 0, a, 0), { show, extra: { aWin: [lit] } });
    // mullion / sill
    k.b('paint').add(bbox(w + 0.1, 0.08, 0.16, 0.02), mat(cx + tx * o, cy - h / 2 - 0.04, cz + tz * o, 0, a, 0), { show });
  }
}

/** Kelp strand (sways in the vertex shader). */
export function kelp(k: Kit, x: number, z: number, y0: number, len: number): void {
  const seg = Math.max(6, Math.round(len * 1.2));
  const g = new THREE.PlaneGeometry(0.28, len, 1, seg);
  g.deleteAttribute('uv');
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const ph = k.rnd() * 6.28;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i) + len / 2;
    const w = 0.35 + 0.65 * Math.sin(Math.min(1, y / len) * Math.PI * 0.9 + 0.15);
    p.setXYZ(i, p.getX(i) * w + Math.sin(y * 0.7 + ph) * 0.25, y, Math.cos(y * 0.5 + ph) * 0.2);
  }
  g.computeVertexNormals();
  k.b('kelp').add(g, mat(x, y0, z, 0, k.rnd() * Math.PI, 0), { tint: [0.9 + k.rnd() * 0.3, 0.9 + k.rnd() * 0.2, 0.8], extra: { aKelp: [y0, ph] } });
  g.dispose();
}

/** Scatter boulders (rock material). */
export function boulders(k: Kit, B: Batch, x: number, y: number, z: number, n: number, spread: number, size: number): void {
  for (let i = 0; i < n; i++) {
    const s = size * (0.45 + k.rnd() * 0.9);
    const bx = x + (k.rnd() - 0.5) * spread;
    const bz = z + (k.rnd() - 0.5) * spread * 0.5;
    const g = boulder(1 + Math.floor(k.rnd() * 7), k.q.lod === 0 ? 3 : 2, 0.3);
    const dark = 0.75 + k.rnd() * 0.35;
    B.add(g, mat(bx, y + s * 0.25, bz, k.rnd() * 3, k.rnd() * 6, k.rnd() * 3, s * (0.9 + k.rnd() * 0.4), s * 0.75, s), {
      tint: [0.15 * dark, 0.142 * dark, 0.128 * dark],
      extra: { aRock: [0, 0.75] },
    });
  }
}

export { HALF_PI, tubePath };

// ─────────────────────────────────────────────────────────────── sea gate / sub pen block

export interface GateBlockOpts {
  /** x of the face toward the enemy, x of the back face, direction toward the enemy. */
  xFace: number;
  xBack: number;
  dir: 1 | -1;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  /** Opening band (z) of both openings. */
  oz0: number;
  oz1: number;
  /** Surface gate opening (y range) and sub pen opening (y range). */
  gate: [number, number];
  pen: [number, number];
  /** Bevel radius of the main block / of the slab pieces. */
  rMain: number;
  r: number;
}

/**
 * Concrete sea-gate / sub-pen block: a main block plus a 3 m front slab facing the enemy with two openings
 * (surface gate at the waterline, sub pen below). The pen runs back into the block as a tunnel whose
 * camera-side (+Z) wall is an open arcade, so the pen reads in the cutaway side view: dark end wall,
 * walkway with bollards, ceiling lights and a crane rail. Returns the slab inner x.
 */
export function gateBlock(k: Kit, o: GateBlockOpts): number {
  const C = k.b('concrete');
  const bs = k.q.bs;
  const xs = o.xFace - o.dir * 3; // slab / main block boundary
  const box = (xa: number, xb: number, ya: number, yb: number, za: number, zb: number, r: number, tint = 1) => {
    const w = Math.abs(xb - xa);
    if (w < 0.01 || yb - ya < 0.01 || zb - za < 0.01) return;
    C.add(bbox(w, yb - ya, zb - za, r, bs), mat((xa + xb) / 2, (ya + yb) / 2, (za + zb) / 2), { tint });
  };
  const [g0, g1] = o.gate;
  const [p0, p1] = o.pen;
  const endW = 1.4;
  const xEnd = o.xBack + o.dir * endW; // inner face of the pen end wall
  // main block (pen tunnel carved through it)
  box(o.xBack, xs, p1, o.y1, o.z0, o.z1, o.rMain);
  box(o.xBack, xs, o.y0, p0, o.z0, o.z1, Math.min(o.rMain, 0.5));
  box(o.xBack, xs, p0, p1, o.z0, o.oz0, 0.3);
  box(o.xBack, xEnd, p0, p1, o.oz0, o.z1, 0.3, 0.3);
  // front slab pieces around the openings
  box(xs, o.xFace, o.y0, o.y1, o.z0, o.oz0, o.r);
  box(xs, o.xFace, o.y0, p0, o.oz0, o.z1, o.r);
  box(xs, o.xFace, p1, o.y1, o.oz1, o.z1, o.r);
  box(xs, o.xFace, p1, g0, o.oz0, o.oz1, o.r);
  box(xs, o.xFace, g1, o.y1, o.oz0, o.oz1, o.r);
  // arcade on the camera side of the pen: piers + a lintel band
  const len = Math.abs(xs - xEnd);
  const n = Math.max(2, Math.round(len / 3.6));
  const pw = 0.9;
  for (let i = 0; i <= n; i++) {
    const x = xEnd + ((xs + o.dir * 2.1 - xEnd) * i) / n;
    box(x - pw / 2, x + pw / 2, p0, p1, o.oz1 + 0.2, o.z1, 0.18, 0.95);
  }
  box(o.xFace - o.dir * 0.9, o.xFace, p0, p1, o.oz1, o.z1, 0.2);
  // pen interior: darker soffit + far wall skin, walkway ledge with bollards, lights, crane rail
  const xa = Math.min(xEnd, o.xFace);
  const xb = Math.max(xEnd, o.xFace);
  const xm = (xa + xb) / 2;
  const L = xb - xa;
  // (interior surfaces darkened: little daylight reaches into the tunnel)
  C.add(bbox(L, 0.12, o.oz1 - o.oz0, 0.03), mat(xm, p1 - 0.06, (o.oz0 + o.oz1) / 2), { tint: 0.16 });
  C.add(bbox(L, p1 - p0, 0.1, 0.03), mat(xm, (p0 + p1) / 2, o.oz0 + 0.05), { tint: 0.14, shade: (p) => 0.6 + 0.4 * Math.min(1, Math.max(0, (p.y - p0) / (p1 - p0))) });
  C.add(bbox(Math.abs(xs - xEnd), 0.45, 1.3, 0.08), mat((xs + xEnd) / 2, p0 + 1.9, o.oz0 + 0.65), { tint: 0.4 });
  k.b('galv').add(bbox(Math.abs(xs - xEnd), 0.05, 0.05, 0.01), mat((xs + xEnd) / 2, p0 + 3.0, o.oz0 + 1.25));
  for (let i = 0; i < n; i++) {
    const x = xEnd + ((xs - xEnd) * (i + 0.5)) / n;
    bollard(k, x, p0 + 2.12, o.oz0 + 0.45);
    lamp(k, V3(x, p1 - 0.25, (o.oz0 + o.oz1) / 2), WARM, { r: 0.13, night: 0.35, dmg: 0.7 + k.rnd() * 0.25 });
  }
  k.b('steel').add(bbox(L, 0.25, 0.3, 0.04), mat(xm, p1 - 0.3, (o.oz0 + o.oz1) / 2 - 1.2), { tint: [0.3, 0.3, 0.3] });
  // dark inner gate of the surface gate (closed lock gate)
  k.b('steel').add(bbox(0.2, g1 - g0, o.oz1 - o.oz0, 0.05), mat(xs + o.dir * 0.1, (g0 + g1) / 2, (o.oz0 + o.oz1) / 2), { tint: [0.16, 0.16, 0.17] });
  return xs;
}
