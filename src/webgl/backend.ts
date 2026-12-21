/**
 * Lazy-loaded WebGL2 fallback backend (backported from Three.js renderer).
 * Imported dynamically by GameApp ONLY when WebGPU is unavailable or fails to initialize (or when
 * `?renderer=webgl` is passed), so WebGPU users download zero bytes of Three.js or GLSL shaders.
 */
import type * as THREE from 'three';
import type { PerspectiveCamera } from '../gpu';
import type {
  AppEnvironment,
  AppFxSystem,
  AppUnitRenderer,
  RenderBackend,
  RenderEngine,
  RenderFrameInfo,
} from '../render/backend';
import type { FortressVisual, ModelLibrary, SceneryVisual } from '../render/contracts';
import type { Environment as WebGLEnvironment, ModelLibrary as WebGLModelLibrary } from './contracts';
import { createEngine as createWebGLEngine } from './engine';
import { createEnvironment } from './env';
import { createModelLibrary } from './models';
import { createUnitRenderer } from './models/unitRenderer';
import { createFortress, createScenery } from './fortress';
import { createFx } from './fx';

/** Quick probe for WebGL2 support without touching the game's canvas. */
export function webgl2Supported(): boolean {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export const webglBackend: RenderBackend = {
  kind: 'webgl',
  async createEngine(canvas, opts): Promise<RenderEngine> {
    const engine = createWebGLEngine(canvas, {
      quality: opts.quality,
      adaptive: opts.adaptive,
      fov: opts.fov,
      onDeviceLost: opts.onDeviceLost,
      onContextRestored: opts.onContextRestored,
    });
    const deps = () => ({
      renderer: engine.renderer,
      scene: engine.scene,
      camera: engine.camera,
      quality: engine.quality,
    });

    return {
      backend: 'webgl',
      autoRestore: true,
      canvas: engine.canvas,
      // Structurally identical camera API (fov, aspect, position, lookAt, projectionMatrix, matrixWorld, isPerspectiveCamera).
      camera: engine.camera as unknown as PerspectiveCamera,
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
        return 0;
      },
      get adapterInfo() {
        return { ...engine.adapterInfo };
      },
      gpuName() {
        return engine.gpuName();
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
      setWarmSamples() {
        /* WebGPU-only pipeline twin prewarming */
      },
      setAsyncPipelines() {
        /* WebGPU-only async pipeline toggle */
      },
      resize(width, height) {
        engine.resize(width, height);
      },
      onFrame(cb) {
        return engine.onFrame((f) => cb(f as unknown as RenderFrameInfo));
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
      async recover() {
        /* WebGL restores contexts natively via the `webglcontextrestored` event */
      },
      async compile(giveUp) {
        const r = engine.renderer as THREE.WebGLRenderer & {
          compileAsync?: (s: THREE.Scene, c: THREE.Camera) => Promise<unknown>;
        };
        const p = typeof r.compileAsync === 'function' ? r.compileAsync(engine.scene, engine.camera).then(() => undefined) : Promise.resolve(r.compile(engine.scene, engine.camera));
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
        const raw = createEnvironment(deps(), preset);
        const detach = engine.onBeforeRender((r, s, c) => raw.beforeRender(r, s, c));
        const env = Object.assign(raw, {
          setViewSize() {
            /* WebGL environment reads renderer.getDrawingBufferSize() inside update() */
          },
        }) as unknown as AppEnvironment;
        return { env, detach };
      },
      createModelLibrary() {
        return createModelLibrary(deps()) as unknown as ModelLibrary;
      },
      createUnitRenderer(lib, env) {
        const units = createUnitRenderer(deps(), lib as unknown as WebGLModelLibrary, env as unknown as WebGLEnvironment);
        engine.scene.add(units.group);
        return Object.assign(units, {
          warm() {
            /* WebGPU-only pipeline warm-up */
          },
        }) as unknown as AppUnitRenderer;
      },
      async prepareFortressAssets() {
        const [{ azureCuts, azureFlats }, { startHeadlandPrebuild }, { initWasm }] = await Promise.all([
          import('../render/fortress/headlandCore'),
          import('../render/fortress/headlandWorker'),
          import('../wasm'),
        ]);
        const lod = engine.quality.modelLod;
        if (typeof Worker !== 'undefined') {
          try {
            const prebuilt = await startHeadlandPrebuild({ lod, flats: azureFlats(), cuts: azureCuts() });
            if (prebuilt) return;
          } catch {
            /* fall through */
          }
        }
        try {
          await initWasm();
        } catch {
          /* fall back to TS */
        }
      },
      createFortress(team, env) {
        const f = createFortress(deps(), team);
        engine.scene.add(f.group);
        const glEnv = env as unknown as WebGLEnvironment;
        for (const m of f.materials()) glEnv.patchMaterial(m);
        return f as unknown as FortressVisual;
      },
      createScenery(env) {
        const s = createScenery(deps());
        engine.scene.add(s.group);
        const glEnv = env as unknown as WebGLEnvironment;
        for (const m of s.materials()) glEnv.patchMaterial(m);
        return s as unknown as SceneryVisual;
      },
      createFx(env) {
        const fx = createFx(deps(), env as unknown as WebGLEnvironment);
        engine.scene.add(fx.group);
        return Object.assign(fx, {
          warmup() {
            /* WebGPU-only pipeline warm-up */
          },
        }) as unknown as AppFxSystem;
      },
      patchMaterials(lib, env) {
        const glLib = lib as unknown as WebGLModelLibrary;
        const glEnv = env as unknown as WebGLEnvironment;
        for (const m of glLib.allMaterials()) glEnv.patchMaterial(m);
      },
    };
  },
};
