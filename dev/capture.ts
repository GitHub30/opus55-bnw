/**
 * Asset capture page (dev only — not part of the production build). Driven by scripts/render-assets.ts.
 *
 *   ?mode=thumbs&size=512                 → window.__thumbs = { '<unit>-<team>': dataURL(png) }
 *   ?mode=scene&preset=golden&seconds=70&x=-40&zoom=0.9[&yOff=0][&seed=1][&stage=5][&q=ultra][&overlay=1]
 *                                         → renders one still of the real game into the page
 *
 *   ?mode=video&q=ultra                   → exposes window.__video (scene setup, camera, one-frame step) so
 *                                           a driver can capture the real game frame by frame at any quality
 *
 * Sets window.__ready = true when done (window.__error on failure).
 */
import { GameApp } from '../src/app/game';
import { createEngine } from '../src/render/engine';
import { QUALITY_PRESETS, type QualityLevel } from '../src/render/contracts';
import { createEnvironment } from '../src/render/env';
import { createModelLibrary } from '../src/render/models';
import { createUnitRenderer } from '../src/render/models/unitRenderer';
import { UNIT_IDS, type EnvPresetId, type SpecialId, type Team, type UpgradeId } from '../src/game/ids';
import type { UnitState } from '../src/game/types';

declare global {
  interface Window {
    __ready?: boolean;
    __error?: string;
    __thumbs?: Record<string, string>;
    __stats?: unknown;
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

async function thumbs(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const quality = { ...QUALITY_PRESETS.ultra, modelLod: 0 as const };
  const engine = await createEngine(canvas, { quality, adaptive: false });
  engine.resize(innerWidth, innerHeight);
  const deps = { renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality };
  const env = createEnvironment(deps, (q.get('preset') as EnvPresetId) || 'noon');
  const lib = createModelLibrary(deps);
  const units = createUnitRenderer(deps, lib, env);
  engine.scene.add(units.group);
  const size = num('size', 512);
  const out: Record<string, string> = {};
  const only = q.get('only')?.split(',');
  for (const u of UNIT_IDS) {
    if (only && !only.includes(u)) continue;
    for (const team of [0, 1] as Team[]) {
      const blob = await units.thumbnail(u, team, size, size);
      out[`${u}-${team}`] = await blobToDataUrl(blob);
    }
  }
  window.__thumbs = out;
}

async function scene(): Promise<void> {
  document.getElementById('c')!.remove();
  const root = document.getElementById('game-root') as HTMLElement;
  const quality = (q.get('q') as QualityLevel) || 'ultra';
  const app = new GameApp({ root, onExit() {}, capture: { quality } });
  (window as unknown as { __app: GameApp }).__app = app;
  await app.init();
  await app.captureScene({
    preset: (q.get('preset') as EnvPresetId) || 'golden',
    seconds: num('seconds', 70),
    x: q.get('x') === 'front' ? NaN : num('x', -40),
    zoom: num('zoom', 0.9),
    yOff: q.has('yOff') ? num('yOff', 0) : undefined,
    seed: num('seed', 1234),
    stage: q.has('stage') ? num('stage', 1) : undefined,
  });
  if (q.get('overlay') === '1') {
    const ov = document.getElementById('overlay')!;
    // the game root is a fixed layer with z-index 50 (src/app/game.css): stack the poster overlay above it,
    // and undo the landing page's header `.brand` (inline-flex row) that capture.html also pulls in
    ov.style.zIndex = '100';
    const st = document.createElement('style');
    st.textContent =
      '#overlay .brand{display:block;min-height:0;font:inherit;letter-spacing:normal;color:inherit}' + '#overlay .mark{display:block}';
    document.head.append(st);
    if (q.has('tagline')) document.getElementById('tagline')!.textContent = q.get('tagline');
    if (q.has('chip')) document.getElementById('chip')!.textContent = q.get('chip');
    ov.classList.add('on');
  }
}

/** Internals the frame-by-frame video driver pokes at (dev only). */
interface VideoInternals {
  engine: { renderFrame(dt?: number, draw?: boolean): void; idle(): Promise<void> };
  rig: {
    autopilot: { x: number; zoom: number } | null;
    panTo(x: number, immediate?: boolean): void;
    setZoom(z: number, immediate?: boolean): void;
    setYOffset(y: number, immediate?: boolean): void;
    resetVertical(immediate?: boolean): void;
    x: number;
    zoom: number;
  };
  focusX: number | null;
  follow: boolean;
  sim: unknown;
  actionFocus(fallback: number): number;
}

interface SimInternals {
  time: number;
  result: string;
  units: readonly UnitState[];
  teamArr: {
    fortressHp: number;
    fortressMaxHp: number;
    resources: number;
    maxResources: number;
    lastStand: boolean;
    specials: Record<SpecialId, { cooldown: number }>;
  }[];
  command(c: { type: 'special'; team: 0 | 1; special: SpecialId; x?: number } | { type: 'upgrade'; team: 0 | 1; upgrade: UpgradeId }): unknown;
}

async function video(): Promise<void> {
  document.getElementById('c')!.remove();
  // profiling overrides (e.g. &ov={"supersample":1}) — patched into the preset before the app reads it
  if (q.has('ov')) Object.assign(QUALITY_PRESETS[(q.get('q') as QualityLevel) || 'ultra'], JSON.parse(q.get('ov')!));
  const root = document.getElementById('game-root') as HTMLElement;
  const quality = (q.get('q') as QualityLevel) || 'ultra';
  const app = new GameApp({ root, onExit() {}, capture: { quality } });
  (window as unknown as { __app: GameApp }).__app = app;
  await app.init();
  const g = app as unknown as VideoInternals;
  // Game-time timers: a frame can take ~45 s to draw at ultra, so wall-clock timeouts (toasts last
  // 3.4–9 s) would expire between two frames. Once a shot is set up, timeouts of 1 s or more run on
  // the frame clock instead; shorter ones (fade-outs) stay on the wall clock.
  const clock = { armed: false, now: 0, next: 1, due: new Map<number, { at: number; fn: () => void }>() };
  const realSet = window.setTimeout.bind(window);
  const realClear = window.clearTimeout.bind(window);
  window.setTimeout = ((fn: TimerHandler, ms = 0, ...args: unknown[]) => {
    if (!clock.armed || ms < 1000 || typeof fn !== 'function') return realSet(fn, ms, ...args);
    const id = 1e9 + clock.next++;
    clock.due.set(id, { at: clock.now + ms, fn: () => (fn as (...a: unknown[]) => void)(...args) });
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    if (id !== undefined && clock.due.delete(id)) return;
    realClear(id);
  }) as typeof window.clearTimeout;
  const advance = (dt: number) => {
    if (!clock.armed) return;
    clock.now += dt * 1000;
    for (const [id, t] of [...clock.due].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > clock.now) break;
      clock.due.delete(id);
      t.fn();
    }
  };
  const step = (dt: number, draw: boolean) => {
    g.engine.renderFrame(dt, draw);
    advance(dt);
  };
  (window as unknown as { __video: unknown }).__video = {
    /** Fast-forward a battle (attract AI-vs-AI, or a stage with the bot playing Azure) and frame it. */
    async setup(o: { preset: EnvPresetId; seconds: number; x?: number; zoom?: number; yOff?: number; seed?: number; stage?: number; autopilot?: boolean }) {
      await app.captureScene({
        preset: o.preset,
        seconds: o.seconds,
        x: o.x ?? NaN,
        zoom: o.zoom ?? 1,
        yOff: o.yOff,
        seed: o.seed ?? 1234,
        stage: o.stage,
      });
      if (o.autopilot) g.rig.autopilot = { x: g.rig.x, zoom: o.zoom ?? 1 };
      clock.armed = true;
    },
    cam(o: { x?: number; zoom?: number; yOff?: number; reset?: boolean; immediate?: boolean; autopilot?: boolean; focus?: number | null }) {
      if (o.autopilot === false) g.rig.autopilot = null;
      if (o.autopilot === true) g.rig.autopilot = { x: o.x ?? g.rig.x, zoom: o.zoom ?? g.rig.zoom };
      if (g.rig.autopilot) {
        if (o.x !== undefined) g.rig.autopilot.x = o.x;
        if (o.zoom !== undefined) g.rig.autopilot.zoom = o.zoom;
      } else {
        if (o.x !== undefined) g.rig.panTo(o.x, !!o.immediate);
        if (o.zoom !== undefined) g.rig.setZoom(o.zoom, !!o.immediate);
      }
      if (o.yOff !== undefined) g.rig.setYOffset(o.yOff, !!o.immediate);
      if (o.reset) g.rig.resetVertical(!!o.immediate);
      if (o.focus !== undefined) g.focusX = o.focus;
    },
    /** Advance the sim without drawing (cheap). */
    skip(seconds: number) {
      const n = Math.round(seconds * 30);
      for (let i = 0; i < n; i++) step(1 / 30, false);
    },
    /** Advance one frame without drawing (previews draw only every n-th frame but keep the same timeline). */
    tick(dt = 1 / 30) {
      step(dt, false);
    },
    /** Step and draw exactly one frame, then wait for the GPU so the screenshot sees it. */
    async frame(dt = 1 / 30) {
      step(dt, true);
      await g.engine.idle();
    },
    state() {
      const sim = g.sim as SimInternals | null;
      const tm = sim?.teamArr;
      return {
        x: g.rig.x,
        zoom: g.rig.zoom,
        focus: g.actionFocus(-100),
        t: sim?.time,
        result: sim?.result,
        units: sim?.units.length,
        fort: tm?.map((t) => [Math.round(t.fortressHp), Math.round(t.fortressMaxHp)]),
        res: tm?.map((t) => Math.round(t.resources)),
        lastStand: tm?.[1].lastStand,
      };
    },
    /** Live units (for picking a subject to follow). */
    units() {
      const sim = g.sim as SimInternals | null;
      return (sim?.units ?? [])
        .filter((u) => u.alive)
        .map((u) => ({ id: u.id, type: u.type, team: u.team, x: Math.round(u.x * 10) / 10, y: Math.round(u.y * 10) / 10 }));
    },
    /** Lane x of a unit (NaN once it is gone). */
    unitX(id: number) {
      const u = (g.sim as SimInternals | null)?.units.find((v) => v.id === id);
      return u && u.alive ? u.x : NaN;
    },
    /** Fire a special for `team` now, whatever its cooldown and the team's stock (cue for a shot). */
    special(team: 0 | 1, special: SpecialId, x?: number) {
      const sim = g.sim as SimInternals;
      const tm = sim.teamArr[team];
      tm.resources = Math.max(tm.resources, 5000);
      tm.specials[special].cooldown = 0;
      return sim.command({ type: 'special', team, special, x });
    },
    /** Buy an upgrade for `team` now (stock topped up first), so its toast and fortress change show on cue. */
    upgrade(team: 0 | 1, upgrade: UpgradeId) {
      const sim = g.sim as SimInternals;
      const tm = sim.teamArr[team];
      tm.resources = tm.maxResources;
      return sim.command({ type: 'upgrade', team, upgrade });
    },
    /** Set a fortress to a fraction of its max hp (e.g. 0.26 for the Ember last stand just ahead). */
    fortress(team: 0 | 1, frac: number) {
      const tm = (g.sim as SimInternals).teamArr[team];
      tm.fortressHp = tm.fortressMaxHp * frac;
    },
    /** Give a team stock (e.g. for upgrades to show up). */
    give(team: 0 | 1, amount: number) {
      const tm = (g.sim as SimInternals).teamArr[team];
      tm.resources = Math.min(tm.maxResources, tm.resources + amount);
    },
  };
}

(async () => {
  try {
    const mode = q.get('mode') ?? 'scene';
    if (mode === 'thumbs') await thumbs();
    else if (mode === 'video') await video();
    else await scene();
  } catch (e) {
    console.error(e);
    window.__error = String((e as Error)?.stack || e);
  }
  // two frames so the overlay / last draw are on screen
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.__ready = true;
})();
