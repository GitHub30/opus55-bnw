/**
 * WebGL2 fallback headland wrapper sharing headlandCore.ts and the WASM/TS headland Web Worker
 * with the WebGPU backend so WebGL2 boots with 0 ms main-thread headland generation stall.
 */
import * as THREE from 'three';
import {
  buildHeadlandArrays,
  createHeadlandEvaluator,
  smin,
  turretFlats,
  type CutBox,
  type Flat,
  type HeadlandOptions,
  type HeadlandTransfer,
} from '../../render/fortress/headlandCore';
import { takePrebuiltHeadland } from '../../render/fortress/headlandWorker';
import { wasmModule } from '../../wasm';

export type { CutBox, Flat, HeadlandOptions };
export { smin, turretFlats };

export interface HeadlandResult {
  geometry: THREE.BufferGeometry;
  /** Ground height of the smooth base surface (pads/flats exact). */
  heightAt(x: number, z: number): number;
  /** Signed distance (approx.) of the final field, for placement tests. */
  sdf(x: number, y: number, z: number): number;
  stats: { ms: number; triangles: number; vertices: number; phases?: Record<string, number> };
}

function toThreeGeometry(
  positions: Float32Array,
  normals: Float32Array,
  colors: Float32Array,
  rock: Float32Array,
  indices: Uint32Array,
  vertexCount: number,
): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aRock', new THREE.BufferAttribute(rock, 2));
  geo.setAttribute('aShow', new THREE.BufferAttribute(new Float32Array(vertexCount * 2), 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

function fromTransfer(t: HeadlandTransfer, cuts: CutBox[]): HeadlandResult {
  const geo = toThreeGeometry(t.positions, t.normals, t.colors, t.rock, t.indices, t.vertexCount);
  const evals = createHeadlandEvaluator(t.fields, t.seed, cuts);
  return {
    geometry: geo,
    heightAt: evals.heightAt,
    sdf: evals.sdf,
    stats: { ...t.stats },
  };
}

export function buildHeadland(opts: HeadlandOptions): HeadlandResult {
  const prebuilt = takePrebuiltHeadland(opts);
  if (prebuilt) return fromTransfer(prebuilt, opts.cuts);
  const w = wasmModule();
  if (w) {
    try {
      const d = w.buildHeadlandData(opts);
      const geo = toThreeGeometry(d.positions, d.normals, d.colors, d.rock, d.indices, d.vertexCount);
      return {
        geometry: geo,
        heightAt: (x, z) => d.heightAt(x, z),
        sdf: (x, y, z) => d.sdf(x, y, z),
        stats: { ms: d.stats.ms, triangles: d.triangleCount, vertices: d.vertexCount, phases: { ...d.stats.phases, wasm: 1 } },
      };
    } catch {
      /* fall through to TS */
    }
  }
  return fromTransfer(buildHeadlandArrays(opts), opts.cuts);
}
