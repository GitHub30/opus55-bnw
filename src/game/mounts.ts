/**
 * Weapon mount layout per unit model — CONTRACT between the simulation (WeaponDef.mount) and the
 * models (ModelDesc.muzzles[mount]). Every model must provide `muzzles[i]` for every mount listed here,
 * with exactly `muzzles` locators (barrel tips / launcher cells), and yaw/pitch/recoil nodes for mounts
 * whose `kind` is 'turret'.
 *
 *  kind
 *   turret   – rotating turret: yaw node (0 or π) + pitch node (barrel elevation) + recoil barrels
 *   vls      – vertical launch cells flush with the deck (muzzle direction straight up)
 *   launcher – fixed or trainable box/canister launcher (muzzle direction along the canisters)
 *   tube     – torpedo tubes (direction along the tube)
 *   pylon    – aircraft wing pylons (direction forward)
 *   bay      – aircraft bomb bay / belly drop point (direction down)
 *   gun      – fixed aircraft cannon (direction forward)
 *   catapult – carrier catapult launch point (direction forward)
 */
import type { UnitTypeId } from './ids';

export type MountKind = 'turret' | 'vls' | 'launcher' | 'tube' | 'pylon' | 'bay' | 'gun' | 'catapult';
export interface MountSpec {
  name: string;
  kind: MountKind;
  muzzles: number;
}

export const MOUNTS: Record<UnitTypeId, readonly MountSpec[]> = {
  patrol: [{ name: 'bow autocannon (30 mm, single barrel)', kind: 'turret', muzzles: 1 }],
  corvette: [
    { name: 'bow gun (76 mm)', kind: 'turret', muzzles: 1 },
    { name: 'ASW rocket launcher (amidships, trainable)', kind: 'launcher', muzzles: 4 },
    { name: 'short-range SAM launcher (aft)', kind: 'launcher', muzzles: 2 },
  ],
  destroyer: [
    { name: 'bow gun (127 mm)', kind: 'turret', muzzles: 1 },
    { name: 'forward VLS (SAM)', kind: 'vls', muzzles: 8 },
    { name: 'triple torpedo tubes (amidships, both sides)', kind: 'tube', muzzles: 3 },
    { name: 'CIWS (aft superstructure)', kind: 'turret', muzzles: 1 },
  ],
  cruiser: [
    { name: 'anti-ship missile canisters (amidships, angled)', kind: 'launcher', muzzles: 8 },
    { name: 'VLS fore + aft (area SAM)', kind: 'vls', muzzles: 12 },
    { name: 'bow gun (127 mm)', kind: 'turret', muzzles: 1 },
    { name: 'CIWS (two, fore + aft)', kind: 'turret', muzzles: 2 },
  ],
  battleship: [
    { name: 'turret A (forward, triple heavy guns)', kind: 'turret', muzzles: 3 },
    { name: 'turret B (forward superfiring, triple heavy guns)', kind: 'turret', muzzles: 3 },
    { name: 'turret C (aft, triple heavy guns)', kind: 'turret', muzzles: 3 },
    { name: 'secondary dual-purpose twin turrets (both sides)', kind: 'turret', muzzles: 4 },
    { name: 'AA / CIWS cluster', kind: 'turret', muzzles: 4 },
  ],
  carrier: [
    { name: 'CIWS (island + stern sponsons)', kind: 'turret', muzzles: 2 },
    { name: 'point-defence SAM launcher (box)', kind: 'launcher', muzzles: 2 },
    { name: 'bow catapult (drone launch point on the flight deck)', kind: 'catapult', muzzles: 1 },
  ],
  attackSub: [{ name: 'bow torpedo tubes', kind: 'tube', muzzles: 4 }],
  missileSub: [
    { name: 'vertical cruise-missile hatches (hull top behind sail)', kind: 'vls', muzzles: 12 },
    { name: 'bow torpedo tubes', kind: 'tube', muzzles: 4 },
  ],
  helicopter: [
    { name: 'rocket pods (stub wings)', kind: 'pylon', muzzles: 2 },
    { name: 'lightweight torpedo (belly)', kind: 'bay', muzzles: 1 },
  ],
  fighter: [
    { name: 'air-to-air missiles (wing pylons)', kind: 'pylon', muzzles: 4 },
    { name: 'internal cannon (wing root)', kind: 'gun', muzzles: 1 },
  ],
  patrolPlane: [
    { name: 'torpedo / depth bombs (bomb bay)', kind: 'bay', muzzles: 2 },
    { name: 'anti-ship missiles (wing pylons)', kind: 'pylon', muzzles: 2 },
  ],
  bomber: [{ name: 'bomb bay', kind: 'bay', muzzles: 4 }],
  drone: [{ name: 'wing pylons (light missiles)', kind: 'pylon', muzzles: 2 }],
};
