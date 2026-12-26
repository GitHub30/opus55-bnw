/**
 * GameApp — owns the renderer, the 3D world, the simulation, input, HUD, menus and audio.
 * States: loading → menu (attract-mode battle behind the main menu) → playing ⇄ paused → result.
 *
 * Robustness:
 *  - Browser/OS Back is routed here by src/app/main.ts (BackGuard → handleBack()).
 *  - WebGPU device loss stops the frame loop, pauses the battle and shows a localized notice; the engine
 *    then requests a new device and every GPU-backed part of the world is rebuilt (baked render targets do
 *    not survive a loss) while the CPU-only simulation — the battle in progress — is kept.
 *  - dispose() releases everything (menus, HUD, listeners, GPU resources, the WebGPU device).
 */
import {
  requestedRenderer,
  selectRendererOrder,
  webgpuBackend,
  webgpuSupported,
  type AppEnvironment,
  type AppFxSystem,
  type AppUnitRenderer,
  type RenderEngine,
  type RenderFrameInfo,
} from '../render/backend';
import {
  QUALITY_PRESETS,
  type FortressVisual,
  type ModelLibrary,
  type QualityLevel,
  type QualitySettings,
  type SceneryVisual,
} from '../render/contracts';
import { seabedHeightAt } from '../render/env/seabed';
import { startShipTexturesPrebuild } from '../render/models/textureWorker';
import { autopilotProfile, createAI, createSimulation, makeSkirmish, SPECIAL_DEFS, specialMaxX, STAGE_DEFS, type AIController } from '../game';
import { STAGES, TARGETED_SPECIALS, UNIT_IDS, type EnvPresetId, type SpecialId, type Team, type UnitTypeId, type UpgradeId } from '../game/ids';
import type { SimEvent, Simulation, StageDef } from '../game/types';
import { WORLD } from '../game/world';
import { createHud } from '../ui/hud';
import { createMenus } from '../ui/menus';
import { createAudio, type AudioEngineExt } from '../audio';
import { campaignBoard, ranking, skirmishBoard } from './ranking';
import { createRankingPanel } from '../ui/ranking';
import { applyTheme, settings } from './settings';
import { progress } from './progress';
import { enterGameMode, exitGameMode, isFullscreen, landscape, toggleFullscreen } from './platform';
import { getLang, loadNamespace, setLang, t } from '../i18n';
import { bootText } from '../i18n/boot';
import { FocusTrap } from '../ui/dom';
import type { Hud, Lang, Menus, ResultInfo, Settings } from './contracts';
import type { BackResult } from './backGuard';
import { CameraRig } from './camera';
import { InputController } from './input';
import { WorldView } from './world';
import { autoQualityFromGpu } from './quality';
import { telemetry } from './telemetry';
import './game.css';

type State = 'loading' | 'menu' | 'playing' | 'result';

const PLAYER: Team = 0;
/** Camera zoom of the title-screen battle (1 = the in-game default framing). */
const ATTRACT_ZOOM = 0.85;
/** Models used by the title-screen battle (pre-built behind the loading screen). */
const ATTRACT_UNITS = UNIT_IDS.filter((u) => u !== 'missileSub' && u !== 'carrier');
const yieldFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const LEVELS: QualityLevel[] = ['low', 'medium', 'high', 'ultra'];
/** Level "auto" settled on for this device, raised and lowered with the frame rate. */
const AUTO_LEVEL_KEY = 'sw.quality.autoLevel';
/** Earlier builds only ever lowered "auto" (below 36 fps) and kept that here: too pessimistic to start from. */
const OLD_AUTO_CAP_KEY = 'sw.quality.autoCap';
try {
  localStorage.removeItem(OLD_AUTO_CAP_KEY);
} catch {
  /* storage blocked */
}

function storedAutoLevel(): QualityLevel | null {
  try {
    const v = localStorage.getItem(AUTO_LEVEL_KEY);
    return v && (LEVELS as string[]).includes(v) ? (v as QualityLevel) : null;
  } catch {
    return null;
  }
}

function storeAutoLevel(lv: QualityLevel | null): void {
  try {
    if (lv) localStorage.setItem(AUTO_LEVEL_KEY, lv);
    else localStorage.removeItem(AUTO_LEVEL_KEY);
  } catch {
    /* storage blocked: the level holds for this page load through the engine */
  }
}

/**
 * Frame-rate rules. A level drops one step after `slowS` seconds below `minFps` with the resolution already
 * at its floor, and rises one step once the level above is predicted to run at `raiseFps` or more for
 * {@link RAISE_HOLD_S} seconds. "auto" aims for the best look at 20 fps and may rise to Ultra; a level the
 * player chose is kept while playable and only ever comes back up to that level.
 */
const RULES = {
  auto: { minFps: 20, slowS: 6, raiseFps: 23 },
  chosen: { minFps: 16, slowS: 10, raiseFps: 18 },
} as const;
const RAISE_HOLD_S = 6;
/** Settling time after a quality change before a raise is considered. */
const RAISE_AFTER_MS = 8000;
/** A drop this soon after a raise means the raise failed: the bar for that level goes up 25% per recent failure, and two block it. */
const RAISE_FAIL_MS = 180000;
/** Typical fps(level below) ÷ fps(level): what a raise is expected to cost until a drop on this device measured it. */
/** A failed raise stops counting after this long (the load that caused it has usually passed). */
const FAIL_MEMORY_MS = 5 * 60000;

function failCount(lv: QualityLevel): number {
  const now = performance.now();
  const list = (tuning.fails[lv] ?? []).filter((t) => now - t < FAIL_MEMORY_MS);
  tuning.fails[lv] = list;
  return list.length;
}

function isFrozenLevel(lv: QualityLevel): boolean {
  const idx = LEVELS.indexOf(lv);
  for (const f of tuning.frozen) if (LEVELS.indexOf(f) <= idx) return true;
  return false;
}

const DEFAULT_GAIN: Record<QualityLevel, number> = { low: 1, medium: 1.3, high: 1.4, ultra: 1.6 };

/** Quality tuning for this page load. Module state, so it survives leaving to the title page (a new GameApp). */
const tuning = {
  /** Level an explicitly chosen quality is held at for now (null: the chosen level itself). */
  cap: null as QualityLevel | null,
  /** Measured fps(level below) ÷ fps(level) on this device. */
  gain: {} as Partial<Record<QualityLevel, number>>,
  /** When raises to each level failed (performance.now()); they count for {@link FAIL_MEMORY_MS}. */
  fails: {} as Partial<Record<QualityLevel, number[]>>,
  /** Levels that caused a GPU freeze or device loss in this page load (cleared only when quality is changed in Settings). */
  frozen: new Set<QualityLevel>(),
  lastRaise: null as { to: QualityLevel; at: number } | null,
  /** Just dropped from this level at this frame rate: 5 s in, the lower level's rate gives the gain. */
  drop: null as { from: QualityLevel; fps: number; at: number } | null,
};

function resolveQuality(level: Settings['quality'], engine: RenderEngine, cap: QualityLevel | null = tuning.cap): QualitySettings {
  let lv: QualityLevel = level === 'auto' ? (storedAutoLevel() ?? autoQualityFromGpu(engine.gpuName())) : level;
  if (level !== 'auto' && cap && LEVELS.indexOf(cap) < LEVELS.indexOf(lv)) lv = cap;
  return { ...QUALITY_PRESETS[lv] };
}

/** A gap this long between two rendered frames while the battle runs in a visible tab is a freeze. */
const FREEZE_MS = 1000;
/** After loading a stage or changing quality, pipelines compile / buffers grow: brief freezes then are not the GPU being too slow. */
const QUALITY_GRACE_MS = 20000;
/** A GPU stall this long always steps quality down, even inside the post-load grace window. */
const SEVERE_FREEZE_MS = 3000;
/** Freeze reports per page load. */
const MAX_FREEZE_REPORTS = 6;
export interface GameAppOptions {
  root: HTMLElement;
  onExit(): void;
  stage?: number;
  /** Capture tooling (dev only): fixed quality, no dynamic resolution, no audio. */
  capture?: { quality: QualityLevel };
}

/** Options of {@link GameApp.captureScene} (asset rendering: hero, OG image, store screenshots). */
export interface CaptureSceneOptions {
  preset: EnvPresetId;
  /** Seconds of battle to fast-forward before framing. */
  seconds: number;
  /** Camera centre (lane x) and zoom (1 = default framing). */
  x: number;
  zoom: number;
  /** Vertical pan in world units (see CameraRig.panY). */
  yOff?: number;
  seed?: number;
  /** Play a real stage with the HUD visible (player side driven by a bot) instead of the attract battle. */
  stage?: number;
}

export class GameApp {
  private root: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private hudLayer!: HTMLElement;
  private menuLayer!: HTMLElement;
  private fpsEl!: HTMLElement;
  private engine!: RenderEngine;
  private env!: AppEnvironment;
  private lib!: ModelLibrary;
  private units!: AppUnitRenderer;
  private fx!: AppFxSystem;
  private forts!: [FortressVisual, FortressVisual];
  private scenery!: SceneryVisual;
  private rig!: CameraRig;
  private world!: WorldView;
  private input!: InputController;
  private audio!: AudioEngineExt;
  private menus!: Menus;
  private hud: Hud | null = null;
  private sim: Simulation | null = null;
  private stage: StageDef | null = null;
  private state: State = 'loading';
  private paused = false;
  private speed: 1 | 2 | 3 = 1;
  private targeting: SpecialId | null = null;
  private targetX: number | null = null;
  private resultAt = 0;
  private resultShown = false;
  private insetTimer = 0;
  private cleanups: (() => void)[] = [];
  private builtModels = new Set<string>();
  private disposed = false;
  private skirmish: { env: EnvPresetId; difficulty: number; infinite?: boolean } | null = null;
  private attractTimer = 0;
  /** Second commander for the attract battle (Ember side driven by the same autopilot as Azure). */
  private attractAI: AIController | null = null;
  private frontScratch: number[] = [];
  /** Busiest stretch of the lane (see actionFocus), refreshed a few times per second. */
  private focusX: number | null = null;
  private focusTimer = 0;
  /** Stage play: the camera rides with the battle until the player moves it themselves. */
  private follow = false;
  /** Unsubscribes the environment's before-render hook (reflections). */
  private offEnvHook: (() => void) | null = null;
  /** init() has built the world and started the frame loop. */
  private ready = false;
  /** GPU device loss: lost flag, generation (bumped on every loss / dispose to abort a rebuild in flight). */
  private gpuLost = false;
  /**
   * Level ceiling for this page load when an explicitly chosen level froze the game or could not hold a
   * playable frame rate (the setting itself is kept; changing it in Settings clears the ceiling).
   */
  private qualityAt = 0;
  private visibleAt = 0;
  private freezeReports = 0;
  /** Since when (performance.now(), 0 = not) the frame rate has been below the rule's minimum at the resolution floor. */
  private slowFor = 0;
  /** Since when the level above has been predicted to run fine. */
  private raiseHold = 0;
  /** GPU freezes outside the grace period (performance.now()), for the two-in-a-minute rule. */
  private gpuFreezes: number[] = [];
  private pendingFreeze: { ms: number; gpuMs: number } | null = null;
  /** Last few gameplay events, attached to freeze reports (what was happening when it froze). */
  private recentEvents: string[] = [];
  private gpuGen = 0;
  /** The context came back while a load (init / stage) was running: rebuild when it finishes. */
  private rebuildPending = false;
  /** Environment preset to rebuild after a context loss (the world may already be torn down). */
  private gpuPreset: EnvPresetId | null = null;
  private gpuNotice: HTMLElement | null = null;
  private gpuTrap: FocusTrap | null = null;

  constructor(private readonly opts: GameAppOptions) {
    this.root = opts.root;
  }

  // ───────────────────────────────────────────────────────────── boot

  async init(): Promise<void> {
    const root = this.root;
    root.hidden = false;
    root.classList.add('sw-game');
    root.innerHTML = '';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'sw-canvas';
    this.canvas.setAttribute('aria-label', bootText('view.label'));
    this.canvas.tabIndex = -1;
    this.hudLayer = document.createElement('div');
    this.hudLayer.className = 'sw-hud-layer';
    this.menuLayer = document.createElement('div');
    this.menuLayer.className = 'sw-menu-layer';
    this.fpsEl = document.createElement('div');
    this.fpsEl.className = 'sw-fps';
    this.fpsEl.hidden = !settings.get().showFps;
    root.append(this.canvas, this.hudLayer, this.menuLayer, this.fpsEl);

    landscape.enable(root);
    this.cleanups.push(() => landscape.disable());

    await loadNamespace('game', getLang());
    if (this.disposed) return;
    this.menus = createMenus(this.menuLayer, {
      t,
      settings,
      progress,
      onStart: (id, o) => void this.startStage(id, o),
      onBackToTitle: () => void this.exitToTitle(),
      onLanguage: (lang) => void this.changeLanguage(lang),
    });
    this.menus.showLoading(0.02, t('menu.loading'));

    // renderer: WebGPU first; automatically fall back to lazy-loaded WebGL2 when WebGPU is unavailable
    telemetry.setContext({ phase: 'createEngine' });
    const order = selectRendererOrder({ webgpu: webgpuSupported(), query: requestedRenderer() });
    let engine: RenderEngine | null = null;
    let lastErr: unknown = null;
    let webgpuFailReason: string | null = null;
    const engineOpts = {
      quality: QUALITY_PRESETS.medium,
      adaptive: !this.opts.capture,
      onDeviceLost: (info: { reason: string; message: string }) => this.onDeviceLost(info),
      onContextRestored: () => void this.onContextRestored(),
      onGPUError: (message: string, kind: string) => telemetry.gpuError(message, { kind, state: this.state }),
    };

    for (let i = 0; i < order.length; i++) {
      const kind = order[i];
      try {
        if (kind === 'webgpu') {
          engine = await webgpuBackend.createEngine(this.canvas, engineOpts);
        } else {
          const { webglBackend } = await import('../webgl/backend');
          if (this.disposed) return;
          engine = await webglBackend.createEngine(this.canvas, engineOpts);
        }
        break;
      } catch (err) {
        lastErr = err;
        if (kind === 'webgpu' && i + 1 < order.length) {
          webgpuFailReason = String((err as Error)?.message ?? err);
          // A canvas whose context mode was claimed by getContext('webgpu') cannot create a WebGL2 context:
          // swap in a fresh <canvas> before booting the WebGL2 fallback.
          const fresh = this.canvas.cloneNode(false) as HTMLCanvasElement;
          this.canvas.replaceWith(fresh);
          this.canvas = fresh;
        }
      }
    }

    if (!engine) {
      this.menus.showLoading(1, t('menu.noWebgpu'));
      throw new Error(`WebGPU/WebGL2 unavailable: ${String((lastErr as Error)?.message ?? lastErr ?? 'no supported backend')}`);
    }
    this.engine = engine;
    if (this.disposed) {
      this.engine.dispose();
      return;
    }
    if (engine.backend === 'webgl' && webgpuFailReason) {
      telemetry.report('warn', `WebGPU init failed, using WebGL2 fallback: ${webgpuFailReason.slice(0, 300)}`, { webgpu: true });
    }
    telemetry.setContext({
      renderer: this.engine.backend,
      adapter: { ...this.engine.adapterInfo },
      phase: 'init',
    });
    const quality = this.opts.capture
      ? { ...QUALITY_PRESETS[this.opts.capture.quality] }
      : resolveQuality(settings.get().quality, this.engine);
    this.engine.setQuality(quality);
    this.engine.setTargetFps(settings.get().quality === 'auto' ? RULES.auto.minFps : RULES.chosen.minFps);
    telemetry.setContext({ quality: quality.level });
    this.rig = new CameraRig(this.engine.camera);
    this.rig.shakeEnabled = settings.get().cameraShake && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.resize();
    await yieldFrame();
    if (this.disposed) return;

    const deepStage = this.deepLinkStage();
    const firstEnv: EnvPresetId = deepStage ? (STAGES[deepStage - 1]?.env ?? 'golden') : 'golden';
    this.audio = createAudio(settings);
    this.attachRuntime();

    if (!(await this.buildWorld(firstEnv, true))) {
      if (this.disposed) return;
      // GPU device was lost during initial boot: leave 'loading' and mark ready so restoreDevice() can rebuild.
      this.gpuPreset = firstEnv;
      this.state = 'menu';
      this.ready = true;
      this.afterLoad();
      return;
    }

    // pre-build the models used by the attract battle
    await this.prebuild(ATTRACT_UNITS, 0.6, 0.85);
    if (this.disposed) return;
    if (this.gpuLost) {
      this.gpuPreset = firstEnv;
      this.state = 'menu';
      this.ready = true;
      this.afterLoad();
      return;
    }

    this.menus.showLoading(0.88, t('menu.loadingShaders'));
    await this.warmShaders();
    if (this.disposed) return;

    this.ready = true;
    if (!this.gpuLost) this.engine.start();

    this.menus.showLoading(1, t('menu.ready'));
    await sleep(120);
    if (this.disposed) return;
    if (this.gpuLost) {
      this.state = 'menu';
      this.afterLoad();
      return;
    }
    if (deepStage) await this.startStage(deepStage);
    else {
      this.enterMenu();
      this.afterLoad();
    }
  }

  private attachRuntime(): void {
    // input
    this.input = new InputController(this.canvas, this.rig, (x, y) => landscape.toLocal(x, y), {
      enabled: () => this.state === 'playing' && !this.paused && !this.menus.visible,
      build: (u) => this.build(u),
      upgrade: (id) => this.upgrade(id),
      special: (id) => this.special(id),
      togglePause: () => this.gesturePause(),
      cycleSpeed: () => this.setSpeed(this.speed === 3 ? 1 : ((this.speed + 1) as 2 | 3)),
      menu: () => this.togglePause(true),
      isTargeting: () => this.targeting !== null,
      targetMove: (x) => this.targetMove(x),
      targetConfirm: (x) => this.targetConfirm(x),
      targetCancel: () => this.cancelTargeting(),
      gesture: () => this.audio.unlock(),
      camera: () => {
        this.follow = false;
      },
    });
    this.input.attach();
    this.cleanups.push(() => this.input.detach());

    this.bindPlatform();
    this.engine.onFrame((f) => this.frame(f));
  }

  /**
   * ?stage=n deep link: honoured only for a stage the player has already unlocked, so a link can never
   * skip (and, by winning it, unlock) the campaign. Anything else opens the main menu.
   */
  private deepLinkStage(): number | null {
    const id = this.opts.stage;
    if (!id || !Number.isInteger(id) || !STAGE_DEFS.some((s) => s.id === id)) return null;
    return id <= progress.unlocked() ? id : null;
  }

  /**
   * Create every GPU-backed part of the 3D world (environment, models, fortresses, scenery, FX) and the
   * WorldView that maps the simulation onto it. Used by init() and after a GPU device / WebGL context loss.
   * Returns false when the app was disposed (or the context lost again) meanwhile.
   */
  private async buildWorld(preset: EnvPresetId, report: boolean): Promise<boolean> {
    telemetry.setContext({ phase: 'buildWorld' });
    const gen = this.gpuGen;
    const alive = () => !this.disposed && gen === this.gpuGen;
    const step = (p: number, key: string) => {
      if (report) this.menus.showLoading(p, t(key));
    };

    try {
      // Launch heavy CPU / WASM generators in parallel Web Workers right away so they run
      // concurrently with GPU environment setup and fleet geometry creation.
      const headlandJob = this.engine.prepareFortressAssets();
      const shipTexJob = startShipTexturesPrebuild(this.engine.quality.level);

      step(0.12, 'menu.loadingOcean');
      const createdEnv = this.engine.createEnvironment(preset);
      this.env = createdEnv.env;
      this.offEnvHook = createdEnv.detach;
      this.applyEnvLook();
      await yieldFrame();
      if (!alive()) return false;

      step(0.3, 'menu.loadingFleet');
      // Wait for procedural ship textures from the Worker before models/materials request them.
      await shipTexJob;
      if (!alive()) return false;
      this.lib = this.engine.createModelLibrary();
      this.units = this.engine.createUnitRenderer(this.lib, this.env);
      this.builtModels.clear();
      await yieldFrame();
      if (!alive()) return false;

      step(0.45, 'menu.loadingFortress');
      // Await the off-thread headland Worker (already running since buildWorld started).
      await headlandJob;
      if (!alive()) return false;
      this.forts = [this.engine.createFortress(0, this.env), this.engine.createFortress(1, this.env)];
      await yieldFrame();
      if (!alive()) return false;
      this.scenery = this.engine.createScenery(this.env);
      // Kick off distant terrain refinement in its Web Worker while FX and WorldView initialize.
      this.env.update({ time: 0, dt: 0, camera: this.engine.camera });

      step(0.6, 'menu.loadingFx');
      this.fx = this.engine.createFx(this.env);
      this.world = new WorldView({
        env: this.env,
        units: this.units,
        fx: this.fx,
        forts: this.forts,
        audio: this.audio,
        rig: this.rig,
        settings: () => settings.get(),
      });
      await this.env.waitReady?.();
      await yieldFrame();
      return alive();
    } catch (err) {
      if (this.engine.handleGPUError(err)) return false;
      throw err;
    }
  }

  /** Dispose the 3D world built by buildWorld() (also safe on a partially built one). */
  private teardownWorld(): void {
    this.offEnvHook?.();
    this.offEnvHook = null;
    const safe = (what: string, f: () => void) => {
      try {
        f();
      } catch (err) {
        console.warn(`[steelwake] ${what} dispose failed`, err);
      }
    };
    const fx = this.fx as AppFxSystem | undefined;
    const units = this.units as AppUnitRenderer | undefined;
    const lib = this.lib as ModelLibrary | undefined;
    const forts = this.forts as FortressVisual[] | undefined;
    const scenery = this.scenery as SceneryVisual | undefined;
    const env = this.env as AppEnvironment | undefined;
    if (fx) safe('fx', () => (fx.group.removeFromParent(), fx.dispose()));
    if (units) safe('units', () => (units.group.removeFromParent(), units.dispose()));
    if (lib) safe('models', () => lib.dispose());
    for (const f of forts ?? []) safe('fortress', () => (f.group.removeFromParent(), f.dispose()));
    if (scenery) safe('scenery', () => (scenery.group.removeFromParent(), scenery.dispose()));
    if (env) safe('environment', () => env.dispose());
    this.fx = undefined as never;
    this.units = undefined as never;
    this.lib = undefined as never;
    this.forts = undefined as never;
    this.scenery = undefined as never;
    this.env = undefined as never;
    this.world = undefined as never;
    this.builtModels.clear();
  }

  /**
   * Compile the scene's pipelines ahead of the first frame (an optimisation only). Never waits forever:
   * give up on a device loss, on dispose, or after 20 s and let the first frames compile the rest.
   */
  private async warmShaders(): Promise<void> {
    telemetry.setContext({ phase: 'warmShaders' });
    const gen = this.gpuGen;
    const t0 = performance.now();
    let timer = 0;
    const giveUp = new Promise<void>((resolve) => {
      const poll = (): void => {
        if (this.disposed || gen !== this.gpuGen || performance.now() - t0 > 20000) resolve();
        else timer = window.setTimeout(poll, 200);
      };
      timer = window.setTimeout(poll, 200);
    });
    // empty particle pools / unit batches get warm-up instances so their pipelines compile too
    this.fx?.warmup();
    this.units?.warm(true);
    // Compile all primary scene/shadow/post pipelines in parallel via createRenderPipelineAsync
    // so the loading screen stays responsive while browser compiler threads run; only headless
    // capture forces synchronous compilation.
    this.engine.setAsyncPipelines(!this.opts.capture);
    this.warmTwins();
    try {
      await this.engine.compile(giveUp);
    } catch {
      /* optional */
    } finally {
      clearTimeout(timer);
      this.units?.warm(false);
      if (!this.opts.capture) this.engine.setAsyncPipelines(true);
    }
  }

  private applyEnvLook(): void {
    this.engine.setExposure(this.env.exposure);
    this.engine.setBloom(this.env.bloomStrength);
  }

  private async prebuild(types: readonly UnitTypeId[], from: number, to: number, report = true): Promise<void> {
    telemetry.setContext({ phase: 'prebuild' });
    const lod = this.engine.quality.modelLod;
    const todo = types.filter((u) => !this.builtModels.has(`${u}:${lod}`));
    for (let i = 0; i < todo.length; i++) {
      const u = todo[i];
      this.lib.get(u, lod);
      // also build + upload the coarser screen-size LODs now, behind the loading screen
      this.units.prepare([u]);
      this.builtModels.add(`${u}:${lod}`);
      if (report) this.menus.showLoading(from + ((to - from) * (i + 1)) / todo.length, t('menu.loadingFleet'));
      await yieldFrame();
      if (this.disposed) return;
    }
    this.engine.patchMaterials(this.lib, this.env);
  }

  private bindPlatform(): void {
    const onResize = () => this.resize();
    window.addEventListener('resize', onResize);
    const offLs = landscape.onChange(onResize);
    const onVis = () => {
      this.visibleAt = performance.now();
      if (document.visibilityState === 'hidden') {
        if (this.state === 'playing' && !this.paused) this.togglePause(true);
        this.audio.suspend(true);
      } else {
        this.audio.suspend(false);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    const offSettings = settings.subscribe((s, changed) => {
      if (changed.includes('quality')) {
        tuning.cap = null;
        tuning.fails = {};
        tuning.frozen.clear();
        tuning.lastRaise = null;
        tuning.drop = null;
        // picking "auto" again starts over from this device's first guess
        if (s.quality === 'auto') storeAutoLevel(null);
        this.applyQuality();
        this.warmTwins();
      }
      if (changed.includes('cameraShake')) this.rig.shakeEnabled = s.cameraShake && !matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (changed.includes('showFps')) this.fpsEl.hidden = !s.showFps;
      if (changed.includes('theme')) applyTheme(s.theme);
    });
    this.cleanups.push(() => {
      window.removeEventListener('resize', onResize);
      offLs();
      document.removeEventListener('visibilitychange', onVis);
      offSettings();
    });
  }

  /**
   * The current level is more than this GPU can carry: frame rate stays low with dynamic resolution at its
   * floor, or the GPU froze the game. Drop one level: "auto" remembers it on this device; an explicitly
   * chosen level is held lower for now (the setting is kept) and the player is told.
   */
  private stepDown(reason: 'slow' | 'freeze'): void {
    if (this.opts.capture || this.gpuLost) return;
    const from = this.engine.quality.level as QualityLevel;
    const i = LEVELS.indexOf(from);
    if (i <= 0) return;
    const to = LEVELS[i - 1];
    const auto = settings.get().quality === 'auto';
    const now = performance.now();
    const lr = tuning.lastRaise;
    if (reason === 'freeze') {
      // A level that stalled the GPU must not be auto-raised back into during this page load; pre-freeze
      // FPS also does not reflect the cost of the hang, so skip the steady-state gain measurement.
      tuning.frozen.add(from);
      tuning.drop = null;
    } else {
      if (lr && lr.to === from && now - lr.at < RAISE_FAIL_MS) (tuning.fails[from] ??= []).push(now);
      tuning.drop = { from, fps: this.engine.fps, at: now };
    }
    tuning.lastRaise = null;
    if (auto) storeAutoLevel(to);
    else tuning.cap = to;
    this.slowFor = 0;
    this.raiseHold = 0;
    telemetry.report('perf', `${auto ? 'auto' : 'chosen'} quality ${from} -> ${to} (${reason})`, { fps: Math.round(this.engine.fps), scale: this.engine.scale });
    this.applyQuality();
    if (!auto && this.state === 'playing') this.hud?.toast(t('toast.qualityLowered', { level: t(`settings.q.${to}`) }), 'info');
  }

  /** One level up: the load allows it (see {@link watchQuality}). */
  private raiseQuality(to: QualityLevel, predictedFps: number): void {
    const from = this.engine.quality.level;
    const auto = settings.get().quality === 'auto';
    tuning.lastRaise = { to, at: performance.now() };
    if (auto) storeAutoLevel(to);
    else tuning.cap = to === settings.get().quality ? null : to;
    this.raiseHold = 0;
    this.slowFor = 0;
    telemetry.report('perf', `${auto ? 'auto' : 'chosen'} quality ${from} -> ${to} (raise)`, { fps: Math.round(this.engine.fps), predicted: predictedFps, scale: this.engine.scale });
    this.applyQuality();
    if (!auto && this.state === 'playing') this.hud?.toast(t('toast.qualityRestored', { level: t(`settings.q.${to}`) }), 'info');
  }

  /**
   * Sample counts the main view may switch to from here: MSAA off (Ultra dropping) and, when a raise to
   * Ultra is possible, MSAA on. Their pipeline twins build in the background so the switch draws at once.
   */
  private warmTwins(): void {
    if (this.opts.capture) {
      this.engine.setWarmSamples([]);
      return;
    }
    const q = settings.get().quality;
    const lv = this.engine.quality.level as QualityLevel;
    const canReachUltra = q === 'ultra' || (q === 'auto' && LEVELS.indexOf(lv) >= LEVELS.indexOf('medium'));
    this.engine.setWarmSamples(canReachUltra ? [1, 4] : [1]);
  }

  private applyQuality(): void {
    if (this.opts.capture) return;
    const q = resolveQuality(settings.get().quality, this.engine);
    this.qualityAt = performance.now();
    this.engine.setQuality(q);
    this.engine.setTargetFps(settings.get().quality === 'auto' ? RULES.auto.minFps : RULES.chosen.minFps);
    telemetry.setContext({ quality: q.level });
    this.warmTwins();
    // while the GL context is lost the world is rebuilt from engine.quality on restore
    if (this.gpuLost || !this.env) return;
    try {
      this.env.setQuality(q);
      this.fx.setQuality(q);
      this.units.setLod(q.modelLod);
      this.resize();
    } catch (err) {
      if (this.engine.handleGPUError(err)) return;
      throw err;
    }
  }

  private resize(): void {
    const { width, height } = landscape.size();
    this.engine.resize(width, height);
    this.updateInsets();
  }

  private updateInsets(): void {
    const { width, height } = landscape.size();
    const ins = this.hud && this.state !== 'menu' ? this.hud.insets() : { top: 0, bottom: 0, left: 0, right: 0 };
    // title screen: frame the battle in the open water beside the menu column, not behind it
    if (this.state === 'menu') ins.left = Math.min(width * 0.45, this.menuColumnRight());
    this.rig.setViewport(width, height, ins);
    // the fps readout sits just above the HUD dock (over it, it hid the resource meter's income line)
    this.fpsEl.style.bottom = ins.bottom > 0 ? `${Math.round(ins.bottom + 6)}px` : '';
  }

  /** Right edge (game-root px, rotation-safe) of the main menu column, 0 when it is not shown. */
  private menuColumnRight(): number {
    if (!this.menus?.visible) return 0;
    let n = this.menuLayer.querySelector<HTMLElement>('.swm-main:not([hidden]) .swm-main-col');
    if (!n || !n.offsetWidth) return 0;
    let x = n.offsetWidth;
    while (n && n !== this.root) {
      x += n.offsetLeft;
      n = n.offsetParent as HTMLElement | null;
    }
    return x + 12;
  }

  // ───────────────────────────────────────────────────────────── menu / attract mode

  private enterMenu(): void {
    this.state = 'menu';
    this.paused = false;
    telemetry.setContext({ phase: 'menu', playing: false });
    this.cancelTargeting();
    this.hud?.dispose();
    this.hud = null;
    this.startAttract(undefined, 40);
    this.updateInsets();
    this.menus.showMain();
    this.audio.setAmbience(this.env.preset);
    this.audio.setMusic(0);
  }

  private startAttract(seed = 1234 + (Math.floor(performance.now()) % 1000), prewarm = 0): void {
    const env = this.env.preset;
    // AI vs AI: the built-in commander drives both fleets. The title backdrop runs a rich economy and sturdy
    // fortresses so the screen fills with a large, long-lasting engagement.
    const base = makeSkirmish(env, 0.5);
    const def: StageDef = {
      ...base,
      // Ember fields fewer, pricier tier-3 hulls and spends on specials: it needs the richer purse to keep
      // both fleets on the water (≈ 20 units alive on average, the fleets in contact ~85 % of the time).
      playerStart: { ...base.playerStart, resources: 2600, income: base.playerStart.income * 4, fortressHp: 40000 },
      enemyStart: { ...base.enemyStart, resources: 2600, income: base.enemyStart.income * 7, fortressHp: 40000, techLevel: 3, defense: 2 },
    };
    const sim = createSimulation(def, { seed, playerAI: 0.6, enemyAI: false, seabed: seabedHeightAt });
    this.sim = sim;
    this.attractAI = createAI({ view: sim, command: (c) => sim.command(c) }, autopilotProfile(1, 0.6, 3, seed + 17));
    this.stage = sim.stage;
    // open on an engagement already in progress (logic only: ~0.2 ms per step, visuals are created lazily)
    for (let t = 0; t < prewarm; t += 0.25) {
      this.attractAI.update(0.25);
      sim.step(0.25);
    }
    sim.drainEvents();
    this.world.reset();
    this.world.attract = true;
    this.focusX = null;
    const front = this.actionFocus(-160);
    this.rig.autopilot = { x: front, zoom: ATTRACT_ZOOM };
    this.rig.panTo(front, true);
    this.rig.setZoom(ATTRACT_ZOOM, true);
    this.rig.resetVertical(true);
    this.attractTimer = 0;
  }

  /**
   * Lane x of the busiest stretch of the battle: the window of about one screen width holding the most
   * units, where both fleets meeting (and shells in the air) count extra and ships that have only just
   * left their own fortress count less. Sticky: the previous focus is kept unless another stretch is
   * clearly busier, so the camera does not hop between skirmishes.
   */
  private actionFocus(fallback: number): number {
    const sim = this.sim;
    if (!sim) return fallback;
    const half = Math.max(30, this.rig.viewWidth * 0.42);
    const xs = this.frontScratch;
    xs.length = 0;
    for (const u of sim.units) if (u.alive) xs.push(u.x);
    if (!xs.length) return this.focusX ?? fallback;
    const score = (c: number): number => {
      let a = 0;
      let e = 0;
      for (const u of sim.units) {
        if (!u.alive || Math.abs(u.x - c) > half) continue;
        let w = u.domain === 'air' ? 0.8 : u.type === 'battleship' || u.type === 'carrier' || u.type === 'missileSub' ? 1.6 : 1;
        // fresh reinforcements still under their own fortress are not where the battle is
        if ((u.team === 0 ? -u.x : u.x) > WORLD.fortressFrontX - 75) w *= 0.35;
        if (u.team === 0) a += w;
        else e += w;
      }
      let p = 0;
      for (const q of sim.projectiles) if (q.alive && Math.abs(q.x - c) <= half) p++;
      // (+ a slight pull toward mid-lane, where the fleets meet, to break near-ties)
      return a + e + 1.5 * Math.min(a, e) + 0.12 * Math.min(p, 40) - 0.002 * Math.abs(c);
    };
    let best = -1;
    let bestX = xs[0];
    for (const x of xs) {
      const sc = score(x);
      if (sc > best) {
        best = sc;
        bestX = x;
      }
    }
    if (this.focusX !== null && score(this.focusX) >= best - Math.max(0.6, 0.25 * best)) bestX = this.focusX;
    // centre on the units of the chosen window, not on the unit that anchored it
    let sum = 0;
    let n = 0;
    for (const x of xs)
      if (Math.abs(x - bestX) <= half) {
        sum += x;
        n++;
      }
    return n ? sum / n : bestX;
  }

  private async changeLanguage(lang: Lang): Promise<void> {
    await setLang(lang, { persist: true, updateUrl: true });
    await loadNamespace('game', lang);
    if (this.disposed) return;
    this.menus.relabel();
    this.hud?.relabel();
    this.canvas.setAttribute('aria-label', bootText('view.label'));
    if (this.gpuNotice) this.showGpuNotice(this.gpuNotice.dataset.restoring === '1');
  }

  async exitToTitle(): Promise<void> {
    if (this.disposed) return;
    if (isFullscreen()) await exitGameMode().catch(() => {});
    this.dispose();
    this.opts.onExit();
  }

  // ───────────────────────────────────────────────────────────── browser / OS Back

  /**
   * Back button / gesture while the game runs (wired up by src/app/main.ts through BackGuard).
   * Never loses a battle: in battle it opens the pause dialog; in menus it acts like Escape (one level
   * up — from the pause dialog that resumes the battle); on the result screen it returns to the main
   * menu. Only from the main menu itself does Back leave the game for the title page ('leave').
   */
  handleBack(): BackResult {
    if (this.disposed) return 'leave';
    if (this.gpuLost || this.state === 'loading') return 'stay';
    if (this.state === 'playing' && !this.paused) {
      this.togglePause(true);
      return 'stay';
    }
    if (this.state === 'result') {
      this.enterMenu();
      return 'stay';
    }
    if (this.escape()) return 'stay';
    if (this.state === 'menu') {
      void this.exitToTitle();
      return 'leave';
    }
    // paused battle whose dialog did not take the key: make sure the pause dialog is up
    this.togglePause(true);
    return 'stay';
  }

  /** Deliver an Escape key press to the focused element (menus, popovers, dropdowns); true if handled. */
  private escape(): boolean {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    const ev = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, composed: true });
    target.dispatchEvent(ev);
    return ev.defaultPrevented;
  }

  // ───────────────────────────────────────────────────────────── stages

  async startStage(stageId: number, o?: { skirmish?: { env: EnvPresetId; difficulty: number; infinite?: boolean }; playerAI?: number; seed?: number }): Promise<void> {
    // (no world while it is being rebuilt after a context loss — the notice blocks the UI meanwhile)
    if (this.disposed || this.gpuLost || !this.env) return;
    this.audio.unlock();
    this.audio.stopResultTrack();
    if (settings.get().autoFullscreen && !isFullscreen()) enterGameMode().catch(() => {});
    this.skirmish = o?.skirmish ?? null;
    const def = this.skirmish
      ? makeSkirmish(this.skirmish.env, this.skirmish.difficulty)
      : (STAGE_DEFS.find((s) => s.id === stageId) ?? STAGE_DEFS[0]);
    const prevState: State = this.state === 'loading' ? 'menu' : this.state;
    const abortLoad = (): boolean => {
      if (this.disposed) return true;
      if (!this.gpuLost && this.env) return false;
      this.state = prevState;
      this.afterLoad();
      return true;
    };
    this.state = 'loading';
    telemetry.setContext({ phase: 'loadingStage', stage: def.id });
    this.menus.showLoading(0.05, t('menu.loadingStage'));
    await yieldFrame();
    if (abortLoad()) return;
    if (this.env.preset !== def.env) {
      try {
        this.env.setPreset(def.env);
      } catch (err) {
        if (this.engine.handleGPUError(err)) {
          abortLoad();
          return;
        }
        throw err;
      }
      this.applyEnvLook();
    }
    const roster = new Set<UnitTypeId>(def.enemyRoster);
    for (const u of UNIT_IDS) roster.add(u);
    await this.prebuild([...roster], 0.1, 0.9);
    if (abortLoad()) return;

    this.sim = createSimulation(def, { seed: (o?.seed ?? def.id * 7919 + Math.floor(performance.now())) >>> 0, playerAI: o?.playerAI, seabed: seabedHeightAt });
    this.stage = def;
    if (this.skirmish?.infinite) this.sim.setUnlimitedResources(PLAYER, true);
    this.attractAI = null;
    this.world.reset();
    this.world.attract = false;
    this.rig.autopilot = null;
    this.rig.panTo(-WORLD.fortressFrontX + 40, true);
    this.rig.setZoom(1, true);
    this.rig.resetVertical(true);
    this.focusX = null;
    this.follow = true;
    this.paused = false;
    this.resultShown = false;
    this.resultAt = 0;
    this.speed = settings.get().speed;
    // each stage tries the chosen level again, unless raising it already failed twice or froze the GPU
    const chosen = settings.get().quality;
    if (chosen !== 'auto' && tuning.cap && failCount(chosen) < 2 && !isFrozenLevel(chosen)) {
      tuning.cap = null;
      tuning.drop = null;
      tuning.lastRaise = { to: chosen, at: performance.now() };
      this.applyQuality();
      if (abortLoad()) return;
    }
    this.slowFor = 0;
    this.raiseHold = 0;
    this.gpuFreezes = [];
    // a new sea / sky preset brings new materials: build their pipelines behind the loading screen
    await this.warmShaders();
    if (abortLoad() || !this.sim || this.stage !== def) return;

    this.hud?.dispose();
    this.hud = createHud(this.hudLayer, {
      t,
      settings,
      team: PLAYER,
      icons: this.icons(),
      callbacks: {
        build: (u) => this.build(u),
        cancel: (d) => {
          this.sim?.command({ type: 'cancel', team: PLAYER, domain: d });
          this.audio.play('uiClick');
        },
        upgrade: (id) => this.upgrade(id),
        special: (id) => this.special(id),
        cancelTargeting: () => this.cancelTargeting(),
        togglePause: () => this.gesturePause(),
        setSpeed: (s) => this.setSpeed(s),
        jumpCamera: (x) => {
          this.follow = false;
          this.rig.panTo(x);
        },
        restart: () => void this.startStage(def.id, this.skirmish ? { skirmish: this.skirmish } : undefined),
        quit: () => this.enterMenu(),
        nextStage: () => {
          const next = STAGE_DEFS.find((s) => s.id === def.id + 1);
          if (next && !this.skirmish) void this.startStage(next.id);
          else this.enterMenu();
        },
        toggleFullscreen: () => void Promise.resolve(toggleFullscreen()).catch(() => {}),
      },
    });
    this.hud.setSpeed(this.speed);
    this.menus.hideAll();
    this.state = 'playing';
    telemetry.setContext({ phase: 'playing', stage: def.id, playing: true });
    this.qualityAt = performance.now();
    this.recentEvents = [];
    this.resize();
    this.audio.setAmbience(def.env);
    this.audio.setMusic(0.15);
    if (def.id === 1 && !this.skirmish) this.hud.toast(t('tutorial.welcome'), 'info');
    this.audio.prepareResultTracks();
    void ranking.flush();
    this.afterLoad();
  }

  private icons(): Partial<Record<UnitTypeId, string>> {
    const base = import.meta.env.BASE_URL;
    const out: Partial<Record<UnitTypeId, string>> = {};
    for (const u of UNIT_IDS) out[u] = `${base}thumbs/${u}-0.webp`;
    return out;
  }

  // ───────────────────────────────────────────────────────────── commands

  private build(u: UnitTypeId): void {
    if (!this.sim || this.state !== 'playing') return;
    const r = this.sim.command({ type: 'build', team: PLAYER, unit: u });
    if (r.ok) this.audio.play('uiBuild');
    else {
      this.hud?.denied('unit', u, t('fail.' + r.reason));
      this.audio.play('uiDenied');
    }
  }

  private upgrade(id: UpgradeId): void {
    if (!this.sim || this.state !== 'playing') return;
    const r = this.sim.command({ type: 'upgrade', team: PLAYER, upgrade: id });
    if (r.ok) this.audio.play('uiUpgrade');
    else {
      this.hud?.denied('upgrade', id, t('fail.' + r.reason));
      this.audio.play('uiDenied');
    }
  }

  private special(id: SpecialId): void {
    if (!this.sim || this.state !== 'playing') return;
    const sp = this.sim.teams[PLAYER].specials[id];
    const cost = this.sim.specialCost(id);
    if (sp.cooldown > 0) {
      this.hud?.denied('special', id, t('fail.cooldown'));
      this.audio.play('uiDenied');
      return;
    }
    if (this.sim.teams[PLAYER].resources < cost) {
      this.hud?.denied('special', id, t('fail.resources'));
      this.audio.play('uiDenied');
      return;
    }
    if (TARGETED_SPECIALS.includes(id)) {
      if (this.targeting === id) return this.targetConfirm(this.targetX ?? this.rig.x);
      this.targeting = id;
      this.targetX = this.rig.x;
      this.hud?.setTargeting(id);
      this.fx.setReticle(this.targetX, this.specialRadius(id), true);
      this.audio.play('uiClick');
    } else {
      const r = this.sim.command({ type: 'special', team: PLAYER, special: id });
      if (!r.ok) {
        this.hud?.denied('special', id, t('fail.' + r.reason));
        this.audio.play('uiDenied');
      }
    }
  }

  private specialRadius(id: SpecialId): number {
    const def = (SPECIAL_DEFS as Record<string, { radius?: number }>)[id];
    return def?.radius ?? 20;
  }

  private targetMove(x: number | null): void {
    if (!this.targeting) return;
    const max = specialMaxX(this.targeting);
    const reach = max > WORLD.laneMaxX ? WORLD.fortressBackX : WORLD.laneMaxX;
    const cx = x === null ? null : Math.min(max, x);
    this.targetX = cx;
    this.fx.setReticle(cx, this.specialRadius(this.targeting), x !== null && x > WORLD.laneMinX && x < reach);
  }

  private targetConfirm(x: number): void {
    if (!this.targeting || !this.sim) return;
    const id = this.targeting;
    const cx = Math.max(WORLD.laneMinX, Math.min(specialMaxX(id), x));
    const r = this.sim.command({ type: 'special', team: PLAYER, special: id, x: cx });
    if (!r.ok) {
      this.hud?.denied('special', id, t('fail.' + r.reason));
      this.audio.play('uiDenied');
    }
    this.cancelTargeting();
  }

  private cancelTargeting(): void {
    this.targeting = null;
    this.targetX = null;
    this.hud?.setTargeting(null);
    this.fx?.setReticle(null, 0, false);
  }

  /**
   * Pause / resume from a player gesture (pause menu Resume, HUD button, hotkey). Resuming goes back to
   * landscape fullscreen (when "auto fullscreen" is on): leaving fullscreen with Esc / the system back
   * gesture also pauses, so Resume restores the game view. The fullscreen request is issued synchronously
   * here, inside the gesture.
   */
  private gesturePause(force?: boolean): void {
    const resuming = this.state === 'playing' && this.paused && !(force ?? !this.paused);
    if (resuming && !this.gpuLost && settings.get().autoFullscreen && !isFullscreen()) enterGameMode().catch(() => {});
    this.togglePause(force);
  }

  private togglePause(force?: boolean): void {
    if (this.state !== 'playing') return;
    // no pausing during the collapse sequence after the battle is decided (resuming still works)
    if (this.sim && this.sim.result !== 'playing' && (force ?? !this.paused)) return;
    // no resuming (hotkey, HUD) while the GL context is lost: the battle continues once the view is back
    if (this.gpuLost && !(force ?? !this.paused)) return;
    this.paused = force ?? !this.paused;
    this.cancelTargeting();
    this.hud?.setPaused(this.paused);
    this.menus.showPause(this.paused, {
      resume: () => this.gesturePause(false),
      restart: () => {
        this.menus.showPause(false, NOOP_PAUSE);
        void this.startStage(this.stage?.id ?? 1, this.skirmish ? { skirmish: this.skirmish } : undefined);
      },
      settings: () => this.menus.showSettings(true),
      quit: () => {
        this.menus.showPause(false, NOOP_PAUSE);
        this.enterMenu();
      },
    });
    this.audio.suspend(false);
  }

  private setSpeed(s: 1 | 2 | 3): void {
    this.speed = s;
    this.hud?.setSpeed(s);
    settings.set({ speed: s });
  }

  // ───────────────────────────────────────────────────────────── frame

  /**
   * A battle frame that came more than {@link FREEZE_MS} after the previous one, in a tab that stayed
   * visible, is a freeze. It is reported (with whether the GPU caused it: a frame that took the GPU a second
   * or more) one frame later, once that frame's GPU completion is known; a GPU freeze outside the grace
   * period after a load / quality change also steps quality down.
   */
  private watchFreezes(gapMs: number): void {
    const gpuMs = this.engine.takeGpuMaxMs();
    const pend = this.pendingFreeze;
    if (pend) {
      this.pendingFreeze = null;
      pend.gpuMs = Math.max(pend.gpuMs, gpuMs);
      const gpu = pend.gpuMs >= FREEZE_MS * 0.8;
      if ((gpu || this.state === 'playing') && this.freezeReports < MAX_FREEZE_REPORTS) {
        this.freezeReports++;
        const st = this.engine.stats();
        telemetry.report('perf', `freeze ${gpu ? 'gpu' : 'main'} ${Math.round(pend.ms)}ms`, {
          ms: Math.round(pend.ms),
          gpuMs: Math.round(pend.gpuMs),
          quality: this.engine.quality.level,
          scale: this.engine.scale,
          fps: Math.round(this.engine.fps),
          tris: st.triangles,
          calls: st.calls,
          units: this.sim?.units.length,
          speed: this.speed,
          t: Math.round(this.sim?.time ?? 0),
          state: this.state,
          recent: this.recentEvents.join(' '),
        });
      }
      const now = performance.now();
      if (gpu && (now - this.qualityAt > QUALITY_GRACE_MS || pend.gpuMs >= SEVERE_FREEZE_MS)) {
        // "auto" gives up a level on one GPU freeze, a chosen level on two within a minute
        this.gpuFreezes = this.gpuFreezes.filter((t) => now - t < 60000);
        this.gpuFreezes.push(now);
        if (settings.get().quality === 'auto' || this.gpuFreezes.length >= 2) {
          this.gpuFreezes = [];
          this.stepDown('freeze');
        }
      }
    }
    const now = performance.now();
    if (
      gapMs > FREEZE_MS &&
      (this.state === 'playing' || this.state === 'menu') &&
      !this.paused &&
      document.visibilityState === 'visible' &&
      now - this.visibleAt > gapMs + 500 &&
      now - this.qualityAt > 3000
    ) {
      this.pendingFreeze = { ms: gapMs, gpuMs };
    }
  }

  /**
   * Drop a level when the frame rate stays below the rule's minimum at the resolution floor; raise one when
   * the level above is predicted to hold the rule's raise rate (current rate ÷ that level's cost, measured
   * on a drop or a typical figure), and its pipelines are already built.
   */
  private watchQuality(): void {
    if (this.opts.capture || this.gpuLost) return;
    const e = this.engine;
    const playing = this.state === 'playing' && !this.paused && document.visibilityState === 'visible';
    const visible = (this.state === 'playing' || this.state === 'menu') && !this.paused && document.visibilityState === 'visible';
    if (!visible) {
      this.slowFor = 0;
      this.raiseHold = 0;
      return;
    }
    const q = settings.get().quality;
    const rule = q === 'auto' ? RULES.auto : RULES.chosen;
    const lv = e.quality.level as QualityLevel;
    const now = performance.now();
    const d = tuning.drop;
    if (d && now - d.at > 5000) {
      // what the drop gained, under the load that caused it
      if (LEVELS.indexOf(d.from) === LEVELS.indexOf(lv) + 1) tuning.gain[d.from] = Math.min(4, Math.max(1, e.fps / Math.max(1, d.fps)));
      tuning.drop = null;
    }
    this.slowFor = e.struggling > 0 && e.fps < rule.minFps ? this.slowFor || now : 0;
    if (this.slowFor && now - this.slowFor > rule.slowS * 1000) {
      this.stepDown('slow');
      return;
    }
    if (!playing) {
      this.raiseHold = 0;
      return;
    }
    const ceiling: QualityLevel = q === 'auto' ? 'ultra' : q;
    const next = LEVELS[LEVELS.indexOf(lv) + 1];
    const fails = next ? failCount(next) : 0;
    // resolution comes back first: a level up at a reduced resolution would look worse, not better
    if (
      !next ||
      LEVELS.indexOf(next) > LEVELS.indexOf(ceiling) ||
      fails >= 2 ||
      isFrozenLevel(next) ||
      tuning.drop ||
      e.scale < 0.999 ||
      now - this.qualityAt < RAISE_AFTER_MS ||
      e.pendingPipelineCount > 0
    ) {
      this.raiseHold = 0;
      return;
    }
    const predicted = e.fps / (tuning.gain[next] ?? DEFAULT_GAIN[next]);
    this.raiseHold = predicted >= rule.raiseFps * (1 + 0.25 * fails) ? this.raiseHold || now : 0;
    if (this.raiseHold && now - this.raiseHold >= RAISE_HOLD_S * 1000) this.raiseQuality(next, Math.round(predicted));
  }

  private frame(f: RenderFrameInfo): void {
    if (this.disposed || this.gpuLost || !this.env) return;
    // drawing-buffer size (adaptive resolution changes it) for the env's screen-sized passes
    this.env?.setViewSize(this.engine.canvas.width, this.engine.canvas.height);
    const sim = this.sim;
    const dt = f.dt;
    let events: SimEvent[] = [];
    if (sim) {
      if (this.state === 'menu') {
        this.attractAI?.update(dt);
        sim.step(dt);
        this.attractTimer += dt;
        // cinematic camera: ride with the busiest part of the battle, drifting gently around it
        const front = this.focusX ?? this.actionFocus(-150);
        const sweep = Math.sin(this.attractTimer * 0.07) * this.rig.viewWidth * 0.12;
        if (this.rig.autopilot) this.rig.autopilot.x = Math.max(-300, Math.min(300, front + sweep));
        if (sim.result !== 'playing' || this.attractTimer > 600) this.startAttract(undefined, 20);
      } else if (this.state === 'playing' && !this.paused) {
        sim.step(dt * this.speed);
      }
      events = sim.drainEvents();
      this.gameEvents(events);
    }

    this.input?.update(dt);
    if (sim) this.frameCamera(sim, dt);
    this.insetTimer -= dt;
    if (this.insetTimer <= 0) {
      this.insetTimer = 0.5;
      this.updateInsets();
    }
    this.rig.update(dt);
    this.env.update(f);
    if (sim) this.world.update(sim, events, f);
    this.scenery.update(f);
    this.fx.update(f);
    if (sim && this.hud && (this.state === 'playing' || this.state === 'result')) {
      this.hud.update(sim, { x: this.rig.x, viewWidth: this.rig.viewWidth }, dt);
    }
    this.audio.setListener(this.rig.x, this.rig.viewWidth);
    if (this.state === 'playing') this.audio.setMusic(this.paused ? 0.1 : 0.15 + this.world.intensity * 0.85);
    let air = 0;
    if (sim) for (const u of sim.units) if (u.alive && u.domain === 'air' && Math.abs(u.x - this.rig.x) < this.rig.viewWidth * 0.6) air++;
    this.audio.setEngineLevel(Math.min(1, air / 8));
    // Shed audio voice/reverb/music complexity smoothly when FPS drops or frames stall so hardware buffers never underrun.
    const fpsLoad = this.engine.fps > 0 ? Math.max(0, Math.min(1, (44 - this.engine.fps) / 24)) : 0;
    const gapLoad = Math.max(0, Math.min(1, (f.gapMs - 36) / 70));
    const struggleLoad = this.engine.struggling > 0 ? 0.45 : 0;
    this.audio.setLoad?.(Math.max(fpsLoad, gapLoad, struggleLoad));

    if (!this.fpsEl.hidden) {
      const s = this.engine.stats();
      const tag = this.engine.backend === 'webgl' ? 'WebGL · ' : '';
      this.fpsEl.textContent = `${tag}${this.engine.fps.toFixed(0)} fps · ${s.calls} draws · ${(s.triangles / 1e6).toFixed(2)}M tris · ${s.pixelRatio.toFixed(2)}x`;
    }
    telemetry.frame(this.engine, this.state === 'playing' && !this.paused, this.stage?.id);
    this.watchFreezes(f.gapMs);
    this.watchQuality();

    // result screen after the collapse sequence
    if (sim && this.state === 'playing' && sim.result !== 'playing') {
      if (!this.resultAt) this.resultAt = f.time + 4;
      if (f.time >= this.resultAt && !this.resultShown) this.showResult(sim);
    }
  }

  /** Battle focus + automatic vertical framing (a few times per second; the rig eases between updates). */
  private frameCamera(sim: Simulation, dt: number): void {
    this.focusTimer -= dt;
    if (this.focusTimer > 0) return;
    this.focusTimer = 0.25;
    if (this.state === 'menu' || this.follow) this.focusX = this.actionFocus(this.focusX ?? this.rig.x);
    if (this.state === 'playing' && this.follow && !this.paused) {
      if (sim.result !== 'playing') this.follow = false;
      else if (this.focusX !== null) this.rig.panTo(this.focusX);
    }
    this.rig.frameContent(sim.units);
  }

  private gameEvents(events: SimEvent[]): void {
    if (this.state !== 'playing' || !this.hud) return;
    for (const e of events) {
      const tag = e.t === 'special' ? `special:${e.team}:${e.special}` : e.t === 'upgraded' ? `upgrade:${e.team}:${e.upgrade}` : e.t === 'techUnlocked' ? `tech:${e.team}:${e.level}` : e.t === 'warning' ? `warn:${e.team}:${e.key}` : '';
      if (tag) {
        this.recentEvents.push(`${tag}@${Math.round(this.sim?.time ?? 0)}`);
        if (this.recentEvents.length > 5) this.recentEvents.shift();
      }
      switch (e.t) {
        case 'upgraded':
          if (e.team === PLAYER) this.hud.toast(t('toast.upgraded', { name: t(`upgrade.${e.upgrade}.name`), level: e.level }), 'success');
          break;
        case 'techUnlocked':
          if (e.team === PLAYER) this.hud.toast(t('toast.techUnlocked', { level: e.level }), 'success');
          break;
        case 'warning':
          if (e.team === PLAYER) this.hud.toast(t(`toast.${e.key}`), e.key === 'fortressCritical' || e.key === 'overtime' || e.key === 'enemyLastStand' ? 'danger' : 'warn');
          break;
        case 'special':
          if (e.team !== PLAYER) this.hud.toast(t('toast.enemySpecial', { name: t(`special.${e.special}.name`) }), 'warn');
          break;
        default:
          break;
      }
    }
  }

  private showResult(sim: Simulation): void {
    this.resultShown = true;
    if (this.paused) {
      this.paused = false;
      this.hud?.setPaused(false);
      this.menus.showPause(false, NOOP_PAUSE);
    }
    this.state = 'result';
    telemetry.setContext({ phase: 'result', playing: false });
    this.cancelTargeting();
    const result = sim.result === 'victory' ? 'victory' : 'defeat';
    const def = this.stage ?? sim.stage;
    if (result === 'victory' && !this.skirmish) progress.record(def.id, { stars: sim.stars, score: sim.score, time: sim.battleTime });
    const info: ResultInfo = {
      result,
      stageId: def.id,
      time: sim.battleTime,
      score: sim.score,
      stars: result === 'victory' ? sim.stars : 0,
      stats: sim.teams[0].stats,
      enemyStats: sim.teams[1].stats,
      hasNext: !this.skirmish && STAGE_DEFS.some((s) => s.id === def.id + 1),
    };
    this.hud?.showResult(info);
    this.audio.play(result === 'victory' ? 'victory' : 'defeat');
    this.audio.setMusic(0.05);
    this.submitRanking(info);
  }

  /** Register the finished battle in the online ranking and show the board on the result screen. */
  private submitRanking(info: ResultInfo): void {
    const hud = this.hud;
    // unlimited supplies is a sandbox: not a ranked result
    if (!hud?.mountRanking || this.skirmish?.infinite) return;
    const board = this.skirmish ? skirmishBoard(this.skirmish.difficulty) : campaignBoard(info.stageId);
    const panel = createRankingPanel({ board, nameEditor: true, limit: 10 });
    hud.mountRanking(panel.el);
    panel.loading();
    void ranking
      .submit({ board, result: info.result, score: info.score, stars: info.stars, time: info.time }, 10)
      .then((view) => {
        if (!panel.el.isConnected) return;
        if (view) panel.show(view);
        else void ranking.board(board, 10).then((v) => panel.el.isConnected && panel.show(v, { queued: true }));
      });
  }

  // ───────────────────────────────────────────────────────────── capture tooling

  /**
   * Fast-forward a battle without drawing, frame the camera, then draw one still into the canvas.
   * Used by scripts/render-assets.ts (dev/capture.html) to render the hero / OG / store images from the real game.
   */
  async captureScene(o: CaptureSceneOptions): Promise<void> {
    this.engine.stop();
    this.audio.suspend(true);
    if (this.env.preset !== o.preset) {
      this.env.setPreset(o.preset);
      this.applyEnvLook();
    }
    await this.prebuild(UNIT_IDS, 0, 1);
    if (o.stage) {
      await this.startStage(o.stage, { playerAI: 0.6, seed: o.seed });
      this.follow = false;
    } else {
      this.state = 'menu';
      this.hud?.dispose();
      this.hud = null;
      this.startAttract(o.seed ?? 1234);
      this.rig.autopilot = null;
    }
    this.menus.hideAll();
    this.resize();
    const step = 1 / 30;
    const n = Math.round(o.seconds / step);
    for (let i = 0; i < n; i++) {
      this.engine.renderFrame(step, false);
      if (i % 150 === 149) await yieldFrame();
    }
    this.rig.setZoom(o.zoom, true);
    this.rig.update(0);
    this.focusX = null;
    const x = Number.isFinite(o.x) ? o.x : this.actionFocus(-100);
    this.rig.panTo(x, true);
    if (o.yOff !== undefined) this.rig.setYOffset(o.yOff, true);
    else {
      this.rig.resetVertical();
      this.rig.update(0);
      this.rig.frameContent(this.sim?.units ?? []);
      this.rig.snapVertical();
    }
    // let emitters, foam and camera settle at a normal frame rate before the still
    for (let i = 0; i < 60; i++) this.engine.renderFrame(1 / 60, false);
    try {
      await this.engine.compile();
    } catch {
      /* optional */
    }
    this.engine.renderFrame(1 / 60, true);
    this.engine.renderFrame(1 / 60, true);
  }

  // ───────────────────────────────────────────────────────────── GPU device / WebGL context loss

  /**
   * The device or WebGL context is gone (driver reset, GPU process crash, memory reclaimed on mobile):
   * freeze, step down quality if needed, then recover (WebGPU requests a new device; WebGL waits for
   * `webglcontextrestored`) and rebuild the world on it.
   */
  private onDeviceLost(info: { reason: string; message: string }): void {
    if (this.disposed) return;
    if (this.engine?.backend === 'webgl') {
      telemetry.setCrashKey('lastError', `webgl_lost:${info.message}`);
      telemetry.report('webgl_lost', info.message || 'WebGL context lost', { reason: info.reason, state: this.state, ready: this.ready });
    } else {
      telemetry.gpuLost(info, { state: this.state, ready: this.ready });
    }
    // Step down one level before rebuilding so an overloaded GPU (Windows TDR / mobile memory kill)
    // recovers at a lighter setting instead of immediately repeating the device loss.
    if (info.reason !== 'destroyed' && !this.opts.capture && this.engine) {
      const from = this.engine.quality.level as QualityLevel;
      tuning.frozen.add(from);
      const i = LEVELS.indexOf(from);
      if (i > 0) {
        const to = LEVELS[i - 1];
        const auto = settings.get().quality === 'auto';
        if (auto) storeAutoLevel(to);
        else tuning.cap = to;
        tuning.lastRaise = null;
        tuning.drop = null;
        this.engine.setQuality(QUALITY_PRESETS[to]);
        telemetry.report('perf', `${auto ? 'auto' : 'chosen'} quality ${from} -> ${to} (gpu_lost)`, { state: this.state });
      }
    }
    this.onContextLost();
    if (!this.engine.autoRestore) void this.restoreDevice();
  }

  private async restoreDevice(): Promise<void> {
    const gen = this.gpuGen;
    await sleep(400);
    for (let attempt = 0; ; attempt++) {
      if (this.disposed || gen !== this.gpuGen) return;
      try {
        await this.engine.recover();
        break;
      } catch (err) {
        // leave the notice (and its Reload button) up after a few tries
        if (attempt >= 3) {
          console.error('[steelwake] could not get a new GPU device', err);
          telemetry.error(err, { phase: 'gpu_recover' }, 'gpu_lost');
          return;
        }
        await sleep(1500 * (attempt + 1));
      }
    }
    if (this.disposed || gen !== this.gpuGen) return;
    telemetry.setContext({ renderer: this.engine.backend, adapter: { ...this.engine.adapterInfo } });
    await this.onContextRestored();
  }

  /** GPU reset / reclaimed memory: freeze everything (the sim only steps inside the frame loop). */
  private onContextLost(): void {
    if (this.disposed) return;
    this.gpuGen++; // aborts a rebuild in flight
    this.gpuLost = true;
    this.rebuildPending = false;
    this.engine.stop();
    // Free the dead GPU objects now: while the context is lost deletes are silent no-ops, after a restore
    // each one logs "object does not belong to this context". (Not while a load is still using them —
    // recoverGraphics() tears down then.) The composer's targets/passes are rebuilt for the same reason.
    if (this.ready && this.state !== 'loading' && this.env) {
      this.gpuPreset = this.env.preset;
      this.teardownWorld();
    }
    if (this.state === 'playing' && !this.paused) {
      this.paused = true;
      this.cancelTargeting();
      this.hud?.setPaused(true);
      this.audio?.setMusic(0.1);
    }
    this.showGpuNotice(false);
  }

  private async onContextRestored(): Promise<void> {
    if (this.disposed || !this.gpuLost) return;
    // a load (init / stage) is still running on the old objects: rebuild when it is done (afterLoad)
    if (!this.ready || this.state === 'loading') {
      this.rebuildPending = true;
      this.showGpuNotice(true);
      return;
    }
    await this.recoverGraphics();
  }

  /** End of init() / startStage(): run a rebuild that was deferred while loading. */
  private afterLoad(): void {
    if (this.gpuLost && this.rebuildPending) void this.recoverGraphics();
  }

  /**
   * Re-create everything that lived on the lost device — the environment bakes (atmosphere LUTs, clouds,
   * ocean spectra, textures), models, fortresses, scenery and the FX atlas — and keep the battle: the simulation
   * is CPU-only, the WorldView re-creates unit visuals from it. A battle comes back paused.
   */
  private async recoverGraphics(): Promise<void> {
    telemetry.setContext({ phase: 'recoverGraphics' });
    this.rebuildPending = false;
    const gen = this.gpuGen;
    const alive = () => !this.disposed && gen === this.gpuGen;
    this.showGpuNotice(true);
    const preset: EnvPresetId = this.env?.preset ?? this.gpuPreset ?? this.stage?.env ?? 'golden';
    const attract = !this.sim || this.state === 'menu';
    if (this.env) this.teardownWorld();
    this.gpuPreset = preset;
    try {
      if (!(await this.buildWorld(preset, false))) return;
      this.world.attract = attract;
      await this.prebuild(attract ? ATTRACT_UNITS : UNIT_IDS, 0, 1, false);
      if (!alive()) return;
      await this.warmShaders();
      if (!alive()) return;
    } catch (err) {
      // leave the notice (and its Reload button) up
      console.error('[steelwake] could not rebuild the graphics', err);
      return;
    }
    this.gpuLost = false;
    this.gpuPreset = null;
    this.focusTimer = 0;
    this.resize();
    this.hideGpuNotice();
    if (!this.sim) this.enterMenu();
    telemetry.setContext({ phase: this.state });
    this.engine.start();
    // the player resumes deliberately
    if (this.state === 'playing') this.togglePause(true);
  }

  /** Modal notice over the (black) view while the context is lost / being rebuilt. */
  private showGpuNotice(restoring: boolean): void {
    let n = this.gpuNotice;
    if (!n) {
      n = document.createElement('div');
      n.className = 'sw-gpu-notice';
      n.setAttribute('role', 'alertdialog');
      n.setAttribute('aria-modal', 'true');
      n.setAttribute('aria-labelledby', 'sw-gpu-title');
      n.setAttribute('aria-describedby', 'sw-gpu-text');
      n.innerHTML =
        '<div class="sw-gpu-card"><h2 id="sw-gpu-title"></h2><p id="sw-gpu-text"></p>' +
        '<p class="sw-gpu-status" role="status" aria-live="polite"></p><button type="button"></button></div>';
      const reload = n.querySelector('button') as HTMLButtonElement;
      reload.addEventListener('click', () => location.reload());
      this.root.append(n);
      this.gpuNotice = n;
      this.gpuTrap = new FocusTrap();
      this.gpuTrap.activate(n, reload);
    }
    n.dataset.restoring = restoring ? '1' : '0';
    (n.querySelector('#sw-gpu-title') as HTMLElement).textContent = bootText('gpu.title');
    (n.querySelector('#sw-gpu-text') as HTMLElement).textContent = bootText('gpu.text');
    (n.querySelector('.sw-gpu-status') as HTMLElement).textContent = restoring ? bootText('gpu.restoring') : '';
    (n.querySelector('button') as HTMLElement).textContent = bootText('gpu.reload');
  }

  private hideGpuNotice(): void {
    this.gpuTrap?.release(!this.disposed);
    this.gpuTrap = null;
    this.gpuNotice?.remove();
    this.gpuNotice = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gpuGen++;
    this.ready = false;
    for (const c of this.cleanups.splice(0)) c();
    this.hideGpuNotice();
    this.hud?.dispose();
    this.hud = null;
    // menus own document listeners, a focus trap, a ResizeObserver and the language/settings widgets
    (this.menus as Menus | undefined)?.dispose();
    this.engine?.stop();
    this.audio?.dispose();
    this.teardownWorld();
    this.engine?.dispose();
    this.sim = null;
    this.attractAI = null;
    this.stage = null;
    this.root.innerHTML = '';
    this.root.hidden = true;
    this.root.classList.remove('sw-game');
  }
}

const NOOP_PAUSE = { resume() {}, restart() {}, settings() {}, quit() {} };
