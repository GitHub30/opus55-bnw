/**
 * Unified rendering backend interface shared by WebGPU (default, static) and the lazy-loaded WebGL2
 * fallback (src/webgl/backend.ts). Keeping the abstraction here lets GameApp boot seamlessly on either
 * engine while ensuring WebGPU browsers never download `three` or any WebGL2 shader code.
 */
import type { PerspectiveCamera } from '../gpu';
import { createEngine as createWebGPUEngine, webgpuSupported } from './engine';
import type {
  Environment,
  FortressVisual,
  FrameInfo,
  FxSystem,
  ModelLibrary,
  QualitySettings,
  SceneryVisual,
  UnitRenderer,
} from './contracts';
import type { EnvPresetId, Team, UnitTypeId } from '../game/ids';
import { createEnvironment } from './env';
import { createModelLibrary } from './models';
import { createUnitRenderer } from './models/unitRenderer';
import { createFortress, createScenery, prepareFortressAssets } from './fortress';
import { createFx } from './fx';
import { gpuName } from '../app/quality';

export type BackendKind = 'webgpu' | 'webgl';

export interface RenderFrameInfo extends FrameInfo {
  /** Unclamped wall-clock ms since the previous rendered frame (0 on frame 1). */
  gapMs: number;
}

export interface RenderEngineOptions {
  quality: QualitySettings;
  adaptive?: boolean;
  fov?: number;
  onDeviceLost?: (info: { reason: string; message: string }) => void;
  onContextRestored?: () => void;
  onGPUError?: (message: string, kind: string) => void;
}

export interface AppEnvironment extends Environment {
  /** Resize screen-sized passes to the current drawing-buffer dimensions (WebGPU). */
  setViewSize(width: number, height: number): void;
  /** Resolve once any off-thread distant terrain refinement has completed. */
  waitReady?(): Promise<void>;
}

export interface AppUnitRenderer extends UnitRenderer {
  prepare(types?: readonly UnitTypeId[]): void;
  warm(on: boolean): void;
}

export interface AppFxSystem extends FxSystem {
  warmup(): void;
}

export interface AppWorld {
  readonly env: AppEnvironment;
  readonly lib: ModelLibrary;
  readonly units: AppUnitRenderer;
  readonly forts: [FortressVisual, FortressVisual];
  readonly scenery: SceneryVisual;
  readonly fx: AppFxSystem;
  /** Patch lazily created model materials with environment optics (needed on WebGL2). */
  patchModelMaterials(): void;
  dispose(): void;
}

export interface RenderEngine {
  readonly backend: BackendKind;
  /** True when the browser restores lost contexts natively (WebGL2 `webglcontextrestored`). */
  readonly autoRestore: boolean;
  readonly canvas: HTMLCanvasElement;
  readonly camera: PerspectiveCamera;
  readonly quality: QualitySettings;
  readonly scale: number;
  readonly fps: number;
  readonly struggling: number;
  readonly running: boolean;
  readonly lost: boolean;
  readonly pendingPipelineCount: number;
  readonly adapterInfo: Record<string, unknown>;
  gpuName(): string;
  setQuality(q: QualitySettings): void;
  setTargetFps(fps: number): void;
  setExposure(exposure: number): void;
  setBloom(strength: number): void;
  setWarmSamples(samples: readonly (1 | 4)[]): void;
  setAsyncPipelines(on: boolean): void;
  resize(width?: number, height?: number): void;
  onFrame(cb: (f: RenderFrameInfo) => void): () => void;
  start(): void;
  stop(): void;
  renderFrame(dt?: number, draw?: boolean): void;
  takeGpuMaxMs(): number;
  handleGPUError(err: unknown): boolean;
  recover(): Promise<void>;
  compile(giveUp?: Promise<void>): Promise<void>;
  stats(): { calls: number; triangles: number; frameMs: number; pixelRatio: number };
  dispose(): void;
  /** Create the 3D world bound to this engine (called on initial boot and after context/device loss). */
  createEnvironment(preset: EnvPresetId): { env: AppEnvironment; detach(): void };
  createModelLibrary(): ModelLibrary;
  createUnitRenderer(lib: ModelLibrary, env: AppEnvironment): AppUnitRenderer;
  prepareFortressAssets(): Promise<void>;
  createFortress(team: Team, env: AppEnvironment): FortressVisual;
  createScenery(env: AppEnvironment): SceneryVisual;
  createFx(env: AppEnvironment): AppFxSystem;
  /** Ensure lazily built model materials receive environment shaders (WebGL2). */
  patchMaterials(lib: ModelLibrary, env: AppEnvironment): void;
}

export interface RenderBackend {
  readonly kind: BackendKind;
  createEngine(canvas: HTMLCanvasElement, opts: RenderEngineOptions): Promise<RenderEngine>;
}

/**
 * Decide which rendering backends to try, in order.
 *  - Default: try WebGPU when `navigator.gpu` exists, falling back to WebGL2 if unavailable or device init fails.
 *  - `?renderer=webgl` forces WebGL2 directly (for testing / troubleshooting).
 *  - `?renderer=webgpu` tries WebGPU only.
 */
export function selectRendererOrder(opts: { webgpu: boolean; query?: string | null }): BackendKind[] {
  const pref = (opts.query ?? '').trim().toLowerCase();
  if (pref === 'webgl' || pref === 'webgl2') return ['webgl'];
  if (pref === 'webgpu') return opts.webgpu ? ['webgpu'] : [];
  return opts.webgpu ? ['webgpu', 'webgl'] : ['webgl'];
}

export function requestedRenderer(): string | null {
  try {
    return typeof location !== 'undefined' ? new URLSearchParams(location.search).get('renderer') : null;
  } catch {
    return null;
  }
}

export { webgpuSupported };

export const webgpuBackend: RenderBackend = {
  kind: 'webgpu',
  async createEngine(canvas, opts) {
    const engine = await createWebGPUEngine(canvas, {
      quality: opts.quality,
      adaptive: opts.adaptive,
      fov: opts.fov,
      onDeviceLost: opts.onDeviceLost,
      onGPUError: opts.onGPUError,
    });
    const deps = () => ({
      renderer: engine.renderer,
      scene: engine.scene,
      camera: engine.camera,
      quality: engine.quality,
    });
    return {
      backend: 'webgpu',
      autoRestore: false,
      canvas: engine.canvas,
      camera: engine.camera,
      get quality() {
        return engine.quality;
      },
      get scale() {
        return engine.scale;
      },
      get fps() {
        return engine.fps;
      },
      get struggling() {
        return engine.struggling;
      },
      get running() {
        return engine.running;
      },
      get lost() {
        return engine.lost;
      },
      get pendingPipelineCount() {
        return engine.renderer.pendingPipelineCount;
      },
      get adapterInfo() {
        return { ...engine.gpu.info };
      },
      gpuName() {
        return gpuName(engine.renderer);
      },
      setQuality(q) {
        engine.setQuality(q);
      },
      setTargetFps(fps) {
        engine.setTargetFps(fps);
      },
      setExposure(exposure) {
        engine.setExposure(exposure);
      },
      setBloom(strength) {
        engine.setBloom(strength);
      },
      setWarmSamples(samples) {
        engine.renderer.warmSamples = [...samples];
      },
      setAsyncPipelines(on) {
        engine.renderer.asyncPipelines = on;
      },
      resize(width, height) {
        engine.resize(width, height);
      },
      onFrame(cb) {
        return engine.onFrame(cb);
      },
      start() {
        engine.start();
      },
      stop() {
        engine.stop();
      },
      renderFrame(dt, draw) {
        engine.renderFrame(dt, draw);
      },
      takeGpuMaxMs() {
        return engine.takeGpuMaxMs();
      },
      handleGPUError(err) {
        return engine.handleGPUError(err);
      },
      recover() {
        return engine.recover();
      },
      async compile(giveUp) {
        const p = Promise.all([
          engine.post.warm(engine.gpu.preferredFormat),
          engine.renderer.compile(engine.scene, engine.camera, engine.hdr),
        ]).then(() => undefined);
        if (giveUp) await Promise.race([p, giveUp]);
        else await p;
      },
      stats() {
        return engine.stats();
      },
      dispose() {
        engine.dispose();
      },
      createEnvironment(preset) {
        const env = createEnvironment(deps(), preset);
        const detach = engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));
        return { env, detach };
      },
      createModelLibrary() {
        return createModelLibrary(deps());
      },
      createUnitRenderer(lib, env) {
        const units = createUnitRenderer(deps(), lib, env);
        engine.scene.add(units.group);
        return units;
      },
      prepareFortressAssets() {
        return prepareFortressAssets(engine.quality.modelLod);
      },
      createFortress(team, env) {
        const f = createFortress(deps(), team);
        f.useEnvironment(env);
        engine.scene.add(f.group);
        return f;
      },
      createScenery(env) {
        const s = createScenery(deps());
        s.useEnvironment(env);
        engine.scene.add(s.group);
        return s;
      },
      createFx(env) {
        const fx = createFx(deps(), env);
        engine.scene.add(fx.group);
        return fx;
      },
      patchMaterials() {
        /* WebGPU applies the environment shader globally via renderer.setEnvironment() */
      },
    };
  },
};
