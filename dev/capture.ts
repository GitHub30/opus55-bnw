/**
 * Asset capture page (dev only — not part of the production build). Driven by scripts/render-assets.ts.
 *
 *   ?mode=thumbs&size=512                 → window.__thumbs = { '<unit>-<team>': dataURL(png) }
 *   ?mode=scene&preset=golden&seconds=70&x=-40&zoom=0.9[&yOff=0][&seed=1][&stage=5][&q=ultra][&overlay=1]
 *                                         → renders one still of the real game into the page
 *
 * Sets window.__ready = true when done (window.__error on failure).
 */
import { GameApp } from '../src/app/game';
import { createEngine } from '../src/render/engine';
import { QUALITY_PRESETS, type QualityLevel } from '../src/render/contracts';
import { createEnvironment } from '../src/render/env';
import { createModelLibrary } from '../src/render/models';
import { createUnitRenderer } from '../src/render/models/unitRenderer';
import { UNIT_IDS, type EnvPresetId, type Team } from '../src/game/ids';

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
  const engine = createEngine(canvas, { quality, adaptive: false });
  engine.resize(innerWidth, innerHeight);
  const deps = { renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality };
  const env = createEnvironment(deps, (q.get('preset') as EnvPresetId) || 'noon');
  engine.scene.environment = env.envMap;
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

(async () => {
  try {
    if ((q.get('mode') ?? 'scene') === 'thumbs') await thumbs();
    else await scene();
  } catch (e) {
    console.error(e);
    window.__error = String((e as Error)?.stack || e);
  }
  // two frames so the overlay / last draw are on screen
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.__ready = true;
})();
