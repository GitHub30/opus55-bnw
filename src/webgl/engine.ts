/**
 * Rendering engine shared by the game and every sandbox page (dev/*.html).
 * WebGLRenderer + HDR composer: Render → Bloom → Output (tone mapping + sRGB) → SMAA → Grade.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import type { FrameInfo, QualitySettings } from './contracts';
import { QUALITY_PRESETS } from './contracts';

export interface WebGLFrameInfo extends FrameInfo {
  /** Unclamped wall-clock ms since the previous rendered frame (0 on frame 1). */
  gapMs: number;
}

export interface EngineOptions {
  quality: QualitySettings;
  /** Dynamic resolution scaling driven by frame time (default true). */
  adaptive?: boolean;
  fov?: number;
  /** Called when the WebGL context is lost. */
  onDeviceLost?: (info: { reason: string; message: string }) => void;
  /** Called when the WebGL context is restored by the browser. */
  onContextRestored?: () => void;
}

export interface Engine {
  readonly backend: 'webgl';
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly quality: QualitySettings;
  /** Current dynamic resolution scale (0.55..1; never below 0.7 on ultra). */
  readonly scale: number;
  readonly fps: number;
  /** Seconds the engine has been below target FPS while already at the dynamic resolution floor. */
  readonly struggling: number;
  readonly lost: boolean;
  readonly adapterInfo: Record<string, unknown>;
  gpuName(): string;
  setQuality(q: QualitySettings): void;
  setTargetFps(fps: number): void;
  setExposure(exposure: number): void;
  setBloom(strength: number): void;
  /** Set the drawing size in CSS pixels (defaults to the canvas' client size). */
  resize(width?: number, height?: number): void;
  /** Per-frame callback (runs before render). Returns an unsubscribe function. */
  onFrame(cb: (f: WebGLFrameInfo) => void): () => void;
  /** Hook run right before the composer renders (planar reflections etc.). */
  onBeforeRender(cb: (r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.PerspectiveCamera) => void): () => void;
  start(): void;
  stop(): void;
  /** Run the frame callbacks and render one frame immediately (thumbnails / captures).
   *  With draw=false only the callbacks run (fast-forwarding a capture without rendering). */
  renderFrame(dt?: number, draw?: boolean): void;
  readonly running: boolean;
  takeGpuMaxMs(): number;
  handleGPUError(err: unknown): boolean;
  /** Approx draw calls / triangles of the last frame. */
  stats(): { calls: number; triangles: number; frameMs: number; pixelRatio: number };
  dispose(): void;
}

const GradeShader = {
  name: 'GradeShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uVignette: { value: 0.32 },
    uGrain: { value: 0.035 },
    uAberration: { value: 0.0012 },
    uResolution: { value: new THREE.Vector2(1, 1) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime, uVignette, uGrain, uAberration;
    uniform vec2 uResolution;
    varying vec2 vUv;
    float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
    void main() {
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);
      vec2 off = c * uAberration * (1.0 + 4.0 * r2);
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + off).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - off).b;
      // soft optical vignette
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 cv = c * vec2(aspect, 1.0) / max(aspect, 1.0);
      float v = smoothstep(0.95, 0.18, length(cv) * 1.25);
      col *= mix(1.0 - uVignette, 1.0, v);
      // luminance-weighted film grain
      float n = hash(vUv * uResolution + fract(uTime * 13.7) * 91.0) - 0.5;
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col += n * uGrain * (1.0 - lum * 0.7);
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `,
};

/** Max render pixels (CSS px x pixel ratio squared) that supersampling may raise the buffer to (≈ 4K UHD). */
const SUPERSAMPLE_BUDGET = 3840 * 2160;

function readWebGLAdapter(renderer: THREE.WebGLRenderer): { info: Record<string, unknown>; name: string } {
  try {
    const gl = renderer.getContext();
    const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const dbg = typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent) ? null : gl.getExtension('WEBGL_debug_renderer_info');
    const vendor = String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) ?? '');
    const desc = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    const maxSamples = isGl2 ? (gl.getParameter(gl.MAX_SAMPLES) as number) : 0;
    return {
      info: { vendor, description: desc, webgl: isGl2 ? 2 : 1, maxTexture, maxSamples },
      name: [vendor, desc].filter(Boolean).join(' '),
    };
  } catch {
    return { info: { webgl: 2 }, name: '' };
  }
}

export function createEngine(canvas: HTMLCanvasElement, opts: EngineOptions): Engine {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    stencil: false,
    depth: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = opts.quality.shadows;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.info.autoReset = false;

  const adapter = readWebGLAdapter(renderer);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(opts.fov ?? 30, 16 / 9, 0.5, 20000);
  camera.position.set(0, 9, 105);
  camera.lookAt(0, 9, 0);

  let quality = { ...opts.quality };
  const adaptive = opts.adaptive ?? true;
  let scale = 1;
  let cssW = 1;
  let cssH = 1;
  let composer: EffectComposer;
  let bloomPass: UnrealBloomPass | null = null;
  let gradePass: ShaderPass | null = null;
  let bloomStrength = 0.6;
  let targetFps = 20;
  let struggling = 0;
  let lost = false;

  /**
   * Render pixel ratio: the device pixel ratio, raised to the preset's supersampling ratio on low-DPI
   * screens (ultra renders 1.5x and filters down), capped by maxPixelRatio and — for the supersampled
   * part only — by a pixel budget so a large 1x monitor does not ask for a 6K buffer; then times the
   * dynamic resolution scale.
   */
  function pixelRatio(): number {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const native = Math.min(dpr, quality.maxPixelRatio);
    let pr = Math.min(Math.max(dpr, quality.supersample ?? 1), quality.maxPixelRatio);
    if (pr > native) pr = Math.max(native, Math.min(pr, Math.sqrt(SUPERSAMPLE_BUDGET / Math.max(1, cssW * cssH))));
    return Math.max(0.5, pr * scale);
  }

  /** Dynamic resolution limits: ultra keeps its look unless the frame rate is really bad. */
  function adaptiveLimits(): { floor: number; downMs: number } {
    return quality.level === 'ultra' ? { floor: 0.7, downMs: 24 } : { floor: 0.55, downMs: 21 };
  }

  /** Dispose the composer AND its passes (EffectComposer.dispose() only frees its own two targets). */
  function disposeComposer(): void {
    if (!composer) return;
    for (const p of composer.passes) (p as { dispose?: () => void }).dispose?.();
    composer.dispose();
  }

  function buildComposer(): void {
    disposeComposer();
    const pr = pixelRatio();
    const target = new THREE.WebGLRenderTarget(Math.max(1, cssW * pr), Math.max(1, cssH * pr), {
      type: THREE.HalfFloatType,
      samples: quality.msaa,
    });
    composer = new EffectComposer(renderer, target);
    composer.setPixelRatio(pr);
    composer.setSize(cssW, cssH);
    composer.addPass(new RenderPass(scene, camera));
    bloomPass = null;
    if (quality.bloom) {
      bloomPass = new UnrealBloomPass(new THREE.Vector2(cssW, cssH), bloomStrength, 0.55, 0.92);
      composer.addPass(bloomPass);
    }
    composer.addPass(new OutputPass());
    if (quality.smaa && quality.msaa === 0) composer.addPass(new SMAAPass());
    gradePass = null;
    if (quality.grade) {
      gradePass = new ShaderPass(GradeShader);
      composer.addPass(gradePass);
    }
    composer.setSize(cssW, cssH);
  }

  function resize(width?: number, height?: number): void {
    cssW = Math.max(1, Math.round(width ?? canvas.clientWidth ?? 1));
    cssH = Math.max(1, Math.round(height ?? canvas.clientHeight ?? 1));
    const pr = pixelRatio();
    renderer.setPixelRatio(pr);
    renderer.setSize(cssW, cssH, false);
    camera.aspect = cssW / cssH;
    camera.updateProjectionMatrix();
    if (!composer) buildComposer();
    composer.setPixelRatio(pr);
    composer.setSize(cssW, cssH);
    gradePass?.uniforms.uResolution.value.set(cssW * pr, cssH * pr);
  }

  const frameCbs = new Set<(f: WebGLFrameInfo) => void>();
  const beforeCbs = new Set<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.PerspectiveCamera) => void>();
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

  const onContextLost = (e: Event): void => {
    e.preventDefault();
    if (lost) return;
    lost = true;
    engine.stop();
    opts.onDeviceLost?.({ reason: 'webglcontextlost', message: 'WebGL context lost' });
  };
  const onContextRestored = (): void => {
    if (!lost) return;
    lost = false;
    buildComposer();
    resize(cssW, cssH);
    opts.onContextRestored?.();
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  function frame(now: number): void {
    if (!running || lost) return;
    raf = requestAnimationFrame(frame);
    const gapMs = last ? Math.max(0, now - last) : 0;
    const dtRaw = last ? gapMs / 1000 : 1 / 60;
    last = now;
    renderFrame(dtRaw, true, gapMs);
    // adaptive resolution
    const ms = dtRaw * 1000;
    // A single hitch (tab switch, GC, shader compile) says nothing about the steady-state cost: skip an
    // isolated frame over 250 ms; consistently slow frames still count (clamped so one cannot dominate).
    const long = ms > 250;
    if (!long || prevLong) emaMs = emaMs * 0.92 + Math.min(ms, 100) * 0.08;
    prevLong = long;
    fps = 1000 / emaMs;
    const { floor, downMs } = adaptiveLimits();
    if (adaptive && scale <= floor + 1e-4 && fps < targetFps) struggling += Math.min(0.25, dtRaw);
    else struggling = 0;
    if (adaptive && now - lastAdjust > 1200) {
      lastAdjust = now;
      if (emaMs > downMs && scale > floor) {
        scale = Math.max(floor, scale - 0.1);
        holdUntil = now + 8000; // no step back up for a while: avoids resolution ping-pong
        resize(cssW, cssH);
      } else if (emaMs < 17.8 && scale < 1 && now > holdUntil) {
        // (17.8 ms: a steady 60 Hz display never reports less than 16.7 ms)
        scale = Math.min(1, scale + 0.05);
        resize(cssW, cssH);
      }
    }
  }

  function renderFrame(dtRaw = 1 / 60, draw = true, gapMs = 0): void {
    const t0 = performance.now();
    const dt = Math.min(0.1, Math.max(0, dtRaw));
    elapsed += dt;
    const info: WebGLFrameInfo = { time: elapsed, dt, gapMs, camera };
    for (const cb of frameCbs) cb(info);
    if (!draw || lost) return;
    renderer.info.reset();
    for (const cb of beforeCbs) cb(renderer, scene, camera);
    if (gradePass) gradePass.uniforms.uTime.value = elapsed;
    composer.render(dt);
    lastFrameMs = performance.now() - t0;
  }

  resize(canvas.clientWidth || 1280, canvas.clientHeight || 720);

  const engine: Engine = {
    backend: 'webgl',
    canvas,
    renderer,
    scene,
    camera,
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
    get lost() {
      return lost;
    },
    get running() {
      return running;
    },
    adapterInfo: adapter.info,
    gpuName() {
      return adapter.name;
    },
    setQuality(q) {
      const changed = q.level !== quality.level;
      quality = { ...q };
      if (changed) {
        // a newly chosen level starts at full resolution; the dynamic scaler re-measures from there
        scale = 1;
        emaMs = 16.7;
        holdUntil = 0;
        struggling = 0;
      }
      renderer.shadowMap.enabled = q.shadows;
      renderer.shadowMap.needsUpdate = true;
      if (!lost) {
        buildComposer();
        resize(cssW, cssH);
      }
    },
    setTargetFps(v) {
      targetFps = Math.max(1, v);
    },
    setExposure(e) {
      renderer.toneMappingExposure = e;
    },
    setBloom(strength) {
      bloomStrength = strength;
      if (bloomPass) bloomPass.strength = strength;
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
      if (running || lost) return;
      running = true;
      last = 0;
      raf = requestAnimationFrame(frame);
    },
    stop() {
      running = false;
      cancelAnimationFrame(raf);
    },
    renderFrame,
    takeGpuMaxMs() {
      return 0;
    },
    handleGPUError(_err: unknown) {
      try {
        if (lost || renderer.getContext().isContextLost()) {
          if (!lost) {
            lost = true;
            engine.stop();
            opts.onDeviceLost?.({ reason: 'webglcontextlost', message: 'WebGL context lost' });
          }
          return true;
        }
      } catch {
        /* ignore */
      }
      return false;
    },
    stats() {
      return {
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        frameMs: lastFrameMs,
        pixelRatio: pixelRatio(),
      };
    },
    dispose() {
      engine.stop();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      frameCbs.clear();
      beforeCbs.clear();
      disposeComposer();
      renderer.dispose();
      // Release the GL context now instead of whenever the canvas is collected: browsers cap the number of
      // live contexts (Chrome: 16) and keep their GPU memory until then.
      try {
        renderer.forceContextLoss();
      } catch {
        /* already lost */
      }
    },
  };
  return engine;
}

/** Parse ?q=low|medium|high|ultra (sandbox helper). */
export function qualityFromUrl(fallback: keyof typeof QUALITY_PRESETS = 'high'): QualitySettings {
  const q = new URLSearchParams(location.search).get('q') as keyof typeof QUALITY_PRESETS | null;
  return { ...QUALITY_PRESETS[q && q in QUALITY_PRESETS ? q : fallback] };
}
