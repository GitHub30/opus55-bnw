/**
 * LOD scaling helper. LOD 0 = full detail, LOD 1 ≈ 40 % of the triangles, LOD 2 ≈ 12 %.
 * Builders ask the Detail object for segment counts and whether small details exist at this LOD.
 */
export type Lod = 0 | 1 | 2;

const SEG_SCALE = [1, 0.55, 0.32] as const;

export class Detail {
  constructor(readonly lod: Lod) {}
  /** LOD 0 only (fine details: rivets, small fittings, chain links, mid rails…). */
  get hi(): boolean {
    return this.lod === 0;
  }
  /** LOD 0 and 1 (medium details: railings, bollards, ladders, antennas…). */
  get mid(): boolean {
    return this.lod <= 1;
  }
  /** Radial / sweep segment count scaled by LOD with a minimum. */
  seg(n: number, min = 3): number {
    return Math.max(min, Math.round(n * SEG_SCALE[this.lod]));
  }
  /** Bevel segment count: LOD0 n, LOD1 min(n,1), LOD2 0 (sharp). */
  bev(n: number): number {
    return this.lod === 0 ? n : this.lod === 1 ? Math.min(n, 1) : 0;
  }
  /** Pick a value per LOD. */
  pick<T>(l0: T, l1: T, l2: T): T {
    return this.lod === 0 ? l0 : this.lod === 1 ? l1 : l2;
  }
  /** Scale a count (array repetitions) by LOD, keeping at least `min`. */
  count(n: number, min = 1): number {
    return Math.max(min, Math.round(n * [1, 0.5, 0.25][this.lod]));
  }
}
