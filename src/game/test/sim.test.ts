/** Simulation behaviour tests (run: npx tsx --test src/game/test/*.test.ts). */
import { test, ok, eq, near, deepEq } from './harness';
import { createSimulation, simDebug } from '../sim';
import { STAGE_DEFS } from '../data/stages';
import { UNIT_DEFS } from '../data/units';
import { UPGRADE_DEFS } from '../data/upgrades';
import { OVERTIME } from '../data/constants';
import { DEATH_TIME, SIM_DT, WORLD } from '../world';
import { QUEUE_MAX, type Command, type SimEvent, type Simulation } from '../types';
import { competentBot, idleBot, type Bot } from './bots';

const stage1 = STAGE_DEFS[0];

function dbgOf(sim: Simulation) {
  const d = simDebug(sim);
  if (!d) throw new Error('simDebug unavailable');
  return d;
}

function run(sim: Simulation, seconds: number, bot?: Bot, events?: SimEvent[]): void {
  const steps = Math.round(seconds / (1 / 30));
  for (let i = 0; i < steps && sim.result === 'playing'; i++) {
    bot?.update(sim, 1 / 30);
    sim.step(1 / 30);
    const ev = sim.drainEvents();
    if (events) for (const e of ev) events.push(e);
  }
}

function snapshot(sim: Simulation): unknown {
  return {
    t: sim.time.toFixed(4),
    res: sim.result,
    teams: sim.teams.map((t) => [t.resources.toFixed(3), t.fortressHp.toFixed(3), t.upgrades, t.stats, t.lines.surface.queue, t.lines.air.queue]),
    units: sim.units.map((u) => [u.id, u.type, u.team, u.x.toFixed(3), u.y.toFixed(3), u.z.toFixed(3), u.hp.toFixed(3), u.alive]),
    projectiles: sim.projectiles.map((p) => [p.id, p.kind, p.x.toFixed(3), p.y.toFixed(3)]),
  };
}

test('commands: build / queue / cancel refund / locked tiers', () => {
  const sim = createSimulation(stage1, { seed: 3, enemyAI: false });
  const me = sim.teams[0];
  const r0 = me.resources;
  const r = sim.command({ type: 'build', team: 0, unit: 'patrol' });
  ok(r.ok, 'build patrol');
  near(me.resources, r0 - UNIT_DEFS.patrol.cost, 1e-6, 'build charges the cost');
  eq(me.lines.surface.queue.length, 1, 'queued');
  const locked = sim.command({ type: 'build', team: 0, unit: 'destroyer' });
  ok(!locked.ok && locked.reason === 'locked', 'tier-2 unit locked at tech 1');
  dbgOf(sim).debugSetResources(0, 5000);
  for (let i = 1; i < QUEUE_MAX; i++) ok(sim.command({ type: 'build', team: 0, unit: 'patrol' }).ok, `queue slot ${i}`);
  const full = sim.command({ type: 'build', team: 0, unit: 'patrol' });
  ok(!full.ok && full.reason === 'queueFull', 'queue full at QUEUE_MAX');
  const before = me.resources;
  ok(sim.command({ type: 'cancel', team: 0, domain: 'surface' }).ok, 'cancel');
  eq(me.lines.surface.queue.length, QUEUE_MAX - 1, 'cancel pops one');
  ok(me.resources > before, 'cancel refunds');
  const emptyCancel = sim.command({ type: 'cancel', team: 0, domain: 'sub' });
  ok(!emptyCancel.ok, 'cancel on empty line fails');
  dbgOf(sim).debugSetResources(0, 0);
  const poor = sim.command({ type: 'build', team: 0, unit: 'corvette' });
  ok(!poor.ok && poor.reason === 'resources', 'not enough resources');
});

test('commands: garbage input never throws and is rejected', () => {
  const sim = createSimulation(stage1, { seed: 3 });
  const junk: unknown[] = [
    null,
    undefined,
    42,
    'build',
    {},
    { type: 'build' },
    { type: 'build', team: 5, unit: 'patrol' },
    { type: 'build', team: 0, unit: 'zeppelin' },
    { type: 'build', team: 0, unit: 'drone' },
    { type: 'cancel', team: 0, domain: 'space' },
    { type: 'upgrade', team: 0, upgrade: 'warp' },
    { type: 'special', team: 0, special: 'barrage' },
    { type: 'special', team: 0, special: 'barrage', x: Number.NaN },
    { type: 'special', team: 0, special: 'nuke', x: 0 },
    { type: 'fly', team: 0 },
  ];
  for (const c of junk) {
    let res;
    try {
      res = sim.command(c as Command);
    } catch (e) {
      throw new Error(`command threw for ${JSON.stringify(c)}: ${String(e)}`);
    }
    ok(res && res.ok === false, `rejected ${JSON.stringify(c)}`);
  }
  sim.step(Number.NaN);
  sim.step(-1);
  sim.step(Infinity);
  ok(Number.isFinite(sim.time), 'time stays finite after junk dt');
});

test('upgrades: tech capped by playerMaxTech, levels cap at max, costs escalate', () => {
  const sim = createSimulation(stage1, { seed: 5, enemyAI: false });
  const dbg = dbgOf(sim);
  dbg.debugSetResources(0, 1500);
  eq(sim.upgradeCost(0, 'tech'), null, 'stage 1 caps the player at tier 1');
  const t = sim.command({ type: 'upgrade', team: 0, upgrade: 'tech' });
  ok(!t.ok && t.reason === 'locked', 'tech locked on stage 1');
  const c0 = sim.upgradeCost(0, 'refinery');
  eq(c0, UPGRADE_DEFS.refinery.costs[0], 'first refinery cost');
  ok(sim.command({ type: 'upgrade', team: 0, upgrade: 'refinery' }).ok, 'refinery 1');
  eq(sim.teams[0].upgrades.refinery, 1, 'level 1');
  eq(sim.upgradeCost(0, 'refinery'), UPGRADE_DEFS.refinery.costs[1], 'escalating cost');
  for (let i = 0; i < 10; i++) {
    dbg.debugSetResources(0, 1500);
    sim.command({ type: 'upgrade', team: 0, upgrade: 'refinery' });
  }
  eq(sim.teams[0].upgrades.refinery, UPGRADE_DEFS.refinery.max, 'capped at max');
  const m = sim.command({ type: 'upgrade', team: 0, upgrade: 'refinery' });
  ok(!m.ok && m.reason === 'maxLevel', 'maxLevel');
  const later = createSimulation(STAGE_DEFS[8], { seed: 5, enemyAI: false });
  eq(later.teams[0].techLevel, 2, 'stage 9 starts one tier below its cap');
  dbgOf(later).debugSetResources(0, 1500);
  ok(later.command({ type: 'upgrade', team: 0, upgrade: 'tech' }).ok, 'tier 3 researchable on stage 9');
  eq(later.teams[0].techLevel, 3, 'tier 3');
});

test('economy & production: income accrues, units spawn with events', () => {
  const sim = createSimulation(stage1, { seed: 11, enemyAI: false });
  const ev: SimEvent[] = [];
  const r0 = sim.teams[0].resources;
  run(sim, 2, undefined, ev);
  near(sim.teams[0].resources, Math.min(sim.teams[0].maxResources, r0 + stage1.playerStart.income * 2), 0.5, 'income');
  ok(sim.command({ type: 'build', team: 0, unit: 'helicopter' }).ok, 'build helicopter');
  run(sim, UNIT_DEFS.helicopter.buildTime + 0.5, undefined, ev);
  const spawn = ev.find((e) => e.t === 'spawn' && e.type === 'helicopter');
  ok(spawn && spawn.t === 'spawn', 'spawn event');
  ok(ev.some((e) => e.t === 'built' && e.type === 'helicopter'), 'built event');
  const u = sim.getUnit(spawn.unitId);
  ok(u && u.alive && u.domain === 'air', 'unit exists');
  ok(u.y >= WORLD.air.minY - 1e-6 && u.y <= WORLD.air.maxY + 1e-6, 'aircraft altitude band');
});

test('combat: kills are announced and wrecks are removed after DEATH_TIME', () => {
  const sim = createSimulation(stage1, { seed: 13, enemyAI: false });
  const dbg = dbgOf(sim);
  // an enemy patrol boat parked inside the player's coastal-gun envelope
  const victim = dbg.debugSpawn('patrol', 1, -230);
  const ev: SimEvent[] = [];
  let destroyedAt = -1;
  let removedAt = -1;
  for (let i = 0; i < 60 * 90 && removedAt < 0; i++) {
    sim.step(SIM_DT);
    for (const e of sim.drainEvents()) {
      ev.push(e);
      if (e.t === 'destroyed' && e.unitId === victim.id) destroyedAt = sim.time;
      if (e.t === 'removed' && e.unitId === victim.id) removedAt = sim.time;
    }
  }
  ok(destroyedAt > 0, 'victim destroyed by the fortress');
  ok(ev.some((e) => e.t === 'fire' && e.unitId === -1 && e.slot !== undefined), 'turret fire events carry slot');
  ok(ev.some((e) => e.t === 'damage' && e.unitId === victim.id), 'damage events');
  near(removedAt - destroyedAt, DEATH_TIME.surface, 0.1, 'removed after DEATH_TIME');
  eq(sim.getUnit(victim.id), undefined, 'getUnit forgets removed units');
  ok(!sim.units.some((u) => u.id === victim.id), 'units list compacted');
});

test('determinism: same seed and same inputs give identical battles', () => {
  const a = createSimulation(STAGE_DEFS[4], { seed: 77 });
  const b = createSimulation(STAGE_DEFS[4], { seed: 77 });
  const c = createSimulation(STAGE_DEFS[4], { seed: 78 });
  run(a, 150, competentBot(0, 9));
  run(b, 150, competentBot(0, 9));
  run(c, 150, competentBot(0, 9));
  deepEq(snapshot(a), snapshot(b), 'identical state');
  ok(JSON.stringify(snapshot(a)) !== JSON.stringify(snapshot(c)), 'another seed plays out differently');
});

test('victory: destroying the enemy fortress ends the battle with stars and score', () => {
  const sim = createSimulation(stage1, { seed: 21, enemyAI: false });
  const dbg = dbgOf(sim);
  dbg.debugSetFortressHp(1, 30);
  dbg.debugSpawn('corvette', 0, 200);
  const ev: SimEvent[] = [];
  run(sim, 60, undefined, ev);
  eq(sim.result, 'victory', 'victory');
  ok(ev.some((e) => e.t === 'fortressDestroyed' && e.team === 1), 'fortressDestroyed event');
  eq(ev.filter((e) => e.t === 'result').length, 1, 'one result event');
  ok(sim.stars >= 2 && sim.stars <= 3, 'stars for a fast, healthy win');
  ok(sim.score > 0, 'score');
  const t = sim.time;
  sim.step(1);
  ok(sim.time > t, 'world keeps animating after the result');
  eq(sim.result, 'victory', 'result is final');
  const late = sim.command({ type: 'build', team: 0, unit: 'patrol' });
  ok(!late.ok && late.reason === 'over', 'commands rejected after the end');
});

test('idle player loses stage 1 and the battle never outlasts overtime', () => {
  const sim = createSimulation(stage1, { seed: 31 });
  run(sim, 20 * 60, idleBot());
  eq(sim.result, 'defeat', 'idle player is defeated');
  eq(sim.stars, 0, 'no stars on defeat');
  const stalled = createSimulation(stage1, { seed: 31, enemyAI: false });
  run(stalled, OVERTIME.start + OVERTIME.drainTime + 5);
  ok(stalled.result !== 'playing', 'overtime ends an empty battle');
  eq(stalled.result, 'defeat', 'an exact overtime tie counts as a defeat');
});

test('demo mode: both commanders can be AI driven', () => {
  const sim = createSimulation(STAGE_DEFS[2], { seed: 41, playerAI: 0.6 });
  run(sim, 240);
  ok(sim.teams[0].stats.built > 0 && sim.teams[1].stats.built > 0, 'both sides build');
});
