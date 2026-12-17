/**
 * Ember Armada commander AI (original design). It plays through the same command API as the player:
 *   • economy: refinery early, tech when its roster needs it, defense/armor when pressed, dockyard/logistics later;
 *   • production: weighted picks from its stage roster, countering the opponent's composition
 *     (AA vs air-heavy, ASW vs subs, subs/bombers vs big surface fleets). Only a share of the income is banked
 *     for upgrades and capital ships (the stage-theme capital first); the rest keeps the lines turning out a
 *     steady fleet from the first seconds, so the Ember side is never empty while it saves;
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
  nightfall: { missileSub: 2.4, attackSub: 1.4, bomber: 2.1, fighter: 1, cruiser: 1 },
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

/** Units the commander saves up for (paid from the bank) instead of buying them from the running budget. */
const BIG_COST = 450;

class Commander implements AIController {
  readonly team: Team;
  readonly profile: AIProfile;
  private readonly ctx: AIContext;
  private readonly rng: Rng;
  private timer: number;
  /**
   * Resources set aside for the current goal (an upgrade, or the capital-class unit in `big`). Only a share of
   * the income flows into it, so the rest always keeps the production lines busy: the commander fields a
   * steady fleet while it saves, instead of hoarding until it can afford the expensive goal.
   */
  private bank = 0;
  private lastThink = -1;
  /** Capital-class unit (cost ≥ BIG_COST) being saved for, and since when. */
  private big: UnitTypeId | null = null;
  private bigSince = 0;
  /** No new capital goal before this time (spacing between capitals). */
  private bigAfter = 0;
  /** The next regular unit the commander has committed to (kept until built so expensive picks are not starved). */
  private next: UnitTypeId | null = null;
  private nextSince = 0;
  /** Share of the income currently flowing into the bank. */
  private share = 0;
  /** The bank is currently filling for a stage-theme capital. */
  private themedSaving = false;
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
    const d = this.profile.difficulty;
    const dt = this.lastThink < 0 ? 0 : Math.max(0, v.time - this.lastThink);
    this.lastThink = v.time;
    const opp = summarize(v, (1 - team) as Team, team);
    const mine = summarize(v, team, (1 - team) as Team);
    const pressure = opp.nearFortress > 250 || me.fortressHp < me.fortressMaxHp * 0.5;
    this.bank = Math.min(this.bank, me.resources);
    if (this.useSpecial(v, opp, mine)) return;

    // ── capital goal bookkeeping
    if (this.big && (UNIT_DEFS[this.big].tier > me.techLevel || UNIT_DEFS[this.big].cost > me.maxResources)) this.big = null;
    // a capital that takes far too long is dropped (and not re-picked at once)
    if (this.big && (this.profile.theme[this.big] ?? 1) < 2 && v.time - this.bigSince > lerp(170, 120, d) && this.bank < UNIT_DEFS[this.big].cost * 0.6) {
      this.big = null;
      this.bigAfter = v.time + 30;
    }

    // ── the bank's goal: an upgrade, or the capital (themed capitals go before late economy upgrades)
    const up = this.upgradeGoal(v, pressure);
    const upCost = up ? (v.upgradeCost(team, up.id) ?? Infinity) : Infinity;
    if (up?.urgent && me.resources >= upCost && this.cmd({ type: 'upgrade', team, upgrade: up.id })) {
      this.bank = Math.max(0, this.bank - upCost);
      return;
    }
    const themedBig = this.big !== null && (this.profile.theme[this.big] ?? 1) >= 2;
    const bigFirst =
      this.big !== null && up !== null && !up.urgent && up.id !== 'tech' && (up.id !== 'refinery' || me.upgrades.refinery >= (themedBig ? 2 : 3));
    const goalUp = up && !bigFirst && Number.isFinite(upCost) ? up : null;
    const goalCost = goalUp ? upCost : this.big ? UNIT_DEFS[this.big].cost : 0;

    // ── income split: the bank's share shrinks when outnumbered / pressed, grows for a themed capital
    this.share = 0;
    this.themedSaving = themedBig && !goalUp;
    if (goalCost > 0) {
      let share = goalUp ? (goalUp.id === 'refinery' ? 0.5 : lerp(0.3, 0.45, d)) : themedBig ? 0.6 : 0.45;
      if (pressure) share = themedBig && !goalUp ? 0.35 : 0.1;
      else if (opp.total > 300 && mine.total < opp.total * 0.6) share *= 0.5;
      this.share = share;
      this.bank = Math.min(goalCost, me.resources, this.bank + share * me.income * dt);
    } else this.bank = 0;

    if (goalUp && me.resources >= upCost && (this.bank >= upCost - 1e-6 || goalUp.urgent)) {
      if (this.cmd({ type: 'upgrade', team, upgrade: goalUp.id })) this.bank = Math.max(0, this.bank - upCost);
    } else if (!goalUp && this.big && this.bank >= goalCost - 1e-6) {
      const big = this.big;
      if (this.cmd({ type: 'build', team, unit: big })) {
        this.bank = Math.max(0, this.bank - goalCost);
        this.big = null;
        this.bigAfter = v.time + lerp(45, 15, d);
      }
    }
    this.produce(v, opp, mine, pressure);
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
    // faster docks only pay off when the lines (not the income) are the bottleneck
    const linesBusy = me.lines.surface.queue.length + me.lines.sub.queue.length + me.lines.air.queue.length >= 3;
    if (lvl.dockyard < dockTarget && linesBusy && avail('dockyard')) return { id: 'dockyard', urgent: false };
    const defTarget = Math.min(UPGRADE_DEFS.defense.max, Math.floor(t / lerp(300, 130, d)));
    if (lvl.defense < defTarget && avail('defense')) return { id: 'defense', urgent: false };
    const bigCost = this.big ? UNIT_DEFS[this.big].cost : 0;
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

  /**
   * Regular production from whatever is not banked. The commander commits to its next unit and buys it as soon
   * as the running budget allows, so its lines keep turning out ships while it saves; capital-class units
   * (cost ≥ BIG_COST) are never bought from the running budget but become the bank's goal.
   */
  private produce(v: SimulationView, opp: ForceSummary, mine: ForceSummary, pressure: boolean): void {
    const team = this.team;
    const me = v.teams[team];
    const d = this.profile.difficulty;
    const maxQueue = d >= 0.3 ? 2 : 1;
    const runRate = Math.max(1, me.income * (1 - this.share));
    const room = (u: UnitTypeId): boolean => UNIT_DEFS[u].tier <= me.techLevel && me.lines[UNIT_DEFS[u].domain].queue.length < maxQueue;
    // nothing at sea and nothing in production: take what can be launched right now rather than wait
    const idle = mine.count === 0 && me.lines.surface.queue.length + me.lines.sub.queue.length + me.lines.air.queue.length === 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.next && (!room(this.next) || v.time - this.nextSince > Math.max(25, (UNIT_DEFS[this.next].cost / runRate) * 1.3))) this.next = null;
      if (!this.next) {
        let best: UnitTypeId | null = null;
        let bestW = 0;
        let bestBig: UnitTypeId | null = null;
        let bestBigW = 0;
        for (const u of this.profile.roster) {
          const def = UNIT_DEFS[u];
          if (def.tier > me.techLevel) continue;
          let w = this.weight(u, opp, mine);
          if (def.cost >= BIG_COST) {
            if (pressure) w *= 0.35;
            if (w > bestBigW && def.cost <= me.maxResources) {
              bestBigW = w;
              bestBig = u;
            }
            continue;
          }
          if (!room(u)) continue;
          if (idle && def.cost > me.resources - this.bank) w *= 0.05;
          // prefer units the running budget can pay for within ~25 s (a steady stream over a rare big ship)
          w *= Math.min(1, Math.sqrt((runRate * 25) / def.cost));
          if (w > bestW) {
            bestW = w;
            best = u;
          }
        }
        // start saving for a capital when it is the commander's favourite pick
        if (bestBig && !this.big && !pressure && v.time >= this.bigAfter && bestBigW > bestW) {
          this.big = bestBig;
          this.bigSince = v.time;
        }
        if (!best) return;
        this.next = best;
        this.nextSince = v.time;
      }
      const cost = UNIT_DEFS[this.next].cost;
      // under pressure a cheap defender for an idle line may dip into the bank (not into a themed capital's)
      const dip = pressure && !this.themedSaving && cost < 300 && me.lines[UNIT_DEFS[this.next].domain].queue.length === 0;
      if (me.resources - (dip ? 0 : this.bank) < cost) return;
      if (!this.cmd({ type: 'build', team, unit: this.next })) return;
      this.next = null;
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
    // strikes are paid from the running budget (never from the bank); a repair of a battered fortress may use it
    const fortLow = me.fortressHp < me.fortressMaxHp * 0.5;
    const spare = me.resources - this.bank;
    const ready = (id: SpecialId): boolean =>
      allowed.includes(id) && me.specials[id].cooldown <= 0 && (id === 'repair' && fortLow ? me.resources : spare) >= SPECIAL_DEFS[id].cost;
    if (ready('repair')) {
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
