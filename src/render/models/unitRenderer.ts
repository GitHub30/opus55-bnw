/**
 * UnitRenderer (contract: src/render/contracts.ts) — draws every unit of the battle with GPU instancing on
 * the src/gpu WebGPU engine.
 *
 *   const units = createUnitRenderer(deps, lib, env);
 *   scene.add(units.group);
 *   units.prepare(types);                       // optional, behind the loading screen (builds every LOD)
 *   units.warm(true); await renderer.compile(scene, camera, hdr); units.warm(false);   // optional pipeline warm-up
 *   units.sync(visualStates, frame);            // every frame (no allocations)
 *   units.muzzleWorld(id, mount, i, pos, dir);  // locators from the same matrices
 *   units.setLod(q.modelLod);
 *   const png = await units.thumbnail('destroyer', 0, 512, 512);
 *
 * Draw model. Every model (type, LOD) is merged ONCE into a single indexed geometry (position, normal, uv +
 * `unitNode` = node index / node count / palette slot) with one index range ("group") per material slot.
 * All untextured opaque keys share one palette slot (see unitMaterials.ts), so a ship is ~8 draws, an
 * aircraft ~4. A batch = (type, LOD, team): one InstancedMesh over that geometry whose instance block holds
 * nodeCount entries per unit (world matrix + effect colour); its InstancedBufferGeometry view draws
 * `units` instances per group and the vertex hook fetches the vertex's node matrix
 * (instances[unit · nodeCount + node]). Draw calls = Σ material slots of the (type, LOD, team) batches in
 * view — independent of the unit count. Batches are refilled every frame from the visible units (dense,
 * no free lists), capacity doubles on demand; geometry is shared by both teams' batches.
 *
 * Per unit and frame: node world matrices from UnitVisualState (position, facing with a smooth 180° yaw
 * turn — fixed-wing aircraft follow their velocity through the sim's turn and bank; helicopters / ships turn
 * in ~0.8 s —, roll / pitch, per-mount turret yaw (0 or π at 120°/s) and barrel elevation, recoil (fast back,
 * slow return), spin nodes × throttle). Effect colour per unit: scorch from hpFrac, hit flash (hurtT < 0.12 s),
 * random seed → soot patches, embers and glow in the shader. Units outside the view (sphere swept along the
 * sun direction so off-screen shadow casters stay) are skipped. Rotor / propeller discs are translucent
 * radial-gradient discs in one InstancedMesh (visible at speed).
 *
 * LOD: setLod(l) sets the finest LOD allowed (quality preset). On top of that each unit picks a coarser LOD
 * from its on-screen size (model extent / view height: ≥ 0.5 → LOD0, ≥ 0.15 → LOD1, else LOD2, ±8 %
 * hysteresis). Coarser LODs are built in idle callbacks after a type first appears (or up front with prepare()).
 *
 * Thumbnails render off the game frame into their own targets (studio lighting: key sun with shadows, point
 * rim/fill lights, analytic studio reflections with the scene IBL switched off) and are read back as PNG.
 */
import {
  Box3,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  Euler,
  Float32BufferAttribute,
  FullscreenPass,
  Frustum,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  InstancedMesh,
  MathUtils,
  Matrix4,
  PerspectiveCamera,
  PointLight,
  Quaternion,
  RenderTarget,
  Scene,
  ShaderMaterial,
  Sphere,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  Vector2,
  Vector3,
  BufferAttribute,
  BufferGeometry,
  type Material,
  type Renderer,
} from '../../gpu';
import type { Team, UnitTypeId } from '../../game/ids';
import { UNIT_IDS } from '../../game/ids';
import { MOUNTS } from '../../game/mounts';
import type { Environment, FrameInfo, LocatorDesc, ModelDesc, ModelLibrary, RenderDeps, UnitRenderer, UnitVisualState } from '../contracts';
import { PALETTE_SLOTS, newPaletteTable, paletteEligible, paletteMaterial, thumbVariant, unitVariant, writePaletteEntry } from './unitMaterials';

type Lod = 0 | 1 | 2;

const AIR: ReadonlySet<UnitTypeId> = new Set(['helicopter', 'fighter', 'patrolPlane', 'bomber', 'drone']);
const FIXED_WING: ReadonlySet<UnitTypeId> = new Set(['fighter', 'patrolPlane', 'bomber', 'drone']);

const TURN_TIME = 0.8;
const TURRET_YAW_RATE = (120 * Math.PI) / 180;
const ELEV_RATE = 1.3;
const TWO_PI = Math.PI * 2;
/** The renderer copies at most this many instance entries per draw (Renderer MAX_INSTANCES_PER_DRAW). */
const MAX_ENTRIES = 16384;
/** Layer of the shadow caster proxies: no camera renders it, the shadow pass ignores layers. */
const SHADOW_LAYER = 30;

// ─────────────────────────────────────────────────────────────── prepared models

interface PNode {
  parent: number;
  kind: 'static' | 'yaw' | 'pitch' | 'spin' | 'recoil';
  mount: number;
  pos: Vector3;
  rest: Quaternion;
  axis: Vector3;
  spin: number;
  recoil: number;
}
interface PLoc {
  node: number;
  p: Vector3;
  d: Vector3 | null;
}
interface PRotor {
  node: number;
  radius: number;
  /** node-local transform of the unit disc (aligned to the spin axis, scaled to radius). */
  local: Matrix4;
}
interface Prepared {
  type: UnitTypeId;
  lod: Lod;
  desc: ModelDesc;
  nodes: PNode[];
  muzzles: PLoc[][];
  exhausts: PLoc[];
  fires: PLoc[];
  rotors: PRotor[];
  mounts: number;
  triangles: number;
  /** largest model extent (length / span / height) for screen-size LOD selection */
  size: number;
  /** bounding sphere radius around the model origin (culling) */
  radius: number;
}

function toLoc(l: LocatorDesc): PLoc {
  return {
    node: l.node,
    p: new Vector3(l.position[0], l.position[1], l.position[2]),
    d: l.direction ? new Vector3(l.direction[0], l.direction[1], l.direction[2]).normalize() : null,
  };
}

function prepare(desc: ModelDesc): Prepared {
  const nodes: PNode[] = [];
  const e = new Euler();
  const box = new Box3();
  desc.nodes.forEach((n) => {
    const r = n.rotation ?? [0, 0, 0];
    const rest = new Quaternion().setFromEuler(e.set(r[0], r[1], r[2], 'XYZ'));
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
      pos: new Vector3(n.position[0], n.position[1], n.position[2]),
      rest,
      axis: new Vector3(...(n.axis ?? [0, 1, 0])).normalize(),
      spin: n.spinSpeed ?? 0,
      recoil,
    });
  });
  const rotors: PRotor[] = (desc.rotors ?? []).map((r) => {
    const ax = nodes[r.node]?.axis ?? new Vector3(0, 1, 0);
    const q = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), ax);
    const local = new Matrix4().compose(new Vector3(), q, new Vector3(r.radius, r.radius, r.radius));
    return { node: r.node, radius: r.radius, local };
  });
  const b = desc.bounds;
  return {
    type: desc.id,
    lod: desc.lod,
    desc,
    nodes,
    muzzles: desc.muzzles.map((m) => m.map(toLoc)),
    exhausts: desc.exhausts.map(toLoc),
    fires: desc.fires.map(toLoc),
    rotors,
    size: Math.max(b.length, b.beam, b.height + b.draft, 0.5),
    radius: Math.hypot(b.length * 0.55, b.beam * 0.55, Math.max(b.height, b.draft) + 0.2) + 0.3,
    mounts: Math.max(MOUNTS[desc.id].length, desc.muzzles.length),
    triangles: desc.triangles,
  };
}

// ─────────────────────────────────────────────────────────────── merged model geometry

interface ModelGeo {
  key: string;
  /** node count = instance entries per unit */
  stride: number;
  position: BufferAttribute;
  normal: BufferAttribute;
  uv: BufferAttribute;
  unitNode: BufferAttribute;
  index: BufferAttribute;
  /** index ranges per material slot */
  groups: { start: number; count: number }[];
  /** material key of each slot; null = the palette slot */
  slotKeys: (string | null)[];
  /**
   * Index count of the leading "solid" slots (palette + opaque front-faced textured ones, no alpha test):
   * the shadow proxy draws that whole range with one depth-only draw; the remaining slots keep their own.
   */
  solidEnd: number;
  /** number of leading groups covered by solidEnd */
  solidGroups: number;
  /** largest model-space bounding sphere (for diagnostics) */
  vertices: number;
}

// ─────────────────────────────────────────────────────────────── batches

interface Batch {
  key: string;
  geo: ModelGeo;
  team: Team;
  mesh: InstancedMesh;
  view: InstancedBufferGeometry;
  /** shadow caster proxy (layer SHADOW_LAYER, never in the colour pass): solid range in one draw */
  shadow: InstancedMesh;
  shadowView: InstancedBufferGeometry;
  /** unit capacity */
  cap: number;
  /** units written this frame */
  n: number;
  matrices: Float32Array;
  colors: Float32Array;
  /** stamp of the last frame it held units (keeps the reset loop short) */
  used: number;
}

// ─────────────────────────────────────────────────────────────── unit records

interface UnitRec {
  id: number;
  type: UnitTypeId;
  team: Team;
  prep: Prepared;
  nodeM: Matrix4[];
  /** frame stamp of the last sync that listed this unit */
  seen: number;
  visible: boolean;
  seed: number;
  // facing / yaw
  yaw: number;
  yawBase: number;
  facing: 1 | -1;
  turnFrom: number;
  turnTo: number;
  turnT: number;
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
  scorch: number;
  flash: number;
  initialized: boolean;
  /** screen-size LOD wanted (hysteresis state); the bound LOD is prep.lod (≥ the global base LOD) */
  lodWant: Lod;
}

/** Screen-size LOD thresholds (model extent as a fraction of the view height): LOD0 above 0.5, LOD1 above 0.15. */
const LOD_TH = [0.5, 0.15];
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
const _camPos = new Vector3();
const _q = new Quaternion();
const _q2 = new Quaternion();
const _qa = new Quaternion();
const _v = new Vector3();
const _one = new Vector3(1, 1, 1);
const _m = new Matrix4();
const _vp = new Matrix4();
const _frustum = new Frustum();
const _sphere = new Sphere();
const _AX = new Vector3(1, 0, 0);
const _AY = new Vector3(0, 1, 0);
const _AZ = new Vector3(0, 0, 1);

const wrapPi = (a: number) => {
  a = (a + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
};
const ease = (t: number) => t * t * (3 - 2 * t);

// ─────────────────────────────────────────────────────────────── rotor discs

const ROTOR_WGSL = /* wgsl */ `
struct VIn { @builtin(instance_index) inst: u32, @location(0) position: vec3f }
struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) p: vec2f,
  @location(1) wp: vec3f,
  @location(2) @interpolate(flat) a: f32,
}
@vertex fn vs(in: VIn) -> VOut {
  let ii = instances[in.inst];
  let w = ii.model * vec4f(in.position, 1.0);
  var o: VOut;
  o.clip = frame.viewProj * w;
  o.p = in.position.xz;
  o.wp = w.xyz;
  o.a = ii.color.r;
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  if (clipDiscard(in.wp)) { discard; }
  let r = length(in.p);
  if (r > 1.0 || in.a < 0.002) { discard; }
  let ang = atan2(in.p.y, in.p.x);
  let body = 0.1 + 0.24 * smoothstep(0.15, 0.9, r);
  let tip = 0.1 * smoothstep(0.9, 0.95, r) * (1.0 - smoothstep(0.96, 0.995, r));
  let streak = 0.82 + 0.18 * sin(ang * 3.0 + frame.cameraPos.w * 0.7 + r * 9.0);
  let hubFade = smoothstep(0.06, 0.2, r);
  let a = in.a * (body * streak + tip) * hubFade * (1.0 - smoothstep(0.97, 1.0, r));
  // lit by the sky / sun a little so discs do not glow at night
  let light = 0.35 + 0.65 * saturate(frame.sunColor.w * frame.sunDir.y + 0.2);
  let col = mix(vec3f(0.075, 0.08, 0.085), vec3f(0.42, 0.4, 0.33), tip * 3.0) * light;
  return vec4f(envFog(col, in.wp), a);
}
`;

function rotorMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    name: 'rotorDisc',
    code: ROTOR_WGSL,
    attributes: ['position'],
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
  });
}

function rotorGeometry(): BufferGeometry {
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
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ─────────────────────────────────────────────────────────────── renderer

export interface UnitRendererStats {
  /** batches drawn ((type, LOD, team) with units in view) */
  batches: number;
  /** colour-pass draw calls of the unit batches (Σ material slots) */
  draws: number;
  /** draw calls per shadow cascade (one solid draw per batch + alpha-tested / double-sided slots) */
  shadowDraws: number;
  /** units drawn this frame */
  instances: number;
  units: number;
  syncMs: number;
  triangles: number;
  lods: string;
  lodQueue: number;
  culled: number;
}

export interface UnitRendererExt extends UnitRenderer {
  stats(): UnitRendererStats;
  /**
   * Optional warm-up (e.g. behind a loading screen): build every LOD from the current base LOD down to 2 for
   * the given types (default: all 13) with their merged geometry and both teams' materials (textures are
   * generated here). Without it, coarser screen-size LODs are built lazily in idle callbacks.
   */
  prepare(types?: readonly UnitTypeId[]): void;
  /**
   * Pipeline warm-up: while on, every prepared batch draws one invisible (zero-scale) unit so that
   * `await renderer.compile(scene, camera, hdrTarget)` builds its pipelines and uploads geometry / textures.
   * Turn it off afterwards (the next sync() also clears it).
   */
  warm(on: boolean): void;
  /** Debug: pin every unit to one LOD (built synchronously), ignoring screen size; null = automatic. */
  pinLod(l: Lod | null): void;
}

export function createUnitRenderer(deps: RenderDeps, lib: ModelLibrary, env: Environment): UnitRendererExt {
  const group = new Group();
  group.name = 'units';
  let lod: Lod = deps.quality.modelLod;
  let pinned: Lod | null = null;
  const prepCache = new Map<string, Prepared>();
  const geoCache = new Map<string, ModelGeo>();
  const batches = new Map<string, Batch>();
  const batchList: Batch[] = [];
  const units = new Map<number, UnitRec>();
  const active: UnitRec[] = [];
  let stamp = 0;
  let lastSyncMs = 0;
  let visTris = 0;
  let drawnUnits = 0;
  let culledUnits = 0;
  let warming = false;
  const lodCount = [0, 0, 0];
  let overflowWarned = false;

  // palette: one slot per untextured key, one table + material per team
  const palSlots = new Map<string, number>();
  const palEligible = new Map<string, boolean>();
  const palTables = [newPaletteTable(), newPaletteTable()];
  const palMats = [paletteMaterial(0, palTables[0]), paletteMaterial(1, palTables[1])];
  const palThumbMats: (Material | null)[] = [null, null];

  function isPalette(key: string): boolean {
    let e = palEligible.get(key);
    if (e === undefined) {
      e = paletteEligible(lib.material(key, 0)) && paletteEligible(lib.material(key, 1)) && palSlots.size < PALETTE_SLOTS;
      palEligible.set(key, e);
      if (e) {
        const slot = palSlots.size;
        palSlots.set(key, slot);
        writePaletteEntry(palTables[0], slot, lib.material(key, 0));
        writePaletteEntry(palTables[1], slot, lib.material(key, 1));
      }
    }
    return e;
  }

  // rotor discs (alpha in the instance colour's red channel)
  const rotorGeo = rotorGeometry();
  const rotorMat = rotorMaterial();
  let rotorCap = 0;
  let rotorMesh: InstancedMesh | null = null;
  const ensureRotorCap = (n: number) => {
    if (n <= rotorCap) return;
    const cap = Math.max(16, rotorCap * 2, n);
    if (!rotorMesh) {
      rotorMesh = new InstancedMesh(rotorGeo, rotorMat, cap);
      rotorMesh.frustumCulled = false;
      rotorMesh.renderOrder = 2;
      rotorMesh.name = 'rotorDiscs';
      group.add(rotorMesh);
    } else {
      const m = new Float32Array(cap * 16);
      m.set(rotorMesh.instanceMatrix.array as Float32Array);
      rotorMesh.instanceMatrix = new InstancedBufferAttribute(m, 16);
    }
    rotorMesh.instanceColor = new InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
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

  /** Merge every part of a model into one geometry (groups per material slot, palette slot first). */
  function modelGeo(p: Prepared): ModelGeo {
    const key = lodKey(p.type, p.lod);
    let g = geoCache.get(key);
    if (g) return g;
    const desc = p.desc;
    const stride = desc.nodes.length;
    const slotKeys: (string | null)[] = [];
    const slotOf = new Map<string, number>();
    const partsBySlot: { node: number; key: string; geometry: BufferGeometry }[][] = [];
    for (let ni = 0; ni < desc.nodes.length; ni++) {
      for (const part of desc.nodes[ni].parts) {
        const pal = isPalette(part.material);
        const sk = pal ? '#palette' : part.material;
        let s = slotOf.get(sk);
        if (s === undefined) {
          s = slotKeys.length;
          slotOf.set(sk, s);
          slotKeys.push(pal ? null : part.material);
          partsBySlot.push([]);
        }
        partsBySlot[s].push({ node: ni, key: part.material, geometry: part.geometry as unknown as BufferGeometry });
      }
    }
    // palette slot first (stable draw order), then the solid textured keys, then the ones that need their
    // own shadow draw (alpha-tested / transparent / double-sided), each group in order of appearance
    const rank = (i: number): number => (slotKeys[i] === null ? 0 : solidKey(slotKeys[i] as string) ? 1 : 2);
    const order = slotKeys.map((_, i) => i).sort((a, b) => rank(a) - rank(b) || a - b);
    let solidEnd = 0;
    let solidGroups = 0;
    let V = 0;
    let I = 0;
    for (const list of partsBySlot)
      for (const part of list) {
        V += part.geometry.attributes.position.count;
        I += part.geometry.index ? part.geometry.index.count : part.geometry.attributes.position.count;
      }
    const P = new Float32Array(V * 3);
    const N = new Float32Array(V * 3);
    const T = new Float32Array(V * 2);
    const U = new Uint16Array(V * 4);
    const IDX = V > 65535 ? new Uint32Array(I) : new Uint16Array(I);
    const groups: { start: number; count: number }[] = [];
    const keys: (string | null)[] = [];
    let vo = 0;
    let io = 0;
    for (const s of order) {
      const start = io;
      for (const part of partsBySlot[s]) {
        const geo = part.geometry;
        const pos = geo.attributes.position;
        const nv = pos.count;
        P.set((pos.array as Float32Array).subarray(0, nv * 3), vo * 3);
        const nrm = geo.attributes.normal;
        if (nrm) N.set((nrm.array as Float32Array).subarray(0, nv * 3), vo * 3);
        const uv = geo.attributes.uv;
        if (uv) T.set((uv.array as Float32Array).subarray(0, nv * 2), vo * 2);
        const palSlot = slotKeys[s] === null ? (palSlots.get(part.key) ?? 0) : 0;
        for (let i = 0; i < nv; i++) {
          const o = (vo + i) * 4;
          U[o] = part.node;
          U[o + 1] = stride;
          U[o + 2] = palSlot;
        }
        const ix = geo.index;
        if (ix) {
          const a = ix.array;
          for (let i = 0; i < ix.count; i++) IDX[io + i] = a[i] + vo;
          io += ix.count;
        } else {
          for (let i = 0; i < nv; i++) IDX[io + i] = vo + i;
          io += nv;
        }
        vo += nv;
      }
      groups.push({ start, count: io - start });
      keys.push(slotKeys[s]);
      if (rank(s) < 2) {
        solidEnd = io;
        solidGroups++;
      }
    }
    g = {
      key,
      stride,
      position: new BufferAttribute(P, 3),
      normal: new BufferAttribute(N, 3),
      uv: new BufferAttribute(T, 2),
      unitNode: new Uint16BufferAttribute(U, 4),
      index: IDX instanceof Uint32Array ? new Uint32BufferAttribute(IDX, 1) : new Uint16BufferAttribute(IDX, 1),
      groups,
      slotKeys: keys,
      solidEnd,
      solidGroups,
      vertices: V,
    };
    geoCache.set(key, g);
    return g;
  }

  /** Can this key's triangles join the single solid shadow draw (rendered with the palette material)? */
  function solidKey(key: string): boolean {
    const m = lib.material(key, 0);
    return !(m.alphaTest > 0) && !m.transparent && m.side === FrontSide;
  }

  function slotMaterial(key: string | null, team: Team): Material {
    return key === null ? palMats[team] : unitVariant(lib.material(key, team));
  }

  function makeView(geo: ModelGeo): InstancedBufferGeometry {
    const v = new InstancedBufferGeometry();
    v.setAttribute('position', geo.position);
    v.setAttribute('normal', geo.normal);
    v.setAttribute('uv', geo.uv);
    v.setAttribute('unitNode', geo.unitNode);
    v.setIndex(geo.index);
    geo.groups.forEach((gr, i) => v.addGroup(gr.start, gr.count, i));
    v.instanceCount = 0;
    return v;
  }

  /** Shadow proxy geometry: the solid range as one group (palette material), then the other slots. */
  function makeShadowView(geo: ModelGeo, team: Team): { view: InstancedBufferGeometry; mats: Material[] } {
    const v = new InstancedBufferGeometry();
    v.setAttribute('position', geo.position);
    v.setAttribute('normal', geo.normal);
    v.setAttribute('uv', geo.uv);
    v.setAttribute('unitNode', geo.unitNode);
    v.setIndex(geo.index);
    const mats: Material[] = [];
    if (geo.solidEnd > 0) {
      v.addGroup(0, geo.solidEnd, 0);
      mats.push(palMats[team]);
    }
    for (let i = geo.solidGroups; i < geo.groups.length; i++) {
      v.addGroup(geo.groups[i].start, geo.groups[i].count, mats.length);
      mats.push(slotMaterial(geo.slotKeys[i], team));
    }
    v.instanceCount = 0;
    return { view: v, mats };
  }

  function batchFor(p: Prepared, team: Team): Batch {
    const key = `${lodKey(p.type, p.lod)}:${team}`;
    let b = batches.get(key);
    if (b) return b;
    const geo = modelGeo(p);
    const view = makeView(geo);
    const mats = geo.slotKeys.map((k) => slotMaterial(k, team));
    const cap = 4;
    const mesh = new InstancedMesh(view, mats, cap * geo.stride);
    const matrices = mesh.instanceMatrix.array as Float32Array;
    const colors = new Float32Array(cap * geo.stride * 3);
    mesh.instanceColor = new InstancedBufferAttribute(colors, 3);
    mesh.name = `units:${key}`;
    mesh.castShadow = false; // the proxy below casts
    mesh.receiveShadow = true;
    mesh.frustumCulled = false; // per-unit culling in sync()
    mesh.count = 0;
    mesh.visible = false;
    group.add(mesh);
    const sv = makeShadowView(geo, team);
    const shadow = new InstancedMesh(sv.view, sv.mats, cap * geo.stride);
    shadow.instanceMatrix = mesh.instanceMatrix;
    shadow.instanceColor = mesh.instanceColor;
    shadow.name = `units:${key}:shadow`;
    shadow.layers.set(SHADOW_LAYER);
    shadow.castShadow = true;
    shadow.receiveShadow = false;
    shadow.frustumCulled = false;
    shadow.count = 0;
    shadow.visible = false;
    group.add(shadow);
    b = { key, geo, team, mesh, view, shadow, shadowView: sv.view, cap, n: 0, matrices, colors, used: 0 };
    batches.set(key, b);
    batchList.push(b);
    return b;
  }

  function growBatch(b: Batch, need: number): void {
    const stride = b.geo.stride;
    const cap = Math.min(Math.max(b.cap * 2, need), Math.floor(MAX_ENTRIES / stride));
    if (cap <= b.cap) return;
    const m = new Float32Array(cap * stride * 16);
    m.set(b.matrices);
    const c = new Float32Array(cap * stride * 3);
    c.set(b.colors);
    b.matrices = m;
    b.colors = c;
    b.mesh.instanceMatrix = new InstancedBufferAttribute(m, 16);
    b.mesh.instanceColor = new InstancedBufferAttribute(c, 3);
    b.shadow.instanceMatrix = b.mesh.instanceMatrix;
    b.shadow.instanceColor = b.mesh.instanceColor;
    b.cap = cap;
  }

  /** Append a unit's node matrices + effect colour to its batch (returns false when the batch is full). */
  function emit(rec: UnitRec): boolean {
    const b = batchFor(rec.prep, rec.team);
    if (b.n >= b.cap) {
      growBatch(b, b.n + 1);
      if (b.n >= b.cap) {
        if (!overflowWarned) console.warn(`[units] batch ${b.key} is full (${b.cap} units)`);
        overflowWarned = true;
        return false;
      }
    }
    const stride = b.geo.stride;
    const base = b.n * stride;
    const M = rec.nodeM;
    const mats = b.matrices;
    const cols = b.colors;
    const nn = Math.min(stride, M.length);
    for (let j = 0; j < nn; j++) {
      const e = M[j].elements;
      const o = (base + j) * 16;
      for (let k = 0; k < 16; k++) mats[o + k] = e[k];
      const c = (base + j) * 3;
      cols[c] = rec.scorch;
      cols[c + 1] = rec.flash;
      cols[c + 2] = rec.seed;
    }
    b.n++;
    b.used = stamp;
    return true;
  }

  function finalizeBatches(): void {
    for (let i = 0; i < batchList.length; i++) {
      const b = batchList[i];
      let n = b.n;
      if (warming && n === 0) {
        // one zero-scale unit far below the sea: pipelines + uploads happen, nothing is visible
        const stride = b.geo.stride;
        b.matrices.fill(0, 0, stride * 16);
        for (let j = 0; j < stride; j++) {
          b.matrices[j * 16 + 13] = -1e4;
          b.matrices[j * 16 + 15] = 1;
        }
        b.colors.fill(0, 0, stride * 3);
        n = 1;
      }
      b.mesh.count = b.shadow.count = n * b.geo.stride;
      b.view.instanceCount = b.shadowView.instanceCount = n;
      b.mesh.visible = b.shadow.visible = n > 0;
    }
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
    if (job.l >= lod) batchFor(prep(job.type, job.l), job.team);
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
  function available(type: UnitTypeId, team: Team, want: Lod): Prepared {
    for (let l = want; l > lod; l--) {
      const p = prepCache.get(lodKey(type, l as Lod));
      if (p && batches.has(`${lodKey(type, l as Lod)}:${team}`)) return p;
    }
    return prep(type, lod);
  }

  function bind(rec: UnitRec, p: Prepared): void {
    rec.prep = p;
    while (rec.nodeM.length < p.nodes.length) rec.nodeM.push(new Matrix4());
    if (rec.nodeM.length > p.nodes.length) rec.nodeM.length = p.nodes.length;
    if (rec.spinA.length !== p.nodes.length) {
      const s = new Float32Array(p.nodes.length);
      s.set(rec.spinA.subarray(0, Math.min(s.length, rec.spinA.length)));
      rec.spinA = s;
    }
    if (rec.mYaw.length !== p.mounts) {
      rec.mYaw = new Float32Array(p.mounts);
      rec.mElev = new Float32Array(p.mounts);
      rec.initialized = false;
    }
  }

  function createRec(v: UnitVisualState): UnitRec {
    const rec: UnitRec = {
      id: v.id,
      type: v.type,
      team: v.team,
      prep: prep(v.type, lod),
      nodeM: [],
      seen: 0,
      visible: false,
      seed: (((v.id * 0.6180339887) % 1) + 1) % 1,
      yaw: 0,
      yawBase: 0,
      facing: 1,
      turnFrom: 0,
      turnTo: 0,
      turnT: 1,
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
      scorch: 0,
      flash: 0,
      initialized: false,
      lodWant: lod,
    };
    bind(rec, rec.prep);
    batchFor(rec.prep, rec.team);
    return rec;
  }

  // ───────────────────────────────────────── per-unit animation

  function initState(rec: UnitRec, v: UnitVisualState, time: number): void {
    rec.facing = v.facing;
    rec.yawBase = v.facing === 1 ? 0 : Math.PI;
    rec.yaw = rec.yawBase;
    rec.turnT = 1;
    rec.turnFrom = rec.turnTo = rec.yaw;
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
          const t = n.mount >= 0 ? (v.fired[n.mount] ?? Infinity) : Infinity;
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
    // battle damage + hit flash (decoded by the unit shader extension)
    // 0.95 exactly only at 0 hp: the shader reads that as a wreck (lights out)
    rec.scorch = Math.min(1, Math.max(0, 1 - v.hpFrac) * 0.95);
    rec.flash = v.hurtT < 0.12 ? 1 - v.hurtT / 0.12 : 0;
  }

  /** In the view, or its shadow may be (sphere swept away from the sun until it reaches the sea). */
  function inView(rec: UnitRec, pos: Vector3): boolean {
    const r = rec.prep.radius;
    _sphere.center.copy(pos);
    _sphere.radius = r;
    if (_frustum.intersectsSphere(_sphere)) return true;
    if (!deps.quality.shadows) return false;
    const sd = env.sunDirection;
    if (sd.y <= 0.05) return false;
    const L = Math.min(160, Math.max(0, (pos.y + r) / Math.max(sd.y, 0.2)));
    for (let k = 1; k <= 3; k++) {
      _sphere.center.copy(pos).addScaledVector(sd, (-L * k) / 3);
      _sphere.radius = r + (L * 0.2) / 3;
      if (_frustum.intersectsSphere(_sphere)) return true;
    }
    return false;
  }

  // ───────────────────────────────────────── public API

  const api: UnitRendererExt = {
    group,
    sync(list: readonly UnitVisualState[], frame: FrameInfo): void {
      const t0 = performance.now();
      stamp++;
      warming = false;
      let rotors = 0;
      visTris = 0;
      drawnUnits = 0;
      culledUnits = 0;
      lodCount[0] = lodCount[1] = lodCount[2] = 0;
      for (let i = 0; i < batchList.length; i++) batchList[i].n = 0;
      const cam = frame.camera;
      cam.updateMatrixWorld();
      _camPos.setFromMatrixPosition(cam.matrixWorld);
      _vp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      _frustum.setFromProjectionMatrix(_vp);
      // model extent / view height at distance d = size / (2 d tan(fov/2) / zoom)
      const invView = cam.zoom / (2 * Math.tan(MathUtils.degToRad(cam.fov) * 0.5));
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        let rec = units.get(v.id);
        if (rec && (rec.type !== v.type || rec.team !== v.team)) {
          units.delete(rec.id);
          const k = active.indexOf(rec);
          if (k >= 0) active.splice(k, 1);
          rec = undefined;
        }
        if (!rec) {
          rec = createRec(v);
          units.set(v.id, rec);
          active.push(rec);
          if (lod < 2) queueLods(v.type, v.team);
        }
        rec.seen = stamp;
        rec.visible = v.visible;
        if (!v.visible) continue;
        if (pinned !== null) {
          if (rec.prep.lod !== pinned) bind(rec, prep(v.type, pinned));
        } else if (lod < 2) {
          const frac = (rec.prep.size * invView) / Math.max(1, _camPos.distanceTo(v.position));
          const w = lodForSize(frac, rec.lodWant);
          rec.lodWant = w < lod ? lod : w;
          if (rec.lodWant !== rec.prep.lod) {
            const p = available(v.type, v.team, rec.lodWant);
            if (p !== rec.prep) bind(rec, p);
          }
        } else if (rec.prep.lod !== lod) bind(rec, prep(v.type, lod));
        updateUnit(rec, v, frame);
        if (!inView(rec, v.position)) {
          culledUnits++;
          continue;
        }
        if (!emit(rec)) continue;
        drawnUnits++;
        visTris += rec.prep.triangles;
        lodCount[rec.prep.lod]++;
        rotors += rec.prep.rotors.length;
      }
      // forget units that are gone
      for (let i = active.length - 1; i >= 0; i--) {
        const rec = active[i];
        if (rec.seen !== stamp) {
          units.delete(rec.id);
          active[i] = active[active.length - 1];
          active.pop();
        }
      }
      finalizeBatches();
      // rotor discs
      ensureRotorCap(rotors);
      const rm = rotorMesh!;
      const rArr = rm.instanceMatrix.array as Float32Array;
      const rCol = rm.instanceColor!.array as Float32Array;
      let n = 0;
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (!v.visible) continue;
        const rec = units.get(v.id);
        if (!rec || rec.prep.rotors.length === 0) continue;
        const a = Math.min(1, Math.max(0, (v.throttle - 0.35) / 0.5));
        if (a <= 0.01) continue;
        for (const r of rec.prep.rotors) {
          if (n >= rotorCap) break;
          _m.multiplyMatrices(rec.nodeM[r.node], r.local);
          const e = _m.elements;
          for (let k = 0; k < 16; k++) rArr[n * 16 + k] = e[k];
          rCol[n * 3] = a * (r.radius < 0.5 ? 0.8 : 1);
          n++;
        }
      }
      rm.count = n;
      rm.visible = n > 0;
      lastSyncMs = performance.now() - t0;
    },

    muzzleWorld(unitId, mount, index, outPos, outDir) {
      const rec = units.get(unitId);
      if (!rec || !rec.visible || !rec.initialized) return false;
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
    pinLod(l: Lod | null) {
      pinned = l;
    },
    setLod(l: Lod) {
      if (l === lod) return;
      lod = l;
      for (const rec of active) {
        if (rec.lodWant < lod) rec.lodWant = lod;
        const p = available(rec.type, rec.team, rec.lodWant);
        if (p !== rec.prep) bind(rec, p);
        if (lod < 2) queueLods(rec.type, rec.team);
      }
    },
    thumbnail(type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
      return renderThumbnail(deps, thumbSource, type, team, width, height);
    },
    stats() {
      let b = 0;
      let draws = 0;
      let shadowDraws = 0;
      for (const x of batchList) {
        if (!x.mesh.visible) continue;
        b++;
        draws += x.geo.groups.length;
        shadowDraws += x.shadowView.groups.length;
      }
      return {
        batches: b,
        draws,
        shadowDraws,
        instances: drawnUnits,
        units: active.length,
        syncMs: lastSyncMs,
        triangles: visTris,
        lods: lodCount.join('/'),
        lodQueue: lodQueue.length,
        culled: culledUnits,
      };
    },
    prepare(types) {
      const list = types ?? UNIT_IDS;
      for (const t of list) {
        for (let l = lod; l <= 2; l++) {
          const p = prep(t, l as Lod);
          for (const team of [0, 1] as const) {
            queued.add(`${t}:${l}:${team}`);
            batchFor(p, team);
          }
        }
      }
    },
    warm(on: boolean) {
      warming = on;
      finalizeBatches();
    },
    dispose() {
      disposed = true;
      lodQueue.length = 0;
      for (const b of batchList) {
        group.remove(b.mesh, b.shadow);
        b.mesh.dispose();
        b.shadow.dispose();
        b.view.dispose();
        b.shadowView.dispose();
      }
      for (const g of geoCache.values()) {
        // the shared attributes are freed with any view geometry that referenced them
        void g;
      }
      batchList.length = 0;
      batches.clear();
      geoCache.clear();
      units.clear();
      active.length = 0;
      if (rotorMesh) {
        group.remove(rotorMesh);
        rotorMesh.dispose();
      }
      rotorGeo.dispose();
      rotorMat.dispose();
      for (const m of palMats) m.dispose();
      for (const m of palThumbMats) m?.dispose();
      disposeThumbs(deps.renderer);
    },
  };

  /** What the thumbnail renderer needs from this instance. */
  const thumbSource: ThumbSource = {
    lib,
    geo: (type) => modelGeo(prep(type, 0)),
    prep: (type) => prep(type, 0),
    material: (key, team) => {
      const base = slotMaterial(key, team);
      return thumbVariant(base, () => {
        let m = palThumbMats[team];
        if (!m) palThumbMats[team] = m = paletteMaterial(team, palTables[team], true);
        return m;
      });
    },
  };
  return api;
}

// ─────────────────────────────────────────────────────────────── thumbnail rendering

interface ThumbSource {
  lib: ModelLibrary;
  geo(type: UnitTypeId): ModelGeo;
  prep(type: UnitTypeId): Prepared;
  material(key: string | null, team: Team): Material;
}

interface ThumbKit {
  scene: Scene;
  key: DirectionalLight;
  rim: PointLight;
  fill: PointLight;
  camera: PerspectiveCamera;
  out: FullscreenPass;
}
const thumbKits = new WeakMap<Renderer, ThumbKit>();
let thumbQueue: Promise<unknown> = Promise.resolve();

const THUMB_WGSL = /* wgsl */ `
fn rrtOdt(v: vec3f) -> vec3f {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
fn aces(c0: vec3f) -> vec3f {
  let inM = mat3x3f(vec3f(0.59719, 0.07600, 0.02840), vec3f(0.35458, 0.90834, 0.13383), vec3f(0.04823, 0.01566, 0.83777));
  let outM = mat3x3f(vec3f(1.60475, -0.10208, -0.00327), vec3f(-0.53108, 1.10813, -0.07276), vec3f(-0.07367, -0.00605, 1.07602));
  var c = c0 * (u.exposure / 0.6);
  c = outM * rrtOdt(inM * c);
  return clamp(c, vec3f(0.0), vec3f(1.0));
}
fn toSRGB(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  // 2× supersampled source: 4 bilinear taps = 4×4 box over the output pixel footprint
  let t = u.texel;
  var s = textureSampleLevel(src, src_s, in.uv + t * vec2f(-0.5, -0.5), 0.0);
  s += textureSampleLevel(src, src_s, in.uv + t * vec2f(0.5, -0.5), 0.0);
  s += textureSampleLevel(src, src_s, in.uv + t * vec2f(-0.5, 0.5), 0.0);
  s += textureSampleLevel(src, src_s, in.uv + t * vec2f(0.5, 0.5), 0.0);
  s *= 0.25;
  let a = clamp(s.a, 0.0, 1.0);
  let c = select(vec3f(0.0), s.rgb / max(a, 1e-4), a > 1e-4);
  return vec4f(toSRGB(aces(c)), a);
}
`;

function thumbKit(renderer: Renderer): ThumbKit {
  let k = thumbKits.get(renderer);
  if (k) return k;
  const scene = new Scene();
  const key = new DirectionalLight(0xfff2e0, 3.2);
  key.castShadow = true;
  // rim / fill as distant non-decaying point lights (the renderer has one directional light: the sun)
  const rim = new PointLight(0xd8e8ff, 2.4, 0, 0);
  const fill = new PointLight(0xbfd2e6, 0.55, 0, 0);
  scene.add(key, key.target, rim, fill);
  const camera = new PerspectiveCamera(20, 1, 0.05, 2000);
  const out = new FullscreenPass(renderer.device, renderer.resources, {
    name: 'unit-thumb',
    uniforms: { src: { value: null, type: 'texture_2d' }, texel: { value: new Vector2() }, exposure: { value: 1 } },
    fragment: THUMB_WGSL,
  });
  k = { scene, key, rim, fill, camera, out };
  thumbKits.set(renderer, k);
  return k;
}

function disposeThumbs(renderer: Renderer): void {
  const k = thumbKits.get(renderer);
  if (!k) return;
  k.out.dispose();
  thumbKits.delete(renderer);
}

/** Hero pose per domain: camera azimuth (from +Z toward +X), elevation, model roll, exposure. */
function heroPose(type: UnitTypeId): { az: number; el: number; roll: number; pitch: number; exposure: number } {
  if (type === 'attackSub' || type === 'missileSub') return { az: 0.62, el: 0.3, roll: 0, pitch: 0, exposure: 1.25 };
  if (type === 'helicopter') return { az: 0.7, el: 0.3, roll: 0.05, pitch: -0.04, exposure: 1.1 };
  if (AIR.has(type)) return { az: 0.68, el: 0.42, roll: 0.18, pitch: 0.03, exposure: 1.1 };
  return { az: 0.68, el: 0.36, roll: 0, pitch: 0, exposure: 1.05 };
}

function renderThumbnail(deps: RenderDeps, src: ThumbSource, type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
  // queued (one at a time) and always started from a fresh task: never inside a frame being recorded
  const job = thumbQueue.then(() => new Promise<void>((r) => setTimeout(r, 0))).then(() => renderThumbnailNow(deps, src, type, team, width, height));
  thumbQueue = job.catch(() => undefined);
  return job;
}

async function renderThumbnailNow(deps: RenderDeps, src: ThumbSource, type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob> {
  const renderer = deps.renderer;
  const K = thumbKit(renderer);
  const p = src.prep(type);
  const geo = src.geo(type);
  const desc = p.desc;
  const pose = heroPose(type);
  const ORIGIN = new Vector3(0, 600, 0); // well above the sea: no underwater tint, no waterline wetness

  // model in rest pose (rotors at a pleasing angle) under a posed root
  const root = new Matrix4().compose(ORIGIN, new Quaternion().setFromEuler(new Euler(pose.roll, 0, pose.pitch, 'YZX')), new Vector3(1, 1, 1));
  const mats: Matrix4[] = [];
  const q = new Quaternion();
  const e = new Euler();
  desc.nodes.forEach((n, i) => {
    const r = n.rotation ?? [0, 0, 0];
    q.setFromEuler(e.set(r[0], r[1], r[2], 'XYZ'));
    if (n.kind === 'spin') {
      const ax = new Vector3(...(n.axis ?? [0, 1, 0])).normalize();
      q.multiply(new Quaternion().setFromAxisAngle(ax, 0.35 + i * 0.7));
    }
    const local = new Matrix4().compose(new Vector3(...n.position), q, new Vector3(1, 1, 1));
    mats.push(n.parent >= 0 ? mats[n.parent].clone().multiply(local) : root.clone().multiply(local));
  });
  const view = new InstancedBufferGeometry();
  view.setAttribute('position', geo.position);
  view.setAttribute('normal', geo.normal);
  view.setAttribute('uv', geo.uv);
  view.setAttribute('unitNode', geo.unitNode);
  view.setIndex(geo.index);
  geo.groups.forEach((gr, i) => view.addGroup(gr.start, gr.count, i));
  view.instanceCount = 1;
  const mesh = new InstancedMesh(
    view,
    geo.slotKeys.map((k) => src.material(k, team)),
    geo.stride,
  );
  mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(geo.stride * 3), 3); // no scorch / flash
  for (let i = 0; i < geo.stride; i++) mesh.setMatrixAt(i, mats[i]);
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  K.scene.add(mesh);

  // sample vertices (world space) for framing
  const samples: number[] = [];
  const tmp = new Vector3();
  const pos = geo.position.array as Float32Array;
  const un = geo.unitNode.array as Uint16Array;
  const stride = Math.max(1, Math.floor(geo.vertices / 24000));
  for (let i = 0; i < geo.vertices; i += stride) {
    tmp.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).applyMatrix4(mats[un[i * 4]]);
    samples.push(tmp.x, tmp.y, tmp.z);
  }
  const center = new Vector3();
  const bb = new Box3();
  for (let i = 0; i < samples.length; i += 3) bb.expandByPoint(tmp.set(samples[i], samples[i + 1], samples[i + 2]));
  bb.getCenter(center);
  const radius = bb.getSize(tmp).length() * 0.5;
  const cam = K.camera;
  cam.aspect = width / height;
  cam.fov = 20;
  const dir = new Vector3(Math.sin(pose.az) * Math.cos(pose.el), Math.sin(pose.el), Math.cos(pose.az) * Math.cos(pose.el));
  let dist = radius / Math.sin(MathUtils.degToRad(cam.fov * 0.5));
  const target = center.clone();
  const fill = 0.8;
  const ndc = new Vector3();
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
    const halfH = Math.tan(MathUtils.degToRad(cam.fov * 0.5)) * dist;
    const halfW = halfH * cam.aspect;
    target.addScaledVector(tmp.set(1, 0, 0).applyQuaternion(cam.quaternion), cx * halfW);
    target.addScaledVector(tmp.set(0, 1, 0).applyQuaternion(cam.quaternion), cy * halfH);
    dist *= Math.max(ex, ey) / fill;
  }
  cam.position.copy(target).addScaledVector(dir, dist);
  cam.near = Math.max(0.01, dist - radius * 2);
  cam.far = dist + radius * 6; // extra depth keeps the single shadow cascade's fade-out behind the model
  cam.lookAt(target);
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);

  // studio lights relative to the camera: key from upper left-front, rim from behind, soft fill below
  const camRight = new Vector3(1, 0, 0).applyQuaternion(cam.quaternion);
  const camFwd = new Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
  K.key.position.copy(target).addScaledVector(camRight, -radius * 3).addScaledVector(camFwd, -radius * 2.2).add(new Vector3(0, radius * 4, 0));
  K.key.target.position.copy(target);
  const far = radius * 60;
  K.rim.position.copy(target).addScaledVector(camRight, far * 0.5).addScaledVector(camFwd, far * 0.8).add(new Vector3(0, far * 0.3, 0));
  K.fill.position.copy(target).addScaledVector(camFwd, -far * 0.75).add(new Vector3(0, -far * 0.5, 0));
  K.scene.updateMatrixWorld();

  // ── render: own encoder (fresh task, outside the game frame), own shadow cascade, IBL off
  const S = renderer.shadows;
  const saved = { cascades: S.cascades, maxDistance: S.maxDistance, casterReach: S.casterReach, lambda: S.lambda, env: renderer.environmentIntensity };
  const ss = 2;
  const hdr = new RenderTarget(width * ss, height * ss, { formats: ['rgba16float'], depth: 'depth32float', samples: 4, label: 'thumb.hdr' });
  const ldr = new RenderTarget(width, height, { formats: ['rgba8unorm'], label: 'thumb.ldr' });
  let pixels: Uint8Array;
  try {
    S.cascades = 1;
    S.maxDistance = cam.far;
    S.casterReach = radius * 4;
    S.lambda = 0;
    renderer.environmentIntensity = 0;
    renderer.prepareShadows(K.scene, cam);
    renderer.render(K.scene, cam, { target: hdr, clearColor: null, clearAlpha: 0, transparent: false });
    K.out.uniforms.src.value = hdr.texture;
    (K.out.uniforms.texel.value as Vector2).set(1 / (width * ss), 1 / (height * ss));
    K.out.uniforms.exposure.value = pose.exposure;
    K.out.render(ldr, { encoder: renderer.encoder });
    pixels = await renderer.readPixels(ldr, 0, 0, width, height);
  } finally {
    S.cascades = saved.cascades;
    S.maxDistance = saved.maxDistance;
    S.casterReach = saved.casterReach;
    S.lambda = saved.lambda;
    renderer.environmentIntensity = saved.env;
    K.scene.remove(mesh);
    view.dispose();
    hdr.dispose();
    ldr.dispose();
    K.out.uniforms.src.value = null;
  }

  // rows are already top to bottom (WebGPU origin): straight into a canvas → PNG
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.set(pixels.subarray(0, rgba.length));
  const img = new ImageData(rgba, width, height);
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
