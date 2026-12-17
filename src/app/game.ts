/**
 * GameApp — owns the renderer, the 3D world, the simulation, input, HUD, menus and audio.
 * States: loading → menu (attract-mode battle behind the main menu) → playing ⇄ paused → result.
 */
import * as THREE from 'three';
import { createEngine, type Engine } from '../render/engine';
import { QUALITY_PRESETS, type Environment, type FortressVisual, type FxSystem, type ModelLibrary, type QualityLevel, type QualitySettings, type SceneryVisual, type UnitRenderer } from '../render/contracts';
import { createEnvironment } from '../render/env';
import { createModelLibrary } from '../render/models';
import { createUnitRenderer, type UnitRendererExt } from '../render/models/unitRenderer';
import { createFortress, createScenery } from '../render/fortress';
import { createFx } from '../render/fx';
import { autopilotProfile, createAI, createSimulation, makeSkirmish, SPECIAL_DEFS, STAGE_DEFS, type AIController } from '../game';
import { STAGES, TARGETED_SPECIALS, UNIT_IDS, type EnvPresetId, type SpecialId, type Team, type UnitTypeId, type UpgradeId } from '../game/ids';
import type { SimEvent, Simulation, StageDef } from '../game/types';
import { WORLD } from '../game/world';
import { createHud } from '../ui/hud';
import { createMenus } from '../ui/menus';
import { createAudio } from '../audio';
import { applyTheme, settings } from './settings';
import { progress } from './progress';
import { enterGameMode, exitGameMode, isFullscreen, landscape, toggleFullscreen } from './platform';
import { getLang, loadNamespace, setLang, t } from '../i18n';
import type { AudioEngine, Hud, Lang, Menus, ResultInfo, Settings } from './contracts';
import { CameraRig } from './camera';
import { InputController } from './input';
import { WorldView } from './world';
import { autoQuality } from './quality';
import './game.css';

type State = 'loading' | 'menu' | 'playing' | 'result';

const PLAYER: Team = 0;
const yieldFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function resolveQuality(level: Settings['quality'], renderer: THREE.WebGLRenderer): QualitySettings {
  const lv: QualityLevel = level === 'auto' ? autoQuality(renderer) : level;
  return { ...QUALITY_PRESETS[lv] };
}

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
  private engine!: Engine;
  private env!: Environment;
  private lib!: ModelLibrary;
  private units!: UnitRendererExt;
  private fx!: FxSystem;
  private forts!: [FortressVisual, FortressVisual];
  private scenery!: SceneryVisual;
  private rig!: CameraRig;
  private world!: WorldView;
  private input!: InputController;
  private audio!: AudioEngine;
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
  private skirmish: { env: EnvPresetId; difficulty: number } | null = null;
  private attractTimer = 0;
  /** Second commander for the attract battle (Ember side driven by the same autopilot as Azure). */
  private attractAI: AIController | null = null;
  private frontScratch: number[] = [];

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
    this.canvas.setAttribute('aria-label', 'Battle view');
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
    this.menus = createMenus(this.menuLayer, {
      t,
      settings,
      progress,
      onStart: (id, o) => void this.startStage(id, o),
      onBackToTitle: () => void this.exitToTitle(),
      onLanguage: (lang) => void this.changeLanguage(lang),
    });
    this.menus.showLoading(0.02, t('menu.loading'));

    // renderer
    const probe = document.createElement('canvas');
    if (!probe.getContext('webgl2')) {
      this.menus.showLoading(1, t('menu.noWebgl'));
      throw new Error('WebGL2 not available');
    }
    this.engine = createEngine(this.canvas, { quality: QUALITY_PRESETS.medium, adaptive: !this.opts.capture });
    const quality = this.opts.capture
      ? { ...QUALITY_PRESETS[this.opts.capture.quality] }
      : resolveQuality(settings.get().quality, this.engine.renderer);
    this.engine.setQuality(quality);
    this.rig = new CameraRig(this.engine.camera);
    this.rig.shakeEnabled = settings.get().cameraShake && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    const deps = () => ({ renderer: this.engine.renderer, scene: this.engine.scene, camera: this.engine.camera, quality: this.engine.quality });
    this.resize();
    await yieldFrame();

    this.menus.showLoading(0.12, t('menu.loadingOcean'));
    const firstEnv: EnvPresetId = this.opts.stage ? STAGES[Math.max(0, this.opts.stage - 1)]?.env ?? 'golden' : 'golden';
    this.env = createEnvironment(deps(), firstEnv);
    const offBefore = this.engine.onBeforeRender((r, s, c) => this.env.beforeRender(r, s, c));
    this.cleanups.push(offBefore);
    this.applyEnvLook();
    await yieldFrame();

    this.menus.showLoading(0.3, t('menu.loadingFleet'));
    this.lib = createModelLibrary(deps());
    this.units = createUnitRenderer(deps(), this.lib, this.env);
    this.engine.scene.add(this.units.group);
    await yieldFrame();

    this.menus.showLoading(0.45, t('menu.loadingFortress'));
    this.forts = [createFortress(deps(), 0), createFortress(deps(), 1)];
    for (const f of this.forts) {
      this.engine.scene.add(f.group);
      for (const m of f.materials()) this.env.patchMaterial(m);
    }
    await yieldFrame();
    this.scenery = createScenery(deps());
    this.engine.scene.add(this.scenery.group);
    for (const m of this.scenery.materials()) this.env.patchMaterial(m);

    this.menus.showLoading(0.6, t('menu.loadingFx'));
    this.fx = createFx(deps(), this.env);
    this.engine.scene.add(this.fx.group);
    this.audio = createAudio(settings);
    this.world = new WorldView({
      env: this.env,
      units: this.units,
      fx: this.fx,
      forts: this.forts,
      audio: this.audio,
      rig: this.rig,
      settings: () => settings.get(),
    });
    await yieldFrame();

    // pre-build the models used by the attract battle
    await this.prebuild(UNIT_IDS.filter((u) => u !== 'missileSub' && u !== 'carrier'), 0.6, 0.85);

    this.menus.showLoading(0.88, t('menu.loadingShaders'));
    try {
      await this.engine.renderer.compileAsync(this.engine.scene, this.engine.camera);
    } catch {
      /* compileAsync is an optimisation only */
    }

    // input
    this.input = new InputController(this.canvas, this.rig, (x, y) => landscape.toLocal(x, y), {
      enabled: () => this.state === 'playing' && !this.paused && !this.menus.visible,
      build: (u) => this.build(u),
      upgrade: (id) => this.upgrade(id),
      special: (id) => this.special(id),
      togglePause: () => this.togglePause(),
      cycleSpeed: () => this.setSpeed(this.speed === 3 ? 1 : ((this.speed + 1) as 2 | 3)),
      menu: () => this.togglePause(true),
      isTargeting: () => this.targeting !== null,
      targetMove: (x) => this.targetMove(x),
      targetConfirm: (x) => this.targetConfirm(x),
      targetCancel: () => this.cancelTargeting(),
      gesture: () => this.audio.unlock(),
    });
    this.input.attach();
    this.cleanups.push(() => this.input.detach());

    this.bindPlatform();
    this.engine.onFrame((f) => this.frame(f));
    this.engine.start();

    this.menus.showLoading(1, t('menu.ready'));
    await sleep(120);
    if (this.opts.stage) await this.startStage(this.opts.stage);
    else this.enterMenu();
  }

  private applyEnvLook(): void {
    this.engine.scene.environment = this.env.envMap;
    this.engine.setExposure(this.env.exposure);
    this.engine.setBloom(this.env.bloomStrength);
  }

  private async prebuild(types: readonly UnitTypeId[], from: number, to: number): Promise<void> {
    const lod = this.engine.quality.modelLod;
    const todo = types.filter((u) => !this.builtModels.has(`${u}:${lod}`));
    for (let i = 0; i < todo.length; i++) {
      const u = todo[i];
      this.lib.get(u, lod);
      // also build + upload the coarser screen-size LODs now, behind the loading screen
      this.units.prepare([u]);
      this.builtModels.add(`${u}:${lod}`);
      this.menus.showLoading(from + ((to - from) * (i + 1)) / todo.length, t('menu.loadingFleet'));
      await yieldFrame();
    }
    // make sure every material (incl. lazily created ones) is patched
    for (const m of this.lib.allMaterials()) this.env.patchMaterial(m);
  }

  private bindPlatform(): void {
    const onResize = () => this.resize();
    window.addEventListener('resize', onResize);
    const offLs = landscape.onChange(onResize);
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        if (this.state === 'playing' && !this.paused) this.togglePause(true);
        this.audio.suspend(true);
      } else {
        this.audio.suspend(false);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    const offSettings = settings.subscribe((s, changed) => {
      if (changed.includes('quality')) this.applyQuality();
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

  private applyQuality(): void {
    if (this.opts.capture) return;
    const q = resolveQuality(settings.get().quality, this.engine.renderer);
    this.engine.setQuality(q);
    this.env.setQuality(q);
    this.fx.setQuality(q);
    this.units.setLod(q.modelLod);
    this.resize();
  }

  private resize(): void {
    const { width, height } = landscape.size();
    this.engine.resize(width, height);
    this.updateInsets();
  }

  private updateInsets(): void {
    const { width, height } = landscape.size();
    const ins = this.hud && this.state !== 'menu' ? this.hud.insets() : { top: 0, bottom: 0, left: 0, right: 0 };
    this.rig.setViewport(width, height, ins);
  }

  // ───────────────────────────────────────────────────────────── menu / attract mode

  private enterMenu(): void {
    this.state = 'menu';
    this.paused = false;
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
      playerStart: { ...base.playerStart, resources: 2600, income: base.playerStart.income * 3.2, fortressHp: 40000 },
      enemyStart: { ...base.enemyStart, resources: 2600, income: base.enemyStart.income * 4.4, fortressHp: 40000, techLevel: 3, defense: 2 },
    };
    const sim = createSimulation(def, { seed, playerAI: 0.6, enemyAI: false });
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
    const front = this.battleFront(-160);
    this.rig.autopilot = { x: front, zoom: 0.9 };
    this.rig.panTo(front, true);
    this.rig.setZoom(0.9, true);
    this.attractTimer = 0;
  }

  /** Median x of the living units (the busiest part of the lane). */
  private battleFront(fallback: number): number {
    if (!this.sim) return fallback;
    const xs = this.frontScratch;
    xs.length = 0;
    for (const u of this.sim.units) if (u.alive) xs.push(u.x);
    if (!xs.length) return fallback;
    xs.sort((a, b) => a - b);
    return xs[xs.length >> 1];
  }

  private async changeLanguage(lang: Lang): Promise<void> {
    await setLang(lang, { persist: true, updateUrl: true });
    await loadNamespace('game', lang);
    this.menus.relabel();
    this.hud?.relabel();
  }

  async exitToTitle(): Promise<void> {
    if (isFullscreen()) await exitGameMode().catch(() => {});
    this.dispose();
    this.opts.onExit();
  }

  // ───────────────────────────────────────────────────────────── stages

  async startStage(stageId: number, o?: { skirmish?: { env: EnvPresetId; difficulty: number }; playerAI?: number }): Promise<void> {
    this.audio.unlock();
    if (settings.get().autoFullscreen && !isFullscreen()) enterGameMode().catch(() => {});
    this.skirmish = o?.skirmish ?? null;
    const def = this.skirmish
      ? makeSkirmish(this.skirmish.env, this.skirmish.difficulty)
      : (STAGE_DEFS.find((s) => s.id === stageId) ?? STAGE_DEFS[0]);
    this.state = 'loading';
    this.menus.showLoading(0.05, t('menu.loadingStage'));
    await yieldFrame();
    if (this.env.preset !== def.env) {
      this.env.setPreset(def.env);
      this.applyEnvLook();
    }
    const roster = new Set<UnitTypeId>(def.enemyRoster);
    for (const u of UNIT_IDS) roster.add(u);
    await this.prebuild([...roster], 0.1, 0.9);

    this.sim = createSimulation(def, { seed: (def.id * 7919 + Math.floor(performance.now())) >>> 0, playerAI: o?.playerAI });
    this.stage = def;
    this.attractAI = null;
    this.world.reset();
    this.world.attract = false;
    this.rig.autopilot = null;
    this.rig.panTo(-WORLD.fortressFrontX + 40, true);
    this.rig.setZoom(1, true);
    this.paused = false;
    this.resultShown = false;
    this.resultAt = 0;
    this.speed = settings.get().speed;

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
        togglePause: () => this.togglePause(),
        setSpeed: (s) => this.setSpeed(s),
        jumpCamera: (x) => this.rig.panTo(x),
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
    this.resize();
    this.audio.setAmbience(def.env);
    this.audio.setMusic(0.15);
    if (def.id === 1 && !this.skirmish) this.hud.toast(t('tutorial.welcome'), 'info');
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
    this.targetX = x;
    const valid = x !== null && x > WORLD.laneMinX && x < WORLD.laneMaxX;
    this.fx.setReticle(x, this.specialRadius(this.targeting), valid);
  }

  private targetConfirm(x: number): void {
    if (!this.targeting || !this.sim) return;
    const id = this.targeting;
    const cx = Math.max(WORLD.laneMinX, Math.min(WORLD.laneMaxX, x));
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

  private togglePause(force?: boolean): void {
    if (this.state !== 'playing') return;
    this.paused = force ?? !this.paused;
    this.cancelTargeting();
    this.hud?.setPaused(this.paused);
    this.menus.showPause(this.paused, {
      resume: () => this.togglePause(false),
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

  private frame(f: { time: number; dt: number; camera: THREE.PerspectiveCamera }): void {
    if (this.disposed) return;
    const sim = this.sim;
    const dt = f.dt;
    let events: SimEvent[] = [];
    if (sim) {
      if (this.state === 'menu') {
        this.attractAI?.update(dt);
        sim.step(dt);
        this.attractTimer += dt;
        // cinematic camera: drift toward the front line
        const front = this.battleFront(-150);
        const sweep = Math.sin(this.attractTimer * 0.05) * 60;
        if (this.rig.autopilot) this.rig.autopilot.x = Math.max(-300, Math.min(300, front + sweep));
        if (sim.result !== 'playing' || this.attractTimer > 600) this.startAttract(undefined, 20);
      } else if (this.state === 'playing' && !this.paused) {
        sim.step(dt * this.speed);
      }
      events = sim.drainEvents();
      this.gameEvents(events);
    }

    this.input?.update(dt);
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

    if (!this.fpsEl.hidden) {
      const s = this.engine.stats();
      this.fpsEl.textContent = `${this.engine.fps.toFixed(0)} fps · ${s.calls} draws · ${(s.triangles / 1e6).toFixed(2)}M tris · ${s.pixelRatio.toFixed(2)}x`;
    }

    // result screen after the collapse sequence
    if (sim && this.state === 'playing' && sim.result !== 'playing') {
      if (!this.resultAt) this.resultAt = f.time + 4;
      if (f.time >= this.resultAt && !this.resultShown) this.showResult(sim);
    }
  }

  private gameEvents(events: SimEvent[]): void {
    if (this.state !== 'playing' || !this.hud) return;
    for (const e of events) {
      switch (e.t) {
        case 'upgraded':
          if (e.team === PLAYER) this.hud.toast(t('toast.upgraded', { name: t(`upgrade.${e.upgrade}.name`), level: e.level }), 'success');
          break;
        case 'techUnlocked':
          if (e.team === PLAYER) this.hud.toast(t('toast.techUnlocked', { level: e.level }), 'success');
          break;
        case 'warning':
          if (e.team === PLAYER) this.hud.toast(t(`toast.${e.key}`), e.key === 'fortressCritical' ? 'danger' : 'warn');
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
    this.state = 'result';
    this.cancelTargeting();
    const result = sim.result === 'victory' ? 'victory' : 'defeat';
    const def = this.stage ?? sim.stage;
    if (result === 'victory' && !this.skirmish) progress.record(def.id, { stars: sim.stars, score: sim.score, time: sim.time });
    const info: ResultInfo = {
      result,
      stageId: def.id,
      time: sim.time,
      score: sim.score,
      stars: result === 'victory' ? sim.stars : 0,
      stats: sim.teams[0].stats,
      enemyStats: sim.teams[1].stats,
      hasNext: !this.skirmish && STAGE_DEFS.some((s) => s.id === def.id + 1),
    };
    this.hud?.showResult(info);
    this.audio.play(result === 'victory' ? 'victory' : 'defeat');
    this.audio.setMusic(0.05);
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
      await this.startStage(o.stage, { playerAI: 0.6 });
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
    const x = Number.isFinite(o.x) ? o.x : this.battleFront(-100);
    this.rig.panTo(x, true);
    this.rig.setZoom(o.zoom, true);
    if (o.yOff !== undefined) this.rig.setYOffset(o.yOff, true);
    // let emitters, foam and camera settle at a normal frame rate before the still
    for (let i = 0; i < 60; i++) this.engine.renderFrame(1 / 60, false);
    try {
      await this.engine.renderer.compileAsync(this.engine.scene, this.engine.camera);
    } catch {
      /* optional */
    }
    this.engine.renderFrame(1 / 60, true);
    this.engine.renderFrame(1 / 60, true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.cleanups.splice(0)) c();
    this.hud?.dispose();
    this.engine?.stop();
    this.audio?.dispose();
    this.fx?.dispose();
    this.units?.dispose();
    this.lib?.dispose();
    for (const f of this.forts ?? []) f.dispose();
    this.scenery?.dispose();
    this.env?.dispose();
    this.engine?.dispose();
    this.root.innerHTML = '';
    this.root.hidden = true;
    this.root.classList.remove('sw-game');
  }
}

const NOOP_PAUSE = { resume() {}, restart() {}, settings() {}, quit() {} };
