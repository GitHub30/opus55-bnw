/**
 * Distant terrain shading (mountain ranges, islands): injected by the env patcher into lit materials that
 * opt in (material.userData.envTerrain = true, or the scenery landmass material 'scenery.land').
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
 * Aerial perspective is applied afterwards by the usual envFog, so it stays consistent with the haze.
 */

import * as THREE from 'three';
import {
  meanLandEdgeFromArrays,
  refineTerrainBuffers,
  type TerrainExtraAttributeInput,
  type TerrainRefineInput,
  type TerrainRefineOutput,
} from '../../render/env/terrainRefine';
import { refineTerrainInWorker } from '../../render/env/terrainWorker';

/** Fragment helpers (after ENV_COMMON_GLSL). */
export const TERRAIN_PARS_GLSL = /* glsl */ `
float envTHash(vec2 p) {
  p = 50.0 * fract(p * 0.3183099 + vec2(0.71, 0.113));
  return -1.0 + 2.0 * fract(p.x * p.y * (p.x + p.y));
}
// value noise in [-1, 1] with its analytic gradient (quintic fade)
vec3 envTNoised(vec2 x) {
  vec2 i = floor(x);
  vec2 f = x - i;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = envTHash(i);
  float b = envTHash(i + vec2(1.0, 0.0));
  float c = envTHash(i + vec2(0.0, 1.0));
  float d = envTHash(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k4 = a - b - c + d;
  return vec3(a + k1 * u.x + k2 * u.y + k4 * u.x * u.y, du * vec2(k1 + k4 * u.y, k2 + k4 * u.x));
}
/**
 * Eroded ridged multifractal relief around world xz. Returns (height, dh/dx, dh/dz) in world units.
 * wl0: largest wavelength, foot: pixel footprint (world units), oct: max octaves, rough: amplitude / wavelength.
 * gully (out): 0..1 crease measure (inside ridged valleys).
 */
vec3 envTerrainRelief(vec2 xz, float wl0, float foot, int oct, float rough, out float gully) {
  const mat2 m = mat2(1.6, -1.2, 1.2, 1.6); // 2 × rotation(36.87°)
  mat2 M = mat2(1.0 / wl0);                // d p / d xz
  vec2 p = xz / wl0 + vec2(13.7, -4.1);
  float h = 0.0;
  vec2 g = vec2(0.0);
  vec2 dsum = vec2(0.0);
  float a = rough * wl0;
  float wl = wl0;
  float prev = 1.0;
  gully = 0.0;
  for (int i = 0; i < 10; i++) {
    if (i >= oct) break;
    // fade octaves whose wavelength approaches the pixel footprint
    float fade = clamp(wl / (foot * 3.0) - 1.0, 0.0, 1.0);
    if (fade <= 0.0) break;
    vec3 n = envTNoised(p);
    float s = n.x >= 0.0 ? 1.0 : -1.0;
    float r = 1.0 - abs(n.x);
    vec2 dr = -s * n.yz;
    float rr = r * r;
    vec2 drr = 2.0 * r * dr;
    // erosion: accumulated slope damps the finer octaves (smooth valley floors, sharp crests)
    dsum += drr * 0.14;
    float damp = 1.0 / (1.0 + dot(dsum, dsum));
    // multifractal weighting: detail concentrates on the crests
    float w = a * damp * fade * mix(0.55, 1.0, prev);
    h += w * rr;
    g += w * (transpose(M) * drr);
    if (i < 3) gully += (1.0 - r) * fade * (i == 0 ? 0.5 : 0.25);
    prev = clamp(rr * 1.4, 0.0, 1.0);
    a *= 0.47;
    wl *= 0.5;
    p = m * p + vec2(1.7, 9.2);
    M = m * M;
  }
  return vec3(h, g);
}
`;

/**
 * Injected after <normal_fragment_maps> of MeshStandard/Physical materials (needs vEnvWorldPos, normal,
 * diffuseColor, roughnessFactor; optional vColor). uEnvTerrain: x = max octaves, y = relief strength,
 * z = snowline (world units), w = 1 to enable.
 */
export const TERRAIN_FRAG_GLSL = /* glsl */ `
if (uEnvTerrain.w > 0.5) {
  vec3 tP = vEnvWorldPos;
  float tDist = length(tP - cameraPosition);
  // pixel footprint from the screen-space derivatives of the world position
  vec3 tdx = dFdx(tP);
  vec3 tdy = dFdy(tP);
  float tFoot = max(max(length(tdx), length(tdy)), tDist * 2e-5);
  vec3 tN = normalize(inverseTransformDirection(normal, viewMatrix));
  float tAlt = max(tP.y, 0.0);
  float tMacroSlope = 1.0 - clamp(tN.y, 0.0, 1.0);
  float tGully;
  // ruggedness grows with altitude and macro slope (beaches and lowland stay smoother)
  float tRough = uEnvTerrain.y * mix(0.35, 1.0, smoothstep(6.0, 90.0, tAlt)) * mix(0.75, 1.15, smoothstep(0.15, 0.6, tMacroSlope));
  // relief domain: the view-facing projection with height compressed, so features run down the fall lines
  // (couloirs, spurs, scree chutes) instead of forming isotropic blobs; the depth term keeps overlapping
  // ranges from sharing a pattern. Every far slope is seen from the same side (the camera only pans).
  vec2 tQ = vec2(tP.x + 0.3 * tP.z, 0.5 * tP.y + 0.17 * tP.z);
  vec3 tRel = envTerrainRelief(tQ, 230.0, tFoot, int(uEnvTerrain.x + 0.5), 0.2 * tRough, tGully);
  // volumetric bump (surface-gradient method) on top of the smooth mesh normal
  vec3 tG = vec3(tRel.y + 0.0 * tRel.z, 0.5 * tRel.z, 0.3 * tRel.y + 0.17 * tRel.z);
  vec3 tSurf = tG - tN * dot(tN, tG);
  vec3 tNd = normalize(tN - tSurf);
  float tSlope = 1.0 - clamp(tNd.y, 0.0, 1.0);
  // large-scale variation (rock hue, snow and tree lines)
  vec3 tV = envTNoised(tP.xz / 900.0 + vec2(3.1, 7.7));
  vec3 tV2 = envTNoised(tP.xz / 140.0 + vec2(-5.3, 1.9));
  float tY = tP.y + tRel.x * 0.6;
  // rock: faint warped strata on steep faces, warmer / colder patches, darker moist gullies, pale scree
  float strata = sin(tY * 0.11 + tV2.x * 4.0 + tV.x * 9.0 + tRel.x * 0.08);
  vec3 rock = mix(vec3(0.13, 0.125, 0.12), vec3(0.25, 0.225, 0.2), 0.5 + 0.5 * tV.x);
  rock *= 1.0 + 0.07 * strata * smoothstep(0.3, 0.7, tSlope);
  rock = mix(rock, vec3(0.33, 0.31, 0.29), smoothstep(0.25, 0.5, tSlope) * (1.0 - smoothstep(0.55, 0.8, tSlope)) * smoothstep(0.1, 0.8, tV2.x * 0.5 + 0.5) * 0.4);
  rock *= 1.0 - 0.4 * smoothstep(0.3, 0.8, tGully);
  // vegetation / beach from the mesh colours on gentle, low ground; thinning out uphill
  vec3 base = diffuseColor.rgb;
  float treeLine = 120.0 + 45.0 * tV.y;
  float veg = (1.0 - smoothstep(0.32, 0.62, tSlope)) * (1.0 - smoothstep(treeLine - 30.0, treeLine + 30.0, tY));
  veg *= mix(0.75, 1.0, smoothstep(0.2, 0.7, tGully + 0.3)); // trees follow the gullies
  vec3 vegCol = base * (0.8 + 0.4 * (tV2.y * 0.5 + 0.5));
  vec3 alb = mix(rock, vegCol, veg);
  // snow: ragged snowline, only where the slope can hold it; gullies keep it longer
  float snowLine = uEnvTerrain.z + 55.0 * tV.y + 25.0 * tV2.x;
  float snow = smoothstep(snowLine - 18.0, snowLine + 26.0, tY + tGully * 30.0) * (1.0 - smoothstep(0.3, 0.52, tSlope + 0.12 * tV2.y));
  alb = mix(alb, vec3(0.74, 0.76, 0.8), snow);
  // cavity occlusion of the unresolved relief (creases and gullies receive less sky light)
  alb *= mix(1.0, 0.72, smoothstep(0.35, 0.9, tGully));
  diffuseColor.rgb = alb;
  roughnessFactor = mix(roughnessFactor, 0.62, snow);
  normal = normalize(transformDirection(tNd, viewMatrix));
}
`;

// ───────────────────────────────────────────── geometry refinement + skyline (Worker / CPU)

const SKY_BINS = 1024;

function toFloat32Copy(arr: ArrayLike<number>): Float32Array {
  return arr instanceof Float32Array ? new Float32Array(arr) : Float32Array.from(arr);
}

function toIndexCopy(arr: ArrayLike<number>): Uint16Array | Uint32Array {
  if (arr instanceof Uint16Array) return new Uint16Array(arr);
  if (arr instanceof Uint32Array) return new Uint32Array(arr);
  return Uint32Array.from(arr);
}

function extractRefineInput(src: THREE.BufferGeometry, targetEdge: number): TerrainRefineInput | null {
  const index = src.getIndex();
  const pa = src.getAttribute('position') as THREE.BufferAttribute | undefined;
  const na = src.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (!index || !pa || !na || !Number.isFinite(targetEdge) || targetEdge <= 0) return null;
  const names = Object.keys(src.attributes).filter((k) => k !== 'position' && k !== 'normal');
  const extras: TerrainExtraAttributeInput[] = names.map((k) => {
    const at = src.getAttribute(k) as THREE.BufferAttribute;
    return { name: k, itemSize: at.itemSize, normalized: !!at.normalized, array: toFloat32Copy(at.array as ArrayLike<number>) };
  });
  return {
    position: toFloat32Copy(pa.array as ArrayLike<number>),
    normal: toFloat32Copy(na.array as ArrayLike<number>),
    index: toIndexCopy(index.array as ArrayLike<number>),
    extras,
    targetEdge,
  };
}

function geometryFromRefined(srcName: string, out: TerrainRefineOutput): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out.positions, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(out.normals, 3));
  for (const e of out.extras) g.setAttribute(e.name, new THREE.BufferAttribute(e.array, e.itemSize, e.normalized));
  g.setIndex(new THREE.BufferAttribute(out.index, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  g.name = (srcName || 'terrain') + '.refined';
  return g;
}

/**
 * Subdivides every triangle of an indexed heightfield-like mesh into n² triangles with Phong tessellation
 * (smooth, crack-free: edge points depend only on the edge's two vertices), displaces the new vertices with a
 * ridged relief on high ground, and recomputes smooth normals. Other float attributes are interpolated.
 * Returns null when the mesh is already as dense as `targetEdge` asks (or is not indexed / has no normals).
 */
export function refineTerrainGeometry(src: THREE.BufferGeometry, targetEdge: number): THREE.BufferGeometry | null {
  const input = extractRefineInput(src, targetEdge);
  if (!input) return null;
  const out = refineTerrainBuffers(input);
  return out ? geometryFromRefined(src.name, out) : null;
}

function meanLandEdge(src: THREE.BufferGeometry): number {
  const index = src.getIndex();
  const pa = src.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!index || !pa) return 0;
  return meanLandEdgeFromArrays(pa.array as ArrayLike<number>, index.array as ArrayLike<number>);
}

interface TrackedTerrain {
  src: THREE.BufferGeometry;
  out: THREE.BufferGeometry | null;
  meanEdge: number;
  subdiv: number;
  jobGen: number;
  onDispose: () => void;
}

/**
 * Tracks the terrain meshes drawn with an env-patched terrain material:
 *  - refines their geometry to the quality's target edge length off the main thread in a Web Worker
 *    (falling back synchronously when Worker is unavailable);
 *  - bakes a skyline map (per azimuth around a centre: height and distance of the highest terrain point), used
 *    by the sea where no planar reflection exists to reflect the land instead of bright horizon sky.
 */
export class TerrainSystem {
  /** RGBA half-float, SKY_BINS × 1, repeat in u: r = skyline height, g = its distance from the centre. */
  readonly skyline: THREE.DataTexture;
  /** xy: skyline centre (world x, z); z: 1 when the skyline holds terrain. */
  readonly skylineInfo: THREE.Vector4;
  private readonly data: Uint16Array;
  private readonly pending = new Set<THREE.Mesh>();
  private readonly tracked = new Map<THREE.Mesh, TrackedTerrain>();
  private readonly known = new WeakSet<THREE.BufferGeometry>();
  private readonly inflight = new Set<Promise<void>>();
  private targetEdge = Infinity;
  private skyDirty = false;
  private disposed = false;

  constructor(cx: number, cz: number) {
    this.data = new Uint16Array(SKY_BINS * 4);
    this.skyline = new THREE.DataTexture(this.data, SKY_BINS, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    this.skyline.wrapS = THREE.RepeatWrapping;
    this.skyline.wrapT = THREE.ClampToEdgeWrapping;
    this.skyline.magFilter = THREE.LinearFilter;
    this.skyline.minFilter = THREE.LinearFilter;
    this.skyline.generateMipmaps = false;
    this.skyline.name = 'env.terrainSkyline';
    this.skylineInfo = new THREE.Vector4(cx, cz, 0, 0);
    this.clearSky();
    this.skyline.needsUpdate = true;
  }

  /** Material onBeforeRender hook: cheap, records meshes whose geometry has not been seen yet. */
  note(obj: THREE.Object3D): void {
    const m = obj as THREE.Mesh;
    if (m.isMesh !== true || !m.geometry || this.known.has(m.geometry)) return;
    this.pending.add(m);
  }

  /** Target edge length of the refined meshes (Infinity: keep the source meshes). */
  setDetail(targetEdge: number): void {
    if (targetEdge === this.targetEdge) return;
    this.targetEdge = targetEdge;
    for (const [mesh, t] of this.tracked) {
      if (mesh.geometry !== t.src && mesh.geometry !== t.out) continue;
      this.pending.add(mesh);
    }
  }

  /** Runs the queued work (call outside any render). */
  update(): void {
    if (this.pending.size > 0) {
      let changed = false;
      for (const mesh of this.pending) if (this.process(mesh)) changed = true;
      this.pending.clear();
      if (changed) this.skyDirty = true;
    }
    if (this.skyDirty) {
      this.skyDirty = false;
      this.bakeSkyline();
    }
  }

  /** Wait for all in-flight Web Worker refinements to finish and update the skyline. */
  async flush(): Promise<void> {
    this.update();
    while (this.inflight.size > 0) {
      await Promise.all([...this.inflight]);
    }
    if (this.skyDirty && !this.disposed) {
      this.skyDirty = false;
      this.bakeSkyline();
    }
  }

  private process(mesh: THREE.Mesh): boolean {
    let t = this.tracked.get(mesh);
    const geo = mesh.geometry;
    if (t && geo !== t.src && geo !== t.out) {
      this.untrack(mesh);
      t = undefined;
    }
    if (!t) {
      const src = geo;
      const entry: TrackedTerrain = { src, out: null, meanEdge: meanLandEdge(src), subdiv: 0, jobGen: 0, onDispose: () => {} };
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
    const wantSubdiv =
      Number.isFinite(this.targetEdge) && this.targetEdge > 0 && t.meanEdge > 0
        ? Math.min(4, Math.max(1, Math.round(t.meanEdge / this.targetEdge)))
        : 1;
    if (t.subdiv === wantSubdiv) return false;
    t.subdiv = wantSubdiv;
    const gen = ++t.jobGen;

    if (wantSubdiv <= 1) {
      const old = t.out;
      t.out = null;
      mesh.geometry = t.src;
      old?.dispose();
      return true;
    }

    if (typeof Worker !== 'undefined') {
      const input = extractRefineInput(t.src, this.targetEdge);
      if (!input) return false;
      const entry = t;
      const job = refineTerrainInWorker(input)
        .then((refined) => {
          if (this.disposed || this.tracked.get(mesh) !== entry || entry.jobGen !== gen) return;
          if (!refined) return;
          const out = geometryFromRefined(entry.src.name, refined);
          const old = entry.out;
          entry.out = out;
          this.known.add(out);
          mesh.geometry = out;
          old?.dispose();
          this.skyDirty = true;
        })
        .catch(() => {})
        .finally(() => this.inflight.delete(job));
      this.inflight.add(job);
      return true;
    }

    const out = refineTerrainGeometry(t.src, this.targetEdge);
    const old = t.out;
    t.out = out;
    if (out) this.known.add(out);
    mesh.geometry = out ?? t.src;
    old?.dispose();
    return true;
  }

  private untrack(mesh: THREE.Mesh): void {
    const t = this.tracked.get(mesh);
    if (!t) return;
    t.jobGen++;
    this.tracked.delete(mesh);
    t.src.removeEventListener('dispose', t.onDispose);
    t.out?.dispose();
  }

  private clearSky(): void {
    const h0 = THREE.DataUtils.toHalfFloat(0);
    const d0 = THREE.DataUtils.toHalfFloat(3000);
    for (let i = 0; i < SKY_BINS; i++) {
      this.data[i * 4] = h0;
      this.data[i * 4 + 1] = d0;
      this.data[i * 4 + 2] = h0;
      this.data[i * 4 + 3] = h0;
    }
  }

  private bakeSkyline(): void {
    const cx = this.skylineInfo.x;
    const cz = this.skylineInfo.y;
    const best = new Float32Array(SKY_BINS).fill(-1);
    const bh = new Float32Array(SKY_BINS);
    const bd = new Float32Array(SKY_BINS).fill(3000);
    const v = new THREE.Vector3();
    let any = false;
    for (const [mesh] of this.tracked) {
      if (!mesh.parent) continue;
      mesh.updateWorldMatrix(true, false);
      const pa = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!pa) continue;
      for (let i = 0; i < pa.count; i++) {
        v.fromBufferAttribute(pa, i).applyMatrix4(mesh.matrixWorld);
        if (v.y < 0.5) continue;
        const dx = v.x - cx;
        const dz = v.z - cz;
        const d = Math.hypot(dx, dz);
        if (d < 50) continue;
        const tn = v.y / d;
        const b = Math.floor(((Math.atan2(dx, -dz) / (2 * Math.PI) + 0.5) * SKY_BINS)) % SKY_BINS;
        if (tn > best[b]) {
          best[b] = tn;
          bh[b] = v.y;
          bd[b] = d;
          any = true;
        }
      }
    }
    for (let i = 0; i < SKY_BINS; i++) {
      if (best[i] >= 0) continue;
      const l = (i + SKY_BINS - 1) % SKY_BINS;
      const r = (i + 1) % SKY_BINS;
      if (best[l] >= 0 && best[r] >= 0) {
        const k = best[l] < best[r] ? l : r;
        bh[i] = bh[k];
        bd[i] = bd[k];
        best[i] = best[k];
      }
    }
    for (let i = 0; i < SKY_BINS * 2; i++) {
      const j = i % SKY_BINS;
      if (best[j] < 0) bd[j] = bd[(j + SKY_BINS - 1) % SKY_BINS];
    }
    for (let i = 0; i < SKY_BINS; i++) {
      this.data[i * 4] = THREE.DataUtils.toHalfFloat(best[i] >= 0 ? bh[i] : 0);
      this.data[i * 4 + 1] = THREE.DataUtils.toHalfFloat(Math.min(bd[i], 60000));
    }
    this.skylineInfo.z = any ? 1 : 0;
    this.skyline.needsUpdate = true;
  }

  dispose(): void {
    this.disposed = true;
    for (const mesh of [...this.tracked.keys()]) {
      const t = this.tracked.get(mesh)!;
      if (mesh.geometry === t.out) mesh.geometry = t.src;
      this.untrack(mesh);
    }
    this.pending.clear();
    this.skyline.dispose();
  }
}
