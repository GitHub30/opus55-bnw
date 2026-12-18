/**
 * FX sandbox.
 *
 *   /dev/fx.html                                   showcase: cycles every effect (air / surface / underwater / near a ship)
 *   ?demo=NAME&t=SECONDS                           deterministic capture: trigger NAME at t=0, fast-forward to t, render once
 *        NAME: explosion (&size=small|medium|large|huge &medium=air|surface|underwater|ground), explosions,
 *              splash, muzzle, sparks, launch, underwater, emitters, trails, projectiles, bars, reticle, ship, showcase
 *   &env=stub|real (default stub: the real environment is loaded on demand) &preset=noon|dawn|golden|dusk|overcast|storm|night
 *   &q=low|medium|high|ultra  &x=0 (camera x)  &zoom=1 (camera distance multiplier)  &hud=0
 *   &models=1 (real destroyer model from the model library; default: a simple placeholder hull)
 *   &water=0 (stub env only: hide the sea surface to inspect underwater effects from above)
 *   &atlas=1 (sprite atlas viewer, &mode=0..3 lit / normals / coverage / aux, &zoom, &ox, &oy)
 * window.__fx exposes the FxSystem for scripting; window.__ready is set once the frame is ready,
 * window.__errors collects page / GPU validation errors, window.__stats() returns fx + engine stats.
 */
import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  Mesh,
  Object3D,
  PlaneGeometry,
  ShaderMaterial,
  StandardMaterial,
  Vector3,
} from '../src/gpu';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import type { Engine } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';
import { createFx } from '../src/render/fx';
import { createSpriteAtlas } from '../src/render/fx/atlas';
import type { Emitter, EmitterKind, Environment, ExplosionSize, FxMedium, HealthBar, ModelDesc, ModelLibrary, RenderDeps } from '../src/render/contracts';
import type { EnvPresetId, ProjectileKind, Team } from '../src/game/ids';
import type { ProjectileState } from '../src/game/types';

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);
const W = window as unknown as Record<string, unknown>;
const canvas = document.getElementById('c') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLElement;
if (q.get('hud') === '0') hud.style.display = 'none';
const errors: string[] = [];
W.__errors = errors;
const origErr = console.error;
console.error = (...a: unknown[]) => {
  errors.push(a.map(String).join(' '));
  origErr(...a);
};
window.addEventListener('error', (e) => errors.push('page: ' + e.message));

async function boot(quality = qualityFromUrl('high')): Promise<Engine> {
  return createEngine(canvas, {
    quality,
    adaptive: false,
    onGPUError: (m) => errors.push('gpu: ' + m),
    onDeviceLost: (i) => errors.push('lost: ' + i.reason + ' ' + i.message),
  });
}

(q.get('atlas') === '1' ? atlasViewer() : main()).catch((e) => {
  errors.push(String((e as Error)?.stack ?? e));
  W.__ready = true;
});

// ───────────────────────────────────────────────────────────────────────────── main sandbox

async function main(): Promise<void> {
  const quality = qualityFromUrl('high');
  const engine = await boot(quality);
  engine.resize(innerWidth, innerHeight);
  const deps: RenderDeps = { renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality };
  const preset = (q.get('preset') ?? 'noon') as EnvPresetId;
  const env: Environment =
    q.get('env') === 'real' ? (await import('../src/render/env')).createEnvironment(deps, preset) : createStubEnvironment(deps, preset);
  engine.setExposure(env.exposure);
  engine.setBloom(env.bloomStrength);
  engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));
  // &water=0 hides the stub sea surface so underwater effects can be inspected from above
  if (q.get('water') === '0' && q.get('env') !== 'real')
    env.group.traverse((o) => {
      if ((o as Mesh).isMesh) o.visible = false;
    });

  const camX = num('x', 0);
  const zoom = num('zoom', 1);
  const cam = engine.camera;
  cam.fov = 30;
  cam.position.set(camX, 9, 105 * zoom);
  cam.lookAt(camX, 9, 0);
  cam.updateProjectionMatrix();

  const fx = createFx(deps, env);
  engine.scene.add(fx.group);
  W.__fx = fx;
  W.__engine = engine;

  // dummy ship for the "near a ship" shots: the real destroyer (?models=1) or a placeholder hull
  let ship: Object3D;
  if (q.get('models') === '1') {
    const lib = (await import('../src/render/models')).createModelLibrary(deps);
    ship = instantiate(lib.get('destroyer', quality.modelLod), 1, lib);
  } else ship = placeholderShip();
  ship.position.set(camX + 4, 0, -2);
  ship.rotation.y = Math.PI; // faces −X
  ship.visible = false;
  engine.scene.add(ship);

  const demo = q.get('demo') ?? 'showcase';
  const tCapture = q.has('t') ? Math.max(0, num('t', 1)) : -1;
  const V = (x: number, y: number, z: number) => new Vector3(camX + x, y, z);
  const tmp = new Vector3();
  const up = new Vector3(0, 1, 0);

  // ── projectile playground (synthetic ProjectileState list, simple ballistics / guidance)
  const projs: ProjectileState[] = [];
  let nextId = 1;
  function launch(kind: ProjectileKind, team: Team, x: number, y: number, z: number, vx: number, vy: number): void {
    projs.push({ id: nextId++, kind, team, x, y, z, vx, vy, vz: 0, age: 0, alive: true, targetId: -1 });
  }
  function stepProjectiles(dt: number): void {
    for (const p of projs) {
      if (!p.alive) continue;
      p.age += dt;
      const g = p.kind === 'shell' || p.kind === 'heavyShell' || p.kind === 'bomb' ? 9.8 : p.kind === 'depthCharge' ? (p.y > 0 ? 9.8 : -2) : 0;
      if (p.kind === 'depthCharge' && p.y < 0) {
        p.vx *= Math.exp(-3 * dt);
        p.vy = Math.max(p.vy - 9.8 * dt * 0.2, -2.2) * 0.98 + 0 * g;
      } else p.vy -= g * dt;
      if (p.kind === 'cruiseMissile' || p.kind === 'missile') p.vy += (Math.sin(p.age * 1.3) * 0.8 - p.vy * 0.4) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.kind === 'bomb' && p.y <= 0) {
        p.alive = false;
        fx.explosion(tmp.set(p.x, 0.2, p.z), 'large', 'surface');
        fx.splash(tmp.set(p.x, 0, p.z), 5);
      }
      if ((p.kind === 'shell' || p.kind === 'heavyShell') && p.y <= 0) {
        p.alive = false;
        fx.splash(tmp.set(p.x, 0, p.z), p.kind === 'heavyShell' ? 5 : 2.2);
      }
      if (p.kind === 'depthCharge' && p.y < -9) {
        p.alive = false;
        fx.underwaterBlast(tmp.set(p.x, p.y, p.z), 1.8);
      }
      if (Math.abs(p.x - camX) > 70) p.alive = false;
    }
    for (let i = projs.length - 1; i >= 0; i--) if (!projs[i].alive) projs.splice(i, 1);
  }
  function volley(t: number): void {
    // every kind flying across the frame at its altitude band
    launch('bullet', 0, camX - 45, 14, 1, 160, 18);
    launch('bullet', 1, camX + 45, 20, 1, -170, -10);
    launch('shell', 0, camX - 45, 4, 0, 52, 14);
    launch('heavyShell', 1, camX + 45, 6, -1, -60, 16);
    launch('rocket', 0, camX - 40, 12, 0, 38, -3);
    launch('missile', 1, camX + 40, 10, -1, -30, 0.5);
    launch('sam', 0, camX - 40, 2, 0, 46, 24);
    launch('cruiseMissile', 1, camX + 45, 7, -2, -26, 0);
    launch('torpedo', 0, camX - 40, -6, 0, 14, 0);
    launch('bomb', 1, camX + 8, 30, 0, -6, 0);
    launch('depthCharge', 0, camX - 22, 6, 0, 10, 9);
    void t;
  }

  // ── health bars
  const bars: HealthBar[] = [];
  function barsDemo(t: number): void {
    bars.length = 0;
    for (let i = 0; i < 8; i++) {
      const x = camX - 35 + i * 10;
      const frac = Math.max(0, 1 - i * 0.13 - (t > 0.5 && i % 2 === 0 ? 0.2 : 0));
      bars.push({ x, y: i < 3 ? 6 : i < 6 ? 22 : -8, z: -2, frac, team: (i % 2) as Team, width: 3 + (i % 4) * 2 });
    }
  }

  // ── emitters
  const emitters: Emitter[] = [];
  const movers: { e: Emitter; x0: number; y0: number; vx: number; vy: number; wave?: number }[] = [];
  function emit(kind: EmitterKind, x: number, y: number, z: number, s = 1): Emitter {
    const e = fx.createEmitter(kind, V(x, y, z), s);
    emitters.push(e);
    return e;
  }
  function mover(kind: EmitterKind, x: number, y: number, vx: number, vy: number, s = 1, wave = 0): void {
    const e = emit(kind, x, y, 0, s);
    e.setDirection(tmp.set(Math.sign(vx) || 1, vy / Math.max(1, Math.abs(vx)), 0));
    e.setVelocity(tmp.set(vx, vy, 0));
    movers.push({ e, x0: camX + x, y0: y, vx, vy, wave });
  }

  // ── triggers
  type Trigger = (t: number) => void;
  const timeline: { at: number; fn: Trigger }[] = [];
  const at = (t: number, fn: Trigger) => timeline.push({ at: t, fn });
  const size = (q.get('size') ?? 'large') as ExplosionSize;
  const medium = (q.get('medium') ?? 'air') as FxMedium;
  let showcaseLen = 0;

  function setup(name: string): void {
    switch (name) {
      case 'explosion':
        at(0, () => fx.explosion(V(0, medium === 'air' ? 14 : medium === 'underwater' ? -12 : medium === 'ground' ? 6 : 0.3, 0), size, medium));
        break;
      case 'explosions':
        at(0, () => {
          fx.explosion(V(-24, 17, 0), 'large', 'air');
          fx.explosion(V(-2, 0.3, -1), 'large', 'surface');
          fx.explosion(V(22, -12, 0), 'large', 'underwater');
        });
        break;
      case 'splash':
        at(0, () => {
          fx.splash(V(-26, 0, 0), 0.6);
          fx.splash(V(-14, 0, 0), 2.2);
          fx.splash(V(2, 0, -1), 5);
          fx.splash(V(24, 0, -2), 12);
        });
        break;
      case 'muzzle':
        at(0, () => {
          fx.muzzleFlash(V(-24, 6, 0), tmp.set(1, 0.15, 0).normalize(), 0.6, 'bullet');
          fx.muzzleFlash(V(-10, 5, 0), tmp.set(1, 0.2, 0).normalize(), 1.4, 'shell');
          fx.muzzleFlash(V(10, 6, 0), tmp.set(-1, 0.18, 0).normalize(), 3.2, 'heavyShell');
        });
        break;
      case 'sparks':
        at(0, () => {
          for (let i = 0; i < 4; i++) fx.impactSparks(V(-18 + i * 12, 4 + i, 0), up, 0.6 + i * 0.4);
        });
        break;
      case 'launch':
        at(0, () => {
          fx.launchPuff(V(-12, 4, 0), tmp.set(0.3, 1, 0).normalize());
          fx.launchPuff(V(12, 5, 0), tmp.set(-0.8, 0.6, 0).normalize());
        });
        break;
      case 'underwater':
        at(0, () => {
          fx.underwaterBlast(V(-14, -6, 0), 1.8);
          fx.underwaterBlast(V(14, -14, 0), 3);
        });
        break;
      case 'emitters':
        at(0, () => {
          emit('fire', -30, 1, 0, 1.2);
          emit('smoke', -18, 2, 0, 1);
          emit('blackSmoke', -6, 1, 0, 1.4);
          emit('funnel', 6, 5, 0, 1);
          emit('steam', 16, 0.5, 0, 1);
          emit('bubbles', 26, -12, 0, 1);
          const g = emit('engineGlow', 30, 18, 0, 0.8);
          g.setDirection(tmp.set(-1, 0, 0));
        });
        break;
      case 'trails':
        at(0, () => {
          mover('missileTrail', -40, 8, 22, 4);
          mover('contrail', 40, 30, -14, 0);
          mover('engineGlow', 40, 30, -14, 0, 0.8);
          mover('spray', -30, 0.4, 9, 0, 0.8);
          mover('bubbles', 35, -9, -8, 0, 0.6);
        });
        break;
      case 'projectiles':
        at(0, volley);
        at(0.9, volley);
        break;
      case 'bars':
        at(0, barsDemo);
        break;
      case 'reticle':
        at(0, () => fx.setReticle(camX - 8, 9, true));
        break;
      case 'ship':
        at(0, () => {
          ship.visible = true;
          emit('fire', 0, 4.2, -2, 1);
          emit('smoke', 5, 5.2, -2, 1);
          emit('funnel', 3.2, 6.6, -2, 0.9);
          fx.explosion(V(-3, 3, -1), 'medium', 'surface');
          fx.impactSparks(V(2, 4.5, -1), up, 1);
        });
        at(1.2, () => fx.splash(V(-12, 0, 2), 5));
        break;
      case 'stress': {
        // a busy late-game frame: damaged fleet, constant fire exchange, bars on every unit
        ship.visible = true;
        at(0, () => {
          for (let i = 0; i < 12; i++) {
            emit(i % 3 === 0 ? 'blackSmoke' : 'smoke', -50 + i * 9, 3 + (i % 3), -3, 1 + (i % 4) * 0.3);
            if (i % 2 === 0) emit('fire', -50 + i * 9, 2.5, -3, 1);
            emit('funnel', -48 + i * 9, 5, -3, 0.9);
          }
          for (let i = 0; i < 4; i++) emit('bubbles', -40 + i * 25, -12, 0, 0.4);
        });
        const sizes: ExplosionSize[] = ['small', 'medium', 'large', 'huge'];
        for (let k = 0; k < 40; k++) {
          const kk = k;
          at(0.25 * k, () => {
            const r = (kk * 0.618) % 1;
            const m: FxMedium = kk % 4 === 0 ? 'air' : kk % 4 === 1 ? 'surface' : kk % 4 === 2 ? 'underwater' : 'ground';
            fx.explosion(V(-55 + r * 110, m === 'air' ? 18 : m === 'underwater' ? -12 : m === 'ground' ? 5 : 0.3, -1), sizes[kk % 4], m);
            fx.splash(V(-50 + ((kk * 0.37) % 1) * 100, 0, 1), 1 + (kk % 5));
            fx.muzzleFlash(V(-30 + (kk % 6) * 12, 5, -2), tmp.set(kk % 2 ? 1 : -1, 0.2, 0).normalize(), 1.4, 'shell');
          });
          if (k % 2 === 0) at(0.25 * k + 0.1, volley);
        }
        at(0, (t) => {
          bars.length = 0;
          for (let i = 0; i < 40; i++) bars.push({ x: camX - 60 + i * 3, y: i % 3 === 0 ? 20 : i % 3 === 1 ? 7 : -9, z: -2, frac: ((i * 0.37) % 1) * 0.9 + 0.1, team: (i % 2) as Team, width: 3 + (i % 4) });
          void t;
        });
        break;
      }
      case 'showcase':
      default: {
        ship.visible = true;
        at(0, () => {
          emit('funnel', 3.2, 6.6, -2, 0.9);
          emit('smoke', 5, 5.2, -2, 0.9);
          fx.setReticle(camX - 20, 7, true);
        });
        at(0.2, volley);
        at(0.6, () => fx.muzzleFlash(V(-0.6, 4.6, -2), tmp.set(-1, 0.15, 0).normalize(), 1.4, 'shell'));
        at(1.0, () => fx.explosion(V(-26, 18, 0), 'large', 'air'));
        at(1.6, () => fx.splash(V(-14, 0, 1), 5));
        at(2.2, () => fx.underwaterBlast(V(18, -12, 0), 2.2));
        at(2.8, () => {
          fx.explosion(V(2, 4, -1), 'medium', 'surface');
          fx.impactSparks(V(3, 4.6, -1), up, 1);
          emit('fire', 1, 4.2, -2, 1);
        });
        at(3.5, () => fx.setReticle(camX - 20, 7, false));
        at(4.2, () => fx.muzzleFlash(V(-30, 6, 0), tmp.set(1, 0.2, 0).normalize(), 3.2, 'heavyShell'));
        at(4.6, volley);
        at(5.4, () => fx.explosion(V(-16, 0.3, -1), 'huge', 'surface'));
        at(6.5, () => fx.setReticle(null, 0, true));
        at(7.0, () => fx.explosion(V(26, 9, 0), 'large', 'ground'));
        at(8.0, () => fx.launchPuff(V(-6, 4.5, -2), tmp.set(-0.2, 1, 0).normalize()));
        showcaseLen = 10;
        break;
      }
    }
  }
  setup(demo);
  barsDemo(0);

  // ── frame loop
  let simT = 0;
  let fxMs = 0;
  let projMs = 0;
  let ti = 0;
  let frames = 0;
  let loopStart = 0;
  fx.seed(1);
  engine.onFrame((f) => {
    env.update(f);
    const dt = f.dt;
    simT += dt;
    // timeline (loops in showcase)
    if (showcaseLen > 0 && simT - loopStart > showcaseLen) {
      loopStart = simT;
      ti = 0;
    }
    while (ti < timeline.length && timeline[ti].at <= simT - loopStart) timeline[ti++].fn(simT);
    for (const m of movers) {
      const t = simT;
      m.e.setPosition(tmp.set(m.x0 + m.vx * t, m.y0 + m.vy * t + (m.wave ? Math.sin(t * 2) * m.wave : 0), 0));
    }
    stepProjectiles(dt);
    const p0 = performance.now();
    fx.renderProjectiles(projs, f);
    projMs = performance.now() - p0;
    const c0 = performance.now();
    if (demo === 'bars' || demo === 'showcase' || demo === 'stress') {
      if (demo === 'bars') barsDemo(simT);
      fx.renderBars(bars);
    } else fx.renderBars([]);
    fx.update(f);
    fxMs = fxMs * 0.9 + (performance.now() - c0 + projMs) * 0.1;
    frames++;
    if (frames % 15 === 0 && hud.style.display !== 'none') {
      const s = fx.stats();
      const e = engine.stats();
      hud.textContent =
        `fx ${demo} t=${simT.toFixed(2)}  env=${q.get('env') ?? 'stub'} q=${quality.level}\n` +
        `particles alpha ${s.live.alpha}/${s.capacity.alpha}  glow ${s.live.glow}/${s.capacity.glow}  under ${s.live.under}/${s.capacity.under}  dropped ${s.dropped}\n` +
        `emitters ${s.emitters}  trails ${s.trails}  sprites ${s.sprites}  draws ${e.calls}  tris ${e.triangles}  frame ${e.frameMs.toFixed(1)} ms  fx cpu ${fxMs.toFixed(2)} ms`;
    }
  });
  W.__stats = () => ({ fx: fx.stats(), engine: engine.stats(), fxCpuMs: +fxMs.toFixed(3) });

  // build every FX pipeline behind "loading" (each draw holds one invisible instance right now)
  const tc = performance.now();
  await engine.renderer.compile(engine.scene, engine.camera, engine.hdr);
  W.__compileMs = Math.round(performance.now() - tc);

  if (tCapture >= 0) {
    // deterministic capture: fast-forward without drawing, then render a couple of frames
    const step = 1 / 60;
    const n = Math.round(tCapture / step);
    for (let i = 0; i < n; i++) engine.renderFrame(step, false);
    engine.renderFrame(step, true);
    await engine.idle();
    engine.renderFrame(0, true);
    await engine.idle();
    W.__ready = true;
  } else {
    engine.start();
    let k = 0;
    engine.onFrame(() => {
      if (++k === 4) void engine.idle().then(() => (W.__ready = true));
    });
  }
  window.addEventListener('resize', () => engine.resize(innerWidth, innerHeight));
}

/** Simple grey hull + superstructure + funnel (≈ destroyer proportions), facing −X. */
function placeholderShip(): Group {
  const root = new Group();
  const hullMat = new StandardMaterial({ color: 0x6d747b, roughness: 0.55, metalness: 0.35 });
  const deckMat = new StandardMaterial({ color: 0x4a5056, roughness: 0.8, metalness: 0.2 });
  const hull = new Mesh(new BoxGeometry(9, 1.5, 1.3), hullMat);
  hull.position.set(0, 0.25, 0);
  const bow = new Mesh(new CylinderGeometry(0.01, 0.65, 2.2, 4, 1), hullMat);
  bow.rotation.set(0, Math.PI / 4, Math.PI / 2);
  bow.scale.set(1, 1, 0.75);
  bow.position.set(5.6, 0.25, 0);
  const sup = new Mesh(new BoxGeometry(3.2, 1.4, 1.0), deckMat);
  sup.position.set(-0.4, 1.7, 0);
  const bridge = new Mesh(new BoxGeometry(1.2, 0.8, 0.9), deckMat);
  bridge.position.set(0.7, 2.7, 0);
  const funnel = new Mesh(new CylinderGeometry(0.32, 0.38, 1.4, 16), hullMat);
  funnel.position.set(-0.9, 3.0, 0);
  const mast = new Mesh(new CylinderGeometry(0.05, 0.07, 2.4, 8), deckMat);
  mast.position.set(0.3, 4.0, 0);
  for (const m of [hull, bow, sup, bridge, funnel, mast]) {
    m.castShadow = true;
    m.receiveShadow = true;
    root.add(m);
  }
  return root;
}

function instantiate(desc: ModelDesc, team: Team, lib: ModelLibrary): Group {
  const objs: Object3D[] = [];
  const root = new Group();
  desc.nodes.forEach((n) => {
    const g = new Group();
    g.position.fromArray(n.position);
    if (n.rotation) g.rotation.set(n.rotation[0], n.rotation[1], n.rotation[2]);
    for (const p of n.parts) {
      const m = new Mesh(p.geometry, lib.material(p.material, team));
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    }
    (n.parent >= 0 ? objs[n.parent] : root).add(g);
    objs.push(g);
  });
  return root;
}

// ───────────────────────────────────────────────────────────────────────────── atlas viewer

async function atlasViewer(): Promise<void> {
  const engine = await boot();
  engine.resize(innerWidth, innerHeight);
  engine.post.settings.toneMapping = 'none';
  engine.post.settings.bloom = false;
  engine.post.settings.grade = false;
  engine.post.settings.fxaa = false;
  const t0 = performance.now();
  const atlas = createSpriteAtlas(engine.renderer, num('size', 1024));
  await engine.idle();
  const ms = performance.now() - t0;
  const mat = new ShaderMaterial({
    uniforms: {
      tex: { value: atlas.texture, type: 'texture_2d' },
      mode: { value: num('mode', 0) },
      zoom: { value: num('zoom', 1) },
      off: { value: new Vector3(num('ox', 0), num('oy', 0), 0) },
    },
    attributes: ['position'],
    depthTest: false,
    depthWrite: false,
    code: /* wgsl */ `
struct VOut { @builtin(position) clip: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@location(0) position: vec3f) -> VOut {
  var o: VOut;
  o.clip = vec4f(position.xy, 0.5, 1.0);
  o.uv = vec2f(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5);
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let aspect = frame.viewport.x / frame.viewport.y;
  var uv = in.uv;
  uv.x = (uv.x - 0.5) * aspect + 0.5;
  if (uv.x < 0.0 || uv.x > 1.0) { return vec4f(0.004, 0.004, 0.005, 1.0); }
  uv = uv / material.zoom + material.off.xy;
  let t = textureSampleLevel(tex, tex_s, uv, 0.0);
  var n = vec3f(t.rg * 2.0 - 1.0, 0.0);
  n.z = sqrt(max(0.0, 1.0 - dot(n.xy, n.xy)));
  let L = normalize(vec3f(-0.5, 0.6, 0.65));
  let lit = max(dot(n, L), 0.0) * 0.85 + 0.15;
  let ck = floor(uv * 128.0);
  let chk = ((ck.x + ck.y) - 2.0 * floor((ck.x + ck.y) * 0.5)) * 0.08 + 0.18;
  let bg = vec3f(chk, chk + 0.03, chk + 0.08);
  var col: vec3f;
  if (material.mode < 0.5) { col = mix(bg, vec3f(lit) * vec3f(0.95, 0.93, 0.9), t.b); }
  else if (material.mode < 1.5) { col = vec3f(t.rg, 1.0) * t.b + bg * (1.0 - t.b); }
  else if (material.mode < 2.5) { col = vec3f(t.b); }
  else { col = vec3f(t.a); }
  let gg = fract(uv * 8.0);
  let line = step(0.996, max(gg.x, gg.y)) + step(max(gg.x, gg.y), 0.004);
  col = mix(col, vec3f(0.9, 0.2, 0.2), line * 0.6);
  // the post chain only sRGB-encodes (tone mapping off): output linear
  return vec4f(col * col, 1.0);
}`,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  engine.scene.add(quad);
  engine.renderFrame(1 / 60, true);
  await engine.idle();
  hud.textContent = `atlas ${atlas.size}px generated in ${ms.toFixed(0)} ms`;
  W.__ready = true;
}
