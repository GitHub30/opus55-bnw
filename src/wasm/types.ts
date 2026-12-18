/**
 * Plain-data types of the WebAssembly generators (no three.js / engine types).
 * `Flat` and `CutBox` are structurally identical to the ones in src/render/fortress/headland.ts, so the
 * existing `azureFlats()` / `azureCuts()` lists can be passed as they are.
 */

export interface Flat {
  x: number;
  z: number;
  y: number;
  /** Radius of the exactly flat area. */
  r: number;
  /** Blend width to the natural terrain. */
  blend: number;
  /** Optional square footprint (half sizes) instead of a disc (used only when both are set). */
  hx?: number;
  hz?: number;
}

export interface CutBox {
  min: [number, number, number];
  max: [number, number, number];
  r: number;
}

export interface HeadlandOptions {
  lod: 0 | 1 | 2;
  flats: Flat[];
  cuts: CutBox[];
  /** Noise seed (default 1337, like buildHeadland). */
  seed?: number;
}

export interface HeadlandStats {
  /** Wall time of the whole call, including copying the results out of linear memory. */
  ms: number;
  triangles: number;
  vertices: number;
  /** Same phases as buildHeadland's stats (+ copy: reading the arrays out of linear memory). */
  phases: { prep: number; fine: number; coarse: number; attrs: number; copy: number };
  /** Bytes of the WebAssembly heap the build used (linear memory keeps its high-water mark). */
  wasmHeapBytes: number;
}

/**
 * Mesh + shading data of the headland, the same arrays (names, layout, values) as the BufferGeometry of
 * buildHeadland(). All arrays are fresh copies owned by the caller.
 */
export interface HeadlandData {
  /** Vertex attribute `position` (xyz, 3 floats per vertex). */
  positions: Float32Array;
  /** Vertex attribute `normal` (unit length, 3 floats per vertex). */
  normals: Float32Array;
  /** Vertex attribute `color` (linear RGB strata tint with streaks / iron staining, 3 floats per vertex). */
  colors: Float32Array;
  /** Vertex attribute `aRock` (x: grass weight 0..1, y: baked SDF ambient occlusion 0.25..1; 2 floats). */
  rock: Float32Array;
  /** Triangle list, counter-clockwise seen from outside the rock. */
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
  /** Ground height of the smooth base surface (pads / flats exact). */
  heightAt(x: number, z: number): number;
  /** Signed distance (approx.) of the final field, negative inside rock, for placement tests. */
  sdf(x: number, y: number, z: number): number;
  stats: HeadlandStats;
}

/**
 * Attribute table for wiring HeadlandData into a geometry: buildHeadland() also adds `aShow` (2 floats,
 * all zero = never hidden by the damage/collapse window), which is not generated here.
 */
export const HEADLAND_ATTRIBUTES = [
  { name: 'position', key: 'positions', itemSize: 3 },
  { name: 'normal', key: 'normals', itemSize: 3 },
  { name: 'color', key: 'colors', itemSize: 3 },
  { name: 'aRock', key: 'rock', itemSize: 2 },
] as const satisfies readonly { name: string; key: keyof HeadlandData; itemSize: number }[];
