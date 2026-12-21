/**
 * UnitRenderer (contract: src/render/contracts.ts) — draws every unit of the battle with one
 * THREE.BatchedMesh per material instance (one draw call per material regardless of unit count).
 *
 *   const units = createUnitRenderer(deps, lib, env);
 *   scene.add(units.group);
 *   units.sync(visualStates, frame);            // every frame (zero allocations, < 2 ms for 200 units)
 *   units.muzzleWorld(id, mount, i, pos, dir);  // locators from the same matrices
 *   units.setLod(q.modelLod);
 *   const png = await units.thumbnail('destroyer', 0, 512, 512);
 *
 * Geometry of a model/LOD is added to the batches lazily on first use (capacity grows by doubling).
 * Each unit owns one batched instance per (node, material) part; node world matrices are composed every
 * frame from UnitVisualState: position, facing (smooth 180° yaw turn; fixed-wing aircraft follow their
 * velocity through the sim's turn and bank; helicopters / ships turn in ~0.8 s), roll / pitch, per-mount
 * turret yaw (0 or π at 120°/s) and barrel elevation, recoil (fast back, slow return) and spin nodes
 * (× throttle). Per-instance colour gives a hit flash (hurtT < 0.12 s) and progressive scorching.
 * Rotor / propeller discs are translucent radial-gradient discs in one InstancedMesh (visible at speed).
 * Every material goes through env.patchMaterial (underwater tint / caustics / haze).
 *
 * LOD: setLod(l) sets the finest LOD allowed (quality preset). On top of that each unit picks a coarser
 * LOD from its on-screen size (model extent / view height: ≥ 0.5 → LOD0, ≥ 0.15 → LOD1, else LOD2, ±8 %
 * hysteresis) by swapping geometry ids in place (setGeometryIdAt). Coarser LODs are built in idle callbacks
 * after a type first appears (or up front with the optional prepare()).
 */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Team, UnitTypeId } from '../../game/ids';
import { MOUNTS } from '../../game/mounts';
import type { Environment, FrameInfo, LocatorDesc, ModelDesc, ModelLibrary, RenderDeps, UnitRenderer, UnitVisualState } from '../contracts';

type Lod = 0 | 1 | 2;

const AIR: ReadonlySet<UnitTypeId> = new Set(['helicopter', 'fighter', 'patrolPlane', 'bomber', 'drone']);
const FIXED_WING: ReadonlySet<UnitTypeId> = new Set(['fighter', 'patrolPlane', 'bomber', 'drone']);

const TURN_TIME = 0.8;
const TURRET_YAW_RATE = (120 * Math.PI) / 180;
const ELEV_RATE = 1.3;
const TWO_PI = Math.PI * 2;

// ─────────────────────────────────────────────────────────────── prepared models

interface PNode {
  parent: number;
  kind: 'static' | 'yaw' | 'pitch' | 'spin' | 'recoil';
  mount: number;
  pos: THREE.Vector3;
  rest: THREE.Quaternion;
  hasRest: boolean;
  axis: THREE.Vector3;
  spin: number;
  recoil: number;
}
interface PPart {
  node: number;
  key: string;
  geometry: THREE.BufferGeometry;
}
interface PLoc {
  node: number;
  p: THREE.Vector3;
  d: THREE.Vector3 | null;
}
interface PRotor {
  node: number;
  radius: number;
  /** node-local transform of the unit disc (aligned to the spin axis, scaled to radius). */
  local: THREE.Matrix4;
}
interface Prepared {
  type: UnitTypeId;
  lod: Lod;
  desc: ModelDesc;
  nodes: PNode[];
  parts: PPart[];
  muzzles: PLoc[][];
  exhausts: PLoc[];
  fires: PLoc[];
  rotors: PRotor[];
  mounts: number;
  triangles: number;
  /** largest model extent (length / span / height) for screen-size LOD selection */
  size: number;
}

function toLoc(l: LocatorDesc): PLoc {
  return {
    node: l.node,
    p: new THREE.Vector3(l.position[0], l.position[1], l.position[2]),
    d: l.direction ? new THREE.Vector3(l.direction[0], l.direction[1], l.direction[2]).normalize() : null,
  };
}

function prepare(desc: ModelDesc): Prepared {
  const nodes: PNode[] = [];
  const parts: PPart[] = [];
  const e = new THREE.Euler();
  const box = new THREE.Box3();
  desc.nodes.forEach((n, i) => {
    const r = n.rotation ?? [0, 0, 0];
    const rest = new THREE.Quaternion().setFromEuler(e.set(r[0], r[1], r[2], 'XYZ'));
    let recoil = 0;
    if (n.kind === 'recoil') {
      box.makeEmpty();
      for (const p of n.parts) {
        if (!p.geometry.boundingBox) p.geometry.computeBoundingBox();
        box.union(p.geometry.boundingBox!);
      }
      const len = box.isEmpty() ? 0.3 : box.max.x - box.min.x;
      recoil = Math.min(0.6, Math.max(0.01, len * 0.16));
    }
    nodes.push({
      parent: n.parent,
      kind: n.kind,
      mount: n.mount ?? -1,
      pos: new THREE.Vector3(n.position[0], n.position[1], n.position[2]),
      rest,
      hasRest: !!n.rotation,
      axis: new THREE.Vector3(...(n.axis ?? [0, 1, 0])).normalize(),
      spin: n.spinSpeed ?? 0,
      recoil,
    });
    for (const p of n.parts) parts.push({ node: i, key: p.material, geometry: p.geometry });
  });
  const rotors: PRotor[] = (desc.rotors ?? []).map((r) => {
    const ax = nodes[r.node]?.axis ?? new THREE.Vector3(0, 1, 0);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), ax);
    const local = new THREE.Matrix4().compose(new THREE.Vector3(), q, new THREE.Vector3(r.radius, r.radius, r.radius));
    return { node: r.node, radius: r.radius, local };
  });
  return {
    type: desc.id,
    lod: desc.lod,
    desc,
    nodes,
    parts,
    muzzles: desc.muzzles.map((m) => m.map(toLoc)),
    exhausts: desc.exhausts.map(toLoc),
    fires: desc.fires.map(toLoc),
    rotors,
    size: Math.max(desc.bounds.length, desc.bounds.beam, desc.bounds.height + desc.bounds.draft, 0.5),
    mounts: Math.max(MOUNTS[desc.id].length, desc.muzzles.length),
    triangles: desc.triangles,
  };
}

// ─────────────────────────────────────────────────────────────── batches

interface Batch {
  mesh: THREE.BatchedMesh;
  material: THREE.Material;
  geo: Map<THREE.BufferGeometry, number>;
  maxV: number;
  maxI: number;
  usedV: number;
  usedI: number;
  maxInst: number;
}

const WHITE = new THREE.Color(1, 1, 1);

// ─────────────────────────────────────────────────────────────── unit records

interface UnitRec {
  id: number;
  type: UnitTypeId;
  team: Team;
  prep: Prepared;
  nodeM: THREE.Matrix4[];
  inst: number[];
  batch: Batch[];
  /** frame stamp of the last sync that listed this unit */
  seen: number;
  hidden: boolean;
  // facing / yaw
  yaw: number;
  yawBase: number;
  facing: 1 | -1;
  turnFrom: number;
  turnTo: number;
  turnT: number;
  turnBank: number;
  fwTurning: boolean;
  fwSign: number;
  fwFlip: boolean;
  lastX: number;
  lastMoveT: number;
  vxs: number;
  spdRef: number;
  // mounts
  mYaw: Float32Array;
  mElev: Float32Array;
  yawSign: number;
  spinA: Float32Array;
  colorKey: number;
  initialized: boolean;
  /** screen-size LOD wanted (hysteresis state); the bound LOD is prep.lod (≥ the global base LOD) */
  lodWant: Lod;
}

/** Screen-size LOD thresholds (model extent as a fraction of the view height): LOD0 above 0.5, LOD1 above 0.15. */
const LOD_TH = [0.5, 0.15];
const MAX_REBINDS = 12;
function lodForSize(frac: number, cur: Lod): Lod {
  // ±8 % hysteresis around each threshold so units do not flicker between LODs
  if (cur > 0 && frac > LOD_TH[cur - 1] * 1.08) return frac > LOD_TH[0] * 1.08 ? 0 : 1;
  if (cur < 2 && frac < LOD_TH[cur] * 0.92) return frac < LOD_TH[1] * 0.92 ? 2 : 1;
  return cur;
}
const LOD_KEYS = new Map<string, readonly [string, string, string]>();
/** Cached `${type}:${lod}` strings (no per-frame string building). */
function lodKey(type: UnitTypeId, l: Lod): string {
  let k = LOD_KEYS.get(type);
  if (!k) LOD_KEYS.set(type, (k = [`${type}:0`, `${type}:1`, `${type}:2`]));
  return k[l];
}
const _camPos = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _col = new THREE.Color();
const _AX = new THREE.Vector3(1, 0, 0);
const _AY = new THREE.Vector3(0, 1, 0);
const _AZ = new THREE.Vector3(0, 0, 1);

const wrapPi = (a: number) => {
  a = (a + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
};
const ease = (t: number) => t * t * (3 - 2 * t);

// ─────────────────────────────────────────────────────────────── rotor disc material

function rotorMaterial(env: Environment): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = { ...env.fogShader.uniforms, uTime: { value: 0 } };
  return new THREE.ShaderMaterial({
    name: 'rotorDisc',
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      varying vec2 vP;
      varying float vA;
      varying vec3 vW;
      void main() {
        vP = position.xz;
        vA = aAlpha;
        vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vP;
      varying float vA;
      varying vec3 vW;
      ${env.fogShader.glsl}
      void main() {
        float r = length(vP);
        if (r > 1.0 || vA < 0.002) discard;
        float ang = atan(vP.y, vP.x);
        float body = 0.1 + 0.24 * smoothstep(0.15, 0.9, r);
        float tip = 0.1 * smoothstep(0.9, 0.95, r) * (1.0 - smoothstep(0.96, 0.995, r));
        float streak = 0.82 + 0.18 * sin(ang * 3.0 + uTime * 0.7 + r * 9.0);
        float hubFade = smoothstep(0.06, 0.2, r);
        float a = vA * (body * streak + tip) * hubFade * (1.0 - smoothstep(0.97, 1.0, r));
        vec3 col = mix(vec3(0.075, 0.08, 0.085), vec3(0.42, 0.4, 0.33), tip * 3.0);
        gl_FragColor = vec4(envFog(col, vW), a);
      }
    `,
  });
}

function rotorGeometry(): THREE.BufferGeometry {
  // unit disc in the XZ plane facing +Y, radial rings for smooth gradients
  const segs = 48;
  const rings = 6;
  const pos: number[] = [0, 0, 0];
  const idx: number[] = [];
  for (let r = 1; r <= rings; r++) {
    const rr = r / rings;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * TWO_PI;
      pos.push(Math.cos(a) * rr, 0, Math.sin(a) * rr);
    }
  }
  for (let s = 0; s < segs; s++) idx.push(0, 1 + ((s + 1) % segs), 1 + s);
  for (let r = 1; r < rings; r++) {
    const a0 = 1 + (r - 1) * segs;
    const b0 = 1 + r * segs;
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs;
      idx.push(a0 + s, a0 + s1, b0 + s1, a0 + s, b0 + s1, b0 + s);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ─────────────────────────────────────────────────────────────── thumbnails

const THUMB_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
const THUMB_FRAG = /* glsl */ `
  uniform sampler2D tSrc;
  uniform vec2 uTexel;
  uniform float uExposure;
  varying vec2 vUv;
  vec3 RRTAndODTFit(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }
  vec3 aces(vec3 color) {
    const mat3 ACESInputMat = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
    const mat3 ACESOutputMat = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
    color *= uExposure / 0.6;
    color = ACESInputMat * color;
    color = RRTAndODTFit(color);
    color = ACESOutputMat * color;
    return clamp(color, 0.0, 1.0);
  }
  vec3 toSRGB(vec3 c) {
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
  }
  void main() {
    // 2× supersampled source: 4 bilinear taps = 4×4 tent-ish box over the output pixel footprint
    vec4 s = texture2D(tSrc, vUv + uTexel * vec2(-0.5, -0.5));
    s += texture2D(tSrc, vUv + uTexel * vec2(0.5, -0.5));
    s += texture2D(tSrc, vUv + uTexel * vec2(-0.5, 0.5));
    s += texture2D(tSrc, vUv + uTexel * vec2(0.5, 0.5));
    s *= 0.25;
    float a = clamp(s.a, 0.0, 1.0);
    vec3 c = a > 1e-4 ? s.rgb / a : vec3(0.0);
    gl_FragColor = vec4(toSRGB(aces(c)), a);
  }
`;

// ─────────────────────────────────────────────────────────────── renderer

export interface UnitRendererExt extends UnitRenderer {
  /** Diagnostics: batches (≈ draw calls), live instances, last sync() CPU ms, triangles of visible units. */
  stats(): { batches: number; instances: number; units: number; syncMs: number; triangles: number; lods: string; lodQueue: number };
  /**
   * Optional warm-up (e.g. behind a loading screen): build every LOD from the current base LOD down to 2 for
   * the given types (default: all 13) and upload their geometry for both teams. Without it, coarser
   * screen-size LODs are built lazily in idle callbacks after a type first appears.
   */
  prepare(types?: readonly UnitTypeId[]): void;
}

export function createUnitRenderer(deps: RenderDeps, lib: ModelLibrary, env: Environment): UnitRendererExt {
  const group = new THREE.Group();
  group.name = 'units';
  let lod: Lod = deps.quality.modelLod;
  const prepCache = new Map<string, Prepared>();
  const batches = new Map<THREE.Material, Batch>();
  const batchList: Batch[] = [];
  const units = new Map<number, UnitRec>();
  const active: UnitRec[] = [];
  const pool = new Map<string, UnitRec[]>();
  let stamp = 0;
  let lastSyncMs = 0;
  let visTris = 0;
  const lodCount = [0, 0, 0];

  // rotor discs
  const rotorGeo = rotorGeometry();
  const rotorMat = rotorMaterial(env);
  let rotorCap = 0;
  let rotorMesh: THREE.InstancedMesh | null = null;
  let rotorAlpha: THREE.InstancedBufferAttribute | null = null;
  const ensureRotorCap = (n: number) => {
    if (n <= rotorCap) return;
    const cap = Math.max(16, rotorCap * 2, n);
    if (rotorMesh) {
      group.remove(rotorMesh);
      rotorMesh.dispose();
    }
    const geo = rotorGeo.clone();
    rotorAlpha = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    rotorAlpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aAlpha', rotorAlpha);
    rotorMesh = new THREE.InstancedMesh(geo, rotorMat, cap);
    rotorMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    rotorMesh.frustumCulled = false;
    rotorMesh.count = 0;
    rotorMesh.renderOrder = 2;
    rotorMesh.name = 'rotorDiscs';
    group.add(rotorMesh);
    rotorCap = cap;
  };
  ensureRotorCap(32);

  function prep(type: UnitTypeId, l: Lod): Prepared {
    const key = lodKey(type, l);
    let p = prepCache.get(key);
    if (!p) {
      p = prepare(lib.get(type, l));
      prepCache.set(key, p);
    }
    return p;
  }

  // Coarser LODs are built lazily in idle time (one model per idle slice) so the first frames after a
  // type appears never stall; until built, units keep the finest available LOD.
  const lodQueue: { type: UnitTypeId; l: Lod; team: Team }[] = [];
  const queued = new Set<string>();
  let pumping = false;
  let disposed = false;
  const idle: (cb: () => void) => void =
    typeof requestIdleCallback === 'function' ? (cb) => requestIdleCallback(cb, { timeout: 120 }) : (cb) => setTimeout(cb, 16);
  function pump(): void {
    pumping = false;
    if (disposed) return;
    const job = lodQueue.shift();
    if (!job) return;
    if (job.l >= lod) {
      const p = prep(job.type, job.l);
      for (const part of p.parts) {
        const mat = lib.material(part.key, job.team);
        const g = part.geometry;
        geomId(batchFor(mat, g.attributes.position.count, g.index ? g.index.count : 0), g);
      }
    }
    if (lodQueue.length && !pumping) {
      pumping = true;
      idle(pump);
    }
  }
  function queueLods(type: UnitTypeId, team: Team): void {
    for (let l = lod + 1; l <= 2; l++) {
      const key = `${type}:${l}:${team}`;
      if (queued.has(key)) continue;
      queued.add(key);
      lodQueue.push({ type, l: l as Lod, team });
    }
    if (lodQueue.length && !pumping) {
      pumping = true;
      idle(pump);
    }
  }
  /** Finest built LOD in [base, want] (falls back toward the base LOD, which is always built). */
  function available(type: UnitTypeId, want: Lod): Prepared {
    for (let l = want; l > lod; l--) {
      const p = prepCache.get(lodKey(type, l as Lod));
      if (p) return p;
    }
    return prep(type, lod);
  }

  function batchFor(mat: THREE.Material, needV: number, needI: number): Batch {
    let b = batches.get(mat);
    if (!b) {
      env.patchMaterial(mat);
      const maxV = Math.max(4096, Math.ceil(needV * 1.5));
      const maxI = Math.max(8192, Math.ceil(needI * 1.5));
      const mesh = new THREE.BatchedMesh(64, maxV, maxI, mat);
      mesh.name = `units:${mat.name}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false; // per-instance culling instead (batch bounds go stale as units move)
      mesh.perObjectFrustumCulled = true;
      mesh.sortObjects = false;
      mesh.visible = false;
      group.add(mesh);
      b = { mesh, material: mat, geo: new Map(), maxV, maxI, usedV: 0, usedI: 0, maxInst: 64 };
      batches.set(mat, b);
      batchList.push(b);
    }
    return b;
  }

  function geomId(b: Batch, g: THREE.BufferGeometry): number {
    let id = b.geo.get(g);
    if (id !== undefined) return id;
    const nv = g.attributes.position.count;
    const ni = g.index ? g.index.count : 0;
    if (b.usedV + nv > b.maxV || b.usedI + ni > b.maxI) {
      const v = Math.max(b.maxV * 2, Math.ceil((b.usedV + nv) * 1.25));
      const i = Math.max(b.maxI * 2, Math.ceil((b.usedI + ni) * 1.25));
      b.mesh.setGeometrySize(v, i);
      b.maxV = v;
      b.maxI = i;
    }
    id = b.mesh.addGeometry(g);
    b.usedV += nv;
    b.usedI += ni;
    b.geo.set(g, id);
    return id;
  }

  function addInst(b: Batch, gid: number): number {
    if (b.mesh.instanceCount >= b.maxInst) {
      b.maxInst *= 2;
      b.mesh.setInstanceCount(b.maxInst);
    }
    const id = b.mesh.addInstance(gid);
    b.mesh.setColorAt(id, WHITE);
    b.mesh.visible = true;
    return id;
  }

  /** (Re)build the instances of a record for prepared model p, reusing instance ids per batch. */
  function bindParts(rec: UnitRec, p: Prepared): void {
    const oldInst = rec.inst;
    const oldBatch = rec.batch;
    const free = new Map<Batch, number[]>();
    for (let i = 0; i < oldInst.length; i++) {
      let l = free.get(oldBatch[i]);
      if (!l) free.set(oldBatch[i], (l = []));
      l.push(oldInst[i]);
    }
    const inst: number[] = [];
    const bl: Batch[] = [];
    for (const part of p.parts) {
      const mat = lib.material(part.key, rec.team);
      const g = part.geometry;
      const b = batchFor(mat, g.attributes.position.count, g.index ? g.index.count : 0);
      const gid = geomId(b, g);
      const reuse = free.get(b)?.pop();
      let id: number;
      if (reuse !== undefined) {
        id = reuse;
        b.mesh.setGeometryIdAt(id, gid);
      } else id = addInst(b, gid);
      inst.push(id);
      bl.push(b);
    }
    for (const [b, ids] of free) for (const id of ids) b.mesh.deleteInstance(id);
    rec.inst = inst;
    rec.batch = bl;
    rec.prep = p;
    if (rec.nodeM.length !== p.nodes.length) rec.nodeM = p.nodes.map(() => new THREE.Matrix4());
    if (rec.spinA.length !== p.nodes.length) rec.spinA = new Float32Array(p.nodes.length);
    if (rec.mYaw.length !== p.mounts) {
      rec.mYaw = new Float32Array(p.mounts);
      rec.mElev = new Float32Array(p.mounts);
    }
    rec.colorKey = -1;
    rec.hidden = false;
  }

  function createRec(v: UnitVisualState): UnitRec {
    const key = `${v.type}:${v.team}`;
    const pl = pool.get(key);
    let rec = pl?.pop();
    if (rec && rec.prep.lod < lod) {
      bindParts(rec, prep(v.type, lod));
    }
    if (!rec) {
      rec = {
        id: v.id,
        type: v.type,
        team: v.team,
        prep: prep(v.type, lod),
        nodeM: [],
        inst: [],
        batch: [],
        seen: 0,
        hidden: false,
        yaw: 0,
        yawBase: 0,
        facing: 1,
        turnFrom: 0,
        turnTo: 0,
        turnT: 1,
        turnBank: 0,
        fwTurning: false,
        fwSign: 1,
        fwFlip: false,
        lastX: 0,
        lastMoveT: 0,
        vxs: 0,
        spdRef: 0,
        mYaw: new Float32Array(0),
        mElev: new Float32Array(0),
        yawSign: 1,
        spinA: new Float32Array(0),
        colorKey: -1,
        initialized: false,
        lodWant: lod,
      };
      bindParts(rec, rec.prep);
    } else {
      setHidden(rec, false);
    }
    rec.id = v.id;
    rec.initialized = false;
    rec.colorKey = -1;
    return rec;
  }

  function setHidden(rec: UnitRec, h: boolean): void {
    if (rec.hidden === h) return;
    rec.hidden = h;
    for (let i = 0; i < rec.inst.length; i++) rec.batch[i].mesh.setVisibleAt(rec.inst[i], !h);
  }

  function release(rec: UnitRec): void {
    setHidden(rec, true);
    units.delete(rec.id);
    const key = `${rec.type}:${rec.team}`;
    let pl = pool.get(key);
    if (!pl) pool.set(key, (pl = []));
    pl.push(rec);
  }

  function destroyRec(rec: UnitRec): void {
    for (let i = 0; i < rec.inst.length; i++) rec.batch[i].mesh.deleteInstance(rec.inst[i]);
    rec.inst = [];
    rec.batch = [];
  }

  // ───────────────────────────────────────── per-unit animation

  function initState(rec: UnitRec, v: UnitVisualState, time: number): void {
    rec.facing = v.facing;
    rec.yawBase = v.facing === 1 ? 0 : Math.PI;
    rec.yaw = rec.yawBase;
    rec.turnT = 1;
    rec.turnFrom = rec.turnTo = rec.yaw;
    rec.turnBank = 0;
    rec.fwTurning = false;
    rec.fwFlip = false;
    rec.lastX = v.position.x;
    rec.lastMoveT = time;
    rec.vxs = 0;
    rec.spdRef = 0;
    rec.yawSign = v.facing;
    rec.spinA.fill(0);
    for (let m = 0; m < rec.mYaw.length; m++) {
      const a = v.aim[m] ?? 0;
      const yaw = Math.abs(a) > Math.PI / 2 ? Math.PI : 0;
      rec.mYaw[m] = yaw;
      rec.mElev[m] = clampElev(yaw === 0 ? a : wrapPi(Math.PI - a));
    }
    rec.initialized = true;
  }

  const clampElev = (e: number) => (e < -0.25 ? -0.25 : e > 1.45 ? 1.45 : e);

  function updateYaw(rec: UnitRec, v: UnitVisualState, dt: number, time: number): number {
    const air = AIR.has(rec.type);
    let bank = 0;
    if (FIXED_WING.has(rec.type)) {
      // velocity estimate from position deltas (robust to sim/frame rate mismatch and pause)
      const x = v.position.x;
      if (x !== rec.lastX) {
        const span = time - rec.lastMoveT;
        if (span > 1e-4 && span < 0.3) {
          const vi = (x - rec.lastX) / span;
          rec.vxs += (vi - rec.vxs) * Math.min(1, span * 12);
        }
        rec.lastX = x;
        rec.lastMoveT = time;
      }
      const alive = v.hpFrac > 0;
      const rollAbs = Math.abs(v.roll);
      if (!rec.fwTurning && !rec.fwFlip && rollAbs < 0.08) rec.spdRef += (Math.abs(rec.vxs) - rec.spdRef) * Math.min(1, dt * 3);
      if (v.facing !== rec.facing) {
        // the sim flipped facing (end of its turn): complete the yaw toward the new heading
        if (!rec.fwTurning) rec.fwSign = rec.id % 2 ? 1 : -1;
        rec.fwTurning = false;
        rec.fwFlip = true;
        rec.facing = v.facing;
        rec.turnTo = rec.yawBase - rec.fwSign * Math.PI;
      }
      let target: number;
      if (rec.fwFlip) {
        target = rec.turnTo;
        if (Math.abs(rec.yaw - target) < 0.01) {
          rec.yaw = target;
          rec.fwFlip = false;
          rec.yawBase = target;
        }
      } else if (alive && rollAbs > 0.12 && rec.spdRef > 0.2) {
        if (!rec.fwTurning) {
          rec.fwTurning = true;
          rec.fwSign = v.roll > 0 ? 1 : -1;
        }
        const f0 = rec.facing;
        const c = Math.max(-1, Math.min(1, (rec.vxs * f0) / rec.spdRef));
        target = rec.yawBase - rec.fwSign * Math.acos(c);
      } else {
        rec.fwTurning = false;
        target = rec.yawBase;
      }
      const d = target - rec.yaw;
      const maxStep = 5 * dt;
      rec.yaw += Math.max(-maxStep, Math.min(maxStep, d * Math.min(1, dt * 8)));
      // keep yawBase representation bounded
      if (!rec.fwFlip && !rec.fwTurning && Math.abs(rec.yawBase) > 20) {
        const k = Math.round(rec.yawBase / TWO_PI) * TWO_PI;
        rec.yawBase -= k;
        rec.yaw -= k;
      }
      // extra bank when the sim provides none (fallback flips)
      if (rec.fwFlip && Math.abs(v.roll) < 0.1) bank = rec.fwSign * 0.7 * Math.sin(Math.min(1, Math.abs(rec.yaw - rec.turnTo) / Math.PI) * Math.PI);
      return bank;
    }
    if (v.facing !== rec.facing) {
      rec.facing = v.facing;
      const goal = v.facing === 1 ? 0 : Math.PI;
      let delta = wrapPi(goal - rec.yaw);
      if (Math.abs(Math.abs(delta) - Math.PI) < 1e-3) {
        // exact reversal: choose a side (helicopters bank into it; ships alternate by id)
        const pref = air ? (v.roll !== 0 ? -Math.sign(v.roll) : rec.id % 2 ? 1 : -1) : rec.id % 2 ? 1 : -1;
        delta = pref * Math.PI;
      }
      rec.turnFrom = rec.yaw;
      rec.turnTo = rec.yaw + delta;
      rec.turnT = 0;
    }
    if (rec.turnT < 1) {
      rec.turnT = Math.min(1, rec.turnT + dt / TURN_TIME);
      rec.yaw = rec.turnFrom + (rec.turnTo - rec.turnFrom) * ease(rec.turnT);
      if (air) bank = -Math.sign(rec.turnTo - rec.turnFrom) * 0.28 * Math.sin(Math.PI * rec.turnT);
      if (rec.turnT >= 1) rec.yaw = wrapPi(rec.yaw);
    }
    return bank;
  }

  function updateUnit(rec: UnitRec, v: UnitVisualState, frame: FrameInfo): void {
    const dt = frame.dt;
    if (!rec.initialized) initState(rec, v, frame.time);
    const bank = updateYaw(rec, v, dt, frame.time);
    const p = rec.prep;
    // root
    _q.setFromAxisAngle(_AY, rec.yaw);
    _q2.setFromAxisAngle(_AZ, v.pitch);
    _q.multiply(_q2);
    _q2.setFromAxisAngle(_AX, v.roll + bank);
    _q.multiply(_q2);
    _m.compose(v.position, _q, _one);
    // mounts
    const ms = rec.mYaw.length;
    for (let m = 0; m < ms; m++) {
      const a = v.aim[m] ?? 0;
      const ty = Math.abs(a) > Math.PI / 2 ? Math.PI : 0;
      const cy = rec.mYaw[m];
      const step = TURRET_YAW_RATE * dt;
      rec.mYaw[m] = cy < ty ? Math.min(ty, cy + step) : Math.max(ty, cy - step);
      const te = clampElev(ty === 0 ? a : wrapPi(Math.PI - a));
      const ce = rec.mElev[m];
      const es = ELEV_RATE * dt;
      rec.mElev[m] = ce < te ? Math.min(te, ce + es) : Math.max(te, ce - es);
    }
    // nodes
    const nodes = p.nodes;
    const M = rec.nodeM;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      _qa.copy(n.rest);
      _v.copy(n.pos);
      switch (n.kind) {
        case 'yaw':
          if (n.mount >= 0 && n.mount < ms) _qa.multiply(_q2.setFromAxisAngle(_AY, rec.mYaw[n.mount] * rec.yawSign));
          break;
        case 'pitch':
          if (n.mount >= 0 && n.mount < ms) _qa.multiply(_q2.setFromAxisAngle(_AZ, rec.mElev[n.mount]));
          break;
        case 'spin': {
          let a = rec.spinA[i] + n.spin * v.throttle * dt;
          if (a > TWO_PI) a -= TWO_PI * Math.floor(a / TWO_PI);
          rec.spinA[i] = a;
          _qa.multiply(_q2.setFromAxisAngle(n.axis, a));
          break;
        }
        case 'recoil': {
          const t = n.mount >= 0 ? v.fired[n.mount] ?? Infinity : Infinity;
          let k = 0;
          if (t < 0.045) k = t / 0.045;
          else if (t < 1.5) k = Math.exp(-(t - 0.045) * 5.5);
          if (k > 0) {
            // translate along node-local −X (rest rotation applied)
            _v.set(-n.recoil * k, 0, 0).applyQuaternion(n.rest).add(n.pos);
          }
          break;
        }
      }
      const parent = n.parent >= 0 ? M[n.parent] : _m;
      M[i].compose(_v, _qa, _one).premultiply(parent);
    }
    // instances
    const inst = rec.inst;
    const bl = rec.batch;
    const parts = p.parts;
    for (let i = 0; i < inst.length; i++) bl[i].mesh.setMatrixAt(inst[i], M[parts[i].node]);
    // hit flash + scorch colour
    const scorch = Math.min(0.72, Math.max(0, 1 - v.hpFrac) * 0.8);
    const flash = v.hurtT < 0.12 ? 1 - v.hurtT / 0.12 : 0;
    const key = Math.round(scorch * 50) * 100 + Math.round(flash * 24);
    if (key !== rec.colorKey) {
      rec.colorKey = key;
      const s = Math.round(scorch * 50) / 50;
      const f = Math.round(flash * 24) / 24;
      _col.setRGB(1 - s * 0.62 + f * 1.4, 1 - s * 0.66 + f * 1.05, 1 - s * 0.7 + f * 0.7);
      for (let i = 0; i < inst.length; i++) bl[i].mesh.setColorAt(inst[i], _col);
    }
  }

  // ───────────────────────────────────────── public API

  const api: UnitRendererExt = {
    group,
    sync(list: readonly UnitVisualState[], frame: FrameInfo): void {
      const t0 = performance.now();
      stamp++;
      let rotors = 0;
      visTris = 0;
      lodCount[0] = lodCount[1] = lodCount[2] = 0;
      const cam = frame.camera;
      _camPos.setFromMatrixPosition(cam.matrixWorld);
      // model extent / view height at distance d = size / (2 d tan(fov/2) / zoom)
      const invView = cam.zoom / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5));
      let rebinds = 0;
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        let rec = units.get(v.id);
        if (rec && (rec.type !== v.type || rec.team !== v.team)) {
          release(rec);
          rec = undefined;
        }
        if (!rec) {
          rec = createRec(v);
          units.set(v.id, rec);
          active.push(rec);
          if (lod < 2) queueLods(v.type, v.team);
        }
        rec.seen = stamp;
        if (!v.visible) {
          setHidden(rec, true);
          continue;
        }
        setHidden(rec, false);
        if (lod < 2) {
          const frac = (rec.prep.size * invView) / Math.max(1, _camPos.distanceTo(v.position));
          const w = lodForSize(frac, rec.lodWant);
          rec.lodWant = w < lod ? lod : w;
          if (rec.lodWant !== rec.prep.lod && rebinds < MAX_REBINDS) {
            const p = available(v.type, rec.lodWant);
            if (p !== rec.prep) {
              bindParts(rec, p);
              rebinds++;
            }
          }
        }
        updateUnit(rec, v, frame);
        visTris += rec.prep.triangles;
        lodCount[rec.prep.lod]++;
        rotors += rec.prep.rotors.length;
      }
      // remove units that are gone
      for (let i = active.length - 1; i >= 0; i--) {
        const rec = active[i];
        if (rec.seen !== stamp) {
          release(rec);
          active[i] = active[active.length - 1];
          active.pop();
        }
      }
      // rotor discs
      ensureRotorCap(rotors);
      const rm = rotorMesh!;
      const ra = rotorAlpha!;
      let n = 0;
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (!v.visible) continue;
        const rec = units.get(v.id);
        if (!rec || rec.prep.rotors.length === 0) continue;
        const a = Math.min(1, Math.max(0, (v.throttle - 0.35) / 0.5));
        if (a <= 0.01) continue;
        for (const r of rec.prep.rotors) {
          _m.multiplyMatrices(rec.nodeM[r.node], r.local);
          rm.setMatrixAt(n, _m);
          ra.setX(n, a * (r.radius < 0.5 ? 0.8 : 1));
          n++;
        }
      }
      rm.count = n;
      if (n > 0) {
        rm.instanceMatrix.needsUpdate = true;
        ra.needsUpdate = true;
      }
      (rotorMat.uniforms.uTime as THREE.IUniform<number>).value = frame.time;
      lastSyncMs = performance.now() - t0;
    },

    muzzleWorld(unitId, mount, index, outPos, outDir) {
      const rec = units.get(unitId);
      if (!rec || rec.hidden || !rec.initialized) return false;
      const list = rec.prep.muzzles[mount];
      if (!list || list.length === 0) return false;
      const l = list[((index % list.length) + list.length) % list.length];
      const M = rec.nodeM[l.node];
      outPos.copy(l.p).applyMatrix4(M);
      if (outDir) {
        if (l.d) outDir.copy(l.d).transformDirection(M);
        else outDir.set(0, 0, 0);
      }
      return true;
    },
    exhaustWorld(unitId, index, outPos, outDir) {
      const rec = units.get(unitId);
      if (!rec || !rec.initialized) return false;
      const l = rec.prep.exhausts[index];
      if (!l) return false;
      const M = rec.nodeM[l.node];
      outPos.copy(l.p).applyMatrix4(M);
      if (outDir) {
        if (l.d) outDir.copy(l.d).transformDirection(M);
        else outDir.set(0, 1, 0);
      }
      return true;
    },
    fireWorld(unitId, index, outPos) {
      const rec = units.get(unitId);
      if (!rec || !rec.initialized) return false;
      const f = rec.prep.fires;
      if (f.length === 0) return false;
      const l = f[((index % f.length) + f.length) % f.length];
      outPos.copy(l.p).applyMatrix4(rec.nodeM[l.node]);
      return true;
    },
    locatorCount(unitId, kind) {
      const rec = units.get(unitId);
      if (!rec) return 0;
      return kind === 'exhaust' ? rec.prep.exhausts.length : rec.prep.fires.length;
    },
    setLod(l: Lod) {
      if (l === lod) return;
      lod = l;
      for (const rec of active) {
        if (rec.lodWant < lod) rec.lodWant = lod;
        const p = available(rec.type, rec.lodWant);
        if (p === rec.prep) continue;
        const wasHidden = rec.hidden;
        rec.hidden = false;
        bindParts(rec, p);
        rec.hidden = false;
        if (wasHidden) setHidden(rec, true);
        if (lod < 2) queueLods(rec.type, rec.team);
      }
      for (const pl of pool.values()) {
        for (const rec of pl) destroyRec(rec);
        pl.length = 0;
      }
    },
    thumbnail(type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
      return renderThumbnail(deps.renderer, lib, env, type, team, width, height);
    },
    stats() {
      let inst = 0;
      let b = 0;
      for (const x of batchList) {
        if (x.mesh.visible) b++;
        inst += x.mesh.instanceCount;
      }
      return { batches: b, instances: inst, units: active.length, syncMs: lastSyncMs, triangles: visTris, lods: lodCount.join('/'), lodQueue: lodQueue.length };
    },
    prepare(types) {
      const list = types ?? (['patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier', 'attackSub', 'missileSub', 'helicopter', 'fighter', 'patrolPlane', 'bomber', 'drone'] as UnitTypeId[]);
      for (const t of list) {
        for (let l = lod; l <= 2; l++) {
          const p = prep(t, l as Lod);
          for (const team of [0, 1] as const) {
            queued.add(`${t}:${l}:${team}`);
            for (const part of p.parts) {
              const mat = lib.material(part.key, team);
              const g = part.geometry;
              geomId(batchFor(mat, g.attributes.position.count, g.index ? g.index.count : 0), g);
            }
          }
        }
      }
    },
    dispose() {
      disposed = true;
      lodQueue.length = 0;
      for (const b of batchList) {
        group.remove(b.mesh);
        b.mesh.dispose();
      }
      batchList.length = 0;
      batches.clear();
      units.clear();
      active.length = 0;
      pool.clear();
      if (rotorMesh) {
        group.remove(rotorMesh);
        rotorMesh.geometry.dispose();
        rotorMesh.dispose();
      }
      rotorGeo.dispose();
      rotorMat.dispose();
      disposeThumbs(deps.renderer);
    },
  };
  return api;
}

// ─────────────────────────────────────────────────────────────── thumbnail rendering

interface ThumbKit {
  scene: THREE.Scene;
  key: THREE.DirectionalLight;
  rim: THREE.DirectionalLight;
  fill: THREE.DirectionalLight;
  envTex: THREE.Texture;
  camera: THREE.PerspectiveCamera;
  out: THREE.ShaderMaterial;
  quad: THREE.Mesh;
  quadScene: THREE.Scene;
  quadCam: THREE.OrthographicCamera;
}
const thumbKits = new WeakMap<THREE.WebGLRenderer, ThumbKit>();
let thumbQueue: Promise<unknown> = Promise.resolve();

function thumbKit(renderer: THREE.WebGLRenderer): ThumbKit {
  let k = thumbKits.get(renderer);
  if (k) return k;
  const scene = new THREE.Scene();
  const pm = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const envTex = pm.fromScene(room, 0.035).texture;
  room.dispose();
  pm.dispose();
  scene.environment = envTex;
  scene.environmentIntensity = 0.75;
  const key = new THREE.DirectionalLight(0xfff2e0, 3.2);
  const rim = new THREE.DirectionalLight(0xd8e8ff, 2.2);
  const fill = new THREE.DirectionalLight(0xbfd2e6, 0.6);
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  scene.add(key, key.target, rim, rim.target, fill, fill.target);
  const camera = new THREE.PerspectiveCamera(22, 1, 0.05, 2000);
  const out = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uExposure: { value: 1 } },
    vertexShader: THUMB_VERT,
    fragmentShader: THUMB_FRAG,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), out);
  quad.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(quad);
  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  k = { scene, key, rim, fill, envTex, camera, out, quad, quadScene, quadCam };
  thumbKits.set(renderer, k);
  return k;
}

function disposeThumbs(renderer: THREE.WebGLRenderer): void {
  const k = thumbKits.get(renderer);
  if (!k) return;
  k.envTex.dispose();
  k.out.dispose();
  k.quad.geometry.dispose();
  thumbKits.delete(renderer);
}

/** Hero pose per domain: camera azimuth (from +Z toward +X), elevation, model roll, exposure. */
function heroPose(type: UnitTypeId): { az: number; el: number; roll: number; pitch: number; exposure: number } {
  if (type === 'attackSub' || type === 'missileSub') return { az: 0.62, el: 0.3, roll: 0, pitch: 0, exposure: 1.25 };
  if (type === 'helicopter') return { az: 0.7, el: 0.3, roll: 0.05, pitch: -0.04, exposure: 1.1 };
  if (AIR.has(type)) return { az: 0.68, el: 0.42, roll: 0.18, pitch: 0.03, exposure: 1.1 };
  return { az: 0.68, el: 0.36, roll: 0, pitch: 0, exposure: 1.05 };
}

function renderThumbnail(renderer: THREE.WebGLRenderer, lib: ModelLibrary, env: Environment, type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
  const job = thumbQueue.then(() => renderThumbnailNow(renderer, lib, env, type, team, width, height));
  thumbQueue = job.catch(() => undefined);
  return job;
}

async function renderThumbnailNow(renderer: THREE.WebGLRenderer, lib: ModelLibrary, env: Environment, type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
  const K = thumbKit(renderer);
  const desc = lib.get(type, 0);
  const pose = heroPose(type);
  const ORIGIN = new THREE.Vector3(0, 600, 0); // well above the sea: no underwater tint, negligible haze

  // model in rest pose (rotors at a pleasing angle) under a posed root
  const root = new THREE.Group();
  root.position.copy(ORIGIN);
  root.quaternion.setFromEuler(new THREE.Euler(pose.roll, 0, pose.pitch, 'YZX'));
  const mats: THREE.Matrix4[] = [];
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const meshes: THREE.Mesh[] = [];
  desc.nodes.forEach((n, i) => {
    const r = n.rotation ?? [0, 0, 0];
    q.setFromEuler(e.set(r[0], r[1], r[2], 'XYZ'));
    if (n.kind === 'spin') {
      const ax = new THREE.Vector3(...(n.axis ?? [0, 1, 0])).normalize();
      q.multiply(new THREE.Quaternion().setFromAxisAngle(ax, 0.35 + i * 0.7));
    }
    const local = new THREE.Matrix4().compose(new THREE.Vector3(...n.position), q, new THREE.Vector3(1, 1, 1));
    const M = n.parent >= 0 ? mats[n.parent].clone().multiply(local) : local;
    mats.push(M);
    for (const p of n.parts) {
      const mat = env.patchMaterial(lib.material(p.material, team));
      const mesh = new THREE.Mesh(p.geometry, mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(M);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      root.add(mesh);
      meshes.push(mesh);
    }
  });
  K.scene.add(root);
  root.updateMatrixWorld(true);

  // sample vertices (world space) for framing
  const samples: number[] = [];
  const tmp = new THREE.Vector3();
  let total = 0;
  for (const m of meshes) total += m.geometry.attributes.position.count;
  const stride = Math.max(1, Math.floor(total / 24000));
  for (const m of meshes) {
    const pos = m.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += stride) {
      tmp.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
      samples.push(tmp.x, tmp.y, tmp.z);
    }
  }
  const center = new THREE.Vector3();
  const bb = new THREE.Box3();
  for (let i = 0; i < samples.length; i += 3) bb.expandByPoint(tmp.set(samples[i], samples[i + 1], samples[i + 2]));
  bb.getCenter(center);
  const radius = bb.getSize(tmp).length() * 0.5;
  const cam = K.camera;
  cam.aspect = width / height;
  cam.fov = 20;
  const dir = new THREE.Vector3(Math.sin(pose.az) * Math.cos(pose.el), Math.sin(pose.el), Math.cos(pose.az) * Math.cos(pose.el));
  let dist = radius / Math.sin(THREE.MathUtils.degToRad(cam.fov * 0.5));
  const target = center.clone();
  const fill = 0.8;
  const ndc = new THREE.Vector3();
  for (let it = 0; it < 5; it++) {
    cam.position.copy(target).addScaledVector(dir, dist);
    cam.near = Math.max(0.01, dist - radius * 1.5);
    cam.far = dist + radius * 1.5;
    cam.lookAt(target);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < samples.length; i += 3) {
      ndc.set(samples[i], samples[i + 1], samples[i + 2]).project(cam);
      if (ndc.x < x0) x0 = ndc.x;
      if (ndc.x > x1) x1 = ndc.x;
      if (ndc.y < y0) y0 = ndc.y;
      if (ndc.y > y1) y1 = ndc.y;
    }
    const ex = (x1 - x0) / 2;
    const ey = (y1 - y0) / 2;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    // recentre (NDC offset → world along camera right / up at the target distance)
    const halfH = Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * dist;
    const halfW = halfH * cam.aspect;
    const right = tmp.set(1, 0, 0).applyQuaternion(cam.quaternion);
    target.addScaledVector(right, cx * halfW);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
    target.addScaledVector(up, cy * halfH);
    dist *= Math.max(ex, ey) / fill;
  }
  cam.position.copy(target).addScaledVector(dir, dist);
  cam.near = Math.max(0.01, dist - radius * 2);
  cam.far = dist + radius * 2;
  cam.lookAt(target);
  cam.updateProjectionMatrix();

  // studio lights relative to the camera: key from upper left-front, rim from behind, soft fill below
  const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion);
  const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
  K.key.position.copy(target).addScaledVector(camRight, -radius * 3).addScaledVector(camFwd, -radius * 2.2).add(new THREE.Vector3(0, radius * 4, 0));
  K.key.target.position.copy(target);
  K.rim.position.copy(target).addScaledVector(camRight, radius * 2.5).addScaledVector(camFwd, radius * 4).add(new THREE.Vector3(0, radius * 1.5, 0));
  K.rim.target.position.copy(target);
  K.fill.position.copy(target).addScaledVector(camFwd, -radius * 3).add(new THREE.Vector3(0, -radius * 2, 0));
  K.fill.target.position.copy(target);
  const shadows = renderer.shadowMap.enabled;
  K.key.castShadow = shadows;
  if (shadows) {
    const sc = K.key.shadow.camera;
    sc.left = -radius * 1.1;
    sc.right = radius * 1.1;
    sc.top = radius * 1.1;
    sc.bottom = -radius * 1.1;
    sc.near = 0.1;
    sc.far = radius * 12;
    sc.updateProjectionMatrix();
  }
  K.scene.updateMatrixWorld(true);

  // ── render (save + restore renderer state)
  const prevTarget = renderer.getRenderTarget();
  const prevClear = new THREE.Color();
  renderer.getClearColor(prevClear);
  const prevAlpha = renderer.getClearAlpha();
  const prevTone = renderer.toneMapping;
  const prevExposure = renderer.toneMappingExposure;
  const prevAuto = renderer.autoClear;
  const prevViewport = renderer.getViewport(new THREE.Vector4());
  const prevScissor = renderer.getScissor(new THREE.Vector4());
  const prevScissorTest = renderer.getScissorTest();
  const prevXr = renderer.xr.enabled;

  const ss = 2;
  const hdr = new THREE.WebGLRenderTarget(width * ss, height * ss, { type: THREE.HalfFloatType, samples: 4, colorSpace: THREE.LinearSRGBColorSpace });
  const ldr = new THREE.WebGLRenderTarget(width, height, { type: THREE.UnsignedByteType, depthBuffer: false });
  const pixels = new Uint8Array(width * height * 4);
  try {
    renderer.xr.enabled = false;
    renderer.autoClear = true;
    renderer.setScissorTest(false);
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(hdr);
    renderer.clear(true, true, true);
    renderer.render(K.scene, cam);
    K.out.uniforms.tSrc.value = hdr.texture;
    (K.out.uniforms.uTexel.value as THREE.Vector2).set(1 / (width * ss), 1 / (height * ss));
    K.out.uniforms.uExposure.value = pose.exposure;
    renderer.setRenderTarget(ldr);
    renderer.clear(true, false, false);
    renderer.render(K.quadScene, K.quadCam);
    renderer.readRenderTargetPixels(ldr, 0, 0, width, height, pixels);
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevAlpha);
    renderer.toneMapping = prevTone;
    renderer.toneMappingExposure = prevExposure;
    renderer.autoClear = prevAuto;
    renderer.setViewport(prevViewport);
    renderer.setScissor(prevScissor);
    renderer.setScissorTest(prevScissorTest);
    renderer.xr.enabled = prevXr;
    K.scene.remove(root);
    hdr.dispose();
    ldr.dispose();
    K.out.uniforms.tSrc.value = null;
  }

  // flip rows (GL origin bottom-left) into a canvas and encode PNG
  const row = width * 4;
  const flipped = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) flipped.set(pixels.subarray((height - 1 - y) * row, (height - y) * row), y * row);
  const img = new ImageData(flipped, width, height);
  if (typeof OffscreenCanvas !== 'undefined') {
    const oc = new OffscreenCanvas(width, height);
    oc.getContext('2d')!.putImageData(img, 0, 0);
    return oc.convertToBlob({ type: 'image/png' });
  }
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  c.getContext('2d')!.putImageData(img, 0, 0);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'));
}
