/**
 * Unit roster of STEELWAKE (original design and numbers).
 *
 * Weapon `mount` indices follow src/game/mounts.ts exactly. Counter system:
 *   • surface guns / anti-ship missiles beat surface ships;
 *   • submarines are only hurt by ASW: depth charges / ASW rockets, torpedoes, helicopters, patrol planes,
 *     the sonar special and the fortress torpedo tube;
 *   • aircraft are only hurt by AA: SAMs, CIWS, AA guns and fighters;
 *   • fighters counter air, bombers wreck ships and fortresses but die to AA;
 *   • battleship / carrier / missile sub are expensive late-game anchors.
 */
import type { Domain, UnitTypeId } from '../ids';
import { MOUNTS } from '../mounts';
import type { TargetClass, UnitDef, WeaponDef } from '../types';

/** Simulation extensions of the public WeaponDef contract (extra fields are optional and invisible to the UI). */
export interface SimWeaponDef extends WeaponDef {
  /** Point defence: chance per round (CIWS / AA guns) or per missile (SAM) to destroy an incoming missile. */
  pd?: number;
  /** Turret slew rate (rad/s) for 'turret' mounts. Default 2.6. */
  slew?: number;
  /** Multiplier of the per-kind fortress damage (FORTRESS_DAMAGE). Default 1. */
  fortressMul?: number;
}

export type UnitRole = 'antiSurface' | 'antiSub' | 'antiAir' | 'siege' | 'capital' | 'scout';

/** Simulation extensions of the public UnitDef contract. */
export interface SimUnitDef extends UnitDef {
  weapons: readonly SimWeaponDef[];
  /** Short tags for AI composition logic. */
  roles: readonly UnitRole[];
  /** Carrier: holds position this far from the nearest enemy surface unit / fortress front. */
  holdRange?: number;
  /** Carrier: max live drones and seconds between launches. */
  drones?: { cap: number; interval: number };
  /** Aircraft: turn radius of the 180° banking turn and how far they fly past a target before turning. */
  air?: { turnRadius: number; overshoot: number; hover?: boolean };
}

const W = (w: SimWeaponDef): SimWeaponDef => w;
const S: TargetClass = 'surface';
const U: TargetClass = 'sub';
const A: TargetClass = 'air';
const F: TargetClass = 'fortress';

const CIWS = (mount: number, range = 32): SimWeaponDef =>
  W({ id: 'ciws', projectile: 'bullet', targets: [A], range, damage: 4, reload: 0.9, burst: 8, burstInterval: 0.045, speed: 230, mount, spread: 0.03, pd: 0.1, slew: 5 });

export const UNIT_DEFS: Record<UnitTypeId, SimUnitDef> = {
  // ───────────────────────────────────────────── surface (shipyard)
  patrol: {
    id: 'patrol', domain: 'surface', tier: 1, cost: 50, buildTime: 4.5, hp: 150, armor: 0, speed: 11, length: 6, altitude: 0,
    score: 50, buildable: true, roles: ['antiSurface', 'scout'],
    weapons: [
      W({ id: 'autocannon', projectile: 'bullet', targets: [S, F], range: 46, damage: 9, reload: 1.5, burst: 5, burstInterval: 0.09, speed: 150, mount: 0, spread: 0.018, slew: 4 }),
    ],
  },
  corvette: {
    id: 'corvette', domain: 'surface', tier: 1, cost: 110, buildTime: 7, hp: 340, armor: 2, speed: 8.5, length: 10, altitude: 0,
    score: 110, buildable: true, roles: ['antiSurface', 'antiSub', 'antiAir'],
    weapons: [
      W({ id: 'gun76', projectile: 'shell', targets: [S, F], range: 64, damage: 24, splash: 3, reload: 2, speed: 52, mount: 0, spread: 0.012, slew: 3 }),
      W({ id: 'aswRocket', projectile: 'depthCharge', targets: [U], range: 46, damage: 50, splash: 5, reload: 3.5, burst: 2, burstInterval: 0.3, speed: 40, mount: 1 }),
      W({ id: 'samShort', projectile: 'sam', targets: [A], range: 62, damage: 40, reload: 3, speed: 75, mount: 2, pd: 0.45 }),
    ],
  },
  destroyer: {
    id: 'destroyer', domain: 'surface', tier: 2, cost: 260, buildTime: 13, hp: 700, armor: 4, speed: 8.5, length: 15, altitude: 0,
    score: 260, buildable: true, roles: ['antiSurface', 'antiSub', 'antiAir'],
    weapons: [
      W({ id: 'gun127', projectile: 'shell', targets: [S, F], range: 82, damage: 34, splash: 3.5, reload: 2.1, speed: 56, mount: 0, spread: 0.012, slew: 2.6 }),
      W({ id: 'vlsSam', projectile: 'sam', targets: [A], range: 88, damage: 38, reload: 2.8, burst: 2, burstInterval: 0.35, speed: 85, mount: 1, pd: 0.6 }),
      W({ id: 'torpedo', projectile: 'torpedo', targets: [S, U], range: 70, damage: 110, splash: 2, reload: 6, speed: 22, mount: 2 }),
      W({ id: 'aswVls', projectile: 'depthCharge', targets: [U], range: 62, damage: 55, splash: 5, reload: 4, burst: 2, burstInterval: 0.35, speed: 46, mount: 1 }),
      CIWS(3),
    ],
  },
  cruiser: {
    id: 'cruiser', domain: 'surface', tier: 2, cost: 400, buildTime: 19, hp: 980, armor: 5, speed: 7.5, length: 19, altitude: 0,
    score: 400, buildable: true, roles: ['antiSurface', 'antiAir', 'siege'],
    weapons: [
      W({ id: 'antiShipMissile', projectile: 'missile', targets: [S, F], range: 125, damage: 80, splash: 3, reload: 6, burst: 2, burstInterval: 0.5, speed: 46, mount: 0 }),
      W({ id: 'areaSam', projectile: 'sam', targets: [A], range: 115, damage: 42, reload: 2.4, burst: 2, burstInterval: 0.3, speed: 95, mount: 1, pd: 0.65 }),
      W({ id: 'gun127', projectile: 'shell', targets: [S, F], range: 82, damage: 30, splash: 3.5, reload: 2.4, speed: 56, mount: 2, spread: 0.012, slew: 2.6 }),
      CIWS(3),
    ],
  },
  battleship: {
    id: 'battleship', domain: 'surface', tier: 3, cost: 1000, buildTime: 38, hp: 3400, armor: 12, speed: 5.5, length: 27, altitude: 0,
    score: 1000, buildable: true, roles: ['antiSurface', 'siege', 'capital'],
    weapons: [
      W({ id: 'mainA', projectile: 'heavyShell', targets: [S, F], range: 145, minRange: 22, damage: 110, splash: 6, reload: 7.5, burst: 3, burstInterval: 0.14, speed: 72, mount: 0, spread: 0.016, slew: 1.2 }),
      W({ id: 'mainB', projectile: 'heavyShell', targets: [S, F], range: 145, minRange: 22, damage: 110, splash: 6, reload: 7.5, burst: 3, burstInterval: 0.14, speed: 72, mount: 1, spread: 0.016, slew: 1.2 }),
      W({ id: 'mainC', projectile: 'heavyShell', targets: [S, F], range: 145, minRange: 22, damage: 110, splash: 6, reload: 7.5, burst: 3, burstInterval: 0.14, speed: 72, mount: 2, spread: 0.016, slew: 1.2 }),
      W({ id: 'secondary', projectile: 'shell', targets: [S, F], range: 78, damage: 26, splash: 3, reload: 1.8, burst: 2, burstInterval: 0.25, speed: 56, mount: 3, spread: 0.014, slew: 3 }),
      W({ id: 'aaCluster', projectile: 'bullet', targets: [A], range: 52, damage: 5, reload: 0.8, burst: 6, burstInterval: 0.06, speed: 210, mount: 4, spread: 0.025, pd: 0.08, slew: 5 }),
    ],
  },
  carrier: {
    id: 'carrier', domain: 'surface', tier: 3, cost: 1100, buildTime: 42, hp: 3000, armor: 8, speed: 5.5, length: 32, altitude: 0,
    score: 1100, buildable: true, roles: ['antiSurface', 'antiAir', 'capital'],
    holdRange: 115,
    drones: { cap: 6, interval: 4 },
    weapons: [
      CIWS(0, 34),
      W({ id: 'pointDefenceSam', projectile: 'sam', targets: [A], range: 80, damage: 36, reload: 3, burst: 2, burstInterval: 0.4, speed: 85, mount: 1, pd: 0.6 }),
    ],
  },
  // ───────────────────────────────────────────── subsurface (sub pen)
  attackSub: {
    id: 'attackSub', domain: 'sub', tier: 1, cost: 140, buildTime: 9, hp: 320, armor: 1, speed: 7, length: 11, altitude: -10,
    score: 140, buildable: true, roles: ['antiSurface', 'antiSub'],
    weapons: [
      W({ id: 'torpedo', projectile: 'torpedo', targets: [S, U, F], range: 72, damage: 85, splash: 2, reload: 6.5, burst: 2, burstInterval: 0.6, speed: 22, mount: 0 }),
    ],
  },
  missileSub: {
    id: 'missileSub', domain: 'sub', tier: 3, cost: 760, buildTime: 30, hp: 1000, armor: 4, speed: 6, length: 16, altitude: -14,
    score: 760, buildable: true, roles: ['siege', 'antiSurface', 'capital'],
    weapons: [
      W({ id: 'cruiseMissile', projectile: 'cruiseMissile', targets: [S, F], range: 175, minRange: 40, damage: 150, splash: 6, reload: 10, burst: 3, burstInterval: 0.7, speed: 42, mount: 0 }),
      W({ id: 'torpedo', projectile: 'torpedo', targets: [S, U], range: 66, damage: 90, splash: 2, reload: 7, speed: 22, mount: 1 }),
    ],
  },
  // ───────────────────────────────────────────── air (airfield)
  helicopter: {
    id: 'helicopter', domain: 'air', tier: 1, cost: 120, buildTime: 7, hp: 180, armor: 0, speed: 14, length: 3.6, altitude: 12,
    score: 120, buildable: true, roles: ['antiSurface', 'antiSub'],
    air: { turnRadius: 3, overshoot: 0, hover: true },
    weapons: [
      W({ id: 'rocketPods', projectile: 'rocket', targets: [S, F], range: 48, damage: 11, splash: 2, reload: 3.8, burst: 6, burstInterval: 0.12, speed: 60, mount: 0, spread: 0.03 }),
      W({ id: 'dippingTorpedo', projectile: 'torpedo', targets: [U], range: 24, damage: 70, splash: 2, reload: 6, speed: 20, mount: 1 }),
    ],
  },
  fighter: {
    id: 'fighter', domain: 'air', tier: 2, cost: 230, buildTime: 11, hp: 280, armor: 1, speed: 34, length: 3.6, altitude: 24,
    score: 230, buildable: true, roles: ['antiAir'],
    air: { turnRadius: 12, overshoot: 26 },
    weapons: [
      W({ id: 'airToAir', projectile: 'sam', targets: [A], range: 80, damage: 52, reload: 4.2, burst: 2, burstInterval: 0.35, speed: 105, mount: 0 }),
      W({ id: 'cannon', projectile: 'bullet', targets: [A], range: 30, damage: 6, reload: 1.2, burst: 6, burstInterval: 0.06, speed: 230, mount: 1, spread: 0.02 }),
    ],
  },
  patrolPlane: {
    id: 'patrolPlane', domain: 'air', tier: 2, cost: 290, buildTime: 13, hp: 440, armor: 2, speed: 22, length: 5.5, altitude: 17,
    score: 290, buildable: true, roles: ['antiSub', 'antiSurface'],
    air: { turnRadius: 15, overshoot: 30 },
    weapons: [
      W({ id: 'aswTorpedo', projectile: 'torpedo', targets: [U], range: 30, damage: 95, splash: 2, reload: 6, burst: 2, burstInterval: 0.5, speed: 22, mount: 0 }),
      W({ id: 'antiShipMissile', projectile: 'missile', targets: [S], range: 100, damage: 70, splash: 2.5, reload: 7.5, speed: 46, mount: 1 }),
    ],
  },
  bomber: {
    id: 'bomber', domain: 'air', tier: 3, cost: 650, buildTime: 26, hp: 1200, armor: 4, speed: 16, length: 7, altitude: 32,
    score: 650, buildable: true, roles: ['antiSurface', 'siege'],
    air: { turnRadius: 18, overshoot: 34 },
    weapons: [
      W({ id: 'bombBay', projectile: 'bomb', targets: [S, F], range: 34, damage: 150, splash: 7, reload: 6.5, burst: 4, burstInterval: 0.22, speed: 0, mount: 0 }),
    ],
  },
  drone: {
    id: 'drone', domain: 'air', tier: 3, cost: 0, buildTime: 0, hp: 140, armor: 0, speed: 28, length: 2.4, altitude: 20,
    score: 60, buildable: false, roles: ['antiSurface'],
    air: { turnRadius: 10, overshoot: 22 },
    weapons: [
      W({ id: 'lightMissile', projectile: 'missile', targets: [S, F], range: 58, damage: 45, splash: 2, reload: 4.5, burst: 2, burstInterval: 0.3, speed: 55, mount: 0 }),
    ],
  },
};

/** Buildable units in HUD order (per domain: shipyard, sub pen, airfield). */
export const BUILD_ORDER: readonly UnitTypeId[] = [
  'patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier',
  'attackSub', 'missileSub',
  'helicopter', 'fighter', 'patrolPlane', 'bomber',
];

export function unitsOfDomain(domain: Domain): UnitTypeId[] {
  return BUILD_ORDER.filter((u) => UNIT_DEFS[u].domain === domain);
}

/**
 * Approximate muzzle offset of each weapon mount relative to the unit origin, in model space
 * (x along the bow as a fraction of the unit length, y in world units above the origin).
 * The renderer re-anchors effects on its exact muzzle locators; the sim uses these for spawn points.
 */
export const MOUNT_OFFSETS: Record<UnitTypeId, readonly (readonly [number, number])[]> = {
  patrol: [[0.28, 1.3]],
  corvette: [[0.3, 1.7], [0.02, 2], [-0.3, 2.3]],
  destroyer: [[0.31, 2.1], [0.19, 1.9], [-0.04, 1.6], [-0.24, 3.8]],
  cruiser: [[0.02, 2.5], [0.25, 2.1], [0.37, 2.3], [-0.3, 4.2]],
  battleship: [[0.29, 3.4], [0.18, 4.8], [-0.31, 3.4], [0.0, 4.2], [-0.06, 6.8]],
  carrier: [[0.1, 6.8], [-0.36, 5.2], [0.38, 4.4]],
  attackSub: [[0.46, 0]],
  missileSub: [[0.08, 1.3], [0.46, 0]],
  helicopter: [[0.08, -0.45], [0, -0.9]],
  fighter: [[0.02, -0.35], [0.22, 0]],
  patrolPlane: [[0, -0.9], [0.02, -0.5]],
  bomber: [[0, -1.3]],
  drone: [[0, -0.35]],
};

/** Sanity check used by tests: every weapon mount exists in MOUNTS and every mount has an offset. */
export function validateUnitDefs(): string[] {
  const problems: string[] = [];
  for (const id of Object.keys(UNIT_DEFS) as UnitTypeId[]) {
    const def = UNIT_DEFS[id];
    if (def.id !== id) problems.push(`${id}: id mismatch`);
    const mounts = MOUNTS[id];
    if (MOUNT_OFFSETS[id].length !== mounts.length) problems.push(`${id}: MOUNT_OFFSETS length ${MOUNT_OFFSETS[id].length} != ${mounts.length}`);
    for (const w of def.weapons) {
      if (w.mount < 0 || w.mount >= mounts.length) problems.push(`${id}.${w.id}: mount ${w.mount} out of range`);
      if (w.range <= 0 || w.reload <= 0 || w.damage <= 0) problems.push(`${id}.${w.id}: bad numbers`);
    }
  }
  return problems;
}
