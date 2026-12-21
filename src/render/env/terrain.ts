/**
 * Distant terrain shading (mountain ranges, islands) as a ShaderExtension for lit StandardMaterials:
 *
 *   import { terrainExtension } from '../env/terrain';
 *   new StandardMaterial({ name: 'scenery.land', vertexColors: true, roughness: 0.96, extension: terrainExtension() });
 *
 * The far landmasses are heightfield meshes whose vertex spacing is several pixels on screen, so plain
 * per-vertex shading shows flat triangles. Here every pixel gets:
 *  - a detail relief: eroded ridged multifractal (value noise with analytic derivatives, per-octave
 *    rotation, IQ-style slope damping so valleys stay smooth while crests and gullies stay sharp), applied
 *    with the surface-gradient method on top of the interpolated (smooth) mesh normal; octaves below the
 *    pixel footprint fade out (no shimmer), and the count is capped per quality level;
 *  - a material by slope / height / exposure: vegetation and scrub (the mesh's vertex colours) on gentle
 *    low ground, layered rock with strata and scree on steep faces, snow above a ragged snowline on
 *    gentle-enough slopes, darker moist rock in gullies.
 * Aerial perspective is applied afterwards by the template's envFog, so it stays consistent with the haze.
 * The extension has its own uniform (shared by every terrain material, updated by the environment's quality
 * level), so it also works with the stub environment. The environment's TerrainSystem finds meshes drawn with
 * it (scene scan) to refine their geometry per quality and to bake the skyline the sea reflects.
 */
import { BufferAttribute, BufferGeometry, Vector3, Vector4, type Mesh, type Object3D, type ShaderExtension } from '../../gpu';

/** x: max relief octaves, y: relief strength, z: snowline (world units), w: 1 = enabled. Shared by all terrain materials. */
export const TERRAIN_PARAMS = { value: new Vector4(7, 1, 285, 1) };

const TERRAIN_FUNCS = /* wgsl */ `
fn envTHash(q: vec2f) -> f32 {
  let p = 50.0 * fract(q * 0.3183099 + vec2f(0.71, 0.113));
  return -1.0 + 2.0 * fract(p.x * p.y * (p.x + p.y));
}
// value noise in [-1, 1] with its analytic gradient (quintic fade)
fn envTNoised(x: vec2f) -> vec3f {
  let i = floor(x);
  let f = x - i;
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  let a = envTHash(i);
  let b = envTHash(i + vec2f(1.0, 0.0));
  let c = envTHash(i + vec2f(0.0, 1.0));
  let d = envTHash(i + vec2f(1.0, 1.0));
  let k1 = b - a;
  let k2 = c - a;
  let k4 = a - b - c + d;
  return vec3f(a + k1 * u.x + k2 * u.y + k4 * u.x * u.y, du * vec2f(k1 + k4 * u.y, k2 + k4 * u.x));
}
/**
 * Eroded ridged multifractal relief around xz: (height, dh/dx, dh/dz) in world units. wl0: largest wavelength,
 * foot: pixel footprint, oct: max octaves, rough: amplitude / wavelength. gully: 0..1 crease measure.
 */
fn envTerrainRelief(xz: vec2f, wl0: f32, foot: f32, oct: i32, rough: f32, gully: ptr<function, f32>) -> vec3f {
  let m = mat2x2f(1.6, -1.2, 1.2, 1.6);
  var M = mat2x2f(1.0 / wl0, 0.0, 0.0, 1.0 / wl0);
  var p = xz / wl0 + vec2f(13.7, -4.1);
  var h = 0.0;
  var g = vec2f(0.0);
  var dsum = vec2f(0.0);
  var a = rough * wl0;
  var wl = wl0;
  var prev = 1.0;
  *gully = 0.0;
  for (var i = 0; i < 10; i++) {
    if (i >= oct) { break; }
    let fade = clamp(wl / (foot * 3.0) - 1.0, 0.0, 1.0);
    if (fade <= 0.0) { break; }
    let n = envTNoised(p);
    let sg = select(-1.0, 1.0, n.x >= 0.0);
    let r = 1.0 - abs(n.x);
    let dr = -sg * n.yz;
    let rr = r * r;
    let drr = 2.0 * r * dr;
    dsum += drr * 0.14;
    let damp = 1.0 / (1.0 + dot(dsum, dsum));
    let w = a * damp * fade * mix(0.55, 1.0, prev);
    h += w * rr;
    g += w * (transpose(M) * drr);
    if (i < 3) { *gully += (1.0 - r) * fade * select(0.25, 0.5, i == 0); }
    prev = clamp(rr * 1.4, 0.0, 1.0);
    a *= 0.47;
    wl *= 0.5;
    p = m * p + vec2f(1.7, 9.2);
    M = m * M;
  }
  return vec3f(h, g);
}
`;

const TERRAIN_FRAG = /* wgsl */ `
if (material.envTerrain.w > 0.5) {
  let tP = in.worldPos;
  let tDist = length(tP - frame.cameraPos.xyz);
  let tFoot = max(max(length(dpdx(tP)), length(dpdy(tP))), tDist * 2e-5);
  let tN = normalize(s.normal);
  let tAlt = max(tP.y, 0.0);
  let tMacroSlope = 1.0 - clamp(tN.y, 0.0, 1.0);
  var tGully = 0.0;
  // ruggedness grows with altitude and macro slope (beaches and lowland stay smoother)
  let tRough = material.envTerrain.y * mix(0.35, 1.0, smoothstep(6.0, 90.0, tAlt)) * mix(0.75, 1.15, smoothstep(0.15, 0.6, tMacroSlope));
  // relief domain: the view-facing projection with height compressed, so features run down the fall lines
  let tQ = vec2f(tP.x + 0.3 * tP.z, 0.5 * tP.y + 0.17 * tP.z);
  let tRel = envTerrainRelief(tQ, 230.0, tFoot, i32(material.envTerrain.x + 0.5), 0.2 * tRough, &tGully);
  let tG = vec3f(tRel.y, 0.5 * tRel.z, 0.3 * tRel.y + 0.17 * tRel.z);
  let tSurf = tG - tN * dot(tN, tG);
  let tNd = normalize(tN - tSurf);
  let tSlope = 1.0 - clamp(tNd.y, 0.0, 1.0);
  let tV = envTNoised(tP.xz / 900.0 + vec2f(3.1, 7.7));
  let tV2 = envTNoised(tP.xz / 140.0 + vec2f(-5.3, 1.9));
  let tY = tP.y + tRel.x * 0.6;
  let strata = sin(tY * 0.11 + tV2.x * 4.0 + tV.x * 9.0 + tRel.x * 0.08);
  var rock = mix(vec3f(0.13, 0.125, 0.12), vec3f(0.25, 0.225, 0.2), 0.5 + 0.5 * tV.x);
  rock *= 1.0 + 0.07 * strata * smoothstep(0.3, 0.7, tSlope);
  rock = mix(rock, vec3f(0.33, 0.31, 0.29), smoothstep(0.25, 0.5, tSlope) * (1.0 - smoothstep(0.55, 0.8, tSlope)) * smoothstep(0.1, 0.8, tV2.x * 0.5 + 0.5) * 0.4);
  rock *= 1.0 - 0.4 * smoothstep(0.3, 0.8, tGully);
  let base = s.albedo;
  let treeLine = 120.0 + 45.0 * tV.y;
  var veg = (1.0 - smoothstep(0.32, 0.62, tSlope)) * (1.0 - smoothstep(treeLine - 30.0, treeLine + 30.0, tY));
  veg *= mix(0.75, 1.0, smoothstep(0.2, 0.7, tGully + 0.3));
  let vegCol = base * (0.8 + 0.4 * (tV2.y * 0.5 + 0.5));
  var alb = mix(rock, vegCol, veg);
  // beaches keep the mesh colour right at the waterline
  alb = mix(base, alb, smoothstep(0.6, 3.0, tP.y));
  let snowLine = material.envTerrain.z + 55.0 * tV.y + 25.0 * tV2.x;
  let snow = smoothstep(snowLine - 18.0, snowLine + 26.0, tY + tGully * 30.0) * (1.0 - smoothstep(0.3, 0.52, tSlope + 0.12 * tV2.y));
  alb = mix(alb, vec3f(0.74, 0.76, 0.8), snow);
  // cavity occlusion of the unresolved relief
  alb *= mix(1.0, 0.72, smoothstep(0.35, 0.9, tGully));
  s.albedo = alb;
  s.roughness = mix(s.roughness, 0.62, snow);
  s.normal = tNd;
}
`;

/** Extensions handed out by terrainExtension() (the TerrainSystem recognises their materials). */
const TERRAIN_EXTS = new WeakSet<object>();

/**
 * Distant-terrain detail shading for lit (Standard/Physical) materials of vertex-coloured heightfield landmasses.
 * Stable API: the fortress scenery's 'scenery.land' material uses it.
 */
export function terrainExtension(): ShaderExtension {
  const ext: ShaderExtension = {
    uniforms: { envTerrain: TERRAIN_PARAMS },
    functions: TERRAIN_FUNCS,
    fragment: TERRAIN_FRAG,
  };
  TERRAIN_EXTS.add(ext);
  return ext;
}

/** True when a material carries the terrain extension (or is the fortress scenery's land material). */
export function isTerrainMaterial(m: unknown): boolean {
  const mat = m as { extension?: object | null; name?: string } | null;
  if (!mat) return false;
  return (!!mat.extension && TERRAIN_EXTS.has(mat.extension)) || mat.name === 'scenery.land';
}

// ───────────────────────────────────────────── geometry refinement + skyline (CPU, once per landmass)

const PHONG_ALPHA = 0.75;
const SKY_BINS = 1024;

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
    // rotate the domain between octaves (no grid-aligned artefacts)
    const t = px * 0.8 - pz * 0.6;
    pz = px * 0.6 + pz * 0.8;
    px = t;
  }
  return sum;
}

/**
 * Subdivides every triangle of an indexed heightfield-like mesh into n² triangles with Phong tessellation
 * (smooth, crack-free: edge points depend only on the edge's two vertices), displaces the new vertices with a
 * ridged relief on high ground, and recomputes smooth normals. Other float attributes are interpolated.
 * Returns null when the mesh is already as dense as `targetEdge` asks (or is not indexed / has no normals).
 */
export function refineTerrainGeometry(src: BufferGeometry, targetEdge: number): BufferGeometry | null {
  const index = src.getIndex();
  const pa = src.getAttribute('position') as BufferAttribute | undefined;
  const na = src.getAttribute('normal') as BufferAttribute | undefined;
  if (!index || !pa || !na || !Number.isFinite(targetEdge) || targetEdge <= 0) return null;
  const P = pa.array as ArrayLike<number>;
  const N = na.array as ArrayLike<number>;
  const I = index.array as ArrayLike<number>;
  const triCount = Math.floor(I.length / 3);
  if (triCount === 0) return null;
  // mean edge length of the triangles above the waterline
  let el = 0;
  let ec = 0;
  for (let t = 0; t < triCount; t++) {
    const a = I[t * 3] * 3;
    const b = I[t * 3 + 1] * 3;
    if (Math.max(P[a + 1], P[b + 1]) < 1) continue;
    el += Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
    ec++;
  }
  if (ec === 0) return null;
  const n = Math.min(4, Math.max(1, Math.round(el / ec / targetEdge)));
  if (n <= 1) return null;
  const spacing = el / ec / n;
  const minWl = spacing * 2.5;

  const names = Object.keys(src.attributes).filter((k) => k !== 'position' && k !== 'normal');
  const extra = names.map((k) => src.getAttribute(k) as BufferAttribute);
  const extraArr = extra.map((at) => at.array as ArrayLike<number>);
  const extraSize = extra.map((at) => at.itemSize);
  const vCount = pa.count;

  // Pre-size typed output buffers (exact for indices; tight initial estimate for vertices, grown if needed).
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
    for (let e = 0; e < extra.length; e++) {
      const s = extraSize[e];
      const nx = new Float32Array(next * s);
      nx.set(outX[e].subarray(0, vLen * s));
      outX[e] = nx;
    }
    vCap = next;
  };

  const vmap = new Int32Array(vCount).fill(-1);
  // Open-addressed edge table: one slot per unique edge (lo, hi) storing the base vertex id of its n-1 inner points.
  let eCap = 16;
  const minECap = Math.max(16, triCount * 4);
  while (eCap < minECap) eCap <<= 1;
  const eMask = eCap - 1;
  const eLo = new Int32Array(eCap).fill(-1);
  const eHi = new Int32Array(eCap);
  const eBase = new Int32Array(eCap);

  // Phong-tessellated point for barycentric weights over up to three source vertices (zero heap allocations).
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
    // relief on high ground only (beaches, cliffs at the waterline and submerged skirts stay put)
    const m = Math.min(1, Math.max(0, (py - 4) / 56));
    if (m > 0) py += relief(px, pz, minWl) * m * m * (3 - 2 * m) * Math.min(1, py / 120 + 0.35);
    const po = id * 3;
    outP[po] = px;
    outP[po + 1] = py;
    outP[po + 2] = pz;
    for (let e = 0; e < extra.length; e++) {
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

  // k-th of the n−1 inner points of edge (a, b), counted from a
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
  const posArr = outP.slice(0, vLen * 3);
  const normArr = new Float32Array(vLen * 3);
  for (let i = 0; i < iLen; i += 3) {
    const ia = outI[i] * 3;
    const ib = outI[i + 1] * 3;
    const ic = outI[i + 2] * 3;
    const bx = posArr[ib], by = posArr[ib + 1], bz = posArr[ib + 2];
    const cbx = posArr[ic] - bx, cby = posArr[ic + 1] - by, cbz = posArr[ic + 2] - bz;
    const abx = posArr[ia] - bx, aby = posArr[ia + 1] - by, abz = posArr[ia + 2] - bz;
    const nx = cby * abz - cbz * aby;
    const ny = cbz * abx - cbx * abz;
    const nz = cbx * aby - cby * abx;
    normArr[ia] += nx; normArr[ia + 1] += ny; normArr[ia + 2] += nz;
    normArr[ib] += nx; normArr[ib + 1] += ny; normArr[ib + 2] += nz;
    normArr[ic] += nx; normArr[ic + 1] += ny; normArr[ic + 2] += nz;
  }
  for (let i = 0, len = vLen * 3; i < len; i += 3) {
    const nx = normArr[i], ny = normArr[i + 1], nz = normArr[i + 2];
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) {
      const inv = 1 / l;
      normArr[i] = nx * inv;
      normArr[i + 1] = ny * inv;
      normArr[i + 2] = nz * inv;
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(posArr, 3));
  g.setAttribute('normal', new BufferAttribute(normArr, 3));
  extra.forEach((at, e) => g.setAttribute(names[e], new BufferAttribute(outX[e].slice(0, vLen * extraSize[e]), at.itemSize, at.normalized)));
  g.setIndex(new BufferAttribute(vLen > 65535 ? outI : new Uint16Array(outI), 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  g.name = (src.name || 'terrain') + '.refined';
  return g;
}

function disposeOwnedGeometry(g: BufferGeometry): void {
  g.getIndex()?.dispose();
  for (const attr of Object.values(g.attributes)) {
    if ('dispose' in attr && typeof attr.dispose === 'function') attr.dispose();
  }
  g.dispose();
}

function meanLandEdge(src: BufferGeometry): number {
  const index = src.getIndex();
  const pa = src.getAttribute('position') as BufferAttribute | undefined;
  if (!index || !pa) return 0;
  const P = pa.array as ArrayLike<number>;
  const I = index.array as ArrayLike<number>;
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
 * Tracks the terrain meshes drawn with terrainExtension() materials (scene scan):
 *  - refines their geometry to the quality's target edge length (the source mesh stays owned by its creator;
 *    the refined copy is disposed with it, and rebuilt when the quality changes);
 *  - bakes a skyline (per azimuth around a centre: height and distance of the highest terrain point) into the
 *    ocean's uniform array, used where no planar reflection exists to reflect the land instead of bright sky.
 */
export class TerrainSystem {
  private readonly tracked = new Map<Mesh, { src: BufferGeometry; out: BufferGeometry | null; meanEdge: number; subdiv: number; onDispose: () => void }>();
  private readonly known = new WeakSet<BufferGeometry>();
  private targetEdge = Infinity;
  private skyDirty = false;
  private scanCountdown = 0;

  /**
   * @param skyline  SKYLINE_BINS / 2 vec4s: (height, distance) pairs per azimuth bin
   * @param info     xy: skyline centre (world x, z); z: 1 when the skyline holds terrain
   */
  constructor(
    private readonly bins: number,
    private readonly skyline: Vector4[],
    readonly info: Vector4,
  ) {
    this.clearSky();
  }

  /** Target edge length of the refined meshes (Infinity: keep the source meshes). */
  setDetail(targetEdge: number): void {
    if (targetEdge === this.targetEdge) return;
    this.targetEdge = targetEdge;
    let changed = false;
    for (const [mesh, t] of this.tracked) {
      if (mesh.geometry !== t.src && mesh.geometry !== t.out) continue;
      if (this.process(mesh)) changed = true;
    }
    if (changed) this.skyDirty = true;
  }

  /** Scans the scene for new terrain meshes every ~30 frames; runs the queued work. */
  update(scene: Object3D): void {
    if (--this.scanCountdown <= 0) {
      this.scanCountdown = 30;
      scene.traverse((o) => {
        const m = o as Mesh;
        if (!(m as unknown as { isMesh?: boolean }).isMesh || !m.geometry || !isTerrainMaterial(m.material)) return;
        const t = this.tracked.get(m);
        if (t && (m.geometry === t.src || m.geometry === t.out)) return;
        if (!t && this.known.has(m.geometry)) return;
        this.process(m);
        this.skyDirty = true;
      });
    }
    if (this.skyDirty) {
      this.skyDirty = false;
      this.bakeSkyline();
    }
  }

  private process(mesh: Mesh): boolean {
    let t = this.tracked.get(mesh);
    const geo = mesh.geometry as BufferGeometry;
    if (t && geo !== t.src && geo !== t.out) {
      this.untrack(mesh);
      t = undefined;
    }
    if (!t) {
      const src = geo;
      const entry = { src, out: null as BufferGeometry | null, meanEdge: meanLandEdge(src), subdiv: 0, onDispose: () => {} };
      entry.onDispose = () => {
        if (this.tracked.get(mesh) !== entry) return;
        if (mesh.geometry === entry.out) mesh.geometry = entry.src;
        this.untrack(mesh);
        this.skyDirty = true;
      };
      src.addEventListener('dispose', entry.onDispose);
      this.known.add(src);
      this.tracked.set(mesh, entry);
      t = entry;
    }
    const wantSubdiv = Number.isFinite(this.targetEdge) && this.targetEdge > 0 && t.meanEdge > 0 ? Math.min(4, Math.max(1, Math.round(t.meanEdge / this.targetEdge))) : 1;
    if (t.subdiv === wantSubdiv) return false;
    t.subdiv = wantSubdiv;
    const out = wantSubdiv > 1 ? refineTerrainGeometry(t.src, this.targetEdge) : null;
    const old = t.out;
    t.out = out;
    if (out) this.known.add(out);
    mesh.geometry = out ?? t.src;
    if (old) disposeOwnedGeometry(old);
    return true;
  }

  private untrack(mesh: Mesh): void {
    const t = this.tracked.get(mesh);
    if (!t) return;
    this.tracked.delete(mesh);
    t.src.removeEventListener('dispose', t.onDispose);
    if (t.out) disposeOwnedGeometry(t.out);
  }

  private clearSky(): void {
    for (const v of this.skyline) v.set(0, 3000, 0, 3000);
    this.info.z = 0;
  }

  private bakeSkyline(): void {
    const N = this.bins;
    const cx = this.info.x;
    const cz = this.info.y;
    const best = new Float32Array(N).fill(-1);
    const bh = new Float32Array(N);
    const bd = new Float32Array(N).fill(3000);
    const v = new Vector3();
    let any = false;
    for (const [mesh] of this.tracked) {
      if (!mesh.parent) continue;
      mesh.updateWorldMatrix(true, false);
      const pa = (mesh.geometry as BufferGeometry).getAttribute('position') as BufferAttribute | undefined;
      if (!pa) continue;
      for (let i = 0; i < pa.count; i++) {
        v.fromBufferAttribute(pa, i).applyMatrix4(mesh.matrixWorld);
        if (v.y < 0.5) continue;
        const dx = v.x - cx;
        const dz = v.z - cz;
        const d = Math.hypot(dx, dz);
        if (d < 50) continue;
        const tn = v.y / d;
        const b = Math.floor((Math.atan2(dx, -dz) / (2 * Math.PI) + 0.5) * N) % N;
        if (tn > best[b]) {
          best[b] = tn;
          bh[b] = v.y;
          bd[b] = d;
          any = true;
        }
      }
    }
    // close one-bin gaps between sparse far vertices (keep the lower neighbour: never invent higher terrain)
    for (let i = 0; i < N; i++) {
      if (best[i] >= 0) continue;
      const l = (i + N - 1) % N;
      const r = (i + 1) % N;
      if (best[l] >= 0 && best[r] >= 0) {
        const k = best[l] < best[r] ? l : r;
        bh[i] = bh[k];
        bd[i] = bd[k];
        best[i] = best[k];
      }
    }
    // empty azimuths: no terrain (height 0), distance carried over so the filtered lookup only tapers the height
    for (let i = 0; i < N * 2; i++) {
      const j = i % N;
      if (best[j] < 0) bd[j] = bd[(j + N - 1) % N];
    }
    for (let i = 0; i < N; i += 2) {
      this.skyline[i / 2].set(best[i] >= 0 ? bh[i] : 0, Math.min(bd[i], 60000), best[i + 1] >= 0 ? bh[i + 1] : 0, Math.min(bd[i + 1], 60000));
    }
    this.info.z = any ? 1 : 0;
  }

  dispose(): void {
    for (const mesh of [...this.tracked.keys()]) {
      const t = this.tracked.get(mesh)!;
      if (mesh.geometry === t.out) mesh.geometry = t.src;
      this.untrack(mesh);
    }
  }
}
