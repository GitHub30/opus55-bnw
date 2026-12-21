/**
 * "Azure Headland Bastion" terrain (team 0): a natural sedimentary headland, built as a signed distance
 * field and meshed with surface nets (fine near the visible faces, coarse elsewhere).
 *
 * Pure SDF / Surface Nets implementation lives in headlandCore.ts so it can run in the headland Web Worker
 * (using Rust/WASM or TypeScript fallback) and be shared with the WebGL2 fallback backend.
 */
import { BufferAttribute, BufferGeometry } from '../../gpu';
import { wasmModule, type HeadlandData } from '../../wasm';
import {
  buildHeadlandArrays,
  createHeadlandEvaluator,
  smin,
  turretFlats,
  type CutBox,
  type Flat,
  type HeadlandOptions,
  type HeadlandTransfer,
} from './headlandCore';
import { takePrebuiltHeadland } from './headlandWorker';

export type { CutBox, Flat, HeadlandOptions, HeadlandTransfer };
export { smin, turretFlats };

export interface HeadlandResult {
  geometry: BufferGeometry;
  /** Ground height of the smooth base surface (pads/flats exact). */
  heightAt(x: number, z: number): number;
  /** Signed distance (approx.) of the final field, for placement tests. */
  sdf(x: number, y: number, z: number): number;
  stats: { ms: number; triangles: number; vertices: number; phases?: Record<string, number> };
}

function geometryFromArrays(
  positions: Float32Array,
  normals: Float32Array,
  colors: Float32Array,
  rock: Float32Array,
  indices: Uint32Array,
  vertexCount: number,
): BufferGeometry {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(positions, 3));
  geo.setAttribute('normal', new BufferAttribute(normals, 3));
  geo.setAttribute('color', new BufferAttribute(colors, 3));
  geo.setAttribute('aRock', new BufferAttribute(rock, 2));
  geo.setAttribute('aShow', new BufferAttribute(new Float32Array(vertexCount * 2), 2));
  geo.setIndex(new BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

/** Wraps transferred worker buffers + 2D base fields as a HeadlandResult (0 ms main-thread generation). */
export function headlandFromTransfer(t: HeadlandTransfer, cuts: CutBox[]): HeadlandResult {
  const geo = geometryFromArrays(t.positions, t.normals, t.colors, t.rock, t.indices, t.vertexCount);
  const evals = createHeadlandEvaluator(t.fields, t.seed, cuts);
  return {
    geometry: geo,
    heightAt: evals.heightAt,
    sdf: evals.sdf,
    stats: { ...t.stats },
  };
}

/** Synchronous TypeScript reference builder. */
export function buildHeadland(opts: HeadlandOptions): HeadlandResult {
  return headlandFromTransfer(buildHeadlandArrays(opts), opts.cuts);
}

/** Wraps the WebAssembly generator's output (same arrays as buildHeadland's geometry) as a HeadlandResult. */
export function headlandFromData(d: HeadlandData): HeadlandResult {
  const geo = geometryFromArrays(d.positions, d.normals, d.colors, d.rock, d.indices, d.vertexCount);
  return {
    geometry: geo,
    heightAt: (x, z) => d.heightAt(x, z),
    sdf: (x, y, z) => d.sdf(x, y, z),
    stats: { ms: d.stats.ms, triangles: d.triangleCount, vertices: d.vertexCount, phases: { ...d.stats.phases, wasm: 1 } },
  };
}

/** Which generator built the last headland ('wasm' | 'ts'), for stats / the report. */
export let lastHeadlandBackend: 'wasm' | 'ts' = 'ts';

/**
 * The game's entry point: consumes the prebuilt Web Worker result when ready (0 ms main-thread stall),
 * else uses the main-thread Rust/WebAssembly generator (src/wasm) when loaded, else the TypeScript
 * reference buildHeadland() above.
 */
export function buildHeadlandAuto(opts: HeadlandOptions): HeadlandResult {
  const prebuilt = takePrebuiltHeadland(opts);
  if (prebuilt) {
    lastHeadlandBackend = prebuilt.backend;
    return headlandFromTransfer(prebuilt, opts.cuts);
  }
  const w = wasmModule();
  if (w) {
    try {
      const r = headlandFromData(w.buildHeadlandData(opts));
      lastHeadlandBackend = 'wasm';
      return r;
    } catch (e) {
      console.warn('[fortress] WASM headland failed, using the TypeScript generator', e);
    }
  }
  lastHeadlandBackend = 'ts';
  return buildHeadland(opts);
}
