/**
 * Fortress turret weapons (original design). Positions/unlock levels come from FORTRESS_TURRET_SLOTS
 * in src/game/world.ts (team 1 mirrored). Each turret kind has one or two weapons; `mount` here is the
 * weapon index inside the turret and is reported in 'fire' events together with `slot`.
 */
import type { FortressTurretKind } from '../ids';
import type { SimWeaponDef } from './units';

export interface TurretDef {
  kind: FortressTurretKind;
  weapons: readonly SimWeaponDef[];
}

export const TURRET_DEFS: Record<FortressTurretKind, TurretDef> = {
  coastalGun: {
    kind: 'coastalGun',
    weapons: [
      { id: 'coastalTwin', projectile: 'shell', targets: ['surface'], range: 100, damage: 26, splash: 3.5, reload: 3, burst: 2, burstInterval: 0.22, speed: 60, mount: 0, spread: 0.01, slew: 1.8 },
    ],
  },
  heavyGun: {
    kind: 'heavyGun',
    weapons: [
      { id: 'heavyTriple', projectile: 'heavyShell', targets: ['surface'], range: 205, minRange: 30, damage: 120, splash: 7, reload: 6.5, burst: 3, burstInterval: 0.18, speed: 86, mount: 0, spread: 0.012, slew: 0.9 },
    ],
  },
  aaGun: {
    kind: 'aaGun',
    weapons: [
      { id: 'aaTwin', projectile: 'bullet', targets: ['air'], range: 76, damage: 5, reload: 1.3, burst: 5, burstInterval: 0.07, speed: 220, mount: 0, spread: 0.02, pd: 0.06, slew: 4 },
    ],
  },
  ciws: {
    kind: 'ciws',
    weapons: [
      { id: 'ciwsGatling', projectile: 'bullet', targets: ['air'], range: 40, damage: 5, reload: 0.7, burst: 10, burstInterval: 0.04, speed: 240, mount: 0, spread: 0.025, pd: 0.12, slew: 6 },
    ],
  },
  missileBattery: {
    kind: 'missileBattery',
    weapons: [
      { id: 'batterySam', projectile: 'sam', targets: ['air'], range: 120, damage: 48, reload: 2.6, burst: 2, burstInterval: 0.35, speed: 95, mount: 0, pd: 0.65, slew: 2.5 },
      { id: 'batteryAntiShip', projectile: 'missile', targets: ['surface'], range: 175, damage: 90, splash: 3, reload: 7, burst: 2, burstInterval: 0.5, speed: 48, mount: 1, slew: 2.5 },
    ],
  },
  torpedoTube: {
    kind: 'torpedoTube',
    weapons: [
      { id: 'tubeTorpedo', projectile: 'torpedo', targets: ['sub', 'surface'], range: 85, damage: 100, splash: 2.5, reload: 6, speed: 22, mount: 0, slew: 3 },
    ],
  },
};
