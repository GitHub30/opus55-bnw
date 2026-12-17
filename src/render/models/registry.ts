/**
 * Model builder registry. Model files register a builder per unit id at module load:
 *
 *   registerModel('destroyer', (lib, lod) => buildDestroyer(lod));
 *
 * The ModelLibrary (index.ts) calls the builder lazily and caches the descriptor per (id, lod).
 * Builders must be deterministic and must not create materials (they reference material keys).
 */
import type { ModelDesc, ModelLibrary } from '../contracts';
import type { UnitTypeId } from '../../game/ids';
import type { Lod } from './geom/lod';

export type ModelBuilder = (lib: ModelLibrary | null, lod: Lod) => ModelDesc;

const builders = new Map<UnitTypeId, ModelBuilder>();

export function registerModel(id: UnitTypeId, builder: ModelBuilder): void {
  builders.set(id, builder);
}

export function getModelBuilder(id: UnitTypeId): ModelBuilder | undefined {
  return builders.get(id);
}

export function registeredModels(): UnitTypeId[] {
  return [...builders.keys()];
}

/** Build a model directly (no caching) — handy for tests and tools. */
export function buildModel(id: UnitTypeId, lod: Lod, lib: ModelLibrary | null = null): ModelDesc {
  const b = builders.get(id);
  if (!b) throw new Error(`[models] no builder registered for "${id}"`);
  return b(lib, lod);
}
