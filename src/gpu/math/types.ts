/** Structural types shared by the math classes (kept here so math/ never imports geometry/ or scene/). */

/** Anything with per-item component accessors (BufferAttribute, InterleavedBufferAttribute). */
export interface AttributeLike {
  readonly count: number;
  readonly itemSize: number;
  getX(index: number): number;
  getY(index: number): number;
  getZ(index: number): number;
  getW(index: number): number;
}

/** Minimal camera view used by Vector3.project / unproject. */
export interface ProjectionCameraLike {
  matrixWorld: import('./Matrix4').Matrix4;
  matrixWorldInverse: import('./Matrix4').Matrix4;
  projectionMatrix: import('./Matrix4').Matrix4;
  projectionMatrixInverse: import('./Matrix4').Matrix4;
}

/** Any writable numeric array (number[], Float32Array, ...). */
export type NumberArray = { [index: number]: number };
