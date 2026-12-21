/**
 * Slice-wise naive surface nets for signed distance fields (negative = solid).
 * Memory: two corner planes + two vertex-index planes. A column hook lets the field precompute
 * per-(x,z) data once per column; values far from the surface can skip the expensive detail term.
 */

export interface SdfField {
  /** Prepare cached data for the column at (x, z). */
  column(x: number, z: number): void;
  /** Field value at height y for the current column. */
  value(y: number): number;
}

export interface NetsRegion {
  x0: number;
  y0: number;
  z0: number;
  /** Corner counts along each axis. */
  nx: number;
  ny: number;
  nz: number;
  s: number;
  /** Optional: skip emitting cells whose centre satisfies this predicate (overlap with another region). */
  skipCell?: (x: number, y: number, z: number) => boolean;
}

export interface NetsOut {
  positions: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triCount: number;
}

// cube corner offsets (i, j, k) and edges as corner pairs
const CORNERS = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [1, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, 1],
];
const EDGES = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

export function surfaceNets(field: SdfField, r: NetsRegion): NetsOut {
  const { nx, ny, nz, s, x0, y0, z0 } = r;
  const plane = nx * ny;
  let prev = new Float32Array(plane);
  let cur = new Float32Array(plane);
  const cellsX = nx - 1;
  const cellsY = ny - 1;
  const cellPlane = cellsX * cellsY;
  let vPrev = new Int32Array(cellPlane).fill(-1);
  let vCur = new Int32Array(cellPlane).fill(-1);

  let pos = new Float32Array(1 << 18);
  let vCount = 0;
  let idx = new Uint32Array(1 << 19);
  let iCount = 0;

  const fillPlane = (k: number, out: Float32Array) => {
    const z = z0 + k * s;
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * s;
      field.column(x, z);
      for (let j = 0; j < ny; j++) out[j * nx + i] = field.value(y0 + j * s);
    }
  };

  const pushVert = (x: number, y: number, z: number): number => {
    if (vCount * 3 + 3 > pos.length) {
      const n = new Float32Array(pos.length * 2);
      n.set(pos);
      pos = n;
    }
    pos[vCount * 3] = x;
    pos[vCount * 3 + 1] = y;
    pos[vCount * 3 + 2] = z;
    return vCount++;
  };
  const pushQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (iCount + 6 > idx.length) {
      const n = new Uint32Array(idx.length * 2);
      n.set(idx);
      idx = n;
    }
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    // counter-clockwise seen from outside (empty space), so FrontSide culling and the
    // BackSide shadow pass both behave
    if (flip) {
      idx[iCount++] = a;
      idx[iCount++] = b;
      idx[iCount++] = c;
      idx[iCount++] = a;
      idx[iCount++] = c;
      idx[iCount++] = d;
    } else {
      idx[iCount++] = a;
      idx[iCount++] = d;
      idx[iCount++] = c;
      idx[iCount++] = a;
      idx[iCount++] = c;
      idx[iCount++] = b;
    }
  };

  const vals = new Float32Array(8);
  fillPlane(0, prev);
  for (let k = 0; k < nz - 1; k++) {
    fillPlane(k + 1, cur);
    vCur.fill(-1);
    const zc = z0 + k * s;
    // vertices for cells in layer k
    for (let j = 0; j < cellsY; j++) {
      for (let i = 0; i < cellsX; i++) {
        const b0 = j * nx + i;
        vals[0] = prev[b0];
        vals[1] = prev[b0 + 1];
        vals[2] = prev[b0 + nx];
        vals[3] = prev[b0 + nx + 1];
        vals[4] = cur[b0];
        vals[5] = cur[b0 + 1];
        vals[6] = cur[b0 + nx];
        vals[7] = cur[b0 + nx + 1];
        let mask = 0;
        for (let c = 0; c < 8; c++) if (vals[c] < 0) mask |= 1 << c;
        if (mask === 0 || mask === 255) continue;
        const cx = x0 + i * s;
        const cy = y0 + j * s;
        if (r.skipCell && r.skipCell(cx + s * 0.5, cy + s * 0.5, zc + s * 0.5)) continue;
        let ax = 0;
        let ay = 0;
        let az = 0;
        let n = 0;
        for (let e = 0; e < 12; e++) {
          const ca = EDGES[e][0];
          const cb = EDGES[e][1];
          const va = vals[ca];
          const vb = vals[cb];
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb);
          const A = CORNERS[ca];
          const B = CORNERS[cb];
          ax += A[0] + (B[0] - A[0]) * t;
          ay += A[1] + (B[1] - A[1]) * t;
          az += A[2] + (B[2] - A[2]) * t;
          n++;
        }
        vCur[j * cellsX + i] = pushVert(cx + (ax / n) * s, cy + (ay / n) * s, zc + (az / n) * s);
      }
    }
    // z-edges inside layer k: corner (i, j) between planes k and k+1, shared by cells (i-1..i, j-1..j) of layer k
    for (let j = 1; j < cellsY; j++) {
      for (let i = 1; i < cellsX; i++) {
        const a = prev[j * nx + i];
        const b = cur[j * nx + i];
        if (a < 0 === b < 0) continue;
        const c00 = vCur[(j - 1) * cellsX + i - 1];
        const c10 = vCur[(j - 1) * cellsX + i];
        const c11 = vCur[j * cellsX + i];
        const c01 = vCur[j * cellsX + i - 1];
        pushQuad(c00, c10, c11, c01, a < 0);
      }
    }
    // x- and y-edges in corner plane k (needs layers k-1 and k)
    if (k > 0) {
      for (let j = 1; j < cellsY; j++) {
        for (let i = 0; i < cellsX; i++) {
          // x-edge from (i, j, k) to (i+1, j, k): cells (i, j-1..j) in layers k-1..k
          const a = prev[j * nx + i];
          const b = prev[j * nx + i + 1];
          if (a < 0 === b < 0) continue;
          const p0 = vPrev[(j - 1) * cellsX + i];
          const p1 = vPrev[j * cellsX + i];
          const q1 = vCur[j * cellsX + i];
          const q0 = vCur[(j - 1) * cellsX + i];
          pushQuad(p0, p1, q1, q0, a < 0);
        }
      }
      for (let j = 0; j < cellsY; j++) {
        for (let i = 1; i < cellsX; i++) {
          // y-edge from (i, j, k) to (i, j+1, k): cells (i-1..i, j) in layers k-1..k
          const a = prev[j * nx + i];
          const b = prev[(j + 1) * nx + i];
          if (a < 0 === b < 0) continue;
          const p0 = vPrev[j * cellsX + i - 1];
          const p1 = vPrev[j * cellsX + i];
          const q1 = vCur[j * cellsX + i];
          const q0 = vCur[j * cellsX + i - 1];
          pushQuad(p0, q0, q1, p1, a < 0);
        }
      }
    }
    const tp = prev;
    prev = cur;
    cur = tp;
    const tv = vPrev;
    vPrev = vCur;
    vCur = tv;
  }
  return {
    positions: pos.subarray(0, vCount * 3),
    indices: idx.subarray(0, iCount),
    vertexCount: vCount,
    triCount: iCount / 3,
  };
}

/** Area-weighted smooth vertex normals for an indexed triangle soup. */
export function computeNormals(pos: Float32Array, idx: Uint32Array, vCount: number): Float32Array {
  const nor = new Float32Array(vCount * 3);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const e1x = pos[b] - pos[a];
    const e1y = pos[b + 1] - pos[a + 1];
    const e1z = pos[b + 2] - pos[a + 2];
    const e2x = pos[c] - pos[a];
    const e2y = pos[c + 1] - pos[a + 1];
    const e2z = pos[c + 2] - pos[a + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    nor[a] += nx;
    nor[a + 1] += ny;
    nor[a + 2] += nz;
    nor[b] += nx;
    nor[b + 1] += ny;
    nor[b + 2] += nz;
    nor[c] += nx;
    nor[c + 1] += ny;
    nor[c + 2] += nz;
  }
  for (let i = 0; i < vCount; i++) {
    const x = nor[i * 3];
    const y = nor[i * 3 + 1];
    const z = nor[i * 3 + 2];
    const l = Math.hypot(x, y, z) || 1;
    nor[i * 3] = x / l;
    nor[i * 3 + 1] = y / l;
    nor[i * 3 + 2] = z / l;
  }
  return nor;
}
