/**
 * Scripted player bots for balance tests (scripts/simtest.ts) and unit tests.
 * They only use the public Simulation API — exactly what a human can do through the HUD.
 *
 *   competentBot: sensible opening, economy upgrades only while its fleet is on par with the enemy's
 *                 (army first), tech on schedule, counters the enemy composition, keeps all three
 *                 production lines busy, occasionally saves for a capital ship at tier 3 and spends
 *                 specials only on worthwhile clusters / a fortress under siege.
 *   idleBot:      never does anything (must lose every stage).
 */
import type { Domain, SpecialId, Team, UnitTypeId, UpgradeId } from '../ids';
import type { Simulation } from '../types';
import { UNIT_DEFS } from '../data/units';
import { SPECIAL_DEFS } from '../data/specials';
import { bestCluster, summarize, type ForceSummary } from '../ai';
import { Rng } from '../rng';
import { WORLD } from '../world';

export interface Bot {
  readonly name: string;
  update(sim: Simulation, dt: number): void;
}

export function idleBot(): Bot {
  return { name: 'idle', update() {} };
}

const OPENING: readonly UnitTypeId[] = ['corvette', 'attackSub', 'helicopter', 'corvette', 'patrol'];

/** Upgrade plan of the competent bot: [upgrade, target level, not before t (s)]. */
const PLAN: readonly [UpgradeId, number, number][] = [
  ['refinery', 1, 6],
  ['refinery', 2, 45],
  ['tech', 1, 70],
  ['refinery', 3, 120],
  ['tech', 2, 170],
  ['dockyard', 1, 200],
  ['refinery', 4, 240],
  ['dockyard', 2, 330],
  ['refinery', 5, 360],
  ['dockyard', 3, 450],
];

export function competentBot(team: Team = 0, seed = 1): Bot {
  const rng = new Rng(seed);
  let timer = 0.5;
  let opening = 0;
  let saving: UnitTypeId | null = null;
  const spent: Record<Domain, number> = { surface: 0, sub: 0, air: 0 };
  const enemy = (1 - team) as Team;

  function weights(sim: Simulation, opp: ForceSummary, mine: ForceSummary): Partial<Record<UnitTypeId, number>> {
    const tot = Math.max(1, opp.total);
    const sAir = opp.air / tot;
    const sSub = opp.sub / tot;
    const sSurf = opp.surface / tot;
    const me = sim.teams[team];
    const w: Partial<Record<UnitTypeId, number>> = {
      patrol: 0.5 + sSurf * 0.6,
      corvette: 1.2 + sSub * 1.5 + sAir * 1.2,
      attackSub: 0.8 + sSurf * 1.4,
      helicopter: 0.6 + sSub * 1.8 + sSurf * 0.5,
      destroyer: 1.3 + sSub * 1.4 + sAir * 1.4,
      cruiser: 1.6 + sAir * 1.6 + sSurf * 0.8,
      fighter: sAir > 0.08 ? 0.4 + sAir * 3 : 0.05,
      patrolPlane: sSub > 0.1 ? 0.4 + sSub * 2.5 : 0.1,
      battleship: 1.4 + sSurf * 1.2,
      carrier: 0.6,
      missileSub: 0.9 + sSurf * 0.6,
      bomber: opp.antiAir > opp.total * 0.5 ? 0.35 : 0.9,
    };
    for (const k of Object.keys(w) as UnitTypeId[]) w[k] = (w[k] ?? 0) / (1 + (mine.perType[k] ?? 0) * 0.22);
    if (me.techLevel >= 2) {
      w.patrol = (w.patrol ?? 0) * 0.4;
      w.corvette = (w.corvette ?? 0) * 0.6;
    }
    return w;
  }

  function desiredShares(opp: ForceSummary): Record<Domain, number> {
    const tot = Math.max(1, opp.total);
    const sAir = opp.air / tot;
    const sSub = opp.sub / tot;
    const share = { surface: 0.5 + sSub * 0.1 + sAir * 0.1, sub: 0.22 - sSub * 0.1, air: 0.28 + sSub * 0.15 + sAir * 0.1 };
    const sum = share.surface + share.sub + share.air;
    return { surface: share.surface / sum, sub: share.sub / sum, air: share.air / sum };
  }

  function build(sim: Simulation, u: UnitTypeId): boolean {
    if (!sim.command({ type: 'build', team, unit: u }).ok) return false;
    spent[UNIT_DEFS[u].domain] += UNIT_DEFS[u].cost;
    return true;
  }

  function trySpecial(sim: Simulation, id: SpecialId, x?: number): boolean {
    const me = sim.teams[team];
    if (me.specials[id].cooldown > 0 || me.resources < SPECIAL_DEFS[id].cost) return false;
    return sim.command(x === undefined ? { type: 'special', team, special: id } : { type: 'special', team, special: id, x }).ok;
  }

  function think(sim: Simulation): void {
    const me = sim.teams[team];
    const t = sim.time;
    const opp = summarize(sim, enemy, team);
    const mine = summarize(sim, team, enemy);
    const enemyFront = team === 0 ? WORLD.fortressFrontX : -WORLD.fortressFrontX;
    const pressure = opp.nearFortress > 300 || me.fortressHp < me.fortressMaxHp * 0.6;

    // ── specials
    if (me.fortressHp < me.fortressMaxHp * 0.55 || (mine.count >= 5 && mine.missingHp > mine.maxHp * 0.3)) trySpecial(sim, 'repair');
    const subs = bestCluster(sim, enemy, ['sub'], SPECIAL_DEFS.sonar.radius);
    if (subs && subs.count >= 2 && subs.value >= 400) trySpecial(sim, 'sonar', subs.x);
    const ships = bestCluster(sim, enemy, ['surface'], SPECIAL_DEFS.barrage.radius);
    if (ships && ships.count >= 3 && ships.value >= 700) trySpecial(sim, 'barrage', ships.x);
    const big = bestCluster(sim, enemy, ['surface'], SPECIAL_DEFS.missileStrike.radius);
    if (big && big.value >= 1000) trySpecial(sim, 'missileStrike', big.x);
    let sieging = 0;
    for (const u of sim.units) if (u.alive && u.team === team && Math.abs(u.x - enemyFront) < 150) sieging++;
    if (sieging >= 4) {
      // aim one radius inside the fortress so the whole salvo strikes it
      const into = (id: SpecialId): number => enemyFront + (team === 0 ? 1 : -1) * SPECIAL_DEFS[id].radius;
      if (me.resources > 900) trySpecial(sim, 'barrage', into('barrage'));
      if (me.resources > 1000) trySpecial(sim, 'missileStrike', into('missileStrike'));
    }

    // ── upgrade goal (saved for: production only spends what is left above it)
    let goal: UpgradeId | null = null;
    if (pressure && me.upgrades.defense < 2 && sim.upgradeCost(team, 'defense') !== null) goal = 'defense';
    else if (me.fortressHp < me.fortressMaxHp * 0.45 && me.upgrades.armor < 2 && sim.upgradeCost(team, 'armor') !== null) goal = 'armor';
    else {
      for (const [id, level, at] of PLAN) {
        if (t < at) break;
        if (me.upgrades[id] < level && sim.upgradeCost(team, id) !== null) {
          goal = id;
          break;
        }
      }
    }
    if (!goal && saving && UNIT_DEFS[saving].cost > me.maxResources * 0.7 && sim.upgradeCost(team, 'logistics') !== null) goal = 'logistics';
    let reserve = saving ? UNIT_DEFS[saving].cost : 0;
    // army first: only invest in the economy while the fleet at sea is at least on par with the enemy's
    const behind = opp.total * 1.1 + 150 - mine.total;
    const urgentGoal = goal === 'defense' || goal === 'armor' || goal === 'tech';
    if (goal) {
      const cost = sim.upgradeCost(team, goal) ?? 0;
      if (me.resources >= cost && (urgentGoal || behind <= 0 || me.resources - cost >= behind * 0.5)) {
        sim.command({ type: 'upgrade', team, upgrade: goal });
        return;
      }
      if (urgentGoal || behind <= 0) reserve = Math.max(reserve, cost);
    }

    // ── production
    if (opening < OPENING.length) {
      const u = OPENING[opening];
      if (sim.canBuild(team, u).ok && build(sim, u)) opening++;
      return;
    }
    if (me.techLevel >= 3 && !saving && !pressure && mine.total > opp.total && rng.next() < 0.15) {
      const caps: UnitTypeId[] = ['battleship', 'battleship', 'missileSub', 'carrier', 'bomber'];
      saving = caps[rng.int(caps.length)];
    }
    const w = weights(sim, opp, mine);
    const shares = desiredShares(opp);
    const total = spent.surface + spent.sub + spent.air + 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      let best: UnitTypeId | null = null;
      let bestS = 0;
      for (const [u, wt] of Object.entries(w) as [UnitTypeId, number][]) {
        const def = UNIT_DEFS[u];
        if (def.tier > me.techLevel || me.lines[def.domain].queue.length >= 2) continue;
        const actual = spent[def.domain] / total;
        const balance = Math.min(3, shares[def.domain] / Math.max(0.05, actual));
        const sc = wt * balance * (0.85 + 0.3 * rng.next()) * (u === saving ? 2.5 : 1);
        if (sc > bestS) {
          bestS = sc;
          best = u;
        }
      }
      if (!best) return;
      const cost = UNIT_DEFS[best].cost;
      const r = best === saving ? Math.max(0, reserve - cost) : reserve;
      const lineIdle = me.lines[UNIT_DEFS[best].domain].queue.length === 0;
      const minReserve = pressure && lineIdle && cost < 300 ? 0 : r;
      if (me.resources - cost < minReserve) return;
      if (!build(sim, best)) return;
      if (best === saving) saving = null;
    }
  }

  return {
    name: 'competent',
    update(sim: Simulation, dt: number): void {
      timer -= dt;
      if (timer > 0 || sim.result !== 'playing') return;
      timer = 0.5;
      think(sim);
    },
  };
}
