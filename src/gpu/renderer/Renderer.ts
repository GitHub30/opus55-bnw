/**
 * The WebGPU scene renderer.
 *
 * Per frame (driven by the Engine): beginFrame() → prepareShadows(scene, camera) → any number of render()
 * calls (reflection views, thumbnails, the main HDR view) → endFrame() (uploads instance data and submits).
 *
 * Draw model: every drawn object gets an "instance block" in a per-frame storage buffer (its world matrix
 * + color; InstancedMesh: one entry per instance; SkinnedMesh: identity + bone matrices) bound with a
 * dynamic offset, so all draws share one object bind group and pipelines/material bind groups are the only
 * per-draw state. Pipelines are cached by (program, vertex layout, pass, targets, fixed-function state).
 *
 * Main view (opts.opaqueCopy): opaque pass → resolve → copy color/depth → transparent pass that can read
 * sceneColor/sceneDepth (water refraction, soft particles).
 */
import { BufferUsage, ShaderStage, TextureUsage } from '../core/flags';
import { UniformBuffer, UniformLayout, inferUniformType } from '../core/uniforms';
import { preprocess, hashString, type Defines } from '../core/preprocess';
import type { GPUContext } from '../core/device';
import { Resources, tagGPU, type BoundTexture } from './resources';
import { IBL, CAPTURE_WGSL } from './ibl';
import { bindGeometry, type GeometryBinding, type GeometryLike } from './geometryBinding';
import { blendKey, blendState, cullMode, depthCompare } from './formats';
import { FRAME_STRUCT_WGSL, FRAME_BINDINGS_WGSL, HELPERS_WGSL, DEFAULT_ENV_WGSL, DEFAULT_ENV_UNIFORMS, MAX_POINT_LIGHTS, MAX_CASCADES } from '../shaders/frame';
import { LIGHTING_WGSL } from '../shaders/lighting';
import { SSAO, type AOSettings } from './ssao';
import { splitUniforms, bindingToDimension, declKey, type ProgramSource, type ProgramVariant, type TextureSlot, type UniformValue, type TextureBindingType } from '../materials/program';
import type { Material } from '../materials/Material';
import type { RenderTarget } from '../textures/RenderTarget';
import type { Texture } from '../textures/Texture';
import { Color, Frustum, Matrix4, Sphere, Vector3, Plane } from '../math';
import type { Object3D, Scene, Camera, Mesh, InstancedMesh, SkinnedMesh, DirectionalLight, PointLight } from '../scene';

// ───────────────────────────────────────────── public types

export interface EnvironmentShader {
  /**
   * WGSL implementing the environment interface (see shaders/frame.ts DEFAULT_ENV_WGSL):
   * envSkyRadiance, envSunVisibility, envModulateLighting, envFog, envUnderwater.
   * May read `env.<uniform>`, the declared textures and the group-0 samplers linearClamp / linearRepeat.
   */
  functions: string;
  /** Uniform values (read every frame). */
  uniforms: Record<string, UniformValue>;
  /** Textures (declared type optional when a value is present). */
  textures?: Record<string, { value: Texture | null; type?: TextureBindingType }>;
}

export interface ShadowSettings {
  enabled: boolean;
  mapSize: number;
  cascades: number;
  /** View distance covered by the cascades. */
  maxDistance: number;
  /** Split distribution: 0 = uniform, 1 = logarithmic. */
  lambda: number;
  /** Depth bias (light NDC units, added to the receiver depth). */
  bias: number;
  /** Normal offset (in shadow texels). */
  normalBias: number;
  /** PCF radius (texels). */
  softness: number;
  /** Extra distance toward the light to include casters outside the view (world units). */
  casterReach: number;
}

export interface RenderOptions {
  target: RenderTarget;
  /** Clear color (linear) + alpha. Default: scene.background or black, alpha 1. */
  clearColor?: Color | null;
  clearAlpha?: number;
  /** false = keep the target's contents. */
  clear?: boolean;
  /** Discard fragments below this world plane (n·p + d < 0) — planar reflections. */
  clipPlane?: Plane | null;
  /** Skip objects (return false) — e.g. hide the ocean in its own reflection. */
  filter?: (o: Object3D) => boolean;
  /** Layer mask objects must match (default: camera.layers). */
  layers?: number;
  /** Draw transparent objects (default true). */
  transparent?: boolean;
  /** Produce sceneColor/sceneDepth for transparent materials (main view). */
  opaqueCopy?: boolean;
  /** Use the shadow maps prepared this frame (default true). */
  shadows?: boolean;
  /**
   * Screen-space ambient occlusion: sample last frame's AO history and compute this frame's (needs a
   * depth attachment; also copies scene depth). Use for one main view per frame (`renderer.ao.enabled`).
   */
  ao?: boolean;
  /** Call Object3D.onBeforeRender hooks (default true). */
  callHooks?: boolean;
  /** True when the caller already ran scene.updateMatrixWorld() this frame. */
  skipWorldUpdate?: boolean;
}

export interface RenderInfo {
  calls: number;
  triangles: number;
  instances: number;
  pipelines: number;
  views: number;
}

// ───────────────────────────────────────────── internal types

interface ProgramEntry {
  source: ProgramSource;
  module: GPUShaderModule;
  materialLayout: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  uniformLayout: UniformLayout;
  pipelines: Map<string, GPURenderPipeline>;
  id: number;
  /** Uniform layout + texture binding types (bind groups are interchangeable between equal keys). */
  declKey: string;
}

interface MaterialSlot {
  ubo: UniformBuffer;
  bindGroups: Map<string, GPUBindGroup>;
  lastKey: string;
  lastBindGroup: GPUBindGroup | null;
  frame: number;
}

interface MaterialState {
  /** Per binding signature (color & shadow programs usually share one): uniform buffer + bind group. */
  slots: Map<string, MaterialSlot>;
  version: number;
  /** variant key → program */
  programs: Map<string, ProgramEntry>;
  /**
   * Program → this material's own texture slots. Programs are shared between materials with the same
   * key, but `ProgramSource.textures[i].get()` closes over the material that built the source, so the
   * bind group must read textures through the slots of the material being drawn.
   */
  textures: Map<ProgramEntry, TextureSlot[]>;
}

interface InstanceBlock {
  frame: number;
  page: number;
  offset: number;
  count: number;
  colorArr?: unknown;
}

interface DrawItem {
  object: Mesh;
  geometry: GeometryLike & { drawRange?: { start: number; count: number }; groups?: { start: number; count: number; materialIndex?: number }[]; instanceCount?: number };
  material: Material;
  group: { start: number; count: number } | null;
  program: ProgramEntry;
  binding: GeometryBinding;
  pipeline: GPURenderPipeline;
  block: InstanceBlock;
  instanceCount: number;
  z: number;
  order: number;
  transparent: boolean;
}

interface Page {
  buffer: GPUBuffer;
  data: Float32Array;
  used: number;
  bindGroup: GPUBindGroup | null;
}

// frame uniform offsets (floats) — must match FRAME_STRUCT_WGSL
const F = {
  view: 0,
  proj: 16,
  viewProj: 32,
  invView: 48,
  invProj: 64,
  invViewProj: 80,
  prevViewProj: 96,
  cameraPos: 112,
  cameraDir: 116,
  viewport: 120,
  params: 124,
  sunDir: 128,
  sunColor: 132,
  ambientSky: 136,
  ambientGround: 140,
  clipPlane: 144,
  cascades: 148,
  cascadeSplits: 148 + 16 * MAX_CASCADES,
  cascadeTexels: 152 + 16 * MAX_CASCADES,
  shadowParams: 156 + 16 * MAX_CASCADES,
  shadowParams2: 160 + 16 * MAX_CASCADES,
  pointInfo: 164 + 16 * MAX_CASCADES,
  points: 168 + 16 * MAX_CASCADES,
} as const;
const FRAME_FLOATS = F.points + 8 * MAX_POINT_LIGHTS;
const FRAME_BYTES = FRAME_FLOATS * 4;

const INSTANCE_FLOATS = 20; // mat4 + vec4
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const MAX_INSTANCES_PER_DRAW = 16384;
const BLOCK_ALIGN = 256;
const PAGE_BYTES = 4 * 1024 * 1024;
const IDENTITY_MAT16 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const SCENE_COLOR_FORMAT: GPUTextureFormat = 'rgba16float';

const DEPTH_COPY_WGSL = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
#ifdef MSAA
@group(0) @binding(0) var depthTex: texture_depth_multisampled_2d;
#else
@group(0) @binding(0) var depthTex: texture_depth_2d;
#endif
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let d = textureLoad(depthTex, vec2i(p.xy), 0);
  return vec4f(d, 0.0, 0.0, 1.0);
}
`;

const _v = new Vector3();
const _v2 = new Vector3();
const _camPos = new Vector3();
const _fwd = new Vector3();
const _lz = new Vector3();
const _lx = new Vector3();
const _ly = new Vector3();
const _center = new Vector3();
const _m2 = new Matrix4();
const _viewM = new Matrix4();
const _sphere = new Sphere();
const _frustum = new Frustum();
const _color = new Color();
const _hemiSky = new Color(0, 0, 0);
const _hemiGround = new Color(0, 0, 0);
const _ambient = new Color(0, 0, 0);
const _emptyFormats: GPUTextureFormat[] = [];
const _emptyUnknown: unknown[] = [];

let _programId = 1;

export class Renderer {
  readonly device: GPUDevice;
  readonly gpu: GPUContext;
  readonly resources: Resources;
  readonly ibl: IBL;
  readonly info: RenderInfo = { calls: 0, triangles: 0, instances: 0, pipelines: 0, views: 0 };
  /**
   * Build missing pipelines with createRenderPipelineAsync and skip their draws until ready, instead of
   * compiling on the GPU queue (which freezes the frame: seconds on some Mali phones). Off while warming up
   * behind a loading screen, where everything must draw at once; on during play.
   */
  asyncPipelines = false;
  /**
   * Sample counts a quality change may switch the main view to: each new color pipeline's twins at these
   * counts are built in the background (e.g. [1] lets Ultra drop MSAA, [1, 4] also lets a lower level rise).
   */
  warmSamples: number[] = [];
  private readonly pendingPrimary = new Map<string, Promise<void>>();
  private readonly pendingTwins = new Map<string, Promise<void>>();
  private readonly failedPipelines = new Set<string>();
  /** Screen-space ambient occlusion (main view; render with `ao: true`). */
  get ao(): AOSettings {
    return this.ssao.settings;
  }

  readonly shadows: ShadowSettings = {
    enabled: true,
    mapSize: 2048,
    cascades: 3,
    maxDistance: 900,
    lambda: 0.82,
    bias: 0.0004,
    normalBias: 1.5,
    softness: 1.6,
    casterReach: 600,
  };
  /** IBL intensity (scales the prefiltered sky + SH). */
  environmentIntensity = 1;
  /** Seconds (written to frame.cameraPos.w). */
  time = 0;
  dt = 1 / 60;

  private frameLayout!: GPUBindGroupLayout;
  private objectLayout: GPUBindGroupLayout;
  private envDesc: EnvironmentShader = { functions: '', uniforms: {} };
  private envChunk = DEFAULT_ENV_WGSL;
  private envUBO!: UniformBuffer;
  private envTextures: TextureSlot[] = [];
  private envGeneration = 0;
  private modules = new Map<string, GPUShaderModule>();
  private programs = new Map<string, ProgramEntry>();
  private materials = new WeakMap<Material, MaterialState>();
  private bindings = new WeakMap<object, Map<string, GeometryBinding | null>>();
  private blocks = new WeakMap<object, InstanceBlock>();
  private sharedInstBlocks = new WeakMap<object, InstanceBlock>();
  private sharedSkelBlocks = new WeakMap<object, InstanceBlock>();
  private pages: Page[] = [];
  private frameUBOs: GPUBuffer[] = [];
  private frameUBOUsed = 0;
  private frameData = new Float32Array(FRAME_FLOATS);
  private frameId = 0;
  private encoder_: GPUCommandEncoder | null = null;
  private autoFrame = false;
  private shadowTex: GPUTexture | null = null;
  private shadowView: GPUTextureView | null = null;
  private shadowLayerViews: GPUTextureView[] = [];
  private shadowSampler: GPUSampler;
  private linearClamp: GPUSampler;
  private linearRepeat: GPUSampler;
  private shadowState = {
    valid: false,
    count: 0,
    layers: 0,
    matrices: [new Matrix4(), new Matrix4(), new Matrix4(), new Matrix4()],
    splits: [0, 0, 0, 0],
    texelWorlds: [0, 0, 0, 0],
    texel: 1 / 2048,
  };
  private usesSceneColor = false;
  private sceneColor: GPUTexture | null = null;
  private sceneColorView: GPUTextureView | null = null;
  private sceneDepth: GPUTexture | null = null;
  private sceneDepthView: GPUTextureView | null = null;
  private depthCopy = new Map<string, GPURenderPipeline>();
  private depthCopyBG: { pipe: GPURenderPipeline; depth: GPUTexture; bg: GPUBindGroup } | null = null;
  private frameBGs = new WeakMap<
    GPUBuffer,
    Map<number, { envGen: number; sh: GPUTextureView; spec: GPUTextureView; sc: GPUTextureView; sd: GPUTextureView; ao: GPUTextureView; envViews: GPUTextureView[]; bg: GPUBindGroup }>
  >();
  private geomAttrs = new WeakMap<object, { keys: string[]; refs: unknown[]; datas: unknown[]; names: Set<string>; sorted: string; sig: string }>();
  private readonly _casters: Mesh[] = [];
  private readonly _shadowItems: DrawItem[] = [];
  private readonly _boundScratch: (BoundTexture | null)[] = [];
  private readonly _envViewsScratch: GPUTextureView[] = [];
  private readonly _viewPools: { opaque: DrawItem[]; transparent: DrawItem[]; points: PointLight[]; vp: Matrix4 }[] = [];
  private _viewDepth = 0;
  private captureModule: { pipeline: GPUComputePipeline; layout1: GPUBindGroupLayout } | null = null;
  private envDirty = true;
  private prevViewProj = new Matrix4();
  private ssao: SSAO;
  /** View-projection the AO history was computed with, and the frame it was computed on. */
  private aoViewProj = new Matrix4();
  private aoFrame = -10;
  private lostListeners: (() => void)[] = [];

  constructor(gpu: GPUContext) {
    this.gpu = gpu;
    this.device = gpu.device;
    const dev = this.device;
    this.resources = new Resources(dev, gpu.caps.float32Filterable);
    this.ibl = new IBL(dev);
    this.shadowSampler = dev.createSampler({ label: 'shadow', compare: 'greater-equal', minFilter: 'linear', magFilter: 'linear' });
    this.linearClamp = dev.createSampler({ label: 'linearClamp', minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' });
    this.linearRepeat = dev.createSampler({ label: 'linearRepeat', minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat', maxAnisotropy: 8 });
    this.objectLayout = dev.createBindGroupLayout({
      label: 'object',
      entries: [{ binding: 0, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT, buffer: { type: 'read-only-storage', hasDynamicOffset: true, minBindingSize: INSTANCE_BYTES } }],
    });
    this.ssao = new SSAO(dev);
    this.setEnvironment(null);
    this.ensureShadowMap();
  }

  // ───────────────────────────────────────── environment

  /** Install the environment shader interface (null = neutral studio default). Rebuilds all pipelines. */
  setEnvironment(desc: EnvironmentShader | null): void {
    const dev = this.device;
    if (!desc) {
      this.envDesc = { functions: '', uniforms: { tint: { value: { x: 1, y: 1, z: 1, w: 1, isVector4: true } } } };
      this.envChunk = DEFAULT_ENV_WGSL;
      this.envUBO?.destroy();
      this.envUBO = new UniformBuffer(dev, new UniformLayout('EnvUniforms', DEFAULT_ENV_UNIFORMS), 'env');
      this.envTextures = [];
    } else {
      this.envDesc = desc;
      const { members } = splitUniforms(desc.uniforms, inferUniformType);
      const layout = new UniformLayout('EnvUniforms', members);
      this.envUBO?.destroy();
      this.envUBO = new UniformBuffer(dev, layout, 'env');
      this.envTextures = Object.entries(desc.textures ?? {}).map(([name, t]) => ({
        name,
        type: t.type ?? (t.value ? (t.value.dimension === '3d' ? 'texture_3d' : t.value.dimension === '2d-array' ? 'texture_2d_array' : t.value.dimension === 'cube' ? 'texture_cube' : 'texture_2d') : 'texture_2d'),
        get: () => t.value,
      }));
      let decl = layout.wgsl() + '\n@group(0) @binding(10) var<uniform> env: EnvUniforms;\n';
      this.envTextures.forEach((t, i) => (decl += `@group(0) @binding(${11 + i}) var ${t.name}: ${wgslTextureType(t.type, true)};\n`));
      this.envChunk = decl + desc.functions;
    }
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 2, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, sampler: { type: 'comparison' } },
      { binding: 3, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: 'cube' } },
      { binding: 4, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 6, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 7, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 8, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 10, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 40, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    ];
    this.envTextures.forEach((t, i) =>
      entries.push({
        binding: 11 + i,
        visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT | ShaderStage.COMPUTE,
        texture: { sampleType: t.type === 'texture_depth_2d' ? 'depth' : 'float', viewDimension: bindingToDimension(t.type) },
      }),
    );
    this.frameLayout = dev.createBindGroupLayout({ label: 'frame', entries });
    // everything compiled against the old layout is stale
    this.programs.clear();
    this.materials = new WeakMap();
    this.captureModule = null;
    this.envGeneration++;
    this.envDirty = true;
  }

  /** Re-capture the sky into the IBL (call after the sky changes: preset switch, time of day). */
  updateEnvironmentLighting(): void {
    this.envDirty = true;
  }

  // ───────────────────────────────────────── frame lifecycle

  get encoder(): GPUCommandEncoder {
    if (!this.encoder_) {
      this.beginFrame();
      this.autoFrame = true;
    }
    return this.encoder_!;
  }

  get frame(): number {
    return this.frameId;
  }

  beginFrame(): void {
    if (this.encoder_) return;
    this.frameId++;
    this.encoder_ = this.device.createCommandEncoder({ label: `frame${this.frameId}` });
    this.resources.setRecording(true);
    for (const p of this.pages) p.used = 0;
    this.frameUBOUsed = 0;
    this.info.calls = 0;
    this.info.triangles = 0;
    this.info.instances = 0;
    this.info.views = 0;
    this.shadowState.valid = false;
    this.resources.uploaded = 0;
    // environment uniforms (same for every view of the frame)
    const wasEnvDirty = this.envDirty;
    try {
      this.envUBO.setAll(this.envDesc.uniforms as Record<string, { value: unknown }>);
      this.envUBO.upload();
      if (this.envDirty) {
        this.envDirty = false;
        this.captureEnvironment(this.encoder_);
      }
    } catch (err) {
      if (wasEnvDirty) this.envDirty = true;
      this.abortFrame();
      throw err;
    }
  }

  endFrame(): void {
    if (!this.encoder_) return;
    const enc = this.encoder_;
    this.encoder_ = null;
    this.autoFrame = false;
    try {
      for (const p of this.pages) if (p.used > 0) this.device.queue.writeBuffer(p.buffer, 0, p.data.buffer, 0, p.used);
      this.device.queue.submit([enc.finish()]);
    } finally {
      for (const p of this.pages) p.used = 0;
      this.frameUBOUsed = 0;
      this.resources.setRecording(false);
    }
  }

  /** Discard an in-progress frame after an error so subsequent frames start with a clean encoder and buffers. */
  abortFrame(): void {
    this.encoder_ = null;
    this.autoFrame = false;
    for (const p of this.pages) p.used = 0;
    this.frameUBOUsed = 0;
    this.shadowState.valid = false;
    this.resources.setRecording(false);
  }

  /** Submit the work recorded so far if it was started implicitly (render() outside begin/endFrame). */
  flush(): void {
    if (this.autoFrame) this.endFrame();
  }

  // ───────────────────────────────────────── shadows

  private ensureShadowMap(): void {
    const size = this.shadows.mapSize;
    const layers = Math.max(1, Math.min(MAX_CASCADES, Math.floor(this.shadows.cascades)));
    if (this.shadowTex && this.shadowTex.width === size && this.shadowState.layers === layers) return;
    this.shadowTex?.destroy();
    this.shadowTex = this.device.createTexture({
      label: 'shadowMap',
      size: [size, size, layers],
      format: 'depth32float',
      usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING,
    });
    this.shadowView = this.shadowTex.createView({ dimension: '2d-array' });
    this.shadowLayerViews = [];
    for (let i = 0; i < layers; i++) this.shadowLayerViews.push(this.shadowTex.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 }));
    // clear to "far" so unused layers never shadow
    const enc = this.device.createCommandEncoder();
    for (const v of this.shadowLayerViews) enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: v, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end();
    this.device.queue.submit([enc.finish()]);
    this.shadowState.texel = 1 / size;
    this.shadowState.layers = layers;
  }

  /**
   * Render the sun's shadow cascades for this camera. Call once per frame before the views that receive
   * shadows (they all use these cascades).
   */
  prepareShadows(scene: Scene, camera: Camera, skipWorldUpdate = false): void {
    const S = this.shadows;
    const sun = findSun(scene);
    if (!S.enabled || !sun || !sun.castShadow || !sun.visible) {
      this.shadowState.valid = false;
      return;
    }
    this.ensureShadowMap();
    if (!skipWorldUpdate) {
      scene.updateMatrixWorld();
      if (!camera.parent) camera.updateMatrixWorld();
      sun.updateMatrixWorld();
      sun.target.updateMatrixWorld();
    }
    const lightDir = _v.setFromMatrixPosition(sun.matrixWorld).sub(_v2.setFromMatrixPosition(sun.target.matrixWorld)).normalize();
    const count = Math.max(1, Math.min(MAX_CASCADES, Math.floor(S.cascades)));
    const cam = camera as Camera & { near: number; far: number; fov?: number; aspect?: number; zoom?: number; isPerspectiveCamera?: boolean };
    const near = cam.near;
    const far = Math.min(cam.far, S.maxDistance);
    for (let i = 0; i < 4; i++) {
      if (i < count) {
        const f = (i + 1) / count;
        const log = near * Math.pow(far / near, f);
        const uni = near + (far - near) * f;
        this.shadowState.splits[i] = S.lambda * log + (1 - S.lambda) * uni;
      } else {
        this.shadowState.splits[i] = 0;
        this.shadowState.texelWorlds[i] = 0;
      }
    }
    const splits = this.shadowState.splits;
    this.shadowState.count = count;
    // camera basis
    const camPos = _camPos.setFromMatrixPosition(camera.matrixWorld);
    const fwd = _fwd;
    camera.getWorldDirection(fwd);
    const persp = !!cam.isPerspectiveCamera;
    const tanY = persp ? Math.tan(((cam.fov ?? 50) * Math.PI) / 360) / (cam.zoom ?? 1) : 0;
    const tanX = tanY * (cam.aspect ?? 1);
    const size = S.mapSize;
    // light basis (stable: world-up based)
    const lz = _lz.copy(lightDir);
    const lx = _lx.set(0, 1, 0).cross(lz);
    if (lx.lengthSq() < 1e-6) lx.set(1, 0, 0);
    lx.normalize();
    const ly = _ly.crossVectors(lz, lx).normalize();
    let prev = near;
    const casters = this._casters;
    casters.length = 0;
    scene.traverseVisible((o: Object3D) => {
      const m = o as Mesh;
      if ((m.isMesh || (m as unknown as InstancedMesh).isInstancedMesh) && m.castShadow) casters.push(m);
    });
    for (let ci = 0; ci < count; ci++) {
      const d0 = prev;
      const d1 = splits[ci];
      prev = d1;
      // bounding sphere of the frustum slice (radius constant per cascade → stable texel size)
      let radius: number;
      if (persp) {
        const k = tanX * tanX + tanY * tanY;
        const zc = Math.min(d1, ((d0 + d1) / 2) * (1 + k));
        _center.copy(camPos).addScaledVector(fwd, zc);
        radius = Math.sqrt((d1 - zc) ** 2 + d1 * d1 * k);
      } else {
        _center.copy(camPos).addScaledVector(fwd, (d0 + d1) / 2);
        const o = cam as unknown as { left: number; right: number; top: number; bottom: number; zoom: number };
        const hw = (o.right - o.left) / 2 / (o.zoom || 1);
        const hh = (o.top - o.bottom) / 2 / (o.zoom || 1);
        radius = Math.sqrt(hw * hw + hh * hh + ((d1 - d0) / 2) ** 2);
      }
      radius = Math.ceil(radius * 16) / 16;
      // snap the center to shadow texels in light space
      const texelWorld = (2 * radius) / size;
      this.shadowState.texelWorlds[ci] = texelWorld;
      let cx = _center.dot(lx);
      let cy = _center.dot(ly);
      const cz = _center.dot(lz);
      cx = Math.floor(cx / texelWorld) * texelWorld;
      cy = Math.floor(cy / texelWorld) * texelWorld;
      // light view: origin at the snapped center, looking along -lz (toward the scene from the sun)
      const viewM = _viewM.set(lx.x, lx.y, lx.z, -cx, ly.x, ly.y, ly.z, -cy, lz.x, lz.y, lz.z, -cz, 0, 0, 0, 1);
      const reach = S.casterReach + radius;
      const projM = orthoReversed(-radius, radius, -radius, radius, -reach, radius, _m2);
      const vp = this.shadowState.matrices[ci].multiplyMatrices(projM, viewM);
      // render casters
      _frustum.setFromProjectionMatrix(vp);
      this.renderShadowCascade(ci, vp, casters, viewM, texelWorld);
    }
    casters.length = 0;
    this.shadowState.texel = 1 / size;
    this.shadowState.valid = true;
  }

  private renderShadowCascade(ci: number, vp: Matrix4, casters: Mesh[], lightView: Matrix4, texelWorld: number): void {
    const items = this._shadowItems;
    items.length = 0;
    const minRadius = ci >= 2 ? texelWorld * 1.1 : 0;
    for (const m of casters) {
      if (m.frustumCulled !== false && !this.inFrustum(m, _frustum, minRadius)) continue;
      this.collectItems(m, 'shadow', false, items, null, _emptyFormats, _emptyUnknown, 1, 'depth32float');
    }
    if (items.length > 1) {
      items.sort((a, b) => a.program.id - b.program.id || a.material.id - b.material.id);
    }
    const ubo = this.frameUniformBuffer();
    const fd = this.frameData;
    fd.fill(0);
    writeMat(fd, F.viewProj, vp);
    writeMat(fd, F.view, lightView);
    fd[F.cameraPos + 3] = this.time;
    fd[F.viewport] = this.shadows.mapSize;
    fd[F.viewport + 1] = this.shadows.mapSize;
    fd[F.viewport + 2] = 1 / this.shadows.mapSize;
    fd[F.viewport + 3] = 1 / this.shadows.mapSize;
    fd[F.ambientSky + 3] = 0;
    this.device.queue.writeBuffer(ubo, 0, fd.buffer, 0, FRAME_BYTES);
    // the shadow map itself is the attachment here: bind the placeholder instead
    const frameBG = this.frameBindGroup(ubo, false, false);
    const pass = this.encoder.beginRenderPass({
      label: `shadow${ci}`,
      colorAttachments: [],
      depthStencilAttachment: { view: this.shadowLayerViews[ci], depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    this.drawItems(pass, items, frameBG);
    pass.end();
    items.length = 0;
  }

  // ───────────────────────────────────────── main entry

  render(scene: Scene, camera: Camera, opts: RenderOptions): void {
    const target = opts.target;
    target.ensure(this.device);
    const encoder = this.encoder;
    this.info.views++;
    if (!opts.skipWorldUpdate) scene.updateMatrixWorld();
    if (!camera.parent) camera.updateMatrixWorld();
    const colorFormats = target.formats;
    const depthFormat = target.depthFormat || null;
    const samples = target.samples;
    const clip = !!opts.clipPlane;
    const layers = opts.layers ?? (camera as unknown as { layers: { mask: number } }).layers?.mask ?? 1;

    const depthIdx = this._viewDepth++;
    let pool = this._viewPools[depthIdx];
    if (!pool) {
      pool = { opaque: [], transparent: [], points: [], vp: new Matrix4() };
      this._viewPools[depthIdx] = pool;
    }
    const opaque = pool.opaque;
    const transparent = pool.transparent;
    const points = pool.points;
    const viewProj = pool.vp;
    opaque.length = 0;
    transparent.length = 0;
    points.length = 0;

    try {
      viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      _frustum.setFromProjectionMatrix(viewProj);
      const camPos = _camPos.setFromMatrixPosition(camera.matrixWorld);

      // collect
      const callHooks = opts.callHooks !== false;
      const filter = opts.filter;
      _hemiSky.setRGB(0, 0, 0);
      _hemiGround.setRGB(0, 0, 0);
      _ambient.setRGB(0, 0, 0);
      const lights: { sun: DirectionalLight | null; points: PointLight[]; hemi: { sky: Color; ground: Color }; ambient: Color } = {
        sun: null,
        points,
        hemi: { sky: _hemiSky, ground: _hemiGround },
        ambient: _ambient,
      };
      const visit = (o: Object3D): void => {
        if (!o.visible) return;
        if (filter && !filter(o)) return;
        const anyO = o as unknown as Record<string, unknown>;
        if (anyO.isLight) collectLight(o, lights);
        else if ((anyO.isMesh || anyO.isInstancedMesh || anyO.isSkinnedMesh) && (o.layers.mask & layers) !== 0) {
          const m = o as Mesh;
          if (m.frustumCulled === false || this.inFrustum(m, _frustum)) {
            if (callHooks) m.onBeforeRender?.(this as never, scene, camera, m.geometry, m.material as Material);
            this.collectItems(m, 'color', clip, opaque, transparent, colorFormats, _emptyUnknown, samples, depthFormat, camPos);
          }
        }
        const ch = o.children;
        for (let i = 0; i < ch.length; i++) visit(ch[i]);
      };
      visit(scene);
      if (opts.transparent === false) transparent.length = 0;
      opaque.sort((a, b) => a.order - b.order || a.program.id - b.program.id || a.material.id - b.material.id || a.z - b.z);
      transparent.sort((a, b) => a.order - b.order || b.z - a.z || a.material.id - b.material.id);

      // frame uniforms
      const useAO = !!opts.ao && this.ssao.settings.enabled && !!target.gpuDepth && colorFormats.length > 0;
      const ubo = this.frameUniformBuffer();
      this.writeFrameUniforms(camera, target, lights, opts, camPos, viewProj, useAO);
      this.device.queue.writeBuffer(ubo, 0, this.frameData.buffer, 0, FRAME_BYTES);

      const clearColor = opts.clearColor ?? ((scene as unknown as { background?: Color | null }).background?.isColor ? (scene as unknown as { background: Color }).background : null) ?? _color.setRGB(0, 0, 0);
      const clear = opts.clear !== false;
      const colorAtt = (load: boolean, resolve: boolean, discardMsaa: boolean): GPURenderPassColorAttachment[] =>
        colorFormats.map((_, i) => {
          const msaaView = target.msaaView(i);
          const att: GPURenderPassColorAttachment = {
            view: msaaView ?? target.attachmentView(i),
            loadOp: load ? 'load' : 'clear',
            storeOp: msaaView && resolve && discardMsaa ? 'discard' : 'store',
            clearValue: { r: clearColor.r, g: clearColor.g, b: clearColor.b, a: opts.clearAlpha ?? 1 },
          };
          if (msaaView && resolve) att.resolveTarget = target.attachmentView(i);
          return att;
        });
      const cachedDepthView = target.depthView();
      const depthAtt = (load: boolean, discardDepth: boolean): GPURenderPassDepthStencilAttachment | undefined =>
        cachedDepthView
          ? { view: cachedDepthView, depthClearValue: 0, depthLoadOp: load ? 'load' : 'clear', depthStoreOp: discardDepth ? 'discard' : 'store' }
          : undefined;

      const frameOpaque = this.frameBindGroup(ubo, false, opts.shadows !== false);
      const hasTrans = transparent.length > 0;
      if (((opts.opaqueCopy && hasTrans) || useAO) && colorFormats.length > 0) {
        // 1) opaques (resolved into the target; discard MSAA buffer immediately if no transparent pass follows)
        let pass = encoder.beginRenderPass({ label: 'opaque', colorAttachments: colorAtt(!clear, true, !hasTrans), depthStencilAttachment: depthAtt(!clear, false) });
        this.drawItems(pass, opaque, frameOpaque);
        pass.end();
        // 2) copies for refraction / soft particles (skip HDR color copy when no shader samples sceneColor)
        const needColorCopy = this.usesSceneColor && hasTrans;
        this.ensureSceneCopies(target.width, target.height, needColorCopy);
        if (needColorCopy && this.sceneColor) {
          encoder.copyTextureToTexture({ texture: target.gpuColor[0] }, { texture: this.sceneColor }, { width: target.width, height: target.height });
        }
        const copiedDepth = target.gpuDepth ? this.copyDepth(encoder, target.gpuDepth, samples, target.depthOnlyView()) : false;
        // 3) ambient occlusion from this frame's depth (lit by the next frame, reprojected)
        if (useAO && copiedDepth && (!this.asyncPipelines || this.ssao.ready)) {
          this.ssao.run(encoder, ubo, this.sceneDepth!);
          this.aoViewProj.copy(viewProj);
          this.aoFrame = this.frameId;
        } else if (useAO && this.asyncPipelines && !this.ssao.ready) {
          void this.ssao.warm();
        }
        // 4) transparents reading the copies — final pass, so discard MSAA color & depth attachments
        if (hasTrans) {
          const frameTransparent = this.frameBindGroup(ubo, true, opts.shadows !== false);
          pass = encoder.beginRenderPass({ label: 'transparent', colorAttachments: colorAtt(true, true, true), depthStencilAttachment: depthAtt(true, true) });
          this.drawItems(pass, transparent, frameTransparent);
          pass.end();
        }
      } else {
        const pass = encoder.beginRenderPass({ label: 'scene', colorAttachments: colorAtt(!clear, true, true), depthStencilAttachment: depthAtt(!clear, false) });
        this.drawItems(pass, opaque, frameOpaque);
        this.drawItems(pass, transparent, frameOpaque);
        pass.end();
      }
      this.prevViewProj.copy(viewProj);
    } finally {
      opaque.length = 0;
      transparent.length = 0;
      points.length = 0;
      this._viewDepth--;
    }
  }

  // ───────────────────────────────────────── collection

  private inFrustum(m: Mesh, frustum: Frustum, minRadius = 0): boolean {
    const im = m as unknown as InstancedMesh;
    const g = m.geometry as unknown as { boundingSphere: Sphere | null; computeBoundingSphere(): void };
    let s: Sphere | null;
    if (im.isInstancedMesh) {
      if (!im.boundingSphere) im.computeBoundingSphere();
      s = im.boundingSphere;
    } else {
      if (!g.boundingSphere) g.computeBoundingSphere();
      s = g.boundingSphere;
    }
    if (!s || !Number.isFinite(s.radius)) return true;
    _sphere.copy(s).applyMatrix4(m.matrixWorld);
    if (minRadius > 0 && !im.isInstancedMesh && _sphere.radius < minRadius) return false;
    return frustum.intersectsSphere(_sphere);
  }

  private collectItems(
    m: Mesh,
    pass: 'color' | 'shadow',
    clip: boolean,
    opaque: DrawItem[],
    transparent: DrawItem[] | null,
    colorFormats: GPUTextureFormat[],
    _unused: unknown[],
    samples: number,
    depthFormat: GPUTextureFormat | null = 'depth32float',
    camPos?: Vector3,
  ): void {
    const geometry = m.geometry as unknown as DrawItem['geometry'];
    const mats = m.material as Material | Material[];
    const im = m as unknown as InstancedMesh;
    const sk = m as unknown as SkinnedMesh;
    const skinned = !!sk.isSkinnedMesh && !!sk.skeleton;
    let instanceCount = im.isInstancedMesh ? im.count : 1;
    const ig = geometry as unknown as { isInstancedBufferGeometry?: boolean; instanceCount?: number };
    if (ig.isInstancedBufferGeometry) {
      let n = ig.instanceCount ?? Infinity;
      if (!Number.isFinite(n)) {
        n = Infinity;
        for (const a of Object.values(geometry.attributes)) {
          const aa = a as unknown as { isInstancedBufferAttribute?: boolean; data?: { isInstancedInterleavedBuffer?: boolean; count: number }; count: number };
          if (aa.isInstancedBufferAttribute) n = Math.min(n, aa.count);
          else if (aa.data?.isInstancedInterleavedBuffer) n = Math.min(n, aa.data.count);
        }
        if (!Number.isFinite(n)) n = 1;
      }
      instanceCount = n;
    }
    if (instanceCount <= 0) return;
    const block = this.instanceBlock(m, skinned);
    let z = 0;
    if (camPos) {
      _v.setFromMatrixPosition(m.matrixWorld);
      z = _v.distanceToSquared(camPos);
    }
    const attrInfo = this.geomAttrInfo(geometry);
    const push = (material: Material, group: { start: number; count: number } | null) => {
      if (!material || !material.visible) return;
      if (pass === 'shadow' && material.transparent) return;
      const variant: ProgramVariant = { pass, clip, attributes: attrInfo.names, skinned };
      const prog = this.programFor(material, variant, attrInfo.sorted);
      if (!prog) return;
      const binding = this.geometryBinding(geometry, prog, attrInfo.sig);
      if (!binding) return;
      const pipeline = this.pipelineFor(prog, binding, material, pass, colorFormats, depthFormat, samples);
      if (!pipeline) return;
      const item: DrawItem = {
        object: m,
        geometry,
        material,
        group,
        program: prog,
        binding,
        pipeline,
        block,
        instanceCount,
        z,
        order: m.renderOrder ?? 0,
        transparent: material.transparent,
      };
      if (pass === 'color' && material.transparent && transparent) transparent.push(item);
      else opaque.push(item);
    };
    if (Array.isArray(mats)) {
      const groups = geometry.groups ?? [];
      for (const g of groups) push(mats[g.materialIndex ?? 0], g);
    } else push(mats, null);
  }

  private geomAttrInfo(geometry: GeometryLike): { keys: string[]; refs: unknown[]; datas: unknown[]; names: Set<string>; sorted: string; sig: string } {
    const attrs = geometry.attributes;
    const cached = this.geomAttrs.get(geometry);
    if (cached) {
      const ck = cached.keys;
      const cr = cached.refs;
      const cd = cached.datas;
      let i = 0;
      let same = true;
      for (const k in attrs) {
        const a = attrs[k];
        if (i >= ck.length || ck[i] !== k || cr[i] !== a || cd[i] !== (a as unknown as { data?: unknown }).data) {
          same = false;
          break;
        }
        i++;
      }
      if (same && i === ck.length) return cached;
    }
    const keys = Object.keys(attrs);
    const refs = new Array<unknown>(keys.length);
    const datas = new Array<unknown>(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const a = attrs[keys[i]];
      refs[i] = a;
      datas[i] = (a as unknown as { data?: unknown }).data;
    }
    const names = new Set(keys);
    const sorted = keys.slice().sort().join(',');
    const sig = attrSignature(geometry);
    const info = { keys, refs, datas, names, sorted, sig };
    this.geomAttrs.set(geometry, info);
    return info;
  }

  /** Write (once per frame) the instance block of an object. */
  private instanceBlock(m: Mesh, skinned: boolean): InstanceBlock {
    const prev = this.blocks.get(m);
    if (prev && prev.frame === this.frameId) return prev;
    const im = m as unknown as InstancedMesh;
    const sk = m as unknown as SkinnedMesh;
    const w = m.matrixWorld.elements;
    let count = 1;
    let identity = false;
    if (im.isInstancedMesh) {
      count = Math.min(im.count, MAX_INSTANCES_PER_DRAW);
      identity = isIdentity(w);
      if (identity) {
        const shared = this.sharedInstBlocks.get(im.instanceMatrix);
        if (shared && shared.frame === this.frameId && shared.count === count && shared.colorArr === im.instanceColor) {
          this.blocks.set(m, shared);
          return shared;
        }
      }
    } else if (skinned) {
      const shared = this.sharedSkelBlocks.get(sk.skeleton);
      if (shared && shared.frame === this.frameId) {
        this.blocks.set(m, shared);
        return shared;
      }
      count = 1 + sk.skeleton.bones.length;
    }
    const bytes = Math.max(count, 1) * INSTANCE_BYTES;
    const { page, offset } = this.allocBlock(bytes);
    const P = this.pages[page];
    const d = P.data;
    let o = offset >> 2;
    if (im.isInstancedMesh) {
      const src = im.instanceMatrix.array as Float32Array;
      const col = im.instanceColor ? (im.instanceColor.array as Float32Array) : null;
      for (let i = 0; i < count; i++, o += INSTANCE_FLOATS) {
        const si = i * 16;
        if (identity) {
          for (let k = 0; k < 16; k++) d[o + k] = src[si + k];
        } else mul4(w, src, si, d, o);
        if (col) {
          const ci = i * 3;
          d[o + 16] = col[ci];
          d[o + 17] = col[ci + 1];
          d[o + 18] = col[ci + 2];
        } else {
          d[o + 16] = 1;
          d[o + 17] = 1;
          d[o + 18] = 1;
        }
        d[o + 19] = 1;
      }
    } else if (skinned) {
      // 'attached' bind: vertices go straight through the bone matrices (bone.matrixWorld × boneInverse)
      sk.skeleton.update();
      for (let k = 0; k < 16; k++) d[o + k] = IDENTITY_MAT16[k];
      d[o + 16] = d[o + 17] = d[o + 18] = d[o + 19] = 1;
      o += INSTANCE_FLOATS;
      const bm = sk.skeleton.boneMatrices as Float32Array;
      for (let b = 0; b < count - 1; b++, o += INSTANCE_FLOATS) {
        const bi = b * 16;
        for (let k = 0; k < 16; k++) d[o + k] = bm[bi + k];
        d[o + 16] = d[o + 17] = d[o + 18] = d[o + 19] = 1;
      }
    } else {
      for (let k = 0; k < 16; k++) d[o + k] = w[k];
      d[o + 16] = d[o + 17] = d[o + 18] = d[o + 19] = 1;
    }
    this.info.instances += count;
    const block: InstanceBlock = { frame: this.frameId, page, offset, count, colorArr: im.isInstancedMesh ? im.instanceColor : undefined };
    this.blocks.set(m, block);
    if (im.isInstancedMesh && identity) this.sharedInstBlocks.set(im.instanceMatrix, block);
    else if (skinned) this.sharedSkelBlocks.set(sk.skeleton, block);
    return block;
  }

  private allocBlock(bytes: number): { page: number; offset: number } {
    const need = Math.ceil(bytes / BLOCK_ALIGN) * BLOCK_ALIGN;
    const bindSize = MAX_INSTANCES_PER_DRAW * INSTANCE_BYTES;
    // a block may start anywhere its fixed-size binding window [offset, offset + bindSize) still fits
    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i];
      if (p.used + bindSize <= PAGE_BYTES) {
        const offset = p.used;
        p.used += need;
        return { page: i, offset };
      }
    }
    const buffer = this.device.createBuffer({ label: `instances${this.pages.length}`, size: PAGE_BYTES, usage: BufferUsage.STORAGE | BufferUsage.COPY_DST });
    const page: Page = { buffer, data: new Float32Array(PAGE_BYTES / 4), used: need, bindGroup: null };
    page.bindGroup = this.device.createBindGroup({
      label: 'objects',
      layout: this.objectLayout,
      entries: [{ binding: 0, resource: { buffer, offset: 0, size: bindSize } }],
    });
    this.pages.push(page);
    return { page: this.pages.length - 1, offset: 0 };
  }

  // ───────────────────────────────────────── programs & pipelines

  private programFor(material: Material, variant: ProgramVariant, sortedAttrs?: string): ProgramEntry | null {
    const mat = material as Material & { getProgram?: (v: ProgramVariant) => ProgramSource };
    if (!mat.getProgram) return null;
    let st = this.materials.get(material);
    if (!st) {
      st = { slots: new Map(), version: material.version, programs: new Map(), textures: new Map() };
      this.materials.set(material, st);
    }
    if (st.version !== material.version) {
      st.version = material.version;
      st.programs.clear();
      st.textures.clear();
    }
    const attrKey = sortedAttrs ?? [...variant.attributes].sort().join(',');
    const vkey = `${variant.pass}|${variant.clip ? 1 : 0}|${variant.skinned ? 1 : 0}|${attrKey}|${material.alphaTest > 0 ? 1 : 0}|${material.vertexColors ? 1 : 0}`;
    const cached = st.programs.get(vkey);
    if (cached) return cached;
    const source = mat.getProgram(variant);
    let entry = this.programs.get(source.key);
    if (!entry) {
      const built = this.buildProgram(source);
      if (!built) return null;
      entry = built;
      this.programs.set(source.key, entry);
    }
    st.programs.set(vkey, entry);
    st.textures.set(entry, source.textures);
    return entry;
  }

  /** Full WGSL for a program (prelude + material bindings + code), preprocessed. */
  assemble(source: ProgramSource, extraDefines: Defines = {}): string {
    const d: Defines = { ...source.defines, ...extraDefines };
    const consts = '';
    const ul = new UniformLayout('MaterialUniforms', source.uniforms);
    let mat = ul.wgsl() + '\n@group(1) @binding(0) var<uniform> material: MaterialUniforms;\n';
    source.textures.forEach((t, i) => {
      mat += `@group(1) @binding(${1 + i * 2}) var ${t.name}: ${wgslTextureType(t.type, t.filterable !== false)};\n`;
      mat += `@group(1) @binding(${2 + i * 2}) var ${t.name}_s: sampler;\n`;
    });
    const parts = [consts, FRAME_STRUCT_WGSL, FRAME_BINDINGS_WGSL, this.envChunk, HELPERS_WGSL, source.lit ? LIGHTING_WGSL : '', mat, source.code];
    return preprocess(parts.join('\n'), d);
  }

  private buildProgram(source: ProgramSource): ProgramEntry | null {
    const dev = this.device;
    let code: string;
    try {
      code = this.assemble(source);
    } catch (e) {
      console.error('[gpu] shader preprocess failed', e);
      return null;
    }
    if (source.code.includes('sceneColor')) this.usesSceneColor = true;
    const h = hashString(code) + ':' + code.length;
    let module = this.modules.get(h);
    if (!module) {
      module = dev.createShaderModule({ label: source.key.slice(0, 60), code });
      this.modules.set(h, module);
      if (import.meta.env?.DEV) {
        void module.getCompilationInfo().then((info) => {
          const errs = info.messages.filter((m) => m.type === 'error');
          if (errs.length) {
            const lines = code.split('\n');
            for (const m of errs) console.error(`[gpu] WGSL error ${m.lineNum}:${m.linePos} ${m.message}\n> ${lines[m.lineNum - 1] ?? ''}`);
          }
        });
      }
    }
    const uniformLayout = new UniformLayout('MaterialUniforms', source.uniforms);
    const entries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT, buffer: { type: 'uniform' } }];
    source.textures.forEach((t, i) => {
      const depth = t.type === 'texture_depth_2d';
      const filterable = t.filterable !== false;
      entries.push({
        binding: 1 + i * 2,
        visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT,
        texture: { sampleType: depth ? 'depth' : filterable ? 'float' : 'unfilterable-float', viewDimension: bindingToDimension(t.type) },
      });
      entries.push({ binding: 2 + i * 2, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT, sampler: { type: depth || !filterable ? 'non-filtering' : 'filtering' } });
    });
    const materialLayout = dev.createBindGroupLayout({ label: 'material', entries });
    const pipelineLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, materialLayout, this.objectLayout] });
    return { source, module, materialLayout, pipelineLayout, uniformLayout, pipelines: new Map(), id: _programId++, declKey: declKey(source.uniforms, source.textures) + '|' + source.textures.map((t) => t.filterable !== false).join() };
  }

  private geometryBinding(geometry: GeometryLike, prog: ProgramEntry, attrSig?: string): GeometryBinding | null {
    let map = this.bindings.get(geometry);
    if (!map) {
      map = new Map();
      this.bindings.set(geometry, map);
    }
    // the attribute set may change (setAttribute): key on the attribute identities
    const ak = attrSig ?? attrSignature(geometry);
    const key = `${prog.id}|${ak}`;
    let b = map.get(key);
    if (b === undefined) {
      b = bindGeometry(geometry, prog.source.vertex);
      if (!b && import.meta.env?.DEV) console.warn('[gpu] geometry lacks attributes for', prog.source.key.slice(0, 80), prog.source.vertex.map((s) => s.name));
      if (map.size > 32) map.clear();
      map.set(key, b);
    }
    return b;
  }

  private pipelineFor(
    prog: ProgramEntry,
    binding: GeometryBinding,
    m: Material,
    pass: 'color' | 'shadow',
    colorFormats: GPUTextureFormat[],
    depthFormat: GPUTextureFormat | null,
    samples: number,
  ): GPURenderPipeline | null {
    const side = pass === 'shadow' ? (m.shadowSide ?? 2) : m.side;
    const fmtKey = colorFormats.length === 0 ? '' : colorFormats.length === 1 ? colorFormats[0] : colorFormats.join(',');
    const bk = pass === 'color' ? blendKey(m) : '0';
    const stateFlags = (m.depthTest ? 1 : 0) | (m.depthWrite ? 2 : 0) | (m.colorWrite ? 4 : 0) | (m.depthFunc << 3) | (side << 7);
    const po = m.polygonOffset ? `${m.polygonOffsetFactor}/${m.polygonOffsetUnits}` : '';
    const prefix = `${binding.key}|${pass}|${fmtKey}|${depthFormat ?? ''}|`;
    const suffix = `|${bk}|${stateFlags}|${po}`;
    const key = `${prefix}${samples}${suffix}`;
    let p = prog.pipelines.get(key);
    if (p) return p;
    const blend = pass === 'color' ? blendState(m) : undefined;
    const desc = this.pipelineDesc(prog, binding, m, pass, colorFormats, depthFormat, samples, side, blend);
    // the twins a quality change needs next (MSAA on / off): build them off the queue now
    if (pass === 'color') for (const n of this.warmSamples) if (n !== samples) this.queuePipeline(prog, `${prefix}${n}${suffix}`, { ...desc, multisample: { count: n } }, true);
    if (this.asyncPipelines) {
      // compiling on the queue would stall the GPU (seconds on some phones): skip this draw until it is built
      this.queuePipeline(prog, key, desc, false);
      return null;
    }
    try {
      p = this.device.createRenderPipeline(desc);
    } catch (e) {
      console.error('[gpu] pipeline creation failed', prog.source.key, e);
      return null;
    }
    prog.pipelines.set(key, p);
    this.info.pipelines++;
    return p;
  }

  /** Create a pipeline on the browser's compile threads; it joins the cache when ready. */
  private queuePipeline(prog: ProgramEntry, key: string, desc: GPURenderPipelineDescriptor, twin = false): void {
    const pk = `${prog.id}#${key}`;
    if (prog.pipelines.has(key) || this.pendingPrimary.has(pk) || this.failedPipelines.has(pk)) return;
    const existingTwin = this.pendingTwins.get(pk);
    if (existingTwin) {
      if (!twin) {
        this.pendingTwins.delete(pk);
        const promoted = existingTwin.finally(() => this.pendingPrimary.delete(pk));
        this.pendingPrimary.set(pk, promoted);
      }
      return;
    }
    const bucket = twin ? this.pendingTwins : this.pendingPrimary;
    const job = this.device
      .createRenderPipelineAsync(desc)
      .then((pipe) => {
        if (!prog.pipelines.has(key)) {
          prog.pipelines.set(key, pipe);
          this.info.pipelines++;
        }
      })
      .catch((e: unknown) => {
        this.failedPipelines.add(pk);
        console.error('[gpu] pipeline creation failed', prog.source.key, e);
      })
      .finally(() => bucket.delete(pk));
    bucket.set(pk, job);
  }

  private pipelineDesc(
    prog: ProgramEntry,
    binding: GeometryBinding,
    m: Material,
    pass: 'color' | 'shadow',
    colorFormats: GPUTextureFormat[],
    depthFormat: GPUTextureFormat | null,
    samples: number,
    side: number,
    blend: GPUBlendState | undefined,
  ): GPURenderPipelineDescriptor {
    const src = prog.source;
    const shadow = pass === 'shadow';
    const fragEntry = src.fragmentEntry;
    const desc: GPURenderPipelineDescriptor = {
      label: src.key.slice(0, 50),
      layout: prog.pipelineLayout,
      vertex: { module: prog.module, entryPoint: src.vertexEntry, buffers: binding.layouts },
      primitive: { topology: 'triangle-list', cullMode: cullMode(side), frontFace: 'ccw' },
      multisample: { count: samples },
    };
    if (depthFormat) {
      const ds: GPUDepthStencilState = {
        format: depthFormat,
        depthWriteEnabled: shadow ? true : m.depthWrite,
        depthCompare: shadow ? 'greater-equal' : depthCompare(m.depthFunc, m.depthTest),
      };
      if (shadow) {
        // push casters away from the light (reversed-Z: smaller depth = farther)
        ds.depthBias = -2;
        ds.depthBiasSlopeScale = -2.5;
        ds.depthBiasClamp = 0;
      } else if (m.polygonOffset) {
        ds.depthBias = -Math.round(m.polygonOffsetUnits);
        ds.depthBiasSlopeScale = -m.polygonOffsetFactor;
      }
      desc.depthStencil = ds;
    }
    if (fragEntry) {
      desc.fragment = {
        module: prog.module,
        entryPoint: fragEntry,
        targets: shadow ? [] : colorFormats.map((format) => ({ format, blend, writeMask: m.colorWrite ? 0xf : 0 })),
      };
    }
    return desc;
  }

  // ───────────────────────────────────────── bind groups

  private materialBindGroup(item: DrawItem): GPUBindGroup | null {
    const m = item.material as Material & { writeUniforms?: (b: UniformBuffer) => void };
    const st = this.materials.get(m)!;
    const prog = item.program;
    const sig = prog.declKey;
    let slot = st.slots.get(sig);
    if (!slot) {
      slot = { ubo: new UniformBuffer(this.device, prog.uniformLayout, `mat:${m.name}`), bindGroups: new Map(), lastKey: '', lastBindGroup: null, frame: -1 };
      st.slots.set(sig, slot);
    }
    if (slot.frame !== this.frameId) {
      slot.frame = this.frameId;
      m.writeUniforms?.(slot.ubo);
      slot.ubo.upload();
    }
    // textures
    const slots = st.textures.get(prog) ?? prog.source.textures;
    const nSlots = slots.length;
    if (nSlots === 0) {
      if (slot.lastBindGroup && slot.lastKey === '0') return slot.lastBindGroup;
      let bg: GPUBindGroup;
      try {
        bg = this.device.createBindGroup({
          label: `mat:${m.name}`,
          layout: prog.materialLayout,
          entries: [{ binding: 0, resource: { buffer: slot.ubo.buffer } }],
        });
      } catch (e) {
        console.error('[gpu] material bind group failed', m.name, e);
        return null;
      }
      slot.lastKey = '0';
      slot.lastBindGroup = bg;
      return bg;
    }
    const bound = this._boundScratch;
    bound.length = nSlots;
    let key = '';
    for (let i = 0; i < nSlots; i++) {
      const s = slots[i];
      const tex = s.get();
      const b = tex ? this.resources.bindTexture(tex) : null;
      bound[i] = b;
      const part = b ? b.key : `ph${s.type}`;
      key = i === 0 ? part : `${key},${part}`;
    }
    if (slot.lastBindGroup && slot.lastKey === key) return slot.lastBindGroup;
    const cached = slot.bindGroups.get(key);
    if (cached) {
      slot.lastKey = key;
      slot.lastBindGroup = cached;
      return cached;
    }
    const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: slot.ubo.buffer } }];
    for (let i = 0; i < nSlots; i++) {
      const t = prog.source.textures[i];
      const b = bound[i];
      const dim = bindingToDimension(t.type);
      const depth = t.type === 'texture_depth_2d';
      const filterable = t.filterable !== false;
      entries.push({ binding: 1 + i * 2, resource: b ? b.view : this.resources.placeholder(dim, depth ? 'depth' : filterable ? 'float' : 'unfilterable') });
      entries.push({
        binding: 2 + i * 2,
        resource: b && filterable && !depth ? b.sampler : this.resources.sampler({ minFilter: 'nearest', magFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
      });
    }
    let bg: GPUBindGroup;
    try {
      bg = this.device.createBindGroup({ label: `mat:${m.name}`, layout: prog.materialLayout, entries });
    } catch (e) {
      console.error('[gpu] material bind group failed', m.name, e);
      return null;
    }
    if (slot.bindGroups.size >= 4) slot.bindGroups.clear();
    slot.bindGroups.set(key, bg);
    slot.lastKey = key;
    slot.lastBindGroup = bg;
    return bg;
  }

  private frameUniformBuffer(): GPUBuffer {
    if (this.frameUBOUsed >= this.frameUBOs.length) {
      this.frameUBOs.push(this.device.createBuffer({ label: `frame${this.frameUBOs.length}`, size: FRAME_BYTES, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST }));
    }
    return this.frameUBOs[this.frameUBOUsed++];
  }

  private frameBindGroup(ubo: GPUBuffer, withSceneCopies: boolean, shadows: boolean): GPUBindGroup {
    const r = this.resources;
    const ibl = this.ibl.targets;
    const sh = shadows && this.shadowView ? this.shadowView : r.placeholder('2d-array', 'depth');
    const spec = ibl.specularView;
    const sc = withSceneCopies && this.sceneColorView ? this.sceneColorView : r.placeholder('2d', 'float');
    const sd = withSceneCopies && this.sceneDepthView ? this.sceneDepthView : r.placeholder('2d', 'unfilterable');
    const ao = this.ssao.view;
    const envN = this.envTextures.length;
    const envViews = this._envViewsScratch;
    envViews.length = envN;
    for (let i = 0; i < envN; i++) {
      const t = this.envTextures[i];
      const tex = t.get();
      const b = tex ? r.bindTexture(tex) : null;
      envViews[i] = b ? b.view : r.placeholder(bindingToDimension(t.type), t.type === 'texture_depth_2d' ? 'depth' : 'float');
    }

    const flag = (withSceneCopies ? 1 : 0) | (shadows ? 2 : 0);
    let byFlag = this.frameBGs.get(ubo);
    if (!byFlag) {
      byFlag = new Map();
      this.frameBGs.set(ubo, byFlag);
    }
    const cached = byFlag.get(flag);
    if (
      cached &&
      cached.envGen === this.envGeneration &&
      cached.sh === sh &&
      cached.spec === spec &&
      cached.sc === sc &&
      cached.sd === sd &&
      cached.ao === ao &&
      cached.envViews.length === envN
    ) {
      let match = true;
      for (let i = 0; i < envN; i++) {
        if (cached.envViews[i] !== envViews[i]) {
          match = false;
          break;
        }
      }
      if (match) return cached.bg;
    }

    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: ubo } },
      { binding: 1, resource: sh },
      { binding: 2, resource: this.shadowSampler },
      { binding: 3, resource: spec },
      { binding: 4, resource: this.linearClamp },
      { binding: 5, resource: this.ibl.brdfView },
      { binding: 6, resource: sc },
      { binding: 7, resource: sd },
      { binding: 8, resource: { buffer: ibl.sh } },
      { binding: 9, resource: this.linearRepeat },
      { binding: 10, resource: { buffer: this.envUBO.buffer } },
      { binding: 40, resource: ao },
    ];
    for (let i = 0; i < envN; i++) entries.push({ binding: 11 + i, resource: envViews[i] });
    const bg = this.device.createBindGroup({ label: 'frame', layout: this.frameLayout, entries });
    byFlag.set(flag, { envGen: this.envGeneration, sh, spec, sc, sd, ao, envViews: envViews.slice(0, envN), bg });
    return bg;
  }

  // ───────────────────────────────────────── drawing

  private drawItems(pass: GPURenderPassEncoder, items: DrawItem[], frameBG: GPUBindGroup): void {
    if (!items.length) return;
    pass.setBindGroup(0, frameBG);
    let lastPipe: GPURenderPipeline | null = null;
    let lastMatBG: GPUBindGroup | null = null;
    let lastMat: Material | null = null;
    let lastProg: ProgramEntry | null = null;
    let lastObjPage = -1;
    let lastObjOffset = -1;
    let lastGeom: DrawItem['geometry'] | null = null;
    let lastBinding: GeometryBinding | null = null;
    let lastVertexCount = 0;
    let lastIdxBuf: GPUBuffer | null = null;
    const res = this.resources;
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      let matBG: GPUBindGroup | null = lastMatBG;
      if (it.material !== lastMat || it.program !== lastProg) {
        matBG = this.materialBindGroup(it);
        if (!matBG) continue;
        lastMat = it.material;
        lastProg = it.program;
      }
      if (!matBG) continue;
      if (it.pipeline !== lastPipe) {
        pass.setPipeline(it.pipeline);
        lastPipe = it.pipeline;
      }
      if (matBG !== lastMatBG) {
        pass.setBindGroup(1, matBG);
        lastMatBG = matBG;
      }
      if (it.block.page !== lastObjPage || it.block.offset !== lastObjOffset) {
        const page = this.pages[it.block.page];
        pass.setBindGroup(2, page.bindGroup!, [it.block.offset]);
        lastObjPage = it.block.page;
        lastObjOffset = it.block.offset;
      }
      // vertex buffers (deduplicated across consecutive draws sharing the same geometry/binding, e.g. multi-group meshes)
      const g = it.geometry;
      let vertexCount = lastVertexCount;
      if (g !== lastGeom || it.binding !== lastBinding) {
        const srcs = it.binding.sources;
        vertexCount = Infinity;
        for (let i = 0; i < srcs.length; i++) {
          const s = srcs[i];
          if (s.kind === 'attr') {
            const e = res.attributeBuffer(s.attr);
            pass.setVertexBuffer(i, e.buffer);
            if (!s.attr.isInstancedBufferAttribute) vertexCount = Math.min(vertexCount, s.attr.count);
          } else if (s.kind === 'inter') {
            const e = res.interleavedBuffer(s.buffer);
            pass.setVertexBuffer(i, e.buffer);
            if (!s.buffer.isInstancedInterleavedBuffer) vertexCount = Math.min(vertexCount, s.buffer.count);
          } else pass.setVertexBuffer(i, res.zeroBuffer);
        }
        lastGeom = g;
        lastBinding = it.binding;
        lastVertexCount = vertexCount;
      }
      const dr = g.drawRange;
      const index = g.index;
      let start = dr ? dr.start : 0;
      let count = dr ? dr.count : Infinity;
      if (it.group) {
        const drEnd = dr ? dr.start + dr.count : Infinity;
        start = Math.max(start, it.group.start);
        count = Math.min(count, it.group.start + it.group.count - start, drEnd - start);
      }
      if (index) {
        count = Math.min(count, index.count - start);
        if (count <= 0) continue;
        const ib = res.indexBuffer(index);
        if (ib.buffer !== lastIdxBuf) {
          pass.setIndexBuffer(ib.buffer, ib.format);
          lastIdxBuf = ib.buffer;
        }
        pass.drawIndexed(count, it.instanceCount, start, 0, 0);
      } else {
        if (!Number.isFinite(vertexCount)) vertexCount = 0;
        count = Math.min(count, vertexCount - start);
        if (count <= 0) continue;
        pass.draw(count, it.instanceCount, start, 0);
      }
      this.info.calls++;
      this.info.triangles += Math.floor(count / 3) * it.instanceCount;
    }
  }

  // ───────────────────────────────────────── frame uniforms

  private writeFrameUniforms(
    camera: Camera,
    target: RenderTarget,
    lights: { sun: DirectionalLight | null; points: PointLight[]; hemi: { sky: Color; ground: Color }; ambient: Color },
    opts: RenderOptions,
    camPos: Vector3,
    viewProj: Matrix4,
    useAO = false,
  ): void {
    const fd = this.frameData;
    fd.fill(0);
    const cam = camera as Camera & { near: number; far: number; isOrthographicCamera?: boolean };
    writeMat(fd, F.view, camera.matrixWorldInverse);
    writeMat(fd, F.proj, camera.projectionMatrix);
    writeMat(fd, F.viewProj, viewProj);
    writeMat(fd, F.invView, camera.matrixWorld);
    writeMat(fd, F.invProj, camera.projectionMatrixInverse);
    _m2.copy(viewProj).invert();
    writeMat(fd, F.invViewProj, _m2);
    // with AO the previous matrix is the one the AO history was rendered with (other views may render in between)
    const aoLive = useAO && this.ssao.valid && this.frameId - this.aoFrame <= 2;
    writeMat(fd, F.prevViewProj, aoLive ? this.aoViewProj : this.prevViewProj);
    if (aoLive) {
      fd[F.shadowParams2 + 2] = this.ssao.settings.strength;
      fd[F.shadowParams2 + 3] = this.ssao.settings.debug ? 1 : 0;
    }
    fd[F.cameraPos] = camPos.x;
    fd[F.cameraPos + 1] = camPos.y;
    fd[F.cameraPos + 2] = camPos.z;
    fd[F.cameraPos + 3] = this.time;
    camera.getWorldDirection(_v);
    fd[F.cameraDir] = _v.x;
    fd[F.cameraDir + 1] = _v.y;
    fd[F.cameraDir + 2] = _v.z;
    fd[F.cameraDir + 3] = cam.near;
    fd[F.viewport] = target.width;
    fd[F.viewport + 1] = target.height;
    fd[F.viewport + 2] = 1 / target.width;
    fd[F.viewport + 3] = 1 / target.height;
    fd[F.params] = cam.far;
    fd[F.params + 1] = 1;
    fd[F.params + 2] = this.dt;
    fd[F.params + 3] = this.frameId;
    const sun = lights.sun;
    if (sun) {
      if (!opts.skipWorldUpdate) {
        sun.updateMatrixWorld();
        sun.target.updateMatrixWorld();
      }
      _v.setFromMatrixPosition(sun.matrixWorld).sub(_v2.setFromMatrixPosition(sun.target.matrixWorld)).normalize();
      fd[F.sunDir] = _v.x;
      fd[F.sunDir + 1] = _v.y;
      fd[F.sunDir + 2] = _v.z;
      fd[F.sunDir + 3] = this.shadowState.valid && opts.shadows !== false && sun.castShadow ? 1 : 0;
      fd[F.sunColor] = sun.color.r * sun.intensity;
      fd[F.sunColor + 1] = sun.color.g * sun.intensity;
      fd[F.sunColor + 2] = sun.color.b * sun.intensity;
      fd[F.sunColor + 3] = sun.intensity > 0 ? 1 : 0;
    }
    const h = lights.hemi;
    const a = lights.ambient;
    fd[F.ambientSky] = h.sky.r + a.r;
    fd[F.ambientSky + 1] = h.sky.g + a.g;
    fd[F.ambientSky + 2] = h.sky.b + a.b;
    fd[F.ambientSky + 3] = this.environmentIntensity;
    fd[F.ambientGround] = h.ground.r + a.r;
    fd[F.ambientGround + 1] = h.ground.g + a.g;
    fd[F.ambientGround + 2] = h.ground.b + a.b;
    fd[F.ambientGround + 3] = cam.isOrthographicCamera ? 1 : 0;
    if (opts.clipPlane) {
      fd[F.clipPlane] = opts.clipPlane.normal.x;
      fd[F.clipPlane + 1] = opts.clipPlane.normal.y;
      fd[F.clipPlane + 2] = opts.clipPlane.normal.z;
      fd[F.clipPlane + 3] = opts.clipPlane.constant;
    }
    const sh = this.shadowState;
    if (sh.valid) {
      for (let i = 0; i < sh.count; i++) writeMat(fd, F.cascades + i * 16, sh.matrices[i]);
      for (let i = 0; i < 4; i++) {
        fd[F.cascadeSplits + i] = sh.splits[i] || 0;
        fd[F.cascadeTexels + i] = sh.texelWorlds[i] || 0;
      }
      fd[F.shadowParams] = this.shadows.bias;
      fd[F.shadowParams + 1] = this.shadows.normalBias;
      fd[F.shadowParams + 2] = sh.texel;
      fd[F.shadowParams + 3] = sh.count;
      fd[F.shadowParams2] = this.shadows.softness;
      fd[F.shadowParams2 + 1] = 0.8;
    }
    // point lights: nearest to the camera first
    const pts = lights.points;
    if (pts.length > MAX_POINT_LIGHTS) {
      pts.sort((p, q) => _v.setFromMatrixPosition(p.matrixWorld).distanceToSquared(camPos) - _v2.setFromMatrixPosition(q.matrixWorld).distanceToSquared(camPos));
    }
    const n = Math.min(pts.length, MAX_POINT_LIGHTS);
    fd[F.pointInfo] = n;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      _v.setFromMatrixPosition(p.matrixWorld);
      const o = F.points + i * 8;
      fd[o] = _v.x;
      fd[o + 1] = _v.y;
      fd[o + 2] = _v.z;
      fd[o + 3] = p.distance;
      fd[o + 4] = p.color.r * p.intensity;
      fd[o + 5] = p.color.g * p.intensity;
      fd[o + 6] = p.color.b * p.intensity;
      fd[o + 7] = p.decay;
    }
  }

  // ───────────────────────────────────────── scene copies

  private ensureSceneCopies(w: number, h: number, needColor: boolean): void {
    if (!this.sceneDepth || this.sceneDepth.width !== w || this.sceneDepth.height !== h) {
      this.sceneDepth?.destroy();
      this.sceneDepth = this.device.createTexture({ label: 'sceneDepth', size: [w, h], format: 'r32float', usage: TextureUsage.TEXTURE_BINDING | TextureUsage.RENDER_ATTACHMENT });
      this.sceneDepthView = this.sceneDepth.createView();
    }
    if (needColor && (!this.sceneColor || this.sceneColor.width !== w || this.sceneColor.height !== h)) {
      this.sceneColor?.destroy();
      this.sceneColor = this.device.createTexture({ label: 'sceneColor', size: [w, h], format: SCENE_COLOR_FORMAT, usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
      this.sceneColorView = this.sceneColor.createView();
    }
  }

  private depthCopyDesc(samples: number): GPURenderPipelineDescriptor {
    const module = this.device.createShaderModule({ label: 'depthcopy', code: preprocess(DEPTH_COPY_WGSL, samples > 1 ? { MSAA: 1 } : {}) });
    return {
      label: `depthcopy-${samples > 1 ? 'msaa' : 'single'}`,
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'r32float' }] },
      primitive: { topology: 'triangle-list' },
    };
  }

  private queueDepthCopy(samples: number, twin = false): Promise<void> {
    const k = samples > 1 ? 'msaa' : 'single';
    if (this.depthCopy.has(k)) return Promise.resolve();
    const pk = `depthcopy-${k}`;
    const existingPrimary = this.pendingPrimary.get(pk);
    if (existingPrimary) return existingPrimary;
    const existingTwin = this.pendingTwins.get(pk);
    if (existingTwin) {
      if (!twin) {
        this.pendingTwins.delete(pk);
        const promoted = existingTwin.finally(() => this.pendingPrimary.delete(pk));
        this.pendingPrimary.set(pk, promoted);
        return promoted;
      }
      return existingTwin;
    }
    const bucket = twin ? this.pendingTwins : this.pendingPrimary;
    const job = this.device
      .createRenderPipelineAsync(this.depthCopyDesc(samples))
      .then((p) => {
        if (!this.depthCopy.has(k)) this.depthCopy.set(k, p);
      })
      .catch(() => {})
      .finally(() => bucket.delete(pk));
    bucket.set(pk, job);
    return job;
  }

  private copyDepth(encoder: GPUCommandEncoder, depth: GPUTexture, samples: number, cachedDepthOnly?: GPUTextureView | null): boolean {
    const key = samples > 1 ? 'msaa' : 'single';
    for (const n of this.warmSamples) {
      if ((n > 1) !== (samples > 1)) void this.queueDepthCopy(n, true);
    }
    let pipe = this.depthCopy.get(key);
    if (!pipe) {
      if (this.asyncPipelines) {
        void this.queueDepthCopy(samples, false);
        return false;
      }
      pipe = this.device.createRenderPipeline(this.depthCopyDesc(samples));
      this.depthCopy.set(key, pipe);
    }
    let bg: GPUBindGroup;
    if (this.depthCopyBG && this.depthCopyBG.pipe === pipe && this.depthCopyBG.depth === depth) {
      bg = this.depthCopyBG.bg;
    } else {
      const view = cachedDepthOnly ?? depth.createView({ aspect: 'depth-only' });
      bg = this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: view }] });
      this.depthCopyBG = { pipe, depth, bg };
    }
    const pass = encoder.beginRenderPass({ label: 'depthcopy', colorAttachments: [{ view: this.sceneDepthView!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    return true;
  }

  // ───────────────────────────────────────── environment capture (IBL)

  private captureEnvironment(encoder: GPUCommandEncoder): void {
    const dev = this.device;
    if (!this.captureModule) {
      const layout1 = dev.createBindGroupLayout({
        entries: [{ binding: 0, visibility: ShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } }],
      });
      const code = preprocess([FRAME_STRUCT_WGSL, FRAME_BINDINGS_WGSL, this.envChunk, HELPERS_WGSL, CAPTURE_WGSL].join('\n'), {});
      const module = dev.createShaderModule({ label: 'ibl-capture', code });
      const pipeline = dev.createComputePipeline({
        label: 'ibl-capture',
        layout: dev.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, layout1] }),
        compute: { module, entryPoint: 'captureMain' },
      });
      this.captureModule = { pipeline, layout1 };
    }
    const ubo = this.frameUniformBuffer();
    this.frameData.fill(0);
    this.frameData[F.cameraPos + 3] = this.time;
    dev.queue.writeBuffer(ubo, 0, this.frameData.buffer, 0, FRAME_BYTES);
    const frameBG = this.frameBindGroup(ubo, false, false);
    const tex = this.ibl.captureTexture;
    const bg1 = dev.createBindGroup({ layout: this.captureModule.layout1, entries: [{ binding: 0, resource: tex.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1 }) }] });
    const pass = encoder.beginComputePass({ label: 'ibl-capture' });
    pass.setPipeline(this.captureModule.pipeline);
    pass.setBindGroup(0, frameBG);
    pass.setBindGroup(1, bg1);
    const n = Math.ceil(this.ibl.captureSize / 8);
    pass.dispatchWorkgroups(n, n, 6);
    pass.end();
    this.ibl.process(encoder, (t, layers, enc) => this.resources.generateMips(t, 'rgba16float', 0, layers, enc));
  }

  // ───────────────────────────────────────── utilities

  /** Pre-create the pipelines of everything visible (avoids first-frame hitches). */
  async compile(scene: Scene, camera: Camera, target: RenderTarget): Promise<void> {
    // building the draw lists creates/queues the pipelines; the work is discarded
    const saved = this.encoder_;
    const auto = !saved;
    const warmExtras: Promise<void>[] = [];
    if (this.asyncPipelines) {
      warmExtras.push(this.queueDepthCopy(target.samples, false));
      if (this.ssao.settings.enabled) warmExtras.push(this.ssao.warm());
    }
    try {
      if (this.shadows.enabled) this.prepareShadows(scene, camera);
      this.render(scene, camera, { target, opaqueCopy: true, ao: this.ssao.settings.enabled });
      if (auto) this.endFrame();
    } catch (err) {
      if (auto) this.abortFrame();
      throw err;
    }
    // async mode skipped those draws: wait for all primary pipelines (shadow, color, depthCopy, SSAO)
    // in parallel while letting background MSAA twins finish on their own after loading completes.
    if (this.asyncPipelines) {
      await Promise.all([this.pipelinesReady(true), ...warmExtras, this.device.queue.onSubmittedWorkDone()]);
    } else {
      await this.device.queue.onSubmittedWorkDone();
    }
  }

  /** Pipelines still being built off the queue. */
  get pendingPipelineCount(): number {
    return this.pendingPrimary.size + this.pendingTwins.size;
  }

  /** Resolves once queued pipelines are built (pass primaryOnly = true to ignore background MSAA twins). */
  async pipelinesReady(primaryOnly = false): Promise<void> {
    if (primaryOnly) {
      while (this.pendingPrimary.size) await Promise.all([...this.pendingPrimary.values()]);
      return;
    }
    while (this.pendingPrimary.size || this.pendingTwins.size) {
      await Promise.all([...this.pendingPrimary.values(), ...this.pendingTwins.values()]);
    }
  }

  /** Read back an RGBA8 render target as bytes (rows top to bottom). */
  async readPixels(target: RenderTarget, x = 0, y = 0, w = target.width, h = target.height): Promise<Uint8Array> {
    this.flush();
    const fmt = target.formats[0];
    const bpp = fmt.includes('16float') ? 8 : fmt.includes('32float') ? 16 : 4;
    const bytesPerRow = Math.ceil((w * bpp) / 256) * 256;
    const buf = this.device.createBuffer({ size: bytesPerRow * h, usage: BufferUsage.COPY_DST | BufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: target.gpuColor[0], origin: { x, y } }, { buffer: buf, bytesPerRow }, { width: w, height: h });
    this.device.queue.submit([enc.finish()]);
    await buf.mapAsync(1);
    const src = new Uint8Array(buf.getMappedRange());
    const out = new Uint8Array(w * h * bpp);
    for (let r = 0; r < h; r++) out.set(src.subarray(r * bytesPerRow, r * bytesPerRow + w * bpp), r * w * bpp);
    buf.unmap();
    buf.destroy();
    if (fmt.startsWith('bgra')) for (let i = 0; i < out.length; i += 4) [out[i], out[i + 2]] = [out[i + 2], out[i]];
    return out;
  }

  /** Fill the mip chain of a render target's color attachments (rendered with mipmaps: true). */
  generateMipmaps(target: RenderTarget, opts?: { baseLayer?: number; layers?: number; maxLevels?: number }): void {
    target.ensure(this.device);
    const base = opts?.baseLayer ?? 0;
    const layers = opts?.layers ?? (target.dimension === '3d' ? 1 : target.depthOrLayers);
    const maxLevels = opts?.maxLevels;
    target.gpuColor.forEach((t, i) => this.resources.generateMips(t, target.formats[i], base, layers, this.encoder, maxLevels));
  }

  onDeviceLost(cb: () => void): void {
    this.lostListeners.push(cb);
  }

  dispose(): void {
    this.abortFrame();
    for (const p of this.pages) p.buffer.destroy();
    for (const b of this.frameUBOs) b.destroy();
    this.shadowTex?.destroy();
    this.sceneColor?.destroy();
    this.sceneDepth?.destroy();
    this.sceneColor = null;
    this.sceneColorView = null;
    this.sceneDepth = null;
    this.sceneDepthView = null;
    this.depthCopyBG = null;
    this.ssao.destroy();
    this.ibl.destroy();
    this.envUBO.destroy();
    this.pages = [];
    this.frameUBOs = [];
    this.failedPipelines.clear();
  }
}

// ───────────────────────────────────────────── helpers

export function wgslTextureType(t: TextureBindingType, filterable: boolean): string {
  void filterable;
  switch (t) {
    case 'texture_3d':
      return 'texture_3d<f32>';
    case 'texture_2d_array':
      return 'texture_2d_array<f32>';
    case 'texture_cube':
      return 'texture_cube<f32>';
    case 'texture_depth_2d':
      return 'texture_depth_2d';
    default:
      return 'texture_2d<f32>';
  }
}

function writeMat(fd: Float32Array, o: number, m: Matrix4): void {
  const e = m.elements;
  for (let i = 0; i < 16; i++) fd[o + i] = e[i];
}

function isIdentity(e: ArrayLike<number>): boolean {
  return e[0] === 1 && e[5] === 1 && e[10] === 1 && e[15] === 1 && e[1] === 0 && e[2] === 0 && e[3] === 0 && e[4] === 0 && e[6] === 0 && e[7] === 0 && e[8] === 0 && e[9] === 0 && e[11] === 0 && e[12] === 0 && e[13] === 0 && e[14] === 0;
}

/** out[o..o+16] = a × b[bo..bo+16] (column-major 4x4). */
function mul4(a: ArrayLike<number>, b: ArrayLike<number>, bo: number, out: Float32Array, o: number): void {
  for (let c = 0; c < 4; c++) {
    const b0 = b[bo + c * 4];
    const b1 = b[bo + c * 4 + 1];
    const b2 = b[bo + c * 4 + 2];
    const b3 = b[bo + c * 4 + 3];
    out[o + c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[o + c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[o + c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[o + c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

/** Reversed-Z orthographic projection (view space looks down -Z; near → depth 1, far → depth 0). */
export function orthoReversed(left: number, right: number, bottom: number, top: number, near: number, far: number, out = new Matrix4()): Matrix4 {
  const w = right - left;
  const h = top - bottom;
  const d = far - near;
  // z_ndc = (z + far) / (far - near)
  out.set(2 / w, 0, 0, -(right + left) / w, 0, 2 / h, 0, -(top + bottom) / h, 0, 0, 1 / d, far / d, 0, 0, 0, 1);
  return out;
}

const _attrIds = new WeakMap<object, number>();
let _attrId = 1;
function attrSignature(g: GeometryLike): string {
  let s = '';
  const attrs = g.attributes;
  for (const name in attrs) {
    const a = attrs[name];
    let id = _attrIds.get(a);
    if (!id) {
      id = _attrId++;
      _attrIds.set(a, id);
    }
    const data = (a as unknown as { data?: object }).data;
    if (data) {
      let did = _attrIds.get(data);
      if (!did) {
        did = _attrId++;
        _attrIds.set(data, did);
      }
      s += `${name}#${id}.${did};`;
    } else {
      s += `${name}#${id};`;
    }
  }
  return s;
}

function findSun(scene: Scene): DirectionalLight | null {
  let sun: DirectionalLight | null = null;
  let any: DirectionalLight | null = null;
  scene.traverseVisible((o: Object3D) => {
    const l = o as unknown as DirectionalLight;
    if (l.isDirectionalLight) {
      if (!any) any = l;
      if (!sun && l.castShadow) sun = l;
    }
  });
  return sun ?? any;
}

function collectLight(o: Object3D, lights: { sun: DirectionalLight | null; points: PointLight[]; hemi: { sky: Color; ground: Color }; ambient: Color }): void {
  const l = o as unknown as Record<string, unknown> & { color: Color; intensity: number; groundColor?: Color };
  if (l.isDirectionalLight) {
    const d = o as unknown as DirectionalLight;
    if (!lights.sun || (d.castShadow && !lights.sun.castShadow)) lights.sun = d;
  } else if (l.isPointLight) {
    if (l.intensity > 0) lights.points.push(o as unknown as PointLight);
  } else if (l.isHemisphereLight) {
    lights.hemi.sky.r += l.color.r * l.intensity;
    lights.hemi.sky.g += l.color.g * l.intensity;
    lights.hemi.sky.b += l.color.b * l.intensity;
    lights.hemi.ground.r += l.groundColor!.r * l.intensity;
    lights.hemi.ground.g += l.groundColor!.g * l.intensity;
    lights.hemi.ground.b += l.groundColor!.b * l.intensity;
  } else if (l.isAmbientLight) {
    lights.ambient.r += l.color.r * l.intensity;
    lights.ambient.g += l.color.g * l.intensity;
    lights.ambient.b += l.color.b * l.intensity;
  }
}
