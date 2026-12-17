/**
 * Unit renderer sandbox (aircraft, submarines, BatchedMesh renderer, thumbnails).
 *
 *   /dev/units.html                          battle: ~60 mixed units of both teams at game framing
 *        &x=0 &n=60 &env=stub|real &preset=noon &q=high &lod=0|1|2 &t=8 (fast-forward seconds)
 *   ?view=close&model=fighter&team=0         close-up of one model (&az=deg &el=deg &dist=× &anim=0 &lod)
 *   ?view=thumbs&size=256                    13 types × 2 teams via units.thumbnail() as <img>s
 *   ?view=bench&n=200                        sync() cost for 200 units (prints to HUD + console)
 *
 * HUD: draw calls, triangles, batches, instances, sync() ms, model build times.
 * Sets window.__ready after a few frames; window.__units exposes the renderer for --eval scripting.
 */
import * as THREE from 'three';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';
import { createEnvironment } from '../src/render/env';
import { createModelLibrary, validateModel } from '../src/render/models';
import { createUnitRenderer } from '../src/render/models/unitRenderer';
import type { Environment, FrameInfo, UnitVisualState } from '../src/render/contracts';
import { UNIT_IDS, type EnvPresetId, type Team, type UnitTypeId } from '../src/game/ids';
import { MOUNTS } from '../src/game/mounts';

declare global {
  interface Window {
    __ready?: boolean;
    __units?: unknown;
    __stats?: unknown;
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);
const view = q.get('view') ?? 'battle';
const hud = document.getElementById('hud') as HTMLElement;

const canvas = document.getElementById('c') as HTMLCanvasElement;
const quality = qualityFromUrl('high');
if (q.has('lod')) quality.modelLod = Math.max(0, Math.min(2, num('lod', 0))) as 0 | 1 | 2;
const engine = createEngine(canvas, { quality, adaptive: false });
engine.resize(innerWidth, innerHeight);
const deps = { renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality };
const preset = (q.get('preset') as EnvPresetId) || 'noon';
const realEnv = q.get('env') === 'real';
let env: Environment;
if (realEnv) {
  env = createEnvironment(deps, preset);
  engine.scene.environment = env.envMap;
  engine.setExposure(env.exposure);
  engine.setBloom(env.bloomStrength);
  engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));
} else {
  env = createStubEnvironment(deps, preset);
  skyEnvironment();
}

const lib = createModelLibrary(deps);
const units = createUnitRenderer(deps, lib, env);
engine.scene.add(units.group);
window.__units = units;

/** Simple sky radiance for the stub environment (PMREM of a gradient). */
function skyEnvironment(): void {
  const W = 512;
  const H = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  const grd = g.createLinearGradient(0, 0, 0, H);
  grd.addColorStop(0, '#3d6fb0');
  grd.addColorStop(0.32, '#7fa8d8');
  grd.addColorStop(0.48, '#dfe8ef');
  grd.addColorStop(0.5, '#9fb2bd');
  grd.addColorStop(0.56, '#2b4a5c');
  grd.addColorStop(1, '#0e2230');
  g.fillStyle = grd;
  g.fillRect(0, 0, W, H);
  const rg = g.createRadialGradient(W * 0.62, H * 0.2, 0, W * 0.62, H * 0.2, 60);
  rg.addColorStop(0, 'rgba(255,250,235,1)');
  rg.addColorStop(1, 'rgba(255,250,235,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, W, H);
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  const pm = new THREE.PMREMGenerator(engine.renderer);
  engine.scene.environment = pm.fromEquirectangular(tex).texture;
  engine.scene.environmentIntensity = num('envI', 0.6);
  tex.dispose();
  pm.dispose();
}

// ─────────────────────────────────────────────────────────────── scripted actors

const DOMAIN: Record<UnitTypeId, 'surface' | 'sub' | 'air'> = {
  patrol: 'surface',
  corvette: 'surface',
  destroyer: 'surface',
  cruiser: 'surface',
  battleship: 'surface',
  carrier: 'surface',
  attackSub: 'sub',
  missileSub: 'sub',
  helicopter: 'air',
  fighter: 'air',
  patrolPlane: 'air',
  bomber: 'air',
  drone: 'air',
};
const SPEED: Record<UnitTypeId, number> = {
  patrol: 3,
  corvette: 2.4,
  destroyer: 2,
  cruiser: 1.8,
  battleship: 1.2,
  carrier: 1.1,
  attackSub: 1.6,
  missileSub: 1.1,
  helicopter: 4,
  fighter: 13,
  patrolPlane: 8,
  bomber: 6,
  drone: 10,
};
const ALT: Partial<Record<UnitTypeId, number>> = { helicopter: 12, fighter: 24, patrolPlane: 17, bomber: 32, drone: 20, attackSub: -10, missileSub: -14 };

interface Actor {
  v: UnitVisualState;
  speed: number;
  x0: number;
  range: number;
  phase: number;
  turning: number; // fixed-wing turn progress (−1 = not turning)
  turnDur: number;
  turnSign: number;
  z0: number;
  aimMode: number;
  aimT: number;
  fireT: number[];
  nextFire: number[];
  heloFlipT: number;
}

const actors: Actor[] = [];
let nextId = 1;
function addActor(type: UnitTypeId, team: Team, x: number, z: number, range = 60): Actor {
  const dom = DOMAIN[type];
  const y = dom === 'surface' ? 0 : ALT[type] ?? 0;
  const mounts = MOUNTS[type].length;
  const v: UnitVisualState = {
    id: nextId++,
    type,
    team,
    position: new THREE.Vector3(x, y, z),
    facing: team === 0 ? 1 : -1,
    roll: 0,
    pitch: 0,
    aim: new Array(mounts).fill(0),
    fired: new Array(mounts).fill(Infinity),
    hpFrac: 1,
    hurtT: Infinity,
    throttle: 1,
    visible: true,
  };
  const a: Actor = {
    v,
    speed: SPEED[type] * (0.85 + ((v.id * 37) % 10) * 0.03),
    x0: x,
    range,
    phase: v.id * 1.37,
    turning: -1,
    turnDur: 0,
    turnSign: 1,
    z0: z,
    aimMode: v.id % 2,
    aimT: 1 + (v.id % 5),
    fireT: new Array(mounts).fill(0),
    nextFire: new Array(mounts).fill(0).map((_, i) => 0.5 + ((v.id + i) % 7) * 0.4),
    heloFlipT: 3 + (v.id % 4),
  };
  actors.push(a);
  return a;
}

function stepActor(a: Actor, dt: number, t: number): void {
  const v = a.v;
  const dom = DOMAIN[v.type];
  const p = v.position;
  // turret aim script: alternate forward / backward targets, elevating
  a.aimT -= dt;
  if (a.aimT <= 0) {
    a.aimMode = (a.aimMode + 1) % 3;
    a.aimT = 3 + (v.id % 3);
  }
  for (let m = 0; m < v.aim.length; m++) {
    const el = 0.12 + 0.35 * (0.5 + 0.5 * Math.sin(t * 0.4 + m + v.id));
    (v.aim as number[])[m] = a.aimMode === 1 ? Math.PI - el : a.aimMode === 2 ? 0.9 : el;
    a.fireT[m] += dt;
    if (a.fireT[m] > a.nextFire[m]) {
      a.fireT[m] = 0;
      a.nextFire[m] = 1.5 + ((v.id + m) % 4) * 0.7;
    }
    (v.fired as number[])[m] = a.fireT[m];
  }
  if (dom === 'surface') {
    p.x += v.facing * a.speed * dt;
    if (p.x > a.x0 + a.range) p.x -= a.range * 2;
    if (p.x < a.x0 - a.range) p.x += a.range * 2;
    p.y = Math.sin(t * 0.8 + a.phase) * 0.12;
    v.pitch = Math.sin(t * 0.6 + a.phase) * 0.012;
    v.roll = Math.sin(t * 0.5 + a.phase * 1.3) * 0.025;
  } else if (dom === 'sub') {
    p.x += v.facing * a.speed * dt;
    if (p.x > a.x0 + a.range) p.x -= a.range * 2;
    if (p.x < a.x0 - a.range) p.x += a.range * 2;
    p.y = (ALT[v.type] ?? -10) + Math.sin(t * 0.6 + a.phase) * 0.15 + ((v.id % 3) - 1) * 1.5;
    v.pitch = Math.sin(t * 0.43 + a.phase) * 0.01;
    v.roll = Math.sin(t * 0.37 + a.phase) * 0.015;
  } else if (v.type === 'helicopter') {
    p.x += v.facing * a.speed * 0.4 * dt;
    p.y = (ALT.helicopter ?? 12) + Math.sin(t * 1.3 + a.phase) * 0.6;
    a.heloFlipT -= dt;
    if (a.heloFlipT <= 0) {
      v.facing = v.facing === 1 ? -1 : 1;
      a.heloFlipT = 5 + (v.id % 4);
      a.turning = 0;
    }
    if (a.turning >= 0) {
      a.turning += dt;
      v.roll = Math.sin(Math.min(1, a.turning / 0.7) * Math.PI) * 0.35 * v.facing;
      if (a.turning > 0.7) a.turning = -1;
    } else v.roll = Math.sin(t * 0.7 + a.phase) * 0.03;
    v.pitch = -0.06 + Math.sin(t * 0.9) * 0.015;
  } else {
    // fixed wing: fly, then a sim-like banking 180° turn (vx = f·s·cos ψ, bank = sign·f·sin ψ), flip at the end
    const alt = ALT[v.type] ?? 20;
    if (a.turning < 0) {
      p.x += v.facing * a.speed * dt;
      const ahead = (p.x - a.x0) * v.facing;
      if (ahead > a.range) {
        a.turning = 0;
        a.turnDur = Math.max(1.2, (Math.PI * 6) / a.speed + 1.2);
        a.turnSign = p.z > -2.5 ? -1 : 1;
        a.z0 = p.z;
      }
      v.roll *= Math.max(0, 1 - dt * 5);
    } else {
      a.turning += dt;
      const k = Math.min(1, a.turning / a.turnDur);
      const psi = Math.PI * k;
      p.x += v.facing * a.speed * Math.cos(psi) * dt;
      v.roll = a.turnSign * v.facing * Math.sin(psi) * 1.05;
      p.z = a.z0 + a.turnSign * 3 * Math.sin(psi);
      if (k >= 1) {
        v.facing = v.facing === 1 ? -1 : 1;
        a.turning = -1;
        v.roll = 0;
      }
    }
    p.y = alt + ((v.id % 3) - 1) * 2.5 + Math.sin(t * 1.1 + a.phase) * 0.12;
    v.pitch = Math.sin(t * 0.9 + a.phase) * 0.02;
  }
  // occasional hits
  v.hurtT += dt;
  if (Math.sin(t * 0.7 + v.id * 2.1) > 0.995) v.hurtT = 0;
}

// ─────────────────────────────────────────────────────────────── views

let frames = 0;
const syncHist: number[] = [];
const list: UnitVisualState[] = [];

function startBattle(): void {
  // warm every LOD behind the "loading" phase so the screen-size LOD switch is immediate
  if (num('warm', 1)) (units as unknown as { prepare(): void }).prepare();
  const cx = num('x', 0);
  const n = num('n', 60);
  const ships: UnitTypeId[] = ['patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier'];
  const subs: UnitTypeId[] = ['attackSub', 'missileSub'];
  const air: UnitTypeId[] = ['helicopter', 'fighter', 'patrolPlane', 'bomber', 'drone'];
  let i = 0;
  while (actors.length < n) {
    const team = (i % 2) as Team;
    const k = Math.floor(i / 2);
    const r = i % 10;
    let type: UnitTypeId;
    if (r < 3) type = ships[k % ships.length];
    else if (r < 5) type = subs[k % subs.length];
    else type = air[k % air.length];
    const x = cx + ((i * 23.7) % 120) - 60;
    const z = r < 3 ? -22 + ((i * 7.3) % 30) : -10 + ((i * 3.3) % 16);
    addActor(type, team, x, z, 58);
    i++;
  }
  actors.forEach((a, j) => (a.v.hpFrac = j % 7 === 3 ? 0.25 : j % 5 === 1 ? 0.6 : 1));
  engine.camera.fov = 30;
  engine.camera.position.set(cx, num('cy', 16), num('cz', 118));
  engine.camera.lookAt(cx, num('ly', 7), 0);
  engine.camera.updateProjectionMatrix();
}

function startClose(): void {
  const type = (q.get('model') as UnitTypeId) || 'fighter';
  const team = num('team', 0) as Team;
  const a = addActor(type, team, 0, 0, 1e9);
  a.speed = 0;
  a.v.facing = 1;
  const desc = lib.get(type, quality.modelLod);
  const errs = validateModel(desc);
  if (errs.length) console.warn('[units] validate', type, errs);
  const L = Math.max(desc.bounds.length, desc.bounds.beam);
  const az = THREE.MathUtils.degToRad(num('az', 38));
  const el = THREE.MathUtils.degToRad(num('el', 16));
  const dist = L * num('dist', 1.25) * (30 / 30);
  engine.camera.fov = 30;
  const ty = a.v.position.y + num('ty', 0);
  engine.camera.position.set(Math.sin(az) * Math.cos(el) * dist, ty + Math.sin(el) * dist, Math.cos(az) * Math.cos(el) * dist);
  engine.camera.lookAt(0, ty, 0);
  engine.camera.updateProjectionMatrix();
  if (q.get('water') === '0' || DOMAIN[type] === 'air') {
    // stub water plane hidden for aircraft close-ups at altitude (keeps the horizon clean)
  }
}

async function startThumbs(): Promise<void> {
  (document.getElementById('thumbs') as HTMLElement).style.display = 'block';
  canvas.style.display = 'none';
  const size = num('size', 256);
  const grid = document.getElementById('grid') as HTMLElement;
  const only = q.get('only')?.split(',');
  grid.style.gridTemplateColumns = `repeat(${num('cols', only ? only.length : 13)}, 1fr)`;
  const t0 = performance.now();
  for (const team of [0, 1] as Team[]) {
    for (const u of UNIT_IDS) {
      if (only && !only.includes(u)) continue;
      const blob = await units.thumbnail(u, team, size, size);
      const fig = document.createElement('figure');
      const img = document.createElement('img');
      img.src = URL.createObjectURL(blob);
      await img.decode().catch(() => undefined);
      const cap = document.createElement('figcaption');
      cap.textContent = `${u}·${team}`;
      fig.append(img, cap);
      grid.append(fig);
    }
  }
  console.log(`[units] thumbnails in ${(performance.now() - t0).toFixed(0)} ms`);
  window.__ready = true;
}

function bench(): void {
  const n = num('n', 200);
  const types = UNIT_IDS;
  if (num('warm', 1)) (units as unknown as { prepare(): void }).prepare();
  for (let i = 0; i < n; i++) addActor(types[i % types.length], (i % 2) as Team, -280 + (i / n) * 560, -6 + (i % 9), 30);
  const f: FrameInfo = { time: 0, dt: 1 / 60, camera: engine.camera };
  for (const a of actors) list.push(a.v);
  // warm-up (builds models, uploads geometry)
  units.sync(list, f);
  const times: number[] = [];
  for (let k = 0; k < 240; k++) {
    f.time += f.dt;
    for (const a of actors) stepActor(a, f.dt, f.time);
    const t0 = performance.now();
    units.sync(list, f);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const med = times[times.length >> 1];
  const p95 = times[Math.floor(times.length * 0.95)];
  const st = (units as unknown as { stats(): unknown }).stats();
  const msg = `bench ${n} units: sync median ${med.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms ${JSON.stringify(st)}`;
  console.log(msg);
  window.__stats = { median: med, p95, n, stats: st };
  hud.textContent = msg;
}

if (view === 'battle') startBattle();
else if (view === 'close') startClose();
else if (view === 'bench') bench();
for (const a of actors) list.push(a.v);

// fast-forward (lets aircraft get into turns for screenshots)
{
  const ff = num('t', 0);
  const f: FrameInfo = { time: 0, dt: 1 / 30, camera: engine.camera };
  for (let k = 0; k < ff * 30; k++) {
    f.time += f.dt;
    for (const a of actors) stepActor(a, f.dt, f.time);
    units.sync(list, f);
  }
}

if (view === 'thumbs') {
  void startThumbs();
} else {
  const anim = q.get('anim') !== '0';
  let simT = num('t', 0);
  engine.onFrame((f) => {
    env.update(f);
    simT += anim ? f.dt : 0;
    if (anim && view !== 'bench') for (const a of actors) stepActor(a, f.dt, simT);
    const fr: FrameInfo = { time: simT, dt: anim ? f.dt : 0, camera: f.camera };
    if (view !== 'bench') units.sync(list, fr);
    const st = (units as unknown as { stats(): { syncMs: number; batches: number; instances: number; units: number; triangles: number; lods: string; lodQueue: number } }).stats();
    syncHist.push(st.syncMs);
    if (syncHist.length > 60) syncHist.shift();
    if (++frames === 6) window.__ready = true;
    if (view === 'bench') return;
    const es = engine.stats();
    // median of the last 60 syncs (robust to the frames that build models / upload geometry)
    const avg = [...syncHist].sort((a, b) => a - b)[syncHist.length >> 1];
    const builds = [...(lib as unknown as { buildTimes: Map<string, number> }).buildTimes]
      .filter(([k]) => k.endsWith(':0'))
      .map(([k, v]) => `${k.slice(0, -2)} ${v.toFixed(0)}`)
      .join('  ');
    hud.textContent =
      `draw calls ${es.calls}  tris ${(es.triangles / 1e6).toFixed(2)}M  frame ${es.frameMs.toFixed(1)}ms\n` +
      `units ${st.units}  batches ${st.batches}  instances ${st.instances}  unit tris ${(st.triangles / 1e6).toFixed(2)}M  sync(med) ${avg.toFixed(3)}ms  lod0/1/2 ${st.lods} (queue ${st.lodQueue})\n` +
      `LOD0 build ms: ${builds}`;
    window.__stats = { calls: es.calls, sceneTriangles: es.triangles, ...st, syncAvg: avg };
  });
  window.addEventListener('resize', () => engine.resize(innerWidth, innerHeight));
  engine.start();
}
