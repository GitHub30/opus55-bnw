/**
 * Unit model library (contract: src/render/contracts.ts → ModelLibrary).
 *
 *   const lib = createModelLibrary(deps);
 *   const desc = lib.get('destroyer', deps.quality.modelLod);   // cached ModelDesc
 *   const mat = lib.material(part.material, team);               // shared material instance
 *
 * Models are registered by ./ships (6 surface ships), ./air and ./subs. Geometry is team-independent;
 * paint schemes come from team-variant materials. See materials.ts for all material keys and
 * registerMaterial(), geom/* for the procedural geometry toolkit.
 */
import type * as THREE from 'three';
import type { MaterialKey, ModelDesc, ModelLibrary, RenderDeps } from '../contracts';
import type { Team, UnitTypeId } from '../../game/ids';
import { createMaterialLibrary } from './materials';
import { buildModel } from './registry';
import type { Lod } from './geom/lod';
import './ships';
import './air';
import './subs';

export { registerModel, registeredModels, buildModel, getModelBuilder, type ModelBuilder } from './registry';
export { registerMaterial, materialDocs, type MaterialDef, type MaterialContext } from './materials';
export { LIVERY, HULL_NUMBERS, atlasUV, ATLAS } from './textures';
export { validateModel } from './geom/model';

export interface ModelLibraryExt extends ModelLibrary {
  /** Milliseconds spent building each (id:lod) so far. */
  readonly buildTimes: ReadonlyMap<string, number>;
  /** Milliseconds spent generating textures so far. */
  readonly textureMs: number;
  /** Pre-create every registered material for both teams (avoid hitches / allow precompile). */
  warmMaterials(keys?: readonly MaterialKey[]): THREE.Material[];
}

export function createModelLibrary(deps: RenderDeps): ModelLibraryExt {
  const mats = createMaterialLibrary(deps.renderer, deps.quality);
  const cache = new Map<string, ModelDesc>();
  const times = new Map<string, number>();
  const lib: ModelLibraryExt = {
    get(id: UnitTypeId, lod: Lod): ModelDesc {
      const key = `${id}:${lod}`;
      let d = cache.get(key);
      if (!d) {
        const t0 = performance.now();
        d = buildModel(id, lod, lib);
        times.set(key, performance.now() - t0);
        cache.set(key, d);
      }
      return d;
    },
    material(key: MaterialKey, team: Team): THREE.Material {
      return mats.get(key, team);
    },
    allMaterials(): THREE.Material[] {
      return mats.all();
    },
    warmMaterials(keys) {
      const list = keys ?? [...new Set([...cache.values()].flatMap((d) => d.nodes.flatMap((n) => n.parts.map((p) => p.material))))];
      const out: THREE.Material[] = [];
      for (const k of list) for (const t of [0, 1] as const) out.push(mats.get(k, t));
      return out;
    },
    get buildTimes() {
      return times;
    },
    get textureMs() {
      return mats.textures.ms;
    },
    dispose(): void {
      for (const d of cache.values()) for (const n of d.nodes) for (const p of n.parts) p.geometry.dispose();
      cache.clear();
      mats.dispose();
    },
  };
  return lib;
}
