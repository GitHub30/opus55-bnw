/**
 * Lightweight commander used for the menu "attract mode" battle (Azure side) so the title backdrop
 * shows a living engagement. Not used in real games.
 */
import { UNIT_IDS, UPGRADE_IDS, type Team, type UnitTypeId } from '../game/ids';
import type { Simulation } from '../game/types';

const WEIGHT: Partial<Record<UnitTypeId, number>> = {
  patrol: 3,
  corvette: 4,
  destroyer: 4,
  cruiser: 3,
  battleship: 2,
  carrier: 1.2,
  attackSub: 2.5,
  missileSub: 1,
  helicopter: 2.5,
  fighter: 2.5,
  patrolPlane: 1.5,
  bomber: 1.5,
};

export class DemoBot {
  private cooldown = 1;
  private seed: number;

  constructor(
    private readonly team: Team,
    seed = 7,
  ) {
    this.seed = seed;
  }

  private rand(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  update(sim: Simulation, dt: number): void {
    this.cooldown -= dt;
    if (this.cooldown > 0) return;
    this.cooldown = 0.8 + this.rand() * 1.6;
    const team = this.team;
    // economy / tech upgrades first when rich
    if (this.rand() < 0.35) {
      for (const id of UPGRADE_IDS) {
        const cost = sim.upgradeCost(team, id);
        if (cost !== null && sim.teams[team].resources > cost * 1.6) {
          if (sim.command({ type: 'upgrade', team, upgrade: id }).ok) return;
        }
      }
    }
    let total = 0;
    const options: [UnitTypeId, number][] = [];
    for (const u of UNIT_IDS) {
      const w = WEIGHT[u];
      if (!w) continue;
      if (!sim.canBuild(team, u).ok) continue;
      options.push([u, w]);
      total += w;
    }
    if (!options.length) return;
    let r = this.rand() * total;
    for (const [u, w] of options) {
      r -= w;
      if (r <= 0) {
        sim.command({ type: 'build', team, unit: u });
        return;
      }
    }
  }
}
