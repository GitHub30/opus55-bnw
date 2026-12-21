/**
 * Pure (zero-GPU, zero-Three) distant terrain geometry refinement:
 * Phong tessellation (n² subdivision per triangle, crack-free across edges) + zero-mean ridged
 * multifractal geometric relief on high ground + smooth area-weighted vertex normals.
 * Shared by terrain.worker.ts, src/render/env/terrain.ts, and src/webgl/env/terrain.ts.
 */

const PHONG_ALPHA = 0.75;

export interface TerrainExtraAttributeInput {
  name: string;
  itemSize: number;
  normalized: boolean;
  array: Float32Array;
}

export interface TerrainRefineInput {
  position: Float32Array;
  normal: Float32Array;
  index: Uint16Array | Uint32Array;
  extras: TerrainExtraAttributeInput[];
  targetEdge: number;
}

export interface TerrainRefineOutput {
  positions: Float32Array;
  normals: Float32Array;
  index: Uint16Array | Uint32Array;
  extras: TerrainExtraAttributeInput[];
  vertexCount: number;
}

function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iz | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

/** Value noise in [0, 1] (quintic fade). */
function vnoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

/**
 * Geometric relief added to the refined vertices: a weighted ridged multifractal (sharp crests, smooth
 * hollows), zero-mean, only octaves the refined mesh can carry (wavelength ≥ ~2.5 vertex spacings).
 */
function relief(x: number, z: number, minWl: number): number {
  let sum = 0;
  let w = 1;
  let wl = 120;
  let px = x;
  let pz = z;
  for (let o = 0; o < 5 && wl >= minWl; o++) {
    const n = vnoise(px / wl + o * 17.31, pz / wl - o * 9.17);
    let r = 1 - Math.abs(2 * n - 1);
    r *= r;
    sum += (r - 0.36) * w * wl * 0.11;
    w = Math.min(1, Math.max(0.25, r * 1.7));
    wl *= 0.5;
    const t = px * 0.8 - pz * 0.6;
    pz = px * 0.6 + pz * 0.8;
    px = t;
  }
  return sum;
}

/** Mean edge length of above-waterline triangles. */
export function meanLandEdgeFromArrays(P: ArrayLike<number>, I: ArrayLike<number>): number {
  const triCount = Math.floor(I.length / 3);
  let el = 0;
  let ec = 0;
  for (let t = 0; t < triCount; t++) {
    const a = I[t * 3] * 3;
    const b = I[t * 3 + 1] * 3;
    if (Math.max(P[a + 1], P[b + 1]) < 1) continue;
    el += Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
    ec++;
  }
  return ec > 0 ? el / ec : 0;
}

/**
 * Pure buffer-level Phong tessellation + relief displacement + smooth normal computation.
 * Returns null if the mesh already satisfies `targetEdge` or has no above-water triangles.
 */
export function refineTerrainBuffers(input: TerrainRefineInput): TerrainRefineOutput | null {
  const { position: P, normal: N, index: I, extras, targetEdge } = input;
  if (!Number.isFinite(targetEdge) || targetEdge <= 0) return null;
  const triCount = Math.floor(I.length / 3);
  if (triCount === 0) return null;

  const meanEdge = meanLandEdgeFromArrays(P, I);
  if (meanEdge <= 0) return null;
  const n = Math.min(4, Math.max(1, Math.round(meanEdge / targetEdge)));
  if (n <= 1) return null;
  const spacing = meanEdge / n;
  const minWl = spacing * 2.5;

  const vCount = Math.floor(P.length / 3);
  const extraCount = extras.length;
  const extraArr = extras.map((e) => e.array);
  const extraSize = extras.map((e) => e.itemSize);

  let vCap = Math.max(vCount + 16, vCount + Math.ceil((triCount * n * (n + 1)) / 2));
  let vLen = 0;
  let outP = new Float32Array(vCap * 3);
  const outX: Float32Array[] = extraSize.map((s) => new Float32Array(vCap * s));
  const outI = new Uint32Array(triCount * n * n * 3);
  let iLen = 0;

  const ensureVerts = (need: number): void => {
    if (need <= vCap) return;
    let next = vCap;
    while (next < need) next = Math.max(next * 2, need);
    const np = new Float32Array(next * 3);
    np.set(outP.subarray(0, vLen * 3));
    outP = np;
    for (let e = 0; e < extraCount; e++) {
      const s = extraSize[e];
      const nx = new Float32Array(next * s);
      nx.set(outX[e].subarray(0, vLen * s));
      outX[e] = nx;
    }
    vCap = next;
  };

  const vmap = new Int32Array(vCount).fill(-1);
  let eCap = 16;
  const minECap = Math.max(16, triCount * 4);
  while (eCap < minECap) eCap <<= 1;
  const eMask = eCap - 1;
  const eLo = new Int32Array(eCap).fill(-1);
  const eHi = new Int32Array(eCap);
  const eBase = new Int32Array(eCap);

  const point = (w0: number, v0: number, w1: number, v1: number, w2: number, v2: number): number => {
    const id = vLen++;
    if (vLen > vCap) ensureVerts(vLen);
    const o0 = v0 * 3;
    const o1 = v1 * 3;
    const o2 = v2 * 3;
    let x = w0 * P[o0];
    let y = w0 * P[o0 + 1];
    let z = w0 * P[o0 + 2];
    if (w1 !== 0) {
      x += w1 * P[o1];
      y += w1 * P[o1 + 1];
      z += w1 * P[o1 + 2];
    }
    if (w2 !== 0) {
      x += w2 * P[o2];
      y += w2 * P[o2 + 1];
      z += w2 * P[o2 + 2];
    }
    let nx = N[o0], ny = N[o0 + 1], nz = N[o0 + 2];
    let d = (x - P[o0]) * nx + (y - P[o0 + 1]) * ny + (z - P[o0 + 2]) * nz;
    let qx = w0 * (x - d * nx);
    let qy = w0 * (y - d * ny);
    let qz = w0 * (z - d * nz);
    if (w1 !== 0) {
      nx = N[o1]; ny = N[o1 + 1]; nz = N[o1 + 2];
      d = (x - P[o1]) * nx + (y - P[o1 + 1]) * ny + (z - P[o1 + 2]) * nz;
      qx += w1 * (x - d * nx);
      qy += w1 * (y - d * ny);
      qz += w1 * (z - d * nz);
    }
    if (w2 !== 0) {
      nx = N[o2]; ny = N[o2 + 1]; nz = N[o2 + 2];
      d = (x - P[o2]) * nx + (y - P[o2 + 1]) * ny + (z - P[o2 + 2]) * nz;
      qx += w2 * (x - d * nx);
      qy += w2 * (y - d * ny);
      qz += w2 * (z - d * nz);
    }
    const px = x + (qx - x) * PHONG_ALPHA;
    let py = y + (qy - y) * PHONG_ALPHA;
    const pz = z + (qz - z) * PHONG_ALPHA;
    const m = Math.min(1, Math.max(0, (py - 4) / 56));
    if (m > 0) py += relief(px, pz, minWl) * m * m * (3 - 2 * m) * Math.min(1, py / 120 + 0.35);
    const po = id * 3;
    outP[po] = px;
    outP[po + 1] = py;
    outP[po + 2] = pz;
    for (let e = 0; e < extraCount; e++) {
      const s = extraSize[e];
      const arr = extraArr[e];
      const dst = outX[e];
      const doff = id * s;
      const a0 = v0 * s;
      const a1 = v1 * s;
      const a2 = v2 * s;
      for (let c = 0; c < s; c++) {
        let v = w0 * arr[a0 + c];
        if (w1 !== 0) v += w1 * arr[a1 + c];
        if (w2 !== 0) v += w2 * arr[a2 + c];
        dst[doff + c] = v;
      }
    }
    return id;
  };

  const corner = (v: number): number => {
    let id = vmap[v];
    if (id < 0) {
      id = point(1, v, 0, v, 0, v);
      vmap[v] = id;
    }
    return id;
  };

  const invN = 1 / n;
  const edgePt = (a: number, b: number, k: number): number => {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const kk = lo === a ? k : n - k;
    let h = (Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)) & eMask;
    while (true) {
      const curLo = eLo[h];
      if (curLo === -1) {
        ensureVerts(vLen + n - 1);
        const base = vLen;
        for (let m = 1; m < n; m++) point(1 - m * invN, lo, m * invN, hi, 0, hi);
        eLo[h] = lo;
        eHi[h] = hi;
        eBase[h] = base;
        return base + kk - 1;
      }
      if (curLo === lo && eHi[h] === hi) return eBase[h] + kk - 1;
      h = (h + 1) & eMask;
    }
  };

  const stride = n + 1;
  const grid = new Int32Array(stride * stride);
  for (let t = 0; t < triCount; t++) {
    const a = I[t * 3];
    const b = I[t * 3 + 1];
    const c = I[t * 3 + 2];
    for (let j = 0; j <= n; j++) {
      const row = j * stride;
      for (let i = 0; i + j <= n; i++) {
        let id: number;
        if (i === 0 && j === 0) id = corner(a);
        else if (i === n) id = corner(b);
        else if (j === n) id = corner(c);
        else if (j === 0) id = edgePt(a, b, i);
        else if (i === 0) id = edgePt(a, c, j);
        else if (i + j === n) id = edgePt(b, c, j);
        else id = point((n - i - j) * invN, a, i * invN, b, j * invN, c);
        grid[row + i] = id;
      }
    }
    for (let j = 0; j < n; j++) {
      const row = j * stride;
      const nextRow = row + stride;
      for (let i = 0; i + j < n; i++) {
        const v00 = grid[row + i];
        const v10 = grid[row + i + 1];
        const v01 = grid[nextRow + i];
        outI[iLen++] = v00;
        outI[iLen++] = v10;
        outI[iLen++] = v01;
        if (i + j < n - 1) {
          outI[iLen++] = v10;
          outI[iLen++] = grid[nextRow + i + 1];
          outI[iLen++] = v01;
        }
      }
    }
  }

  const positions = outP.slice(0, vLen * 3);
  const normals = new Float32Array(vLen * 3);
  for (let i = 0; i < iLen; i += 3) {
    const ia = outI[i] * 3;
    const ib = outI[i + 1] * 3;
    const ic = outI[i + 2] * 3;
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cbx = positions[ic] - bx, cby = positions[ic + 1] - by, cbz = positions[ic + 2] - bz;
    const abx = positions[ia] - bx, aby = positions[ia + 1] - by, abz = positions[ia + 2] - bz;
    const nx = cby * abz - cbz * aby;
    const ny = cbz * abx - cbx * abz;
    const nz = cbx * aby - cby * abx;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0, len = vLen * 3; i < len; i += 3) {
    const nx = normals[i], ny = normals[i + 1], nz = normals[i + 2];
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) {
      const inv = 1 / l;
      normals[i] = nx * inv;
      normals[i + 1] = ny * inv;
      normals[i + 2] = nz * inv;
    }
  }

  const outExtras: TerrainExtraAttributeInput[] = extras.map((e, k) => ({
    name: e.name,
    itemSize: e.itemSize,
    normalized: e.normalized,
    array: outX[k].slice(0, vLen * e.itemSize),
  }));
  const index = vLen > 65535 ? outI : new Uint16Array(outI);
  return { positions, normals, index, extras: outExtras, vertexCount: vLen };
}
