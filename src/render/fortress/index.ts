/**
 * STEELWAKE fortresses (original designs) — runtime in fortress.ts, sites in azure.ts (team 0 headland
 * bastion, terrain in headland.ts) and ember.ts (team 1 sea citadel), distant scenery in scenery.ts.
 *   export function createFortress(deps: RenderDeps, team: Team): FortressVisual
 *   export function createScenery(deps: RenderDeps): SceneryVisual
 *   export async function prepareFortressAssets(): Promise<void>   (await once during loading, before createFortress)
 */
export { createFortress, prepareFortressAssets, type FortressVisualExt } from './fortress';
export { createScenery, type SceneryVisualExt } from './scenery';
