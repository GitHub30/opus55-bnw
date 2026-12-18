/**
 * Distant scenery (cheap): an island chain and a mountainous far coastline along the horizon
 * (z ≈ −700 … −3000), a far lighthouse and a few tiny moored ships, all original. Vertex-coloured
 * heightfields (beach / scrub / forest / bare rock by height and slope) with a few large-scale tints; per
 * pixel the land gets the terrain detail extension (relief normals, rock / vegetation / snow by slope and
 * height) and every material gets the engine's aerial perspective (envFog). Nothing is placed in the lane
 * band (z > −600). Lights are night-only emissive points that grow a little at night (glow stand-in) and
 * blink where flagged. Three draw calls, no shadows.
 */
import { BasicMaterial, BufferAttribute, BufferGeometry, Color, Group, Mesh, StandardMaterial, type Material } from '../../gpu';
import type { Environment, FrameInfo, RenderDeps, SceneryVisual } from '../contracts';
import { Noise3, rng, smoothstep } from './noise';
import { Batch, bbox, ccyl, clearPrimitiveCache, lathe, mat, releaseGeometry, setGeomLod, sphere } from './geom';
import { NightProbe } from './night';
import { terrainExtension } from '../env/terrain';

/** SceneryVisual + engine-specific extras (optional for the integration), see FortressVisualExt. */
export interface SceneryVisualExt extends SceneryVisual {
  useEnvironment(env: Environment | null): void;
  setNight(k: number | null): void;
}

interface IslandSpec {
  x: number;
  z: number;
  rx: number;
  rz: number;
  h: number;
  rough: number;
  seed: number;
}

const ISLANDS: IslandSpec[] = [
  { x: -1450, z: -1250, rx: 380, rz: 160, h: 95, rough: 0.55, seed: 3 },
  { x: -620, z: -880, rx: 120, rz: 70, h: 38, rough: 0.7, seed: 7 },
  { x: 380, z: -1650, rx: 520, rz: 210, h: 140, rough: 0.5, seed: 11 },
  { x: 1350, z: -1050, rx: 230, rz: 110, h: 62, rough: 0.65, seed: 19 },
  { x: -2400, z: -1900, rx: 600, rz: 260, h: 180, rough: 0.5, seed: 23 },
  { x: 2350, z: -2100, rx: 700, rz: 260, h: 160, rough: 0.55, seed: 29 },
  { x: -180, z: -760, rx: 46, rz: 28, h: 16, rough: 0.8, seed: 31 },
];

const SAND = new Color(0.42, 0.37, 0.28);
const SCRUB = new Color(0.17, 0.19, 0.1);
const FOREST = new Color(0.07, 0.1, 0.055);
const ROCK = new Color(0.24, 0.22, 0.2);
const ROCK2 = new Color(0.33, 0.31, 0.28);

const _c = new Color();
const _rock = new Color();

function shadeLand(col: Float32Array, i: number, y: number, slope: number, n: number, hMax: number): void {
  const c = new Color();
  // vegetation on gentle slopes, rock on steep / high ground, sand at the waterline
  const veg = (1 - smoothstep(0.35, 0.65, slope)) * (1 - smoothstep(hMax * 0.7, hMax * 0.95, y));
  c.copy(SCRUB).lerp(FOREST, smoothstep(-0.2, 0.4, n));
  const rock = _rock.copy(ROCK).lerp(ROCK2, smoothstep(-0.3, 0.5, n));
  c.lerp(rock, 1 - veg);
  c.lerp(SAND, 1 - smoothstep(0.8, 3.2, y));
  col[i * 3] = c.r;
  col[i * 3 + 1] = c.g;
  col[i * 3 + 2] = c.b;
}

function islandGeo(s: IslandSpec, noise: Noise3, res: number): BufferGeometry {
  const nx = res;
  const nz = Math.max(8, Math.round((res * s.rz) / s.rx));
  const x0 = s.x - s.rx * 1.25;
  const z0 = s.z - s.rz * 1.25;
  const dx = (s.rx * 2.5) / (nx - 1);
  const dz = (s.rz * 2.5) / (nz - 1);
  const pos = new Float32Array(nx * nz * 3);
  const col = new Float32Array(nx * nz * 3);
  const hn = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * dx;
      const z = z0 + k * dz;
      const ex = (x - s.x) / s.rx;
      const ez = (z - s.z) / s.rz;
      const ang = Math.atan2(ez, ex);
      const coastN = noise.fbm2(Math.cos(ang) * 1.6 + s.seed, Math.sin(ang) * 1.6 - s.seed, 4) * 0.35;
      const r = Math.hypot(ex, ez) / (1 + coastN);
      const ridge = noise.ridged(x * 0.004 + s.seed, 0.5, z * 0.004 - s.seed, 4);
      const n = noise.fbm2(x * 0.012 + s.seed * 3, z * 0.012, 4);
      let h = s.h * Math.pow(Math.max(0, 1 - r * r), 1.4) * (0.6 + ridge * s.rough * 0.9) + n * s.h * 0.08;
      // steep sea cliffs on part of the shore
      h += smoothstep(0.95, 0.8, r) * s.h * 0.08;
      if (r > 1) h = -6 - (r - 1) * 30;
      const o = k * nx + i;
      pos[o * 3] = x;
      pos[o * 3 + 1] = h;
      pos[o * 3 + 2] = z;
      hn[o] = n;
    }
  }
  const idx: number[] = [];
  for (let k = 0; k < nz - 1; k++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = k * nx + i;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      // skip fully submerged quads
      if (pos[a * 3 + 1] < -3 && pos[b * 3 + 1] < -3 && pos[c * 3 + 1] < -3 && pos[d * 3 + 1] < -3) continue;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const nor = g.getAttribute('normal') as BufferAttribute;
  for (let o = 0; o < nx * nz; o++) shadeLand(col, o, pos[o * 3 + 1], 1 - Math.abs(nor.getY(o)), hn[o], s.h);
  g.setAttribute('color', new BufferAttribute(col, 3));
  return g;
}

function coastGeo(noise: Noise3, res: number): BufferGeometry {
  const nx = res;
  const nz = 26;
  const x0 = -5200;
  const x1 = 5200;
  const z0 = -3400;
  const z1 = -2750;
  const pos = new Float32Array(nx * nz * 3);
  const col = new Float32Array(nx * nz * 3);
  const hn = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + ((x1 - x0) * i) / (nx - 1);
      const t = k / (nz - 1);
      const shore = z1 + noise.fbm2(x * 0.0009, 3.3, 3) * 160;
      const z = z0 + (shore - z0) * t;
      const inland = 1 - t;
      const ridge = noise.ridged(x * 0.0016, 1.7, z * 0.002, 5);
      const n = noise.fbm2(x * 0.004 + 9, z * 0.004, 4);
      let h = (40 + ridge * 340 + n * 40) * smoothstep(0, 0.45, inland) + smoothstep(0.3, 0, inland) * 6;
      if (k === nz - 1) h = -8;
      const o = k * nx + i;
      pos[o * 3] = x;
      pos[o * 3 + 1] = h;
      pos[o * 3 + 2] = z;
      hn[o] = n;
    }
  }
  const idx: number[] = [];
  for (let k = 0; k < nz - 1; k++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = k * nx + i;
      idx.push(a, a + nx, a + 1, a + 1, a + nx, a + nx + 1);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const nor = g.getAttribute('normal') as BufferAttribute;
  for (let o = 0; o < nx * nz; o++) shadeLand(col, o, pos[o * 3 + 1], 1 - Math.abs(nor.getY(o)), hn[o], 380);
  g.setAttribute('color', new BufferAttribute(col, 3));
  return g;
}

export function createScenery(deps: RenderDeps): SceneryVisualExt {
  const lod = deps.quality.modelLod;
  const group = new Group();
  group.name = 'fortress.scenery';
  setGeomLod(lod);
  const noise = new Noise3(4242);
  const rnd = rng(77);
  const uNight = { value: 0 };
  const uTime = { value: 0 };

  // far land: vertex colours + per-pixel terrain detail (env's terrain shading)
  const land = new StandardMaterial({
    name: 'scenery.land',
    vertexColors: true,
    roughness: 0.96,
    metalness: 0,
    extension: terrainExtension(),
  });
  const built = new StandardMaterial({ name: 'scenery.built', vertexColors: true, roughness: 0.7, metalness: 0.15 });
  // aBlink: x blink frequency (0 = steady), y phase, z sphere radius (grown around its centre at night)
  const lights = new BasicMaterial({
    name: 'scenery.lights',
    vertexColors: true,
    extension: {
      uniforms: { uNight, uTime },
      attributes: { aBlink: 'vec3f' },
      varyings: { lightK: 'f32' },
      vertex: /* wgsl */ `
  let bk = select(1.0, step(0.82, fract(material.uTime * in.aBlink.x + in.aBlink.y)), in.aBlink.x > 0.0);
  out.lightK = material.uNight * bk;
  p += n * in.aBlink.z * 2.0 * out.lightK; // grow only while lit (a dark blink-off sphere must stay small)
`,
      fragment: /* wgsl */ `
  s.albedo *= in.lightK;
`,
    },
  });
  const mats: Material[] = [land, built, lights];

  // ── landmasses (one merged mesh)
  const res = lod === 0 ? 1 : lod === 1 ? 0.7 : 0.5;
  const parts: BufferGeometry[] = [];
  for (const s of ISLANDS) parts.push(islandGeo(s, noise, Math.max(24, Math.round((s.rx / 6) * res))));
  parts.push(coastGeo(noise, Math.round(420 * res)));
  const landBatch = new Batch();
  for (const g of parts) {
    landBatch.addRaw(g.getAttribute('position').array, g.getAttribute('normal').array, g.getIndex()!.array, g.getAttribute('color').array);
    g.dispose();
  }
  const landGeo = landBatch.build()!;
  const landMesh = new Mesh(landGeo, land);
  landMesh.name = 'scenery.land';
  group.add(landMesh);

  // ── man-made: a far lighthouse, a harbour village, moored ships (tiny)
  const B = new Batch();
  const L = new Batch([{ name: 'aBlink', size: 3, def: [0, 0, 0] }]);
  const lit = (x: number, y: number, z: number, c: [number, number, number], r = 1.2, blink = 0) =>
    L.add(sphere(r, 8, 6), mat(x, y, z), { tint: c, extra: { aBlink: [blink, rnd(), r] } });
  {
    // lighthouse on the small near islet
    const x = -180;
    const z = -760;
    const y = 15;
    B.add(lathe([[3.2, -2], [3.2, 0], [2.2, 22], [0, 22]], 16), mat(x, y, z), { tint: [0.9, 0.88, 0.85] });
    B.add(lathe([[2.25, 9], [1.95, 14]], 16), mat(x, y, z), { tint: [0.6, 0.12, 0.08] });
    B.add(ccyl(2.8, 0.5, 16, 0.1), mat(x, y + 22.2, z), { tint: [0.3, 0.3, 0.3] });
    B.add(ccyl(1.6, 2.2, 12, 0.1), mat(x, y + 23.6, z), { tint: [0.2, 0.22, 0.22] });
    B.add(lathe([[1.9, 0], [0, 1.4]], 12), mat(x, y + 24.7, z), { tint: [0.25, 0.25, 0.25] });
    lit(x, y + 23.6, z, [30, 26, 18], 1.6, 0.18);
    B.add(bbox(9, 4, 6, 0.3), mat(x + 8, y + 1, z + 2), { tint: [0.85, 0.83, 0.78] });
  }
  // harbour village on the big western island
  for (let i = 0; i < 14; i++) {
    const x = -1520 + rnd() * 160;
    const z = -1110 + rnd() * 18;
    const w = 6 + rnd() * 8;
    const h = 4 + rnd() * 6;
    B.add(bbox(w, h, 6 + rnd() * 4, 0.3), mat(x, h / 2 + 1, z), { tint: rnd() < 0.5 ? [0.85, 0.82, 0.76] : [0.62, 0.5, 0.42] });
    if (rnd() < 0.6) lit(x, h * 0.6 + 1, z + 3.6, [18, 12, 6], 0.7);
  }
  // moored / anchored ships (generic, tiny at this distance)
  const ships: [number, number, number, number][] = [
    [-1380, -1080, 0.4, 1],
    [-1300, -1060, -0.2, 0.7],
    [1250, -930, 0.1, 1.2],
    [600, -1430, 2.9, 0.9],
    [-700, -820, 1.4, 0.55],
  ];
  for (const [x, z, ry, s] of ships) {
    const len = 70 * s;
    const hull = 0.55 + rnd() * 0.25;
    B.add(bbox(len, 7 * s, 11 * s, 1.5 * s), mat(x, 1.5 * s, z, 0, ry, 0), { tint: [hull * 0.45, hull * 0.47, hull * 0.5] });
    B.add(bbox(len * 0.98, 1.2 * s, 11.2 * s, 0.3 * s), mat(x, -1.0 * s, z, 0, ry, 0), { tint: [0.35, 0.08, 0.06] });
    const fx = Math.cos(ry);
    const fz = -Math.sin(ry);
    const sx = x - fx * len * 0.28;
    const sz = z - fz * len * 0.28;
    B.add(bbox(14 * s, 9 * s, 9 * s, 0.6 * s), mat(sx, 9 * s, sz, 0, ry, 0), { tint: [0.88, 0.87, 0.84] });
    B.add(bbox(4 * s, 6 * s, 4 * s, 0.4 * s), mat(sx - fx * 2 * s, 16 * s, sz - fz * 2 * s, 0, ry, 0), { tint: [0.3, 0.3, 0.32] });
    B.add(ccyl(0.4 * s, 14 * s, 6, 0.05), mat(x + fx * len * 0.25, 11 * s, z + fz * len * 0.25), { tint: [0.4, 0.4, 0.4] });
    lit(x + fx * len * 0.25, 18.5 * s, z + fz * len * 0.25, [20, 20, 18], 0.6);
    lit(sx, 14 * s, sz, [16, 12, 7], 0.6);
  }
  const bGeo = B.build()!;
  const bMesh = new Mesh(bGeo, built);
  bMesh.name = 'scenery.built';
  group.add(bMesh);
  const lGeo = L.build()!;
  const lMesh = new Mesh(lGeo, lights);
  lMesh.name = 'scenery.lights';
  group.add(lMesh);
  clearPrimitiveCache();
  for (const m of [landMesh, bMesh, lMesh]) {
    m.matrixAutoUpdate = false;
    m.castShadow = false;
    m.receiveShadow = false;
  }

  const night = new NightProbe(deps.scene);
  const renderer = deps.renderer;
  return {
    group,
    update(frame: FrameInfo) {
      uTime.value = frame.time;
      uNight.value += (night.value() - uNight.value) * Math.min(1, frame.dt * 2);
    },
    useEnvironment(env: Environment | null) {
      night.useEnvironment(env);
    },
    setNight(k: number | null) {
      night.set(k);
    },
    materials() {
      return mats;
    },
    dispose() {
      releaseGeometry(renderer, landGeo);
      releaseGeometry(renderer, bGeo);
      releaseGeometry(renderer, lGeo);
      for (const m of mats) m.dispose();
      group.removeFromParent();
    },
  };
}
