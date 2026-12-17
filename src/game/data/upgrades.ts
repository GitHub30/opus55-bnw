/**
 * Fortress upgrades (original design). Upgrades are bought instantly; costs escalate per level.
 *
 * `values[level]` is the effect at that level (index 0 = not upgraded). Read with `unit`:
 *   percent → bonus in % (refinery: income, dockyard: build speed, armor: fortress max HP)
 *   storage → resource storage cap
 *   turrets → number of active fortress turret slots
 *   tier    → highest unit tier that can be built
 * i18n placeholders: see upgradeEffect().
 */
import type { UpgradeId } from '../ids';
import { BASE_STORAGE } from './constants';

export interface UpgradeDef {
  id: UpgradeId;
  /** Highest level (tech: further capped per stage by StageDef.playerMaxTech for the player). */
  max: number;
  /** costs[level] = price of going from `level` to `level + 1` (length = max). */
  costs: readonly number[];
  /** Effect value at each level 0..max (length = max + 1). */
  values: readonly number[];
  unit: 'percent' | 'storage' | 'turrets' | 'tier';
}

export const UPGRADE_DEFS: Record<UpgradeId, UpgradeDef> = {
  refinery: { id: 'refinery', max: 5, costs: [160, 280, 420, 600, 800], values: [0, 40, 80, 120, 160, 200], unit: 'percent' },
  logistics: {
    id: 'logistics', max: 4, costs: [150, 260, 400, 560],
    values: [BASE_STORAGE, BASE_STORAGE + 700, BASE_STORAGE + 1400, BASE_STORAGE + 2100, BASE_STORAGE + 2800], unit: 'storage',
  },
  dockyard: { id: 'dockyard', max: 4, costs: [200, 340, 520, 740], values: [0, 20, 40, 60, 80], unit: 'percent' },
  armor: { id: 'armor', max: 4, costs: [240, 400, 600, 840], values: [0, 15, 30, 45, 60], unit: 'percent' },
  defense: { id: 'defense', max: 5, costs: [220, 360, 540, 760, 1000], values: [2, 3, 5, 6, 7, 8], unit: 'turrets' },
  tech: { id: 'tech', max: 2, costs: [450, 1000], values: [1, 2, 3], unit: 'tier' },
};

/** Fraction of the fortress max HP repaired immediately by each armor level (on top of the HP increase). */
export const ARMOR_REPAIR = 0.08;

/** Income multiplier for a refinery level. */
export function incomeMultiplier(refineryLevel: number): number {
  return 1 + UPGRADE_DEFS.refinery.values[clampLevel('refinery', refineryLevel)] / 100;
}
/** Storage cap for a logistics level. */
export function storageCap(logisticsLevel: number): number {
  return UPGRADE_DEFS.logistics.values[clampLevel('logistics', logisticsLevel)];
}
/** Build-speed multiplier (time is divided by it) for a dockyard level. */
export function buildSpeed(dockyardLevel: number): number {
  return 1 + UPGRADE_DEFS.dockyard.values[clampLevel('dockyard', dockyardLevel)] / 100;
}
/** Fortress max-HP multiplier for an armor level. */
export function fortressHpMultiplier(armorLevel: number): number {
  return 1 + UPGRADE_DEFS.armor.values[clampLevel('armor', armorLevel)] / 100;
}

function clampLevel(id: UpgradeId, level: number): number {
  return Math.max(0, Math.min(UPGRADE_DEFS[id].max, Math.floor(level) || 0));
}

/**
 * Parameters for upgrade descriptions / tooltips at the current level:
 *   { level, max, value, next, delta } — `next`/`delta` are undefined at max level.
 * Example (refinery level 1): { level: 1, max: 5, value: 40, next: 80, delta: 40 }.
 */
export function upgradeEffect(id: UpgradeId, level: number): { level: number; max: number; value: number; next?: number; delta?: number } {
  const def = UPGRADE_DEFS[id];
  const l = clampLevel(id, level);
  const value = def.values[l];
  if (l >= def.max) return { level: l, max: def.max, value };
  const next = def.values[l + 1];
  return { level: l, max: def.max, value, next, delta: next - value };
}
