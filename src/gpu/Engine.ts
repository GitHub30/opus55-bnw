/**
 * Engine = WebGPU device + canvas swap chain + scene/camera + frame loop + HDR target + post chain, with
 * dynamic resolution scaling. Shared by the game and every sandbox page.
 *
 * Frame: callbacks(onFrame) → beginFrame → shadow cascades → onBeforeRender hooks (reflection views…) →
 * main HDR view (opaque → copies → transparent) → bloom/tonemap/grade/FXAA → canvas → submit.
 */
import { initGPU, type GPUContext } from './core/device';
import { Renderer } from './renderer/Renderer';
import { PostFX } from './post/postfx';
import { RenderTarget } from './textures/RenderTarget';
import { Scene, PerspectiveCamera } from './scene';

export interface EngineQuality {
  level: string;
  maxPixelRatio: number;
  supersample?: number;
  shadows: boolean;
  shadowMapSize: number;
  bloom: boolean;
  /** 0 = off; anything else = 4x MSAA (WebGPU supports 1 or 4 samples). */
  msaa: number;
  /** FXAA on the LDR image when MSAA is off. */
  smaa: boolean;
  grade: boolean;
  /** Screen-space ambient occlusion (default: on for 'high' and 'ultra'). */
  ao?: boolean;
}

export interface EngineFrame {
  time: number;
  /** Seconds since the previous frame, clamped to 0.1 (animation / simulation step). */
  dt: number;
  /** Real milliseconds since the previous rendered frame (unclamped; a freeze shows up here). */
  gapMs: number;
  camera: PerspectiveCamera;
}

export interface EngineOptions<Q extends EngineQuality = EngineQuality> {
  quality: Q;
  adaptive?: boolean;
  fov?: number;
  /** Reuse an initialized device (thumbnails / multiple canvases). */
  gpu?: GPUContext;
  /** Telemetry hooks. */
  onDeviceLost?: (info: { reason: string; message: string }) => void;
  onGPUError?: (message: string, kind: string) => void;
  /** Canvas alpha (premultiplied) for transparent canvases. */
  transparent?: boolean;
}

export interface Engine<Q extends EngineQuality = EngineQuality> {
  readonly canvas: HTMLCanvasElement;
  readonly gpu: GPUContext;
  readonly renderer: Renderer;
  readonly post: PostFX;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly quality: Q;
  readonly hdr: RenderTarget;
  readonly scale: number;
  readonly fps: number;
  /**
   * Seconds the frame rate has stayed low while dynamic resolution is already at its floor: the level is
   * too heavy for this GPU (0 while the frame rate is fine or resolution can still drop).
   */
  readonly struggling: number;
  /**
   * Longest submit → GPU-completion time (ms) of the frames finished since the last call, then reset. A
   * value of a second or more means the GPU itself froze the game (rather than the main thread).
   */
  takeGpuMaxMs(): number;
  readonly running: boolean;
  /** The GPU device was lost (driver reset, GPU process crash): nothing renders until recover(). */
  readonly lost: boolean;
  setQuality(q: Q): void;
  /**
   * Lowest frame rate the app is willing to run at (0 = the default ~47 / 56 fps band). Dynamic resolution
   * then only gives up pixels below ~1.15× this rate and takes them back above ~1.5×, and `struggling`
   * counts from below 1.15×.
   */
  setTargetFps(fps: number): void;
  setExposure(exposure: number): void;
  setBloom(strength: number): void;
  resize(width?: number, height?: number): void;
  onFrame(cb: (f: EngineFrame) => void): () => void;
  /** Runs after the shadow cascades and before the main view (reflection passes etc.). */
  onBeforeRender(cb: (r: Renderer, s: Scene, c: PerspectiveCamera) => void): () => void;
  start(): void;
  stop(): void;
  renderFrame(dt?: number, draw?: boolean): void;
  stats(): { calls: number; triangles: number; frameMs: number; pixelRatio: number; pipelines: number; instances: number };
  /** Resolves when the GPU finished the submitted work (captures/tests). */
  idle(): Promise<void>;
  /**
   * After a device loss: request a new device and re-create the renderer, post chain and HDR target on the
   * same canvas. Scene, camera, callbacks and quality are kept; everything built against the old renderer
   * (environment, materials' GPU state, offscreen targets) must be rebuilt by the caller afterwards.
   */
  recover(): Promise<void>;
  /**
   * Inspect an error thrown by a GPU call outside renderFrame() (e.g. preset/quality bakes): aborts any open
   * encoder and triggers device-loss recovery when the error indicates a dead device (Safari InvalidStateError).
   * Returns true if the error was handled as a device loss.
   */
  handleGPUError(err: unknown): boolean;
  dispose(): void;
}

const SUPERSAMPLE_BUDGET = 3840 * 2160;
/** Frames the CPU may queue ahead of the GPU (see `inFlight`). */
const MAX_IN_FLIGHT = 2;
/** A pending frame older than this is treated as finished (completion lost with the device). */
const STALL_RESET_MS = 4000;

/**
 * True when a synchronous WebGPU error indicates the underlying GPU process or device is gone
 * (notably iOS Safari/WebKit throwing InvalidStateError on createCommandEncoder / createBuffer /
 * createView / createTexture without resolving device.lost).
 */
export function isDeviceLostError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'InvalidStateError';
}

export async function createEngine<Q extends EngineQuality>(canvas: HTMLCanvasElement, opts: EngineOptions<Q>): Promise<Engine<Q>> {
  let deviceGen = 0;
  let lost = false;
  let inFlight = 0;
  let inFlightSince = 0;
  let inFlightEpoch = 0;
  let gpuMaxMs = 0;
  let gapMs = 0;
  let renderer!: Renderer;

  function notifyLost(info: { reason: string; message: string }): void {
    if (lost) return;
    lost = true;
    inFlight = 0;
    inFlightEpoch++;
    renderer?.abortFrame();
    opts.onDeviceLost?.(info);
  }

  function handleGPUError(err: unknown): boolean {
    renderer?.abortFrame();
    if (!isDeviceLostError(err)) return false;
    notifyLost({ reason: 'unknown', message: String((err as Error)?.message ?? err) });
    return true;
  }

  const requestGPU = (): Promise<GPUContext> => {
    const myGen = ++deviceGen;
    return initGPU({
      onLost: (i) => {
        if (myGen !== deviceGen) return;
        notifyLost(i);
      },
      onError: (m, k) => {
        if (myGen !== deviceGen) return;
        opts.onGPUError?.(m, k);
      },
    });
  };
  let gpu = opts.gpu ?? (await requestGPU());
  let device = gpu.device;
  const ctx = canvas.getContext('webgpu') as GPUCanvasContext | null;
  if (!ctx) throw new Error('Canvas WebGPU context unavailable');
  const context: GPUCanvasContext = ctx;
  let format = gpu.preferredFormat;
  context.configure({ device, format, alphaMode: opts.transparent ? 'premultiplied' : 'opaque' });

  renderer = new Renderer(gpu);
  let post = new PostFX(device, renderer.resources, gpu.caps.rg11b10Renderable);
  const scene = new Scene();
  // Root scene stays at identity: disabling matrixAutoUpdate prevents updateMatrixWorld() from forcing every static subtree.
  scene.matrixAutoUpdate = false;
  const camera = new PerspectiveCamera(opts.fov ?? 30, 16 / 9, 0.5, 20000);
  camera.position.set(0, 9, 105);
  camera.lookAt(0, 9, 0);

  let quality = { ...opts.quality };
  const adaptive = opts.adaptive ?? true;
  let scale = 1;
  let cssW = 1;
  let cssH = 1;
  let hdr = makeHDR(1, 1);

  function makeHDR(w: number, h: number): RenderTarget {
    return new RenderTarget(w, h, { formats: ['rgba16float'], depth: 'depth32float', samples: quality.msaa > 0 ? 4 : 1, label: 'hdr' });
  }

  function applyQuality(): void {
    const S = renderer.shadows;
    S.enabled = quality.shadows;
    const big = quality.shadowMapSize >= 4096;
    S.mapSize = Math.min(quality.shadowMapSize, 2048);
    S.cascades = big ? 4 : quality.shadowMapSize >= 2048 ? 3 : 2;
    post.settings.bloom = quality.bloom;
    post.settings.grade = quality.grade;
    post.settings.fxaa = quality.msaa === 0 && quality.smaa;
    renderer.ao.enabled = quality.ao ?? (quality.level === 'high' || quality.level === 'ultra');
  }

  function pixelRatio(): number {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const native = Math.min(dpr, quality.maxPixelRatio);
    let pr = Math.min(Math.max(dpr, quality.supersample ?? 1), quality.maxPixelRatio);
    if (pr > native) pr = Math.max(native, Math.min(pr, Math.sqrt(SUPERSAMPLE_BUDGET / Math.max(1, cssW * cssH))));
    return Math.max(0.5, pr * scale);
  }

  let targetFps = 0;
  function adaptiveLimits(): { floor: number; downMs: number; upMs: number; lowMs: number } {
    const floor = quality.level === 'ultra' ? 0.7 : 0.55;
    if (targetFps > 0) {
      const downMs = 1000 / (targetFps * 1.15);
      return { floor, downMs, upMs: 1000 / (targetFps * 1.5), lowMs: downMs };
    }
    return { floor, downMs: quality.level === 'ultra' ? 24 : 21, upMs: 17.8, lowMs: 28 };
  }

  let maxDim = gpu.caps.maxTextureDimension2D;
  function resize(width?: number, height?: number): void {
    cssW = Math.max(1, Math.round(width ?? canvas.clientWidth ?? 1));
    cssH = Math.max(1, Math.round(height ?? canvas.clientHeight ?? 1));
    const pr = pixelRatio();
    const w = Math.max(1, Math.min(maxDim, Math.round(cssW * pr)));
    const h = Math.max(1, Math.min(maxDim, Math.round(cssH * pr)));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    camera.aspect = cssW / cssH;
    camera.updateProjectionMatrix();
    post.settings.sharpen = scale < 0.96 ? Math.min(0.45, 0.22 + (1 - scale) * 0.55) : quality.level === 'low' ? 0.14 : 0.22;
    const samples = quality.msaa > 0 ? 4 : 1;
    if (hdr.samples !== samples) {
      hdr.dispose();
      hdr = makeHDR(w, h);
    } else hdr.setSize(w, h);
  }

  const frameCbs = new Set<(f: EngineFrame) => void>();
  const beforeCbs = new Set<(r: Renderer, s: Scene, c: PerspectiveCamera) => void>();
  let raf = 0;
  let running = false;
  let last = 0;
  let elapsed = 0;
  let emaMs = 16.7;
  let fps = 60;
  let lastAdjust = 0;
  let lastFrameMs = 0;
  let holdUntil = 0;
  let prevLong = false;
  let lowSince = 0;
  let struggling = 0;
  /**
   * Frames submitted to the GPU queue that have not finished yet. requestAnimationFrame does not wait for
   * the GPU: when a frame takes the GPU longer than the display interval, every tick would queue one more
   * full frame and the backlog grows without bound until the browser declares the page hung. Ticks are
   * skipped while {@link MAX_IN_FLIGHT} frames are pending, so the CPU never runs ahead of the GPU.
   */
  if (opts.gpu) {
    const extDev = device;
    extDev.lost.then((l) => {
      if (extDev !== device) return;
      notifyLost({ reason: String(l?.reason ?? 'unknown'), message: l?.message ?? '' });
    });
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (inFlight >= MAX_IN_FLIGHT && !lost) {
      // the GPU is still busy: skip this tick (the next rendered frame's dt covers the skipped time, so the
      // simulation and the adaptive resolution see the real frame time). A completion that never arrives
      // (a lost device that did not report, or a very long GPU stall) must not freeze the loop forever;
      // record the stall duration as GPU time so freeze detection attributes it to the GPU, and bump the
      // epoch so late completions from before the reset cannot decrement newer frames' inFlight count.
      const stalledMs = Math.max(0, performance.now() - inFlightSince);
      if (stalledMs < STALL_RESET_MS) return;
      gpuMaxMs = Math.max(gpuMaxMs, stalledMs);
      inFlight = 0;
      inFlightEpoch++;
    }
    const dtRaw = last ? (now - last) / 1000 : 1 / 60;
    gapMs = last ? now - last : 0;
    last = now;
    renderFrame(dtRaw);
    const ms = dtRaw * 1000;
    const long = ms > 250;
    if (!long || prevLong) emaMs = emaMs * 0.92 + Math.min(ms, 100) * 0.08;
    prevLong = long;
    fps = 1000 / emaMs;
    if (adaptive && now - lastAdjust > 1200) {
      lastAdjust = now;
      const { floor, downMs, upMs } = adaptiveLimits();
      if (emaMs > downMs && scale > floor) {
        scale = Math.max(floor, scale - 0.1);
        holdUntil = now + 8000;
        resize(cssW, cssH);
      } else if (emaMs < upMs && scale < 1 && now > holdUntil) {
        scale = Math.min(1, scale + 0.05);
        resize(cssW, cssH);
      }
    }
    // too slow with no resolution left to give
    const lim = adaptiveLimits();
    if (adaptive && scale <= lim.floor + 1e-3 && emaMs > lim.lowMs) {
      if (!lowSince) lowSince = now;
      struggling = (now - lowSince) / 1000;
    } else {
      lowSince = 0;
      struggling = 0;
    }
  }

  function track(): void {
    if (inFlight === 0) inFlightSince = performance.now();
    inFlight++;
    const dev = device;
    const epoch = inFlightEpoch;
    const t0 = performance.now();
    dev.queue.onSubmittedWorkDone().then(
      () => {
        if (dev !== device) return;
        gpuMaxMs = Math.max(gpuMaxMs, performance.now() - t0);
        if (epoch === inFlightEpoch) {
          inFlight = Math.max(0, inFlight - 1);
          inFlightSince = performance.now();
        }
      },
      () => {
        if (dev === device && epoch === inFlightEpoch) inFlight = 0;
      },
    );
  }

  function renderFrame(dtRaw = 1 / 60, draw = true): void {
    const t0 = performance.now();
    const dt = Math.min(0.1, Math.max(0, dtRaw));
    elapsed += dt;
    const info: EngineFrame = { time: elapsed, dt, gapMs, camera };
    gapMs = 0;
    for (const cb of frameCbs) cb(info);
    if (!draw || lost) return;
    renderer.time = elapsed;
    renderer.dt = dt;
    try {
      renderer.beginFrame();
      post.newFrame();
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
      renderer.prepareShadows(scene, camera, true);
      for (const cb of beforeCbs) cb(renderer, scene, camera);
      renderer.render(scene, camera, { target: hdr, opaqueCopy: true, ao: true, skipWorldUpdate: true });
      post.time = elapsed;
      const tex = context.getCurrentTexture();
      post.render(renderer.encoder, hdr.gpuColor[0], tex.createView(), format);
      renderer.endFrame();
      track();
    } catch (err) {
      renderer.abortFrame();
      if (isDeviceLostError(err)) {
        // Hidden/minimized tabs can fail getCurrentTexture() transiently without the device being dead.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        notifyLost({ reason: 'unknown', message: String((err as Error)?.message ?? err) });
        return;
      }
      throw err;
    }
    lastFrameMs = performance.now() - t0;
  }

  applyQuality();
  resize(canvas.clientWidth || 1280, canvas.clientHeight || 720);

  const engine: Engine<Q> = {
    canvas,
    get gpu() {
      return gpu;
    },
    get renderer() {
      return renderer;
    },
    get post() {
      return post;
    },
    get lost() {
      return lost;
    },
    scene,
    camera,
    get hdr() {
      return hdr;
    },
    get quality() {
      return quality;
    },
    get scale() {
      return scale;
    },
    get fps() {
      return fps;
    },
    get struggling() {
      return struggling;
    },
    takeGpuMaxMs() {
      const v = gpuMaxMs;
      gpuMaxMs = 0;
      return v;
    },
    get running() {
      return running;
    },
    setQuality(q) {
      const changed = q.level !== quality.level;
      quality = { ...q };
      if (changed) {
        scale = 1;
        emaMs = 16.7;
        holdUntil = 0;
        lowSince = 0;
        struggling = 0;
      }
      applyQuality();
      resize(cssW, cssH);
    },
    setTargetFps(f) {
      targetFps = Math.max(0, f);
    },
    setExposure(e) {
      post.settings.exposure = e;
    },
    setBloom(strength) {
      post.settings.bloomStrength = strength;
    },
    resize,
    onFrame(cb) {
      frameCbs.add(cb);
      return () => frameCbs.delete(cb);
    },
    onBeforeRender(cb) {
      beforeCbs.add(cb);
      return () => beforeCbs.delete(cb);
    },
    start() {
      if (running) return;
      running = true;
      last = 0;
      gapMs = 0;
      raf = requestAnimationFrame(frame);
    },
    stop() {
      running = false;
      cancelAnimationFrame(raf);
    },
    renderFrame,
    stats() {
      return {
        calls: renderer.info.calls,
        triangles: renderer.info.triangles,
        frameMs: lastFrameMs,
        pixelRatio: pixelRatio(),
        pipelines: renderer.info.pipelines,
        instances: renderer.info.instances,
      };
    },
    idle() {
      return lost ? Promise.resolve() : device.queue.onSubmittedWorkDone();
    },
    async recover() {
      if (opts.gpu) throw new Error('recover() needs an engine that owns its device');
      const exposure = post.settings.exposure;
      const bloomStrength = post.settings.bloomStrength;
      for (const f of [() => hdr.dispose(), () => post.dispose(), () => renderer.dispose(), () => context.unconfigure()]) {
        try {
          f();
        } catch {
          /* objects of a lost device */
        }
      }
      gpu = await requestGPU();
      device = gpu.device;
      format = gpu.preferredFormat;
      maxDim = gpu.caps.maxTextureDimension2D;
      context.configure({ device, format, alphaMode: opts.transparent ? 'premultiplied' : 'opaque' });
      renderer = new Renderer(gpu);
      post = new PostFX(device, renderer.resources, gpu.caps.rg11b10Renderable);
      post.settings.exposure = exposure;
      post.settings.bloomStrength = bloomStrength;
      hdr = makeHDR(1, 1);
      lost = false;
      inFlight = 0;
      inFlightEpoch++;
      gpuMaxMs = 0;
      applyQuality();
      resize(cssW, cssH);
    },
    handleGPUError,
    dispose() {
      engine.stop();
      deviceGen++;
      frameCbs.clear();
      beforeCbs.clear();
      hdr.dispose();
      post.dispose();
      renderer.dispose();
      context.unconfigure();
      if (!opts.gpu) device.destroy();
    },
  };
  return engine;
}
