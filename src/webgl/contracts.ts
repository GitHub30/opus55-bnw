/**
 * Rendering CONTRACTS between the integration layer (src/app, src/render/engine.ts) and the
 * visual modules: environment (src/render/env), unit models (src/render/models),
 * fortresses (src/render/fortress) and effects (src/render/fx).
 *
 * Every visual module is created with a RenderDeps object and must work standalone in a sandbox page
 * (dev/*.html) using src/render/engine.ts + src/render/stubs.ts.
 */
import type * as THREE from 'three';
import type { EnvPresetId, FortressTurretKind, ProjectileKind, Team, UnitTypeId } from '../game/ids';
import type { ProjectileState } from '../game/types';

// ─────────────────────────────────────────────────────────────────────────────── quality

export type QualityLevel = 'low' | 'medium' | 'high' | 'ultra';

export interface QualitySettings {
  level: QualityLevel;
  /** Upper bound for renderer pixel ratio (min(devicePixelRatio, this)). */
  maxPixelRatio: number;
  shadows: boolean;
  shadowMapSize: number;
  /** Planar reflections of ships/explosions in the ocean. */
  reflections: boolean;
  /** Multiplier for ocean mesh density / wave count. */
  oceanDetail: number;
  /** Volumetric-looking cloud layer. */
  clouds: boolean;
  /** Underwater light shafts + caustics. */
  underwaterFx: boolean;
  /** Max live particles. */
  particleBudget: number;
  /** Preferred model LOD (0 = highest detail). */
  modelLod: 0 | 1 | 2;
  bloom: boolean;
  /** MSAA samples on the HDR target (0 = off → SMAA is used when `smaa`). */
  msaa: 0 | 2 | 4;
  smaa: boolean;
  /** Vignette / grain / grade pass. */
  grade: boolean;
  /** Minimum render pixel ratio (supersampling on low-DPI screens): max(devicePixelRatio, this), capped by maxPixelRatio. */
  supersample?: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualitySettings> = {
  low: {
    level: 'low', maxPixelRatio: 1, shadows: false, shadowMapSize: 1024, reflections: false,
    oceanDetail: 0.5, clouds: false, underwaterFx: false, particleBudget: 2500, modelLod: 2,
    bloom: false, msaa: 0, smaa: false, grade: false,
  },
  medium: {
    level: 'medium', maxPixelRatio: 1.25, shadows: true, shadowMapSize: 1024, reflections: false,
    oceanDetail: 0.75, clouds: true, underwaterFx: true, particleBudget: 5000, modelLod: 1,
    bloom: true, msaa: 0, smaa: true, grade: true,
  },
  high: {
    level: 'high', maxPixelRatio: 1.75, shadows: true, shadowMapSize: 2048, reflections: true,
    oceanDetail: 1, clouds: true, underwaterFx: true, particleBudget: 9000, modelLod: 0,
    bloom: true, msaa: 0, smaa: true, grade: true,
  },
  ultra: {
    level: 'ultra', maxPixelRatio: 2, shadows: true, shadowMapSize: 4096, reflections: true,
    oceanDetail: 1.35, clouds: true, underwaterFx: true, particleBudget: 14000, modelLod: 0,
    bloom: true, msaa: 4, smaa: false, grade: true, supersample: 1.5,
  },
};

// ─────────────────────────────────────────────────────────────────────────────── frame

export interface FrameInfo {
  /** Seconds since start (render clock, keeps running while the sim is paused). */
  time: number;
  /** Seconds since previous frame (clamped to 0.1). */
  dt: number;
  camera: THREE.PerspectiveCamera;
}

export interface RenderDeps {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: QualitySettings;
}

// ─────────────────────────────────────────────────────────────────────────────── environment

/**
 * src/render/env/index.ts must export:
 *   export function createEnvironment(deps: RenderDeps, preset: EnvPresetId): Environment
 */
export interface Environment {
  /** Root group (sky dome, clouds, ocean surface, seabed, underwater light shafts…). Added to scene by createEnvironment. */
  readonly group: THREE.Group;
  /** Shadow-casting sun (or moon at night). Its target/shadow camera follow the view in update(). */
  readonly sun: THREE.DirectionalLight;
  /** Normalized direction from the scene toward the sun/moon. */
  readonly sunDirection: THREE.Vector3;
  readonly preset: EnvPresetId;
  /** Recommended renderer.toneMappingExposure for the current preset (integration applies it). */
  readonly exposure: number;
  /** Recommended bloom strength for the preset (night/dusk glow more). */
  readonly bloomStrength: number;

  setPreset(id: EnvPresetId): void;
  setQuality(q: QualitySettings): void;
  /** Animate water, clouds, caustics; move shadow camera to cover the view. */
  update(frame: FrameInfo): void;
  /** Called right before the main scene render each frame (planar reflection pass etc.). */
  beforeRender(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): void;

  /** CPU evaluation of the exact same wave function the GPU uses: surface height at (x,z) now. */
  waterHeight(x: number, z: number): number;
  /** Surface normal at (x,z) now. */
  waterNormal(x: number, z: number, target: THREE.Vector3): THREE.Vector3;
  /** Seabed height (negative) at x (z ignored near the lane). */
  seabedHeight(x: number): number;
  /** Paint foam into the dynamic foam map (wakes, impacts). amount 0..1 per call; decays over ~6 s. */
  addFoam(x: number, z: number, radius: number, amount: number): void;

  /**
   * Inject atmospheric haze + underwater absorption/scatter + underwater caustics into a built-in
   * material (MeshStandardMaterial / MeshPhysicalMaterial / MeshLambertMaterial / MeshBasicMaterial).
   * Must work for Mesh, InstancedMesh and BatchedMesh. Idempotent. Returns the same material.
   */
  patchMaterial<T extends THREE.Material>(m: T): T;
  /**
   * For custom ShaderMaterials (particles, projectiles): uniforms to merge (shared objects — do not
   * clone) + GLSL defining `vec3 envFog(vec3 color, vec3 worldPos)` (applies haze/underwater tint) and
   * `float envUnderwater(vec3 worldPos)` (1 below the local water surface, else 0).
   */
  readonly fogShader: { uniforms: Record<string, THREE.IUniform>; glsl: string };
  /** Sky radiance environment (PMREM) — integration assigns it to scene.environment. */
  readonly envMap: THREE.Texture | null;
  /** Resolve once off-thread distant terrain refinement completes. */
  waitReady?(): Promise<void>;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────── unit models

/**
 * Material keys used by model descriptors. Every key resolves to a shared material in the
 * ModelLibrary. Team-variant keys resolve differently per team (paint schemes).
 */
export type MaterialKey = string;

/**
 * A node of a unit model hierarchy. Rest pose: model faces +X (bow / nose toward +X), +Y up,
 * origin at the waterline amidships for ships (y = 0 is the design waterline), at the center of
 * buoyancy for subs and the center of mass for aircraft.
 */
export interface ModelNodeDesc {
  name: string;
  /** Index of the parent node in ModelDesc.nodes, or -1 for the model root. Parents come before children. */
  parent: number;
  position: [number, number, number];
  /** Euler XYZ (radians) rest rotation. */
  rotation?: [number, number, number];
  /**
   * static: fixed.
   * yaw:    rotates about its local +Y by the mount's turret yaw (0 or π, smoothed) — turret ring.
   * pitch:  rotates about its local +Z by the mount's barrel elevation (positive = muzzle up when facing +X).
   * spin:   rotates continuously about `axis` at `spinSpeed` rad/s (radar, rotor, propeller).
   * recoil: translates along local -X by recoil amount right after its mount fires (gun barrels).
   */
  kind: 'static' | 'yaw' | 'pitch' | 'spin' | 'recoil';
  /** Weapon mount index for yaw / pitch / recoil nodes. */
  mount?: number;
  axis?: [number, number, number];
  spinSpeed?: number;
  /**
   * Geometry pieces in node-local space. Each geometry MUST be an indexed BufferGeometry with exactly
   * the attributes position (vec3), normal (vec3), uv (vec2) — no others — so they can share BatchedMeshes.
   */
  parts: { geometry: THREE.BufferGeometry; material: MaterialKey }[];
}

export interface LocatorDesc {
  /** Node the locator is attached to. */
  node: number;
  /** Node-local position. */
  position: [number, number, number];
  /** Node-local direction (normalized), e.g. barrel axis or exhaust direction. */
  direction?: [number, number, number];
}

export interface ModelDesc {
  id: UnitTypeId;
  lod: 0 | 1 | 2;
  nodes: ModelNodeDesc[];
  /** Per weapon mount index: muzzle locators (barrel tips / launcher cells). Mount count must cover UnitDef weapons' `mount`. */
  muzzles: LocatorDesc[][];
  /** Funnels (ships), engine nozzles (aircraft), propeller/pump-jet (subs). */
  exhausts: LocatorDesc[];
  /** Stern wake origin (ships/subs). */
  wake?: LocatorDesc;
  /** Bow wave origin (surface ships). */
  bow?: LocatorDesc;
  /** Points where fires/smoke appear when damaged (3–8 spread over the model). */
  fires: LocatorDesc[];
  /** Aircraft only: rotor disc / propeller discs for motion-blur sprites (optional). */
  rotors?: { node: number; radius: number }[];
  bounds: { length: number; beam: number; height: number; draft: number };
  /** Triangle count (for diagnostics). */
  triangles: number;
}

/**
 * src/render/models/index.ts must export:
 *   export function createModelLibrary(deps: RenderDeps): ModelLibrary
 */
export interface ModelLibrary {
  /** Build (and internally cache) the descriptor of a unit model at a LOD. Deterministic. */
  get(id: UnitTypeId, lod: 0 | 1 | 2): ModelDesc;
  /** Shared material for a key and team. Same instance for repeated calls. */
  material(key: MaterialKey, team: Team): THREE.Material;
  /** All material instances created so far (for patching / disposal / precompile). */
  allMaterials(): THREE.Material[];
  dispose(): void;
}

/**
 * Renders all units of the battle efficiently (BatchedMesh per material). Implemented in
 * src/render/models/unitRenderer.ts:
 *   export function createUnitRenderer(deps: RenderDeps, lib: ModelLibrary, env: Environment): UnitRenderer
 */
export interface UnitVisualState {
  id: number;
  type: UnitTypeId;
  team: Team;
  /** World transform inputs (integration already applied wave bobbing / sinking). */
  position: THREE.Vector3;
  /** Heading: +1 faces +X, -1 faces -X. Rendered as a smooth 180° yaw turn when it changes. */
  facing: 1 | -1;
  /** Extra rotation (radians): roll about the bow axis, pitch nose-up, applied after facing. */
  roll: number;
  pitch: number;
  /** Per mount aim (see UnitState.aim) and seconds since fired. */
  aim: readonly number[];
  fired: readonly number[];
  /** 0..1 — 0 = destroyed. Used for hull scorch / hit flash. */
  hpFrac: number;
  hurtT: number;
  /** Rotor/propeller speed multiplier (0 = stopped). */
  throttle: number;
  visible: boolean;
}

export interface UnitRenderer {
  readonly group: THREE.Group;
  /** Create/update/remove visuals so they match the given list (keyed by id). */
  sync(units: readonly UnitVisualState[], frame: FrameInfo): void;
  /** World-space locators for a unit (valid after sync in the same frame). */
  muzzleWorld(unitId: number, mount: number, index: number, outPos: THREE.Vector3, outDir?: THREE.Vector3): boolean;
  exhaustWorld(unitId: number, index: number, outPos: THREE.Vector3, outDir?: THREE.Vector3): boolean;
  fireWorld(unitId: number, index: number, outPos: THREE.Vector3): boolean;
  locatorCount(unitId: number, kind: 'exhaust' | 'fire'): number;
  setLod(lod: 0 | 1 | 2): void;
  /** Render a single model into a small transparent thumbnail (used for HUD unit cards). */
  thumbnail(type: UnitTypeId, team: Team, width: number, height: number): Promise<Blob>;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────── fortresses

/**
 * src/render/fortress/index.ts must export:
 *   export function createFortress(deps: RenderDeps, team: Team): FortressVisual
 *   export function createScenery(deps: RenderDeps): SceneryVisual   // distant islands/coastline props
 * Team 0 = "Azure" headland bastion on natural cliffs (left, x in [-430,-300]).
 * Team 1 = "Ember" offshore sea-citadel on caissons (right, x in [300,430]).
 * Turret visuals must sit exactly at FORTRESS_TURRET_SLOTS (mirrored for team 1).
 */
export interface FortressVisual {
  readonly group: THREE.Group;
  readonly team: Team;
  /** Show/hide a turret slot (defense upgrades). Hidden slots show an empty emplacement. */
  setTurretActive(slot: number, active: boolean): void;
  /** Aim a turret (angle as FortressTurretState.aim) — smooth internally; `fired` = seconds since fired. */
  setTurretAim(slot: number, aim: number, fired: number): void;
  /** World muzzle position for a turret slot (barrel tip), for muzzle flash FX. */
  turretMuzzle(slot: number, index: number, outPos: THREE.Vector3, outDir?: THREE.Vector3): boolean;
  /** 0 = pristine … 1 = destroyed: scorch, broken parts, lights out. */
  setDamage(frac: number): void;
  /** World points for fires/smoke as damage grows (10–20 points). */
  readonly damageAnchors: readonly THREE.Vector3[];
  /** World points where explosions should play when the fortress is destroyed. */
  readonly collapseAnchors: readonly THREE.Vector3[];
  update(frame: FrameInfo): void;
  /** All materials (integration patches them with env.patchMaterial). */
  materials(): THREE.Material[];
  dispose(): void;
}

export interface SceneryVisual {
  readonly group: THREE.Group;
  update(frame: FrameInfo): void;
  materials(): THREE.Material[];
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────── effects

export type ExplosionSize = 'small' | 'medium' | 'large' | 'huge';
export type FxMedium = 'air' | 'surface' | 'underwater' | 'ground';

export type EmitterKind =
  | 'fire' // burning on deck / fortress (flames + embers + smoke)
  | 'smoke' // grey damage smoke column
  | 'blackSmoke' // heavy oil smoke (badly damaged / sinking)
  | 'funnel' // light exhaust haze from ship funnels
  | 'steam' // white steam (sinking hulls)
  | 'missileTrail' // bright motor + dense white trail
  | 'contrail' // thin vapour trail (jets)
  | 'bubbles' // underwater bubble stream (torpedo, sinking, sub)
  | 'engineGlow' // jet afterburner glow sprite
  | 'spray'; // bow spray for fast boats

export interface Emitter {
  setPosition(p: THREE.Vector3): void;
  setDirection(d: THREE.Vector3): void;
  /** Velocity of the source (for trail stretching / inheritance). */
  setVelocity(v: THREE.Vector3): void;
  /** Rate / intensity multiplier (0 pauses spawning). */
  setIntensity(k: number): void;
  /** Stop spawning; the emitter frees itself when its particles have faded. */
  stop(): void;
  readonly alive: boolean;
}

/**
 * src/render/fx/index.ts must export:
 *   export function createFx(deps: RenderDeps, env: Environment): FxSystem
 */
export interface FxSystem {
  readonly group: THREE.Group;
  update(frame: FrameInfo): void;
  setQuality(q: QualitySettings): void;

  muzzleFlash(pos: THREE.Vector3, dir: THREE.Vector3, size: number, kind: ProjectileKind): void;
  explosion(pos: THREE.Vector3, size: ExplosionSize, medium: FxMedium): void;
  /** Water column / spray when something hits the water surface. */
  splash(pos: THREE.Vector3, size: number): void;
  /** Small metallic sparks + flash for hits on armour. */
  impactSparks(pos: THREE.Vector3, normal: THREE.Vector3, size: number): void;
  /** Underwater detonation (torpedo / depth charge): bubble burst + surface dome + foam. */
  underwaterBlast(pos: THREE.Vector3, size: number): void;
  /** Rocket/missile launch: backblast smoke puff. */
  launchPuff(pos: THREE.Vector3, dir: THREE.Vector3): void;
  /** Transient point light (pooled, fixed count — never changes the scene's light count). */
  flash(pos: THREE.Vector3, color: THREE.ColorRepresentation, intensity: number, radius: number, duration: number): void;
  createEmitter(kind: EmitterKind, pos: THREE.Vector3, scale?: number): Emitter;

  /** Draw all live projectiles (instanced meshes + glow + trails keyed by projectile id). */
  renderProjectiles(list: readonly ProjectileState[], frame: FrameInfo): void;
  /** Health bars above units / turrets (instanced screen-facing quads). Called every frame. */
  renderBars(bars: readonly HealthBar[]): void;
  /** Targeting reticle for specials (null hides). Radius in world units at the lane (y = 0, z = 0). */
  setReticle(x: number | null, radius: number, valid: boolean): void;
  dispose(): void;
}

export interface HealthBar {
  x: number;
  y: number;
  z: number;
  /** 0..1 */
  frac: number;
  team: Team;
  /** Bar width in world units. */
  width: number;
}

export type { EnvPresetId, FortressTurretKind, ProjectileKind, Team, UnitTypeId };
