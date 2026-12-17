/**
 * Ember Armada commander AI (original design). It plays through the same command API as the player:
 *   • economy: refinery early, tech when its roster needs it, defense/armor when pressed, dockyard/logistics later;
 *   • production: weighted picks from its stage roster, countering the opponent's composition
 *     (AA vs air-heavy, ASW vs subs, subs/bombers vs big surface fleets), saving up for expensive units;
 *   • specials on clusters (barrage / missile strike on ship groups, sonar on subs, repair when battered).
 * Difficulty (0..1) controls reaction time, counter strength, upgrade pace and which specials it uses.
 * The same controller can drive team 0 for attract/demo mode (see autopilotProfile).
 */
import { SPECIAL_IDS, type Domain, type SpecialId, type Team, type UnitTypeId, type UpgradeId } from './ids';
import type { Command, CommandResult, SimulationView, StageDef, UnitState } from './types';
import { WORLD } from './world';
import { Rng } from './rng';
import { BUILD_ORDER, UNIT_DEFS } from './data/units';
import { SPECIAL_DEFS } from './data/specials';
import { UPGRADE_DEFS } from './data/upgrades';

export interface AIContext {
  readonly view: SimulationView;
  command(cmd: Command): CommandResult;
}

export interface AIProfile {
  team: Team;
  /** 0 (gentle) .. 1 (brutal). */
  difficulty: number;
  /** Units this commander may build. */
  roster: readonly UnitTypeId[];
  /** Highest tech level it may research. */
  maxTech: 1 | 2 | 3;
  /** Extra preference per unit type (stage theme). */
  theme: Partial<Record<UnitTypeId, number>>;
  /** Specials it may use. */
  specials: readonly SpecialId[];
  seed: number;
}

export interface AIController {
  readonly team: Team;
  readonly profile: AIProfile;
  update(dt: number): void;
}

// ───────────────────────────────────────────────────────────────────────────── analysis helpers

export interface ForceSummary {
  /** Total cost value of living units per domain. */
  surface: number;
  sub: number;
  air: number;
  total: number;
  count: number;
  capital: number;
  /** Value of anti-air capable units (for judging whether air attacks are viable). */
  antiAir: number;
  /** Value of units within 170 units of `nearTeam`'s fortress front. */
  nearFortress: number;
  /** Missing hit points and max hit points over all living units. */
  missingHp: number;
  maxHp: number;
  perType: Partial<Record<UnitTypeId, number>>;
}

const AA_UNITS: ReadonlySet<UnitTypeId> = new Set<UnitTypeId>(['corvette', 'destroyer', 'cruiser', 'battleship', 'carrier', 'fighter']);

function unitValue(u: UnitState): number {
  const c = UNIT_DEFS[u.type].cost;
  return c > 0 ? c : 60;
}

/** Summarize the living units of `team`. `nearTeam` = whose fortress counts for `nearFortress`. */
export function summarize(view: SimulationView, team: Team, nearTeam: Team = (1 - team) as Team): ForceSummary {
  const s: ForceSummary = { surface: 0, sub: 0, air: 0, total: 0, count: 0, capital: 0, antiAir: 0, nearFortress: 0, missingHp: 0, maxHp: 0, perType: {} };
  const front = nearTeam === 0 ? -WORLD.fortressFrontX : WORLD.fortressFrontX;
  for (const u of view.units) {
    if (!u.alive || u.team !== team) continue;
    const v = unitValue(u);
    s[u.domain] += v;
    s.total += v;
    s.count++;
    if (u.type === 'battleship' || u.type === 'carrier' || u.type === 'missileSub') s.capital++;
    if (AA_UNITS.has(u.type)) s.antiAir += v;
    if (Math.abs(u.x - front) < 170) s.nearFortress += v;
    s.missingHp += u.maxHp - u.hp;
    s.maxHp += u.maxHp;
    s.perType[u.type] = (s.perType[u.type] ?? 0) + 1;
  }
  return s;
}

/**
 * Best special-strike centre against units of `team` in `domains`: maximizes the cost value inside
 * ±radius along x. Returns null if no unit qualifies.
 */
export function bestCluster(view: SimulationView, team: Team, domains: readonly Domain[], radius: number): { x: number; value: number; count: number } | null {
  const xs: number[] = [];
  const vs: number[] = [];
  for (const u of view.units) {
    if (!u.alive || u.team !== team || !domains.includes(u.domain)) continue;
    if (u.x < WORLD.laneMinX || u.x > WORLD.laneMaxX) continue;
    xs.push(u.x);
    vs.push(unitValue(u));
  }
  if (xs.length === 0) return null;
  let best: { x: number; value: number; count: number } | null = null;
  for (let i = 0; i < xs.length; i++) {
    let value = 0;
    let count = 0;
    let sx = 0;
    for (let j = 0; j < xs.length; j++) {
      if (Math.abs(xs[j] - xs[i]) > radius) continue;
      value += vs[j];
      count++;
      sx += xs[j] * vs[j];
    }
    if (!best || value > best.value) best = { x: sx / Math.max(1, value), value, count };
  }
  return best;
}

// ───────────────────────────────────────────────────────────────────────────── profiles

const THEMES: Record<string, Partial<Record<UnitTypeId, number>>> = {
  firstLight: { patrol: 1.6, corvette: 1 },
  openWater: { patrol: 1.2, corvette: 1.2, helicopter: 1 },
  greySquall: { corvette: 1.2, attackSub: 1.2, helicopter: 0.9, patrol: 0.8 },
  silentHunters: { attackSub: 3, corvette: 0.9, destroyer: 1, patrol: 0.5 },
  goldenHour: { destroyer: 1.3, cruiser: 1.2, fighter: 1, corvette: 0.9, helicopter: 0.9 },
  ironRain: { bomber: 3, fighter: 1.3, patrolPlane: 0.9, destroyer: 1, corvette: 0.7, helicopter: 0.6 },
  redHorizon: { cruiser: 1.4, destroyer: 1.3, attackSub: 1, fighter: 1, patrolPlane: 0.8 },
  wolfpack: { attackSub: 3, missileSub: 1.8, destroyer: 1.8, corvette: 0.7 },
  carrierStrike: { carrier: 3, cruiser: 1.4, fighter: 1.6, destroyer: 1.1 },
  stormFront: { battleship: 2.6, cruiser: 1.2, destroyer: 1.1, bomber: 1, attackSub: 0.9 },
  nightfall: { missileSub: 2.4, attackSub: 1.4, bomber: 1.4, fighter: 1, cruiser: 1 },
  citadel: { battleship: 1.6, carrier: 1.3, missileSub: 1.3, bomber: 1.2, cruiser: 1.1 },
};

function specialsFor(d: number): SpecialId[] {
  if (d < 0.15) return [];
  if (d < 0.3) return ['repair'];
  if (d < 0.45) return ['repair', 'barrage'];
  if (d < 0.62) return ['repair', 'barrage', 'sonar'];
  return [...SPECIAL_IDS];
}

/** Profile of the Ember commander for a stage. */
export function enemyProfile(stage: StageDef, seed: number): AIProfile {
  const d = Math.max(0, Math.min(1, stage.difficulty));
  const roster = stage.enemyRoster.filter((u) => UNIT_DEFS[u]?.buildable);
  return {
    team: 1,
    difficulty: d,
    roster: roster.length ? roster : ['patrol', 'corvette'],
    maxTech: 3,
    theme: THEMES[stage.key] ?? {},
    specials: specialsFor(d),
    seed,
  };
}

/** Full-roster commander (attract mode / autoplay / tests). */
export function autopilotProfile(team: Team, skill: number, maxTech: 1 | 2 | 3, seed: number): AIProfile {
  const d = Math.max(0, Math.min(1, skill));
  return { team, difficulty: d, roster: BUILD_ORDER.filter((u) => UNIT_DEFS[u].tier <= maxTech), maxTech, theme: {}, specials: [...SPECIAL_IDS], seed };
}

// ───────────────────────────────────────────────────────────────────────────── controller

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

class Commander implements AIController {
  readonly team: Team;
  readonly profile: AIProfile;
  private readonly ctx: AIContext;
  private readonly rng: Rng;
  private timer: number;
  private saving: UnitTypeId | null = null;
  private savingSince = 0;
  private readonly neededTier: number;

  constructor(ctx: AIContext, profile: AIProfile) {
    this.ctx = ctx;
    this.profile = profile;
    this.team = profile.team;
    this.rng = new Rng(profile.seed || 1);
    this.timer = 1 + this.rng.next();
    this.neededTier = profile.roster.reduce((m, u) => Math.max(m, UNIT_DEFS[u].tier), 1);
  }

  update(dt: number): void {
    this.timer -= dt;
    if (this.timer > 0) return;
    const d = this.profile.difficulty;
    this.timer = lerp(1.7, 0.55, d) * (0.8 + 0.4 * this.rng.next());
    this.think();
  }

  private cmd(c: Command): boolean {
    return this.ctx.command(c).ok;
  }

  private think(): void {
    const v = this.ctx.view;
    if (v.result !== 'playing') return;
    const team = this.team;
    const me = v.teams[team];
    const opp = summarize(v, (1 - team) as Team, team);
    const mine = summarize(v, team, (1 - team) as Team);
    if (this.saving && v.time - this.savingSince > 50) this.saving = null;
    const pressure = opp.nearFortress > 250 || me.fortressHp < me.fortressMaxHp * 0.5;
    if (this.useSpecial(v, opp, mine)) return;
    let reserve = this.saving ? UNIT_DEFS[this.saving].cost : 0;
    const goal = this.upgradeGoal(v, pressure);
    if (goal) {
      const cost = v.upgradeCost(team, goal.id) ?? Infinity;
      if (me.resources >= cost && (goal.urgent || me.resources - cost >= reserve * 0.5)) {
        if (this.cmd({ type: 'upgrade', team, upgrade: goal.id })) reserve = this.saving ? UNIT_DEFS[this.saving].cost : 0;
      } else if (goal.urgent || this.rng.next() < lerp(0.55, 0.97, this.profile.difficulty)) {
        // save for it (weaker commanders sometimes spend impulsively instead)
        reserve = Math.max(reserve, cost);
      }
    }
    this.produce(v, opp, mine, pressure, reserve);
  }

  // ── upgrades: the single most important upgrade right now (null = none due)
  private upgradeGoal(v: SimulationView, pressure: boolean): { id: UpgradeId; urgent: boolean } | null {
    const team = this.team;
    const me = v.teams[team];
    const d = this.profile.difficulty;
    const t = v.time;
    const lvl = me.upgrades;
    const avail = (id: UpgradeId): boolean => v.upgradeCost(team, id) !== null;
    if (me.techLevel < this.neededTier && me.techLevel < this.profile.maxTech && avail('tech')) {
      const at = me.techLevel === 1 ? lerp(170, 60, d) : lerp(330, 160, d);
      if (t >= at) return { id: 'tech', urgent: false };
    }
    const hpFrac = me.fortressHp / me.fortressMaxHp;
    if (pressure && lvl.defense < Math.min(UPGRADE_DEFS.defense.max, 2 + Math.floor(d * 2)) && avail('defense')) return { id: 'defense', urgent: true };
    if (hpFrac < 0.6 && lvl.armor < Math.min(4, 1 + Math.floor((0.6 - hpFrac) * 8)) && avail('armor')) return { id: 'armor', urgent: hpFrac < 0.35 };
    const refTarget = Math.min(UPGRADE_DEFS.refinery.max, Math.floor((t + 40) / lerp(130, 80, d)));
    if (lvl.refinery < refTarget && avail('refinery')) return { id: 'refinery', urgent: false };
    const dockTarget = Math.min(UPGRADE_DEFS.dockyard.max, Math.floor((t - 100) / lerp(230, 110, d)));
    if (lvl.dockyard < dockTarget && avail('dockyard')) return { id: 'dockyard', urgent: false };
    const defTarget = Math.min(UPGRADE_DEFS.defense.max, Math.floor(t / lerp(300, 130, d)));
    if (lvl.defense < defTarget && avail('defense')) return { id: 'defense', urgent: false };
    const bigCost = this.saving ? UNIT_DEFS[this.saving].cost : 0;
    if ((bigCost > me.maxResources * 0.75 || me.resources > me.maxResources * 0.92) && avail('logistics')) return { id: 'logistics', urgent: false };
    return null;
  }

  // ── production
  private weight(u: UnitTypeId, opp: ForceSummary, mine: ForceSummary): number {
    const d = this.profile.difficulty;
    const tot = opp.total;
    const sSurf = tot > 0 ? opp.surface / tot : 0.5;
    const sSub = tot > 0 ? opp.sub / tot : 0.2;
    const sAir = tot > 0 ? opp.air / tot : 0.3;
    const surf = 0.5 + 2 * sSurf;
    const sub = 0.2 + 3 * sSub;
    const air = 0.2 + 3 * sAir;
    let f: number;
    switch (u) {
      case 'patrol': f = surf * 0.8; break;
      case 'corvette': f = Math.max(surf * 0.9, sub, air * 0.85); break;
      case 'destroyer': f = Math.max(surf, sub * 0.95, air); break;
      case 'cruiser': f = Math.max(surf * 1.1, air * 1.1); break;
      case 'battleship': f = surf * 1.3; break;
      case 'carrier': f = Math.max(surf, air * 0.8); break;
      case 'attackSub': f = Math.max(surf, sub * 0.9); break;
      case 'missileSub': f = surf * 1.2; break;
      case 'helicopter': f = Math.max(surf * 0.8, sub * 1.2); break;
      case 'fighter': f = sAir < 0.05 ? 0.12 : air * 1.6; break;
      case 'patrolPlane': f = Math.max(sub * 1.5, surf * 0.55); break;
      case 'bomber': f = surf * 1.3 * (opp.antiAir > opp.total * 0.5 ? 0.6 : 1.2); break;
      default: f = 1;
    }
    // weaker commanders counter less precisely
    f = Math.pow(f, lerp(0.35, 1, d));
    const theme = this.profile.theme[u] ?? 1;
    const have = mine.perType[u] ?? 0;
    const variety = 1 / (1 + have * 0.18);
    const jitter = 1 + (this.rng.next() - 0.5) * lerp(0.9, 0.35, d);
    return f * theme * variety * jitter;
  }

  private produce(v: SimulationView, opp: ForceSummary, mine: ForceSummary, pressure: boolean, upgradeReserve: number): void {
    const team = this.team;
    const me = v.teams[team];
    const d = this.profile.difficulty;
    const maxQueue = d >= 0.6 ? 2 : 1;
    for (let attempt = 0; attempt < 3; attempt++) {
      let best: UnitTypeId | null = null;
      let bestW = 0;
      for (const u of this.profile.roster) {
        const def = UNIT_DEFS[u];
        if (def.tier > me.techLevel) continue;
        if (me.lines[def.domain].queue.length >= maxQueue) continue;
        let w = this.weight(u, opp, mine);
        if (pressure && def.cost >= 450) w *= 0.35;
        if (w > bestW) {
          bestW = w;
          best = u;
        }
      }
      if (!best) return;
      const cost = UNIT_DEFS[best].cost;
      let reserve = Math.max(upgradeReserve, this.saving && this.saving !== best ? UNIT_DEFS[this.saving].cost : 0);
      // under pressure keep at least one cheap defender coming whatever we are saving for
      const idleLine = me.lines[UNIT_DEFS[best].domain].queue.length === 0;
      if (pressure && idleLine && cost < 450) reserve = 0;
      if (me.resources - cost >= reserve) {
        if (this.cmd({ type: 'build', team, unit: best })) {
          if (best === this.saving) this.saving = null;
          continue;
        }
        return;
      }
      if (cost >= 450 && !this.saving && !pressure && cost <= me.maxResources) {
        this.saving = best;
        this.savingSince = v.time;
      }
      return;
    }
  }

  // ── specials
  private useSpecial(v: SimulationView, opp: ForceSummary, mine: ForceSummary): boolean {
    const allowed = this.profile.specials;
    if (allowed.length === 0) return false;
    const team = this.team;
    const me = v.teams[team];
    const d = this.profile.difficulty;
    if (this.rng.next() > lerp(0.35, 1, d)) return false;
    const enemy = (1 - team) as Team;
    const spare = me.resources - (this.saving ? UNIT_DEFS[this.saving].cost * 0.4 : 0);
    const ready = (id: SpecialId): boolean => allowed.includes(id) && me.specials[id].cooldown <= 0 && spare >= SPECIAL_DEFS[id].cost;
    if (ready('repair')) {
      const fortLow = me.fortressHp < me.fortressMaxHp * 0.5;
      const fleetHurt = mine.count >= 4 && mine.missingHp > mine.maxHp * 0.35;
      if ((fortLow || fleetHurt) && this.cmd({ type: 'special', team, special: 'repair' })) return true;
    }
    if (ready('sonar')) {
      const c = bestCluster(v, enemy, ['sub'], SPECIAL_DEFS.sonar.radius);
      if (c && (c.count >= 2 || c.value >= 500) && this.cmd({ type: 'special', team, special: 'sonar', x: c.x })) return true;
    }
    if (ready('missileStrike')) {
      const c = bestCluster(v, enemy, ['surface'], SPECIAL_DEFS.missileStrike.radius);
      if (c && (c.value >= 650 || c.count >= 3) && this.cmd({ type: 'special', team, special: 'missileStrike', x: c.x })) return true;
    }
    if (ready('barrage')) {
      const c = bestCluster(v, enemy, ['surface'], SPECIAL_DEFS.barrage.radius);
      if (c && (c.count >= 3 || c.value >= 450) && this.cmd({ type: 'special', team, special: 'barrage', x: c.x })) return true;
    }
    void opp;
    return false;
  }
}

export function createAI(ctx: AIContext, profile: AIProfile): AIController {
  return new Commander(ctx, profile);
}
