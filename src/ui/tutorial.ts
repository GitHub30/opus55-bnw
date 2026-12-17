/**
 * Stage 1 contextual hints. Watches the simulation (≈ 2 Hz) and shows each hint once, at most one
 * every few seconds, highlighting the control the hint talks about. Only active on the campaign's
 * first stage (`firstLight`); the integration shows `tutorial.welcome` itself at the start.
 */
import { SPECIAL_DEFS } from '../game/data/specials';
import type { Team } from '../game/ids';
import type { SimulationView } from '../game/types';

export type HintTarget =
  | { kind: 'unit'; id: string }
  | { kind: 'upgrade'; id: string }
  | { kind: 'special'; id: string }
  | { kind: 'minimap' };

interface Rule {
  key: string;
  target?: HintTarget;
  when(v: SimulationView, team: Team): boolean;
}

const RULES: Rule[] = [
  {
    key: 'tutorial.build',
    target: { kind: 'unit', id: 'patrol' },
    when: (v, team) => v.time > 7 && v.teams[team].stats.built === 0 && totalQueued(v, team) === 0,
  },
  {
    key: 'tutorial.economy',
    target: { kind: 'upgrade', id: 'refinery' },
    when: (v, team) => v.time > 20 && v.teams[team].upgrades.refinery === 0 && v.teams[team].resources >= 160,
  },
  {
    key: 'tutorial.contact',
    when: (v, team) => v.units.some((u) => u.alive && u.team !== team && (team === 0 ? u.x < 120 : u.x > -120)),
  },
  {
    key: 'tutorial.queue',
    when: (v, team) => {
      const l = v.teams[team].lines;
      return l.surface.queue.length >= 2 || l.sub.queue.length >= 2 || l.air.queue.length >= 2;
    },
  },
  {
    key: 'tutorial.camera',
    target: { kind: 'minimap' },
    when: (v) => v.time > 55,
  },
  {
    key: 'tutorial.special',
    target: { kind: 'special', id: 'barrage' },
    when: (v, team) =>
      v.time > 70 &&
      v.teams[team].specials.barrage.cooldown <= 0 &&
      v.teams[team].resources >= SPECIAL_DEFS.barrage.cost &&
      v.units.some((u) => u.alive && u.team !== team),
  },
  {
    key: 'tutorial.fortress',
    target: { kind: 'upgrade', id: 'armor' },
    when: (v, team) => v.teams[team].fortressHp < v.teams[team].fortressMaxHp * 0.9,
  },
  {
    key: 'tutorial.storage',
    target: { kind: 'upgrade', id: 'logistics' },
    when: (v, team) => v.teams[team].resources >= v.teams[team].maxResources - 1,
  },
];

function totalQueued(v: SimulationView, team: Team): number {
  const l = v.teams[team].lines;
  return l.surface.queue.length + l.sub.queue.length + l.air.queue.length;
}

export class Tutorial {
  private readonly shown = new Set<string>();
  private acc = 0;
  private cooldown = 6;

  constructor(
    private readonly team: Team,
    private readonly show: (key: string, target?: HintTarget) => void,
  ) {}

  static appliesTo(view: SimulationView): boolean {
    return view.stage.id === 1 && view.stage.key === 'firstLight';
  }

  update(view: SimulationView, dt: number): void {
    this.cooldown -= dt;
    this.acc += dt;
    if (this.acc < 0.5) return;
    this.acc = 0;
    if (this.cooldown > 0 || view.result !== 'playing') return;
    for (const r of RULES) {
      if (this.shown.has(r.key)) continue;
      if (!r.when(view, this.team)) continue;
      this.shown.add(r.key);
      this.cooldown = 11;
      this.show(r.key, r.target);
      return;
    }
  }
}
