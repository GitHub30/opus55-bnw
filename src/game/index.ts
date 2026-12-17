/**
 * Public entry of the STEELWAKE simulation module (pure TS, deterministic, no DOM / three.js).
 *
 *   import { createSimulation, STAGE_DEFS, makeSkirmish, UNIT_DEFS, UPGRADE_DEFS, SPECIAL_DEFS } from '../game';
 */
export { createSimulation, simDebug, seabedAt, type SimulationOptions, type SimDebug } from './sim';
export { STAGE_DEFS, makeSkirmish, stageById } from './data/stages';
export { UNIT_DEFS, BUILD_ORDER, MOUNT_OFFSETS, unitsOfDomain, validateUnitDefs, type SimUnitDef, type SimWeaponDef, type UnitRole } from './data/units';
export {
  UPGRADE_DEFS,
  ARMOR_REPAIR,
  upgradeEffect,
  incomeMultiplier,
  storageCap,
  buildSpeed,
  fortressHpMultiplier,
  type UpgradeDef,
} from './data/upgrades';
export { SPECIAL_DEFS, BARRAGE, MISSILE_STRIKE, SONAR, REPAIR, specialMaxX, type SpecialDef } from './data/specials';
export { TURRET_DEFS, type TurretDef } from './data/turrets';
export * as SIM_CONSTANTS from './data/constants';
export { createAI, enemyProfile, autopilotProfile, summarize, bestCluster, type AIContext, type AIController, type AIProfile, type ForceSummary } from './ai';
export { Rng, hash32, hash01 } from './rng';
export type * from './types';
export * from './ids';
export * from './world';
export { MOUNTS, type MountKind, type MountSpec } from './mounts';
