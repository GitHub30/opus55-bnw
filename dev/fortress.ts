// Sandbox for the STEELWAKE fortresses (src/render/fortress).
//
//   dev/fortress.html?team=0&x=-330&damage=0&q=high
//     team     0 (Azure headland) | 1 (Ember sea citadel)          both=1 builds both fortresses
//     x        camera x (default -330 / +330)                         cam  brief|game|close|top|custom
//     d        camera distance (brief 105, game 176)                  y    camera height (brief 9)
//     cx,cy,cz,tx,ty,tz  custom camera position / target (cam=custom)
//     damage   0..1                                                   aim  0 = idle turrets, 1 = sweeping aim + fire
//     env      stub (default) | real      preset  dawn|noon|overcast|golden|dusk|storm|night (real env)
//     t        fixed time (s) for deterministic captures              scenery=1 adds the distant scenery
//     destroyAt  seconds after start at which damage jumps to 1 (collapse animation test)
//     fallT    freeze the collapse animation of the broken parts at this time (s) for captures
//     hud=0 hides the overlay
import * as THREE from 'three';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';
import { createEnvironment } from '../src/render/env';
import { createFortress, createScenery } from '../src/render/fortress';
import type { Environment, FortressVisual, SceneryVisual } from '../src/render/contracts';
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

const canvas = document.getElementById('c') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLElement;
const quality = qualityFromUrl('high');
const engine = createEngine(canvas, { quality, adaptive: false, fov: 30 });
engine.resize(innerWidth, innerHeight);
const { renderer, scene, camera } = engine;
camera.near = 0.5;
camera.far = 24000;

function placeCamera(): void {
  if (camMode === 'game') {
    const d = num('d', 176);
    const el = THREE.MathUtils.degToRad(num('el', 3.2));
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
placeCamera();

const deps = { renderer, scene, camera, quality };
const tEnv = performance.now();
const env: Environment = useRealEnv ? createEnvironment(deps, preset) : createStubEnvironment(deps, preset);
const envMs = performance.now() - tEnv;
if (useRealEnv) {
  engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));
  scene.environment = env.envMap;
  engine.setExposure(env.exposure);
  engine.setBloom(env.bloomStrength);
} else {
  // a neutral sky-ish environment so PBR reads correctly in the stub
  const pm = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(10, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader:
        'varying vec3 vP; void main(){ float h = normalize(vP).y; vec3 top = vec3(0.32,0.5,0.85); vec3 hor = vec3(0.85,0.9,0.95); vec3 gnd = vec3(0.09,0.12,0.13); vec3 c = h > 0.0 ? mix(hor, top, pow(h, 0.6)) : mix(hor*0.6, gnd, pow(-h, 0.4)); gl_FragColor = vec4(c * 1.1, 1.0); }',
    }),
  );
  envScene.add(sky);
  scene.environment = pm.fromScene(envScene, 0.02).texture;
  pm.dispose();
}

const forts: FortressVisual[] = [];
const tF = performance.now();
const teams: Team[] = params.get('both') === '1' ? [0, 1] : [team];
for (const t of teams) {
  const f = createFortress(deps, t);
  scene.add(f.group);
  for (const m of f.materials()) env.patchMaterial(m);
  f.setDamage(damage);
  forts.push(f);
}
const fortMs = performance.now() - tF;
let scenery: SceneryVisual | null = null;
if (params.get('scenery') === '1') {
  scenery = createScenery(deps);
  scene.add(scenery.group);
  for (const m of scenery.materials()) env.patchMaterial(m);
}

// turret state per slot
const active = FORTRESS_TURRET_SLOTS.map((s) => (params.has('lvl') ? s.unlock <= num('lvl', 5) : true));
for (const f of forts) for (let i = 0; i < active.length; i++) f.setTurretActive(i, active[i]);
const fired = FORTRESS_TURRET_SLOTS.map(() => Infinity);
const aims = FORTRESS_TURRET_SLOTS.map(() => 0.1);

let frames = 0;
const _p = new THREE.Vector3();
const destroyAt = num('destroyAt', -1);
let clock = 0;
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
  for (const fo of forts) fo.update(fixedT !== null ? { ...f, time: fixedT } : f);
  if (params.has('fallT')) for (const fo of forts) (fo.group.userData.debugCollapse as (t: number) => void)(num('fallT', 1));
  scenery?.update(f);
  frames++;
  if (frames === 4) {
    (window as unknown as { __ready: boolean }).__ready = true;
    const s = engine.stats();
    console.info('[fortress-stats]', JSON.stringify({ q: quality.level, lod: quality.modelLod, calls: s.calls, sceneTris: s.triangles, forts: forts.map((fo) => fo.group.userData.stats), fortMs: Math.round(fortMs) }));
  }
  if (showHud && frames % 10 === 1) {
    const s = engine.stats();
    const st = forts.map((fo) => JSON.stringify(fo.group.userData.stats)).join('\n');
    let mz = '';
    if (forts[0].turretMuzzle(0, 0, _p)) mz = `muzzle0 ${_p.x.toFixed(1)},${_p.y.toFixed(1)},${_p.z.toFixed(1)}`;
    hud.textContent = `fortress sandbox team=${team} cam=${camMode} x=${camX} damage=${damage} env=${useRealEnv ? 'real:' + preset : 'stub'}\ncalls=${s.calls} tris=${s.triangles} frame=${s.frameMs.toFixed(1)}ms env=${envMs.toFixed(0)}ms forts=${fortMs.toFixed(0)}ms\n${st}\n${mz}`;
  }
});
if (!showHud) hud.style.display = 'none';
window.addEventListener('resize', () => engine.resize(innerWidth, innerHeight));
(window as unknown as { __fort: unknown }).__fort = { forts, engine, camera, scene, THREE };
engine.start();
