/**
 * HUD + menus sandbox (dev only, not shipped): a REAL simulation running in real time, a simple
 * commander (the game's own autopilot AI issuing player commands through sim.command) playing Azure, a photographic CSS backdrop with a 2D side view of
 * the battle (so the minimap / camera jumps / insets can be checked) and the DOM HUD + menus bound to it
 * exactly like src/app/game.ts does.
 *
 * Params:
 *   ?lang=ja|en|zh|ko|vi   ?theme=light|dark   ?stage=1..12   ?skirmish=<env>&diff=0..1
 *   ?view=hud|menu|campaign|skirmish|settings|howto|loading|result|defeat|pause|pausesettings
 *   ?t=<s>        fast-forward the battle (bot playing) before the first frame
 *   ?bot=0        no commander       ?speed=1|2|3      ?thumbs=0 (silhouettes) | 404 (broken URLs)
 *   ?targeting=barrage  ?tip=unit:destroyer|upgrade:refinery|special:sonar|pin:unit:cruiser
 *   ?drawer=1  ?quick=1  ?toast=1  ?denied=1  ?rotate=1 (CSS-rotated portrait phone)  ?debug=1 (insets)
 *   ?progress=N   pretend stages 1..N are cleared (menus)
 */
import '../src/styles/tokens.css';
import '../src/app/game.css';
import { applyTheme, settings } from '../src/app/settings';
import { progress } from '../src/app/progress';
import { getLang, loadNamespace, onLangChange, setLang, t } from '../src/i18n';
import {
  createSimulation,
  ENV_PRESETS,
  HOTKEYS,
  makeSkirmish,
  STAGE_DEFS,
  stageById,
  TARGETED_SPECIALS,
  WORLD,
  type Domain,
  type EnvPresetId,
  type Simulation,
  type SpecialId,
  type StageDef,
  type UnitTypeId,
  type UpgradeId,
  createAI,
  autopilotProfile,
  type AIController,
} from '../src/game';
import type { ThemePref } from '../src/app/contracts';
import { createHud } from '../src/ui/hud';
import { createMenus } from '../src/ui/menus';
import { envBackground } from '../src/ui/art';
import { unitSilhouettePath } from '../src/ui/icons';
import { localPoint } from '../src/ui/dom';

declare global {
  interface Window {
    __ready?: boolean;
    __sb?: unknown;
  }
}

const q = new URLSearchParams(location.search);
const view = q.get('view') ?? 'hud';
const PLAYER = 0 as const;

const gameRoot = document.getElementById('game-root') as HTMLElement;
const backdrop = document.getElementById('sb-backdrop') as HTMLElement;
const battle = document.getElementById('sb-battle') as HTMLCanvasElement;
const insBox = document.getElementById('sb-ins') as HTMLElement;
const hudLayer = gameRoot.querySelector('.sw-hud-layer') as HTMLElement;
const menuLayer = gameRoot.querySelector('.sw-menu-layer') as HTMLElement;

if (q.get('rotate') === '1') document.documentElement.classList.add('force-landscape');
if (q.get('debug') === '1') document.documentElement.classList.add('sb-debug');
const themeParam = q.get('theme');
applyTheme(themeParam === 'light' || themeParam === 'dark' ? (themeParam as ThemePref) : settings.get().theme);

// pretend campaign progress (menus)
const fakeProgress = Number(q.get('progress') ?? 0);
if (fakeProgress > 0) {
  for (let i = 1; i <= Math.min(12, fakeProgress); i++) {
    progress.record(i, { stars: 1 + ((i * 7) % 3), score: 4200 + i * 1375, time: 300 + i * 47 });
  }
}

// ───────────────────────────────────────────────────────────── fake thumbnails (transparent, square)

function fakeThumb(u: UnitTypeId): string {
  const d = unitSilhouettePath(u);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -40 120 120" width="256" height="256">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e6edf2"/><stop offset=".45" stop-color="#8b98a4"/>` +
    `<stop offset="1" stop-color="#2f3a44"/></linearGradient></defs>` +
    `<path d="${d}" fill="url(#g)" stroke="#1a2229" stroke-width=".7" stroke-linejoin="round"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
const thumbsMode = q.get('thumbs');
const icons: Partial<Record<UnitTypeId, string>> = {};
const allUnits: UnitTypeId[] = ['patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier', 'attackSub', 'missileSub', 'helicopter', 'fighter', 'patrolPlane', 'bomber'];
if (thumbsMode !== '0') for (const u of allUnits) icons[u] = thumbsMode === '404' ? `/thumbs/does-not-exist-${u}.webp` : fakeThumb(u);

// ───────────────────────────────────────────────────────────── battle state

/** Player-side bot: the simulation's autopilot commander, issuing normal player commands. */
class DemoBot {
  private ai: AIController | null = null;
  private simRef: Simulation | null = null;
  constructor(
    private readonly team: 0 | 1,
    private readonly seed: number,
  ) {}
  update(s: Simulation, dt: number): void {
    if (s !== this.simRef) {
      this.simRef = s;
      this.ai = createAI({ view: s, command: (c) => s.command(c) }, autopilotProfile(this.team, 0.5, s.stage.playerMaxTech, this.seed));
    }
    this.ai?.update(dt);
  }
}

let stageDef: StageDef = (() => {
  const sk = q.get('skirmish');
  if (sk && (ENV_PRESETS as readonly string[]).includes(sk)) return makeSkirmish(sk as EnvPresetId, Number(q.get('diff') ?? 0.5));
  return stageById(Number(q.get('stage') ?? 1)) ?? STAGE_DEFS[0];
})();
let sim: Simulation = createSimulation(stageDef);
let bot: DemoBot | null = q.get('bot') === '0' ? null : new DemoBot(PLAYER, 11);
let speed: 1 | 2 | 3 = (Number(q.get('speed')) as 1 | 2 | 3) || settings.get().speed || 1;
let paused = false;
let targeting: SpecialId | null = null;
let camX = -150;
let camFollow = true;
let viewWidth = 160;
let resultShown = false;

function fastForward(seconds: number): void {
  const step = 1 / 30;
  for (let i = 0; i < seconds / step && sim.result === 'playing'; i++) {
    bot?.update(sim, step);
    sim.step(step);
  }
  sim.drainEvents();
}

// ───────────────────────────────────────────────────────────── HUD + menus

await loadNamespace('game');
await setLang(getLang(), { persist: false });

const NOOP_PAUSE = { resume() {}, restart() {}, settings() {}, quit() {} };

const menus = createMenus(menuLayer, {
  t,
  settings,
  progress,
  onStart: (stageId, opts) => {
    stageDef = opts?.skirmish ? makeSkirmish(opts.skirmish.env, opts.skirmish.difficulty) : (stageById(stageId) ?? STAGE_DEFS[0]);
    void startStage();
  },
  onBackToTitle: () => console.info('[sandbox] back to title'),
  onLanguage: (lang) => {
    void setLang(lang, { persist: false });
  },
});

let hud = view === 'hud' || view === 'result' || view === 'defeat' || view === 'pause' || view === 'pausesettings' ? makeHud() : null;

function makeHud() {
  const h = createHud(hudLayer, {
    t,
    settings,
    team: PLAYER,
    icons,
    callbacks: {
      build: (u) => {
        const r = sim.command({ type: 'build', team: PLAYER, unit: u });
        if (!r.ok) h.denied('unit', u, t('fail.' + r.reason));
      },
      cancel: (d: Domain) => {
        sim.command({ type: 'cancel', team: PLAYER, domain: d });
      },
      upgrade: (id: UpgradeId) => {
        const r = sim.command({ type: 'upgrade', team: PLAYER, upgrade: id });
        if (!r.ok) h.denied('upgrade', id, t('fail.' + r.reason));
      },
      special: (id) => special(id),
      cancelTargeting: () => cancelTargeting(),
      togglePause: () => togglePause(),
      setSpeed: (s) => setSpeed(s),
      jumpCamera: (x) => {
        camFollow = false;
        camX = Math.max(WORLD.cameraMinX, Math.min(WORLD.cameraMaxX, x));
      },
      restart: () => void startStage(),
      quit: () => enterMenu(),
      nextStage: () => {
        stageDef = stageById(stageDef.id + 1) ?? STAGE_DEFS[0];
        void startStage();
      },
      toggleFullscreen: () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen?.().catch(() => undefined);
      },
    },
  });
  h.setSpeed(speed);
  return h;
}

function special(id: SpecialId): void {
  if (!hud) return;
  const me = sim.teams[PLAYER];
  if (me.specials[id].cooldown > 0) return hud.denied('special', id, t('fail.cooldown'));
  if (me.resources < sim.specialCost(id)) return hud.denied('special', id, t('fail.resources'));
  if (TARGETED_SPECIALS.includes(id)) {
    if (targeting === id) return confirmTarget(camX);
    targeting = id;
    hud.setTargeting(id);
  } else {
    const r = sim.command({ type: 'special', team: PLAYER, special: id });
    if (!r.ok) hud.denied('special', id, t('fail.' + r.reason));
  }
}

function confirmTarget(x: number): void {
  if (!targeting || !hud) return;
  const id = targeting;
  const r = sim.command({ type: 'special', team: PLAYER, special: id, x: Math.max(WORLD.laneMinX, Math.min(WORLD.laneMaxX, x)) });
  if (!r.ok) hud.denied('special', id, t('fail.' + r.reason));
  cancelTargeting();
}

function cancelTargeting(): void {
  targeting = null;
  hud?.setTargeting(null);
}

function togglePause(force?: boolean): void {
  if (!hud || resultShown) return;
  paused = force ?? !paused;
  cancelTargeting();
  hud.setPaused(paused);
  menus.showPause(paused, {
    resume: () => togglePause(false),
    restart: () => {
      menus.showPause(false, NOOP_PAUSE);
      void startStage();
    },
    settings: () => menus.showSettings(true),
    quit: () => {
      menus.showPause(false, NOOP_PAUSE);
      enterMenu();
    },
  });
}

function setSpeed(s: 1 | 2 | 3): void {
  speed = s;
  hud?.setSpeed(s);
  settings.set({ speed: s });
}

async function startStage(): Promise<void> {
  menus.showLoading(0.1, t('menu.loadingStage'));
  await new Promise((r) => setTimeout(r, 250));
  menus.showLoading(1, t('menu.ready'));
  sim = createSimulation(stageDef);
  bot = q.get('bot') === '0' ? null : new DemoBot(PLAYER, 11);
  resultShown = false;
  paused = false;
  camFollow = true;
  hud?.dispose();
  hud = makeHud();
  menus.hideAll();
  layout();
  if (stageDef.id === 1) hud.toast(t('tutorial.welcome'), 'info');
}

function enterMenu(): void {
  hud?.dispose();
  hud = null;
  paused = false;
  menus.showMain();
}

onLangChange(() => {
  hud?.relabel();
  menus.relabel();
});

// integration-style global keys (the HUD itself binds none)
const codeToUnit = new Map(Object.entries(HOTKEYS.units).map(([u, c]) => [c as string, u as UnitTypeId]));
const codeToUpgrade = new Map(Object.entries(HOTKEYS.upgrades).map(([u, c]) => [c as string, u as UpgradeId]));
const codeToSpecial = new Map(Object.entries(HOTKEYS.specials).map(([u, c]) => [c as string, u as SpecialId]));
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (!hud || resultShown) return;
  if (e.code === 'Escape') {
    if (targeting) cancelTargeting();
    else if (!menus.visible) togglePause(true);
    return;
  }
  if (menus.visible) return;
  if ((e.code === 'Space' && tag !== 'BUTTON') || e.code === 'KeyP') {
    e.preventDefault();
    return togglePause();
  }
  if (paused) return;
  if (e.code === 'KeyT') return setSpeed(speed === 3 ? 1 : ((speed + 1) as 2 | 3));
  const u = codeToUnit.get(e.code);
  if (u) {
    const r = sim.command({ type: 'build', team: PLAYER, unit: u });
    if (!r.ok) hud.denied('unit', u, t('fail.' + r.reason));
    return;
  }
  const up = codeToUpgrade.get(e.code);
  if (up) {
    const r = sim.command({ type: 'upgrade', team: PLAYER, upgrade: up });
    if (!r.ok) hud.denied('upgrade', up, t('fail.' + r.reason));
    return;
  }
  const sp = codeToSpecial.get(e.code);
  if (sp) special(sp);
});

// click the battlefield to fire a targeted special
gameRoot.addEventListener('pointerdown', (e) => {
  if (!targeting || (e.target as Element).closest('.swh button, .swh [role="dialog"], .swm')) return;
  const p = localPoint(e.clientX, e.clientY, gameRoot);
  const W = gameRoot.clientWidth;
  confirmTarget(camX + (p.x - W / 2) * (viewWidth / W));
});

// ───────────────────────────────────────────────────────────── backdrop + 2D battle view

const ctx = battle.getContext('2d') as CanvasRenderingContext2D;
const silhouettes = new Map<UnitTypeId, Path2D>();
const UNIT_LEN: Record<string, number> = {
  patrol: 9, corvette: 11, destroyer: 14, cruiser: 17, battleship: 22, carrier: 25,
  attackSub: 12, missileSub: 15, helicopter: 6, fighter: 6, patrolPlane: 8, bomber: 9, drone: 3.5,
};
let W = 1;
let H = 1;
let band = { top: 0, bottom: 0 };
let scale = 1;
let waterY = 0;
let lastBackdrop = '';

function layout(): void {
  W = gameRoot.clientWidth;
  H = gameRoot.clientHeight;
  const dpr = Math.min(2, devicePixelRatio || 1);
  battle.width = Math.round(W * dpr);
  battle.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ins = hud ? hud.insets() : { top: 0, bottom: 0, left: 0, right: 0 };
  band = { top: ins.top, bottom: ins.bottom };
  const usable = Math.max(60, H - ins.top - ins.bottom);
  scale = usable / (WORLD.frameMaxY - WORLD.frameMinY);
  viewWidth = W / scale;
  waterY = ins.top + WORLD.frameMaxY * scale;
  insBox.style.top = `${ins.top}px`;
  insBox.style.bottom = `${ins.bottom}px`;
  const wl = Math.max(30, Math.min(92, (waterY / H) * 100));
  const bg = envBackground(stageDef.env, wl - 9, wl);
  if (bg !== lastBackdrop) {
    lastBackdrop = bg;
    backdrop.style.background = bg;
  }
}

function sx(x: number): number {
  return W / 2 + (x - camX) * scale;
}
function sy(y: number): number {
  return waterY - y * scale;
}

function drawFortress(team: 0 | 1): void {
  const dir = team === 0 ? -1 : 1;
  const hp = sim.teams[team].fortressHp / Math.max(1, sim.teams[team].fortressMaxHp);
  const x0 = sx(dir * 300);
  const x1 = sx(dir * 430);
  const l = Math.min(x0, x1);
  const w = Math.abs(x1 - x0);
  ctx.fillStyle = '#26313b';
  ctx.fillRect(l, sy(14), w, 14 * scale + 10 * scale);
  ctx.fillStyle = '#323f4b';
  ctx.fillRect(l + w * (team === 0 ? 0.55 : 0.15), sy(30), w * 0.3, 16 * scale);
  ctx.fillStyle = team === 0 ? '#2dd4bf' : '#f59e0b';
  ctx.fillRect(l, sy(16), w * hp, 2 * scale);
}

function drawBattle(): void {
  ctx.clearRect(0, 0, W, H);
  drawFortress(0);
  drawFortress(1);
  for (const u of sim.units) {
    if (!u.alive) continue;
    const len = (UNIT_LEN[u.type] ?? 10) * scale;
    const x = sx(u.x);
    if (x < -len || x > W + len) continue;
    let p = silhouettes.get(u.type);
    if (!p) {
      p = new Path2D(unitSilhouettePath(u.type));
      silhouettes.set(u.type, p);
    }
    const k = len / 120;
    ctx.save();
    ctx.translate(x, sy(u.y));
    ctx.scale(u.team === 0 ? k : -k, k);
    ctx.translate(-60, -28);
    ctx.fillStyle = u.domain === 'sub' ? '#16242f' : '#2b3742';
    ctx.globalAlpha = u.dying ? 0.4 : 1;
    ctx.fill(p);
    ctx.restore();
    const hpw = Math.max(10, len * 0.6);
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    ctx.fillRect(x - hpw / 2, sy(u.y) - 26 * (len / 120) - 5, hpw, 3);
    ctx.fillStyle = u.team === 0 ? '#2dd4bf' : '#f59e0b';
    ctx.fillRect(x - hpw / 2, sy(u.y) - 26 * (len / 120) - 5, hpw * Math.max(0, u.hp / u.maxHp), 3);
  }
  ctx.fillStyle = '#ffe9b0';
  for (const p of sim.projectiles) {
    const x = sx(p.x);
    if (x < 0 || x > W) continue;
    ctx.fillRect(x - 1.5, sy(p.y) - 1.5, 3, 3);
  }
}

function frontX(): number {
  let fx = -260;
  for (const u of sim.units) if (u.alive && u.team === PLAYER && u.x > fx) fx = u.x;
  return fx;
}

// ───────────────────────────────────────────────────────────── loop

const ff = Number(q.get('t') ?? 0);
if (ff > 0) fastForward(ff);
if (ff > 0) camX = Math.max(WORLD.cameraMinX, Math.min(WORLD.cameraMaxX, frontX() - 20));

let last = performance.now();
let frames = 0;
let insetTimer = 0;
const ro = new ResizeObserver(() => layout());
ro.observe(gameRoot);
layout();

function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const playing = !!hud && !paused && sim.result === 'playing';
  if (playing) {
    const step = dt * speed;
    bot?.update(sim, step);
    sim.step(step);
    for (const e of sim.drainEvents()) {
      if (!hud) break;
      if (e.t === 'upgraded' && e.team === PLAYER) hud.toast(t('toast.upgraded', { name: t(`upgrade.${e.upgrade}.name`), level: e.level }), 'success');
      else if (e.t === 'techUnlocked' && e.team === PLAYER) hud.toast(t('toast.techUnlocked', { level: e.level }), 'success');
      else if (e.t === 'warning' && e.team === PLAYER) hud.toast(t(`toast.${e.key}`), e.key === 'fortressCritical' ? 'danger' : 'warn');
      else if (e.t === 'special' && e.team !== PLAYER) hud.toast(t('toast.enemySpecial', { name: t(`special.${e.special}.name`) }), 'warn');
    }
    if (camFollow) camX += (Math.max(WORLD.cameraMinX, Math.min(WORLD.cameraMaxX, frontX() - 20)) - camX) * Math.min(1, dt * 0.8);
  }
  if (hud) {
    hud.update(sim, { x: camX, viewWidth }, dt);
    if (sim.result !== 'playing' && !resultShown) {
      resultShown = true;
      hud.showResult({
        result: sim.result,
        stageId: stageDef.id,
        time: sim.time,
        score: sim.score,
        stars: sim.result === 'victory' ? sim.stars : 0,
        stats: sim.teams[0].stats,
        enemyStats: sim.teams[1].stats,
        hasNext: stageDef.id > 0 && stageDef.id < 12,
      });
    }
    insetTimer += dt;
    if (insetTimer > 0.5) {
      insetTimer = 0;
      const ins = hud.insets();
      if (ins.top !== band.top || ins.bottom !== band.bottom) layout();
    }
  }
  drawBattle();
  if (++frames === 8) boot();
  requestAnimationFrame(frame);
}

function boot(): void {
  const tip = q.get('tip');
  if (hud && tip) {
    const pinned = tip.startsWith('pin:');
    const [kind, id] = (pinned ? tip.slice(4) : tip).split(':');
    const sel = kind === 'unit' ? `.swh-card-btn[data-unit="${id}"]` : kind === 'upgrade' ? `.swh-upg[data-upgrade="${id}"]` : `.swh-sp[data-special="${id}"]`;
    const target = document.querySelector<HTMLElement>(sel);
    if (target) {
      const r = target.getBoundingClientRect();
      const o = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: pinned ? 'touch' : 'mouse', pointerId: 7 };
      if (pinned) target.dispatchEvent(new PointerEvent('pointerdown', o));
      else target.dispatchEvent(new PointerEvent('pointerover', o));
    }
  }
  if (hud && q.get('drawer') === '1') document.querySelector<HTMLElement>('.swh-drawer-btn')?.click();
  if (hud && q.get('quick') === '1') document.querySelector<HTMLElement>('.swh-gear')?.click();
  if (hud && q.get('targeting')) {
    targeting = q.get('targeting') as SpecialId;
    hud.setTargeting(targeting);
  }
  if (hud && q.get('toast') === '1') {
    hud.toast(t('toast.upgraded', { name: t('upgrade.refinery.name'), level: 2 }), 'success');
    hud.toast(t('toast.enemyWave'), 'warn');
    hud.toast(t('toast.fortressCritical'), 'danger');
  }
  if (hud && q.get('denied') === '1') hud.denied('unit', 'battleship', t('fail.locked'));
  if (view === 'result' || view === 'defeat') {
    resultShown = true;
    const win = view === 'result';
    hud?.showResult({
      result: win ? 'victory' : 'defeat',
      stageId: stageDef.id,
      time: Math.max(sim.time, 512),
      score: win ? 18640 : 3120,
      stars: win ? 2 : 0,
      stats: { ...sim.teams[0].stats, kills: sim.teams[0].stats.kills || 41, losses: sim.teams[0].stats.losses || 17, damageDealt: sim.teams[0].stats.damageDealt || 48210, built: sim.teams[0].stats.built || 52 },
      enemyStats: { ...sim.teams[1].stats, kills: sim.teams[1].stats.kills || 17, losses: sim.teams[1].stats.losses || 41, damageDealt: sim.teams[1].stats.damageDealt || 30950, built: sim.teams[1].stats.built || 49 },
      hasNext: win,
    });
  }
  if (view === 'pause' || view === 'pausesettings') {
    togglePause(true);
    if (view === 'pausesettings') menus.showSettings(true);
  }
  if (view === 'menu' || view === 'campaign' || view === 'skirmish' || view === 'settings' || view === 'howto') {
    menus.showMain();
    if (view !== 'menu') document.querySelector<HTMLElement>(`.swm [data-nav="${view}"]`)?.click();
  }
  if (view === 'loading') menus.showLoading(0.45, t('menu.loadingFortress'));
  window.__sb = { sim: () => sim, hud: () => hud, menus, layout, togglePause, setSpeed };
  setTimeout(() => {
    window.__ready = true;
  }, 350);
}

requestAnimationFrame(frame);
