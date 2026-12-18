// Sandbox for the STEELWAKE fortresses (src/render/fortress) on the WebGPU engine (src/gpu).
//
//   dev/fortress.html?team=0&x=-330&damage=0&q=high
//     team     0 (Azure headland) | 1 (Ember sea citadel)          both=1 builds both fortresses
//     x        camera x (default -330 / +330)                         cam  brief|game|close|top|custom
//     d        camera distance (brief 105, game 176)                  y    camera height (brief 9)
//     cx,cy,cz,tx,ty,tz  custom camera position / target (cam=custom)
//     damage   0..1                                                   aim  0 = idle turrets, 1 = sweeping aim + fire
//     lvl      unlock level: slots with unlock > lvl are inactive (folded / hidden)
//     env      stub (default) | real      preset  dawn|noon|overcast|golden|dusk|storm|night (real env)
//     night    0..1 force the night factor (stub env: also dims the stub sun / sky)
//     t        fixed time (s) for deterministic captures              scenery=1 adds the distant scenery
//     destroyAt  seconds after start at which damage jumps to 1 (collapse animation test)
//     fallT    freeze the collapse animation of the broken parts at this time (s) for captures
//     hud=0 hides the overlay                                        wasm=0 builds the headland with the TS generator
//     still=1 renders only the warm-up frames (no RAF loop)
//
// Harness: window.__ready (true after the pipelines are compiled and a few frames were rendered),
// window.__errors (page / GPU errors), window.__stats (draw calls, triangles, build times).
import { DirectionalLight, HemisphereLight, MathUtils, Vector3, Vector4, type Object3D } from '../src/gpu';
import { createEngine, qualityFromUrl, type Engine } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';
import { createFortress, createScenery, prepareFortressAssets, type FortressVisualExt, type SceneryVisualExt } from '../src/render/fortress';
import type { Environment, RenderDeps } from '../src/render/contracts';
import { ENV_PRESETS, type EnvPresetId, type Team } from '../src/game/ids';
import { FORTRESS_TURRET_SLOTS } from '../src/game/world';

const params = new URLSearchParams(location.search);
const num = (k: string, d: number) => {
  const v = params.get(k);
  return v !== null && v !== '' && Number.isFinite(+v) ? +v : d;
};
const team = (num('team', 0) === 1 ? 1 : 0) as Team;
const camMode = params.get('cam') ?? 'brief';
const camX = num('x', team === 0 ? -330 : 330);
const damage = num('damage', 0);
const aimAnim = num('aim', 1) === 1;
const fixedT = params.has('t') ? num('t', 0) : null;
const showHud = params.get('hud') !== '0';
const presetParam = params.get('preset') as EnvPresetId | null;
const preset: EnvPresetId = presetParam && (ENV_PRESETS as readonly string[]).includes(presetParam) ? presetParam : 'noon';
const useRealEnv = params.get('env') === 'real';
const forcedNight = params.has('night') ? MathUtils.clamp(num('night', 0), 0, 1) : null;

const errors: string[] = [];
const win = window as unknown as { __errors: string[]; __ready: boolean; __stats: unknown; __fort: unknown };
win.__errors = errors;
const origErr = console.error;
console.error = (...a: unknown[]) => {
  errors.push(a.map(String).join(' '));
  origErr(...a);
};
window.addEventListener('error', (e) => errors.push('pageerror: ' + e.message));
window.addEventListener('unhandledrejection', (e) => errors.push('rejection: ' + String((e.reason as Error)?.stack ?? e.reason)));

function placeCamera(engine: Engine): void {
  const camera = engine.camera;
  if (camMode === 'game') {
    const d = num('d', 176);
    const el = MathUtils.degToRad(num('el', 3.2));
    const ty = num('ty', 10);
    camera.position.set(camX, ty + Math.sin(el) * d, Math.cos(el) * d);
    camera.lookAt(camX, ty, 0);
  } else if (camMode === 'custom' || camMode === 'close' || camMode === 'top') {
    const def =
      camMode === 'close'
        ? team === 0
          ? [-318, 14, 48, -322, 14, 0]
          : [318, 16, 50, 322, 16, 0]
        : camMode === 'top'
          ? [camX, 90, 120, camX, 10, -20]
          : [camX, 20, 80, camX, 15, 0];
    camera.position.set(num('cx', def[0]), num('cy', def[1]), num('cz', def[2]));
    camera.lookAt(num('tx', def[3]), num('ty', def[4]), num('tz', def[5]));
  } else {
    const d = num('d', 105);
    const y = num('y', 9);
    camera.position.set(camX, y, d);
    camera.lookAt(camX, y, 0);
  }
  camera.fov = num('fov', 30);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
}

async function makeEnvironment(deps: RenderDeps): Promise<Environment> {
  if (useRealEnv) {
    try {
      const mod = (await import('../src/render/env')) as unknown as { createEnvironment(d: RenderDeps, p: EnvPresetId): Environment };
      return mod.createEnvironment(deps, preset);
    } catch (e) {
      errors.push('real env unavailable, using the stub: ' + String((e as Error)?.message ?? e));
    }
  }
  const env = createStubEnvironment(deps, preset);
  if (forcedNight !== null && forcedNight > 0) {
    // stub night: weak cold moonlight, dark sky (the fortress night factor is forced separately)
    const k = forcedNight;
    env.group.traverse((o: Object3D) => {
      if ((o as DirectionalLight).isDirectionalLight) {
        const l = o as DirectionalLight;
        l.intensity *= 1 - 0.94 * k;
        l.color.lerp(l.color.clone().setRGB(0.55, 0.65, 1), k);
      } else if ((o as HemisphereLight).isHemisphereLight) (o as HemisphereLight).intensity *= 1 - 0.9 * k;
    });
    const sd = env.shader.uniforms.sunDir?.value as Vector4 | undefined;
    if (sd) sd.w = 1 - 0.93 * k;
    deps.scene.background?.multiplyScalar?.(1 - 0.93 * k);
  }
  return env;
}

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const hud = document.getElementById('hud') as HTMLElement;
  const quality = qualityFromUrl('high');
  const engine = await createEngine(canvas, {
    quality,
    adaptive: false,
    fov: 30,
    onGPUError: (m) => errors.push('gpu: ' + m),
    onDeviceLost: (i) => errors.push('lost: ' + i.reason + ' ' + i.message),
  });
  engine.resize(innerWidth, innerHeight);
  const { renderer, scene, camera } = engine;
  camera.near = 0.5;
  camera.far = 24000;
  placeCamera(engine);

  const deps: RenderDeps = { renderer, scene, camera, quality };
  const tEnv = performance.now();
  const env = await makeEnvironment(deps);
  const envMs = performance.now() - tEnv;
  engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));
  engine.setExposure(forcedNight !== null && !useRealEnv ? 1 + 0.9 * forcedNight : env.exposure);
  engine.setBloom(env.bloomStrength);

  const tW = performance.now();
  if (params.get('wasm') !== '0') await prepareFortressAssets();
  const wasmMs = performance.now() - tW;
  const forts: FortressVisualExt[] = [];
  const tF = performance.now();
  const teams: Team[] = params.get('both') === '1' ? [0, 1] : [team];
  for (const t of teams) {
    const f = createFortress(deps, t);
    scene.add(f.group);
    f.useEnvironment(env);
    if (forcedNight !== null) f.setNight(forcedNight);
    f.setDamage(damage);
    forts.push(f);
  }
  const fortMs = performance.now() - tF;
  let scenery: SceneryVisualExt | null = null;
  if (params.get('scenery') === '1') {
    scenery = createScenery(deps);
    scene.add(scenery.group);
    scenery.useEnvironment(env);
    if (forcedNight !== null) scenery.setNight(forcedNight);
  }

  // turret state per slot
  const active = FORTRESS_TURRET_SLOTS.map((s) => (params.has('lvl') ? s.unlock <= num('lvl', 5) : true));
  for (const f of forts) for (let i = 0; i < active.length; i++) f.setTurretActive(i, active[i]);
  const fired = FORTRESS_TURRET_SLOTS.map(() => Infinity);
  const aims = FORTRESS_TURRET_SLOTS.map(() => 0.1);

  // compile every pipeline behind "loading" (like the game's warm-up)
  const tC = performance.now();
  scene.updateMatrixWorld();
  await renderer.compile(scene, camera, engine.hdr);
  const compileMs = performance.now() - tC;

  let frames = 0;
  const _p = new Vector3();
  const destroyAt = num('destroyAt', -1);
  let clock = 0;
  const fixedFrame = { time: 0, dt: 0, camera };
  engine.onFrame((f) => {
    env.update(f);
    clock += f.dt;
    if (destroyAt >= 0 && clock >= destroyAt && clock - f.dt < destroyAt) for (const fo of forts) fo.setDamage(1);
    const t = fixedT ?? f.time;
    for (let i = 0; i < FORTRESS_TURRET_SLOTS.length; i++) {
      const kind = FORTRESS_TURRET_SLOTS[i].kind;
      if (aimAnim) {
        const base = kind === 'aaGun' || kind === 'ciws' ? 0.6 : kind === 'missileBattery' ? 0.5 : kind === 'torpedoTube' ? 0 : 0.08;
        const amp = kind === 'aaGun' || kind === 'ciws' ? 0.55 : 0.08;
        aims[i] = base + Math.sin(t * 0.35 + i * 1.7) * amp;
        fired[i] = (t + i * 0.37) % (kind === 'aaGun' || kind === 'ciws' ? 0.6 : 2.5);
      } else {
        aims[i] = num('aimv', 0.12);
        fired[i] = Infinity;
      }
      for (const fo of forts) fo.setTurretAim(i, aims[i], fired[i]);
    }
    fixedFrame.time = fixedT ?? f.time;
    fixedFrame.dt = f.dt;
    for (const fo of forts) fo.update(fixedFrame);
    if (params.has('fallT')) for (const fo of forts) (fo.group.userData.debugCollapse as (t: number) => void)(num('fallT', 1));
    scenery?.update(fixedFrame);
    frames++;
    if (showHud && frames % 10 === 1) {
      const s = engine.stats();
      const st = forts.map((fo) => JSON.stringify(fo.group.userData.stats)).join('\n');
      let mz = '';
      if (forts[0].turretMuzzle(0, 0, _p)) mz = `muzzle0 ${_p.x.toFixed(1)},${_p.y.toFixed(1)},${_p.z.toFixed(1)}`;
      hud.textContent = `fortress sandbox team=${team} cam=${camMode} x=${camX} damage=${damage} env=${useRealEnv ? 'real:' + preset : 'stub'}\ncalls=${s.calls} tris=${s.triangles} frame=${s.frameMs.toFixed(1)}ms env=${envMs.toFixed(0)}ms forts=${fortMs.toFixed(0)}ms compile=${compileMs.toFixed(0)}ms\n${st}\n${mz}`;
    }
  });
  if (!showHud) hud.style.display = 'none';
  window.addEventListener('resize', () => engine.resize(innerWidth, innerHeight));
  win.__fort = { forts, scenery, engine, camera, scene, env };

  // a few frames (fixed dt) so the collapse / easing state settles, then hand over to the RAF loop
  const warm = num('warm', 6);
  for (let i = 0; i < warm; i++) engine.renderFrame(1 / 30);
  await engine.idle();
  const s = engine.stats();
  const muzzles: number[][] = [];
  for (let i = 0; i < FORTRESS_TURRET_SLOTS.length; i++) {
    if (forts[0].turretMuzzle(i, 0, _p)) muzzles.push([i, +_p.x.toFixed(2), +_p.y.toFixed(2), +_p.z.toFixed(2)]);
  }
  win.__stats = {
    q: quality.level,
    lod: quality.modelLod,
    calls: s.calls,
    tris: s.triangles,
    pipelines: s.pipelines,
    instances: s.instances,
    forts: forts.map((fo) => fo.group.userData.stats),
    fortMs: Math.round(fortMs),
    wasmInitMs: Math.round(wasmMs),
    compileMs: Math.round(compileMs),
    muzzles,
  };
  console.info('[fortress-stats]', JSON.stringify(win.__stats));
  win.__ready = true;
  if (params.get('still') !== '1') engine.start();
}

main().catch((e) => {
  errors.push(String((e as Error)?.stack ?? e));
  win.__ready = true;
});
