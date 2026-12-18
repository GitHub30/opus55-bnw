#!/usr/bin/env -S npx tsx
/**
 * STEELWAKE simulation balance + invariant + performance harness.
 *
 *   npx tsx scripts/simtest.ts                 # all stages, 4 seeds, competent + idle bots, perf
 *   npx tsx scripts/simtest.ts --stages=1-4 --seeds=8
 *   npx tsx scripts/simtest.ts --perf-only
 *   npx tsx scripts/simtest.ts --no-perf --bots=competent
 *
 * (a) plays every stage with a scripted competent player and an idle player over several seeds and
 *     prints win rate / duration / final fortress HP / unit counts;
 * (b) asserts invariants every few ticks (no NaN, hp bounds, projectiles cleaned up, units inside the lane,
 *     event consistency, wrecks sink to the seabed and are removed after resting there, games end before 20 min);
 * (c) measures step() cost with 250 units + 400 projectiles.
 * Exit code 1 when an invariant is violated or a balance target is missed.
 */
import { createSimulation, simDebug, STAGE_DEFS, makeSkirmish } from '../src/game/index';
import { competentBot, idleBot, type Bot } from '../src/game/test/bots';
import { SIM_DT, WORLD, WRECK } from '../src/game/world';
import { seabedAt } from '../src/game/sim';
import { BUILD_ORDER, UNIT_DEFS } from '../src/game/data/units';
import type { SimEvent, Simulation, StageDef } from '../src/game/types';
import type { UnitTypeId } from '../src/game/ids';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? 'true'] : [a, 'true'];
  }),
) as Record<string, string>;

function parseRange(s: string | undefined, def: number[]): number[] {
  if (!s) return def;
  const out: number[] = [];
  for (const part of s.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) continue;
    const a = +m[1];
    const b = m[2] ? +m[2] : a;
    for (let i = a; i <= b; i++) out.push(i);
  }
  return out;
}

const STAGES = parseRange(args.stages, STAGE_DEFS.map((s) => s.id));
const SEEDS = Math.max(1, +(args.seeds ?? 4));
const MAX_TIME = 20 * 60;
const FRAME = 1 / 30; // step() is called with frame-sized dt (2 fixed sub-steps)
const BOTS = (args.bots ?? 'competent,idle').split(',');
let failures = 0;

function fail(msg: string): void {
  failures++;
  console.error('  ✗ ' + msg);
}

// ─────────────────────────────────────────────────────────────── invariant checker

class Checker {
  private spawned = new Map<number, { type: UnitTypeId; t: number }>();
  private destroyedAt = new Map<number, number>();
  private removed = new Set<number>();
  /** Sim time each wreck reached the seabed (first sampled tick with restT >= 0, back-dated by restT). */
  private restedAt = new Map<number, number>();
  private fired = new Set<number>();
  private impacted = new Set<number>();
  errors: string[] = [];
  maxUnits = 0;
  maxProj = 0;

  private err(m: string): void {
    if (this.errors.length < 12) this.errors.push(m);
  }

  events(sim: Simulation, events: SimEvent[]): void {
    for (const e of events) {
      switch (e.t) {
        case 'spawn':
          if (this.spawned.has(e.unitId)) this.err(`duplicate spawn ${e.unitId}`);
          this.spawned.set(e.unitId, { type: e.type, t: sim.time });
          break;
        case 'destroyed':
          if (!this.spawned.has(e.unitId)) this.err(`destroyed before spawn ${e.unitId}`);
          if (this.destroyedAt.has(e.unitId)) this.err(`destroyed twice ${e.unitId}`);
          this.destroyedAt.set(e.unitId, sim.time);
          break;
        case 'removed': {
          const d = this.destroyedAt.get(e.unitId);
          if (d === undefined) this.err(`removed without destroy ${e.unitId}`);
          else {
            const lived = sim.time - d;
            if (lived < WRECK.rest + 1 || lived > WRECK.maxTime + 0.1) this.err(`removed ${e.unitId} after ${lived.toFixed(2)}s`);
            const rested = this.restedAt.get(e.unitId);
            if (rested === undefined) this.err(`wreck ${e.unitId} removed before it reached the seabed`);
            else if (Math.abs(sim.time - rested - WRECK.rest - WRECK.settle) > 0.2) this.err(`wreck ${e.unitId} rested ${(sim.time - rested).toFixed(2)}s (WRECK.rest ${WRECK.rest} + settle ${WRECK.settle})`);
          }
          if (this.removed.has(e.unitId)) this.err(`removed twice ${e.unitId}`);
          this.removed.add(e.unitId);
          if (sim.getUnit(e.unitId)) this.err(`getUnit still returns removed ${e.unitId}`);
          break;
        }
        case 'damage':
          if (!this.spawned.has(e.unitId)) this.err(`damage to unknown unit ${e.unitId}`);
          if (!(e.amount >= 0) || !(e.hpFrac >= 0 && e.hpFrac <= 1)) this.err(`bad damage event ${JSON.stringify(e)}`);
          break;
        case 'fire':
          if (this.fired.has(e.projectileId)) this.err(`duplicate fire ${e.projectileId}`);
          this.fired.add(e.projectileId);
          if (![e.x, e.y, e.z, e.dx, e.dy].every(Number.isFinite)) this.err(`non-finite fire ${JSON.stringify(e)}`);
          if (Math.abs(Math.hypot(e.dx, e.dy) - 1) > 1e-3) this.err(`fire dir not normalized ${e.dx},${e.dy}`);
          if (e.unitId >= 0 && !this.spawned.has(e.unitId)) this.err(`fire from unknown unit ${e.unitId}`);
          break;
        case 'impact':
          if (!this.fired.has(e.projectileId)) this.err(`impact without fire ${e.projectileId}`);
          if (this.impacted.has(e.projectileId)) this.err(`double impact ${e.projectileId}`);
          this.impacted.add(e.projectileId);
          if (![e.x, e.y, e.z, e.damage].every(Number.isFinite)) this.err(`non-finite impact ${JSON.stringify(e)}`);
          if (e.hit !== e.damage > 0 && e.medium !== 'air') this.err(`impact hit flag mismatch ${JSON.stringify(e)}`);
          break;
        case 'fortressHit':
          if (!(e.damage > 0) || !(e.hpFrac >= 0 && e.hpFrac <= 1)) this.err(`bad fortressHit ${JSON.stringify(e)}`);
          break;
        default:
          break;
      }
    }
  }

  state(sim: Simulation): void {
    this.maxUnits = Math.max(this.maxUnits, sim.units.length);
    this.maxProj = Math.max(this.maxProj, sim.projectiles.length);
    for (const u of sim.units) {
      const nums = [u.x, u.y, u.z, u.vx, u.vy, u.hp, u.bank, u.pitch, u.dying];
      if (!nums.every(Number.isFinite)) this.err(`NaN unit ${u.id} ${u.type} ${JSON.stringify(nums)}`);
      for (const a of u.aim) if (!Number.isFinite(a) || Math.abs(a) > Math.PI + 1e-6) this.err(`bad aim ${u.id} ${a}`);
      if (u.hp < 0 || u.hp > u.maxHp + 1e-6) this.err(`hp out of bounds ${u.id} ${u.hp}/${u.maxHp}`);
      if (u.alive !== u.hp > 0) this.err(`alive/hp mismatch ${u.id}`);
      if (this.removed.has(u.id)) this.err(`removed unit still listed ${u.id}`);
      if (!u.alive) {
        if (u.restT >= 0) {
          if (!this.restedAt.has(u.id)) this.restedAt.set(u.id, sim.time - u.restT);
          const floor = seabedAt(u.x);
          if (u.y > floor + 6 || u.y < floor - 8) this.err(`wreck ${u.id} ${u.type} rests at y ${u.y.toFixed(2)}, seabed ${floor.toFixed(2)}`);
        } else if (u.y < seabedAt(u.x) - 1) this.err(`wreck ${u.id} sank through the seabed (y ${u.y.toFixed(2)})`);
      }
      if (u.alive) {
        const xLim = u.domain === 'air' ? 337 : WORLD.laneMaxX + 0.01;
        if (Math.abs(u.x) > xLim) this.err(`unit outside lane x ${u.id} ${u.type} ${u.x.toFixed(2)}`);
        if (u.z < WORLD.laneMinZ - 1e-6 || u.z > WORLD.laneMaxZ + 1e-6) this.err(`unit outside lane z ${u.id} ${u.z}`);
        const front = u.team === 0 ? u.x : -u.x;
        if (front > WORLD.fortressFrontX) this.err(`unit passed enemy front ${u.id} ${u.type} ${u.x.toFixed(1)}`);
        if (u.domain === 'sub' && (u.y > WORLD.sub.maxY + 0.5 || u.y < WORLD.sub.minY - 0.5) && sim.time - u.spawnT > 8) this.err(`sub out of depth band ${u.id} ${u.y.toFixed(2)}`);
        if (u.domain === 'air' && (u.y > WORLD.air.maxY + 0.5 || u.y < 1) && sim.time - u.spawnT > 8) this.err(`aircraft out of band ${u.id} ${u.type} ${u.y.toFixed(2)}`);
        if (u.domain === 'surface' && u.y !== 0) this.err(`surface unit y != 0 ${u.id}`);
      }
    }
    for (const p of sim.projectiles) {
      if (!p.alive) this.err(`dead projectile listed ${p.id}`);
      if (![p.x, p.y, p.z, p.vx, p.vy, p.vz].every(Number.isFinite)) this.err(`NaN projectile ${p.id} ${p.kind}`);
      if (p.age > 60) this.err(`projectile too old ${p.id} ${p.kind} ${p.age.toFixed(1)}`);
    }
    for (const tm of sim.teams) {
      if (!(tm.resources >= 0 && tm.resources <= tm.maxResources + 1e-6)) this.err(`resources out of bounds ${tm.team} ${tm.resources}`);
      if (!(tm.fortressHp >= 0 && tm.fortressHp <= tm.fortressMaxHp + 1e-6)) this.err(`fortress hp out of bounds ${tm.team}`);
      for (const l of Object.values(tm.lines)) if (l.queue.length > 5 || l.progress < 0 || l.progress > 1) this.err(`bad line ${tm.team}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────── game runner

interface GameResult {
  result: 'victory' | 'defeat' | 'timeout';
  time: number;
  hp0: number;
  hp1: number;
  built0: number;
  built1: number;
  lost0: number;
  lost1: number;
  maxUnits: number;
  maxProj: number;
  stars: number;
  score: number;
  errors: string[];
  composition: Partial<Record<UnitTypeId, number>>;
  /** Ember production by the AI (scripted free waves excluded). */
  emberBuilt: Partial<Record<UnitTypeId, number>>;
  /** Sim time of the Ember AI's first own build (MAX_TIME if never). */
  emberFirstBuild: number;
  /** Share of the battle (sampled each second) with at least one Ember production line working. */
  emberLineBusy: number;
  /** Average / peak number of living Ember units over the battle. */
  emberAvgUnits: number;
  emberPeakUnits: number;
}

function play(stage: StageDef, seed: number, bot: Bot, checkEvery = 1): GameResult {
  const sim = createSimulation(stage, { seed });
  const check = new Checker();
  const composition: Partial<Record<UnitTypeId, number>> = {};
  const emberBuilt: Partial<Record<UnitTypeId, number>> = {};
  let emberFirstBuild = MAX_TIME;
  let samples = 0;
  let busySamples = 0;
  let unitSum = 0;
  let unitPeak = 0;
  let frame = 0;
  while (sim.result === 'playing' && sim.time < MAX_TIME) {
    bot.update(sim, FRAME);
    sim.step(FRAME);
    const ev = sim.drainEvents();
    check.events(sim, ev);
    for (const e of ev) {
      if (e.t !== 'built') continue;
      const into = e.team === 0 ? composition : emberBuilt;
      into[e.type] = (into[e.type] ?? 0) + 1;
      if (e.team === 1) emberFirstBuild = Math.min(emberFirstBuild, sim.time);
    }
    if (++frame % checkEvery === 0) check.state(sim);
    if (frame % 30 === 0) {
      const lines = sim.teams[1].lines;
      samples++;
      if (lines.surface.queue.length || lines.sub.queue.length || lines.air.queue.length) busySamples++;
      let n = 0;
      for (const u of sim.units) if (u.alive && u.team === 1) n++;
      unitSum += n;
      unitPeak = Math.max(unitPeak, n);
    }
  }
  const endTime = sim.time;
  const endResult = sim.result;
  const stars = sim.stars;
  const score = sim.score;
  // let dying units finish and verify removal timing
  for (let i = 0; i < (WRECK.maxTime + 2) / FRAME; i++) {
    sim.step(FRAME);
    check.events(sim, sim.drainEvents());
    if (i % 10 === 0) check.state(sim);
  }
  const s0 = sim.teams[0].stats;
  const s1 = sim.teams[1].stats;
  return {
    result: endResult === 'playing' ? 'timeout' : endResult,
    time: endResult === 'playing' ? MAX_TIME : endTime,
    hp0: sim.teams[0].fortressHp / sim.teams[0].fortressMaxHp,
    hp1: sim.teams[1].fortressHp / sim.teams[1].fortressMaxHp,
    built0: s0.built,
    built1: s1.built,
    lost0: s0.losses,
    lost1: s1.losses,
    maxUnits: check.maxUnits,
    maxProj: check.maxProj,
    stars,
    score,
    errors: check.errors,
    composition,
    emberBuilt,
    emberFirstBuild,
    emberLineBusy: busySamples / Math.max(1, samples),
    emberAvgUnits: unitSum / Math.max(1, samples),
    emberPeakUnits: unitPeak,
  };
}

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s - m * 60)).padStart(2, '0')}`;
}

// ─────────────────────────────────────────────────────────────── balance runs

/** Stage-theme units the Ember AI itself must build (not only via scripted waves). */
const THEME_UNITS: Partial<Record<string, UnitTypeId[]>> = {
  ironRain: ['bomber'],
  wolfpack: ['attackSub'],
  carrierStrike: ['carrier'],
  stormFront: ['battleship'],
  nightfall: ['missileSub'],
  citadel: ['battleship', 'carrier', 'missileSub'],
};

if (!args['perf-only']) {
  console.log(`STEELWAKE simtest — stages ${STAGES.join(',')} × ${SEEDS} seeds (${BOTS.join(' + ')})\n`);
  const rows: string[] = [];
  for (const id of STAGES) {
    const stage = id === 0 ? makeSkirmish('noon', 0.5) : STAGE_DEFS.find((s) => s.id === id)!;
    for (const botName of BOTS) {
      const games: GameResult[] = [];
      const t0 = performance.now();
      for (let s = 0; s < SEEDS; s++) {
        const seed = 1000 + s * 7919 + id * 31;
        const bot = botName === 'idle' ? idleBot() : competentBot(0, seed ^ 0x5bd1);
        games.push(play(stage, seed, bot, botName === 'idle' ? 4 : 2));
      }
      const wins = games.filter((g) => g.result === 'victory').length;
      const timeouts = games.filter((g) => g.result === 'timeout').length;
      const avg = (f: (g: GameResult) => number): number => games.reduce((a, g) => a + f(g), 0) / games.length;
      const winTimes = games.filter((g) => g.result === 'victory').map((g) => g.time);
      const lossTimes = games.filter((g) => g.result === 'defeat').map((g) => g.time);
      const comp: Partial<Record<UnitTypeId, number>> = {};
      for (const g of games) for (const [k, v] of Object.entries(g.composition)) comp[k as UnitTypeId] = (comp[k as UnitTypeId] ?? 0) + v / games.length;
      const ember: Partial<Record<UnitTypeId, number>> = {};
      for (const g of games) for (const [k, v] of Object.entries(g.emberBuilt)) ember[k as UnitTypeId] = (ember[k as UnitTypeId] ?? 0) + v / games.length;
      const emberStr = BUILD_ORDER.filter((u) => (ember[u] ?? 0) >= 0.25).map((u) => `${u}:${(ember[u] ?? 0).toFixed(1)}`).join(' ');
      const compStr = BUILD_ORDER.filter((u) => (comp[u] ?? 0) >= 0.5).map((u) => `${u}:${(comp[u] ?? 0).toFixed(0)}`).join(' ');
      const row =
        `stage ${String(id).padStart(2)} ${stage.key.padEnd(13)} ${botName.padEnd(9)} win ${wins}/${games.length}` +
        (timeouts ? ` (timeouts ${timeouts})` : '') +
        ` | win t ${winTimes.length ? winTimes.map(fmtTime).join(',') : '-'} | loss t ${lossTimes.length ? lossTimes.map(fmtTime).join(',') : '-'}` +
        ` | hp ${(avg((g) => g.hp0) * 100).toFixed(0)}%/${(avg((g) => g.hp1) * 100).toFixed(0)}%` +
        ` | built ${avg((g) => g.built0).toFixed(0)}/${avg((g) => g.built1).toFixed(0)} lost ${avg((g) => g.lost0).toFixed(0)}/${avg((g) => g.lost1).toFixed(0)}` +
        ` | max units ${Math.max(...games.map((g) => g.maxUnits))} proj ${Math.max(...games.map((g) => g.maxProj))}` +
        ` | stars ${avg((g) => g.stars).toFixed(1)} | ${((performance.now() - t0) / 1000).toFixed(1)}s` +
        (botName === 'competent' ? `\n        mix: ${compStr}` : '') +
        `\n        ember: first build ${fmtTime(Math.max(...games.map((g) => g.emberFirstBuild)))} max` +
        ` | line busy ${(avg((g) => g.emberLineBusy) * 100).toFixed(0)}% | units alive avg ${avg((g) => g.emberAvgUnits).toFixed(1)} peak ${Math.max(...games.map((g) => g.emberPeakUnits))}` +
        ` | built ${emberStr}`;
      console.log(row);
      rows.push(row);
      for (const g of games) for (const e of g.errors) fail(`stage ${id} ${botName}: ${e}`);
      // balance targets
      if (botName === 'idle' && wins > 0) fail(`stage ${id}: idle bot won ${wins} games`);
      if (timeouts > 0) fail(`stage ${id} ${botName}: ${timeouts} games stalled past 20 min`);
      // the Ember commander must field a real army (no hoarding): it starts building at once, keeps a line
      // working, has ships at sea and builds its stage-theme capital / bomber itself
      for (const g of games) if (g.emberFirstBuild > 30) fail(`stage ${id} ${botName}: Ember AI first built a unit at ${fmtTime(g.emberFirstBuild)} (> 0:30)`);
      const busy = avg((g) => g.emberLineBusy);
      const alive = avg((g) => g.emberAvgUnits);
      const minBusy = 0.3;
      const minAlive = botName === 'idle' ? 3.5 : 1.1;
      if (busy < minBusy) fail(`stage ${id} ${botName}: Ember production lines busy only ${(busy * 100).toFixed(0)}% of the battle (< ${minBusy * 100}%)`);
      if (alive < minAlive) fail(`stage ${id} ${botName}: only ${alive.toFixed(1)} Ember units alive on average (< ${minAlive})`);
      const theme = THEME_UNITS[stage.key];
      if (theme && botName === 'competent') {
        const n = avg((g) => theme.reduce((a, u) => a + (g.emberBuilt[u] ?? 0), 0));
        if (n < 0.5) fail(`stage ${id}: Ember AI built ${n.toFixed(2)} ${theme.join('/')} per battle (stage theme, want >= 0.5)`);
      }
      if (botName === 'competent' && id >= 1 && id <= 4) {
        if (wins < games.length) fail(`stage ${id}: competent bot must win reliably (won ${wins}/${games.length})`);
        // 3-10 min: the Ember last stand (LAST_STAND) can throw back the scripted player's final push once
        for (const tt of winTimes) if (tt < 180 || tt > 600) fail(`stage ${id}: win time ${fmtTime(tt)} outside 3-10 min`);
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────── performance

if (!args['no-perf']) {
  console.log('\nperformance: 250 units + ~400 projectiles');
  const stage = STAGE_DEFS[11];
  const sim = createSimulation(stage, { seed: 99, enemyAI: false });
  const dbg = simDebug(sim)!;
  // weighted toward heavy shooters (battleship volleys, rocket pods, CIWS bursts) to load the projectile pool
  const mix: UnitTypeId[] = [
    'battleship', 'helicopter', 'cruiser', 'destroyer', 'battleship', 'helicopter', 'corvette', 'attackSub',
    'missileSub', 'fighter', 'patrolPlane', 'bomber', 'carrier', 'patrol', 'battleship', 'helicopter', 'cruiser',
  ];
  const populate = (): void => {
    let n0 = 0;
    let n1 = 0;
    for (const u of sim.units) if (u.alive) u.team === 0 ? n0++ : n1++;
    let i = 0;
    while (n0 < 125 || n1 < 125) {
      const team = n0 <= n1 ? 0 : 1;
      const type = mix[(i++ * 7 + (team ? 3 : 0)) % mix.length];
      // packed around mid-lane so (almost) every unit is in combat and firing
      const x = (team === 0 ? -1 : 1) * (8 + ((i * 37) % 70));
      dbg.debugSpawn(type, team, x);
      if (team === 0) n0++;
      else n1++;
    }
  };
  // keep fortresses alive for the stress run
  populate();
  for (let i = 0; i < 600; i++) {
    dbg.debugSetFortressHp(0, 1e9);
    dbg.debugSetFortressHp(1, 1e9);
    sim.step(SIM_DT);
    sim.drainEvents();
    if (i % 30 === 0) populate();
  }
  const samples: number[] = [];
  let projSum = 0;
  let unitSum = 0;
  for (let i = 0; i < 1200; i++) {
    if (i % 20 === 0) populate();
    dbg.debugSetFortressHp(0, 1e9);
    dbg.debugSetFortressHp(1, 1e9);
    const t0 = performance.now();
    sim.step(SIM_DT);
    samples.push(performance.now() - t0);
    sim.drainEvents();
    projSum += sim.projectiles.length;
    unitSum += sim.units.filter((u) => u.alive).length;
  }
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p95 = samples[Math.floor(samples.length * 0.95)];
  console.log(
    `  step (1 tick): mean ${mean.toFixed(3)} ms, median ${samples[samples.length >> 1].toFixed(3)} ms, p95 ${p95.toFixed(3)} ms` +
      ` — avg ${(unitSum / samples.length).toFixed(0)} live units, ${(projSum / samples.length).toFixed(0)} projectiles`,
  );
  if (mean > 1.5) fail(`step cost ${mean.toFixed(3)} ms > 1.5 ms`);
}

console.log(failures ? `\n${failures} problem(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
