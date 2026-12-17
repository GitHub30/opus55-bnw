/**
 * Special strikes (original design). Targeted specials take a lane x; repair is global.
 */
import type { SpecialId } from '../ids';
import { WORLD } from '../world';

export interface SpecialDef {
  id: SpecialId;
  cost: number;
  /** Seconds between uses. */
  cooldown: number;
  /** Effect radius in world units around the target x (0 = global). */
  radius: number;
  targeted: boolean;
}

export interface BarrageParams {
  /** Seconds after the call until the first shell lands. */
  delay: number;
  /** Seconds over which all shells land. */
  duration: number;
  shells: number;
  damage: number;
  splash: number;
  /** Damage multiplier vs fortress (on top of FORTRESS_DAMAGE.heavyShell). */
  fortressMul: number;
}
export interface MissileStrikeParams {
  missiles: number;
  damage: number;
  splash: number;
  /** Cruise speed of the strike missiles. */
  speed: number;
  /** Seconds between launches. */
  interval: number;
  fortressMul: number;
}
export interface SonarParams {
  damage: number;
  /** Speed reduction (0.4 = 40 % slower) and its duration. */
  slow: number;
  slowTime: number;
}
export interface RepairParams {
  /** Fraction of each friendly unit's max HP restored. */
  unitHeal: number;
  /** Fraction of the fortress max HP restored. */
  fortressHeal: number;
}

export const SPECIAL_DEFS: Record<SpecialId, SpecialDef> = {
  barrage: { id: 'barrage', cost: 280, cooldown: 40, radius: 18, targeted: true },
  missileStrike: { id: 'missileStrike', cost: 400, cooldown: 55, radius: 14, targeted: true },
  sonar: { id: 'sonar', cost: 160, cooldown: 30, radius: 60, targeted: true },
  repair: { id: 'repair', cost: 300, cooldown: 50, radius: 0, targeted: false },
};

export const BARRAGE: BarrageParams = { delay: 1.2, duration: 2, shells: 12, damage: 85, splash: 7, fortressMul: 0.55 };
export const MISSILE_STRIKE: MissileStrikeParams = { missiles: 6, damage: 120, splash: 6, speed: 58, interval: 0.22, fortressMul: 0.8 };
export const SONAR: SonarParams = { damage: 130, slow: 0.4, slowTime: 8 };
export const REPAIR: RepairParams = { unitHeal: 0.35, fortressHeal: 0.05 };

/**
 * Farthest |x| a targeted special may be centred on. Barrage and Missile Strike may be aimed up to one radius
 * past the enemy front face, so a salvo aimed at the fortress strikes it whole (their fortress damage is tuned
 * by `fortressMul`); sonar stays on the lane. The simulation clamps commands to this range, and the targeting
 * reticle should treat the same range as valid.
 */
export function specialMaxX(id: SpecialId): number {
  return id === 'barrage' || id === 'missileStrike' ? WORLD.fortressFrontX + SPECIAL_DEFS[id].radius : WORLD.laneMaxX;
}
