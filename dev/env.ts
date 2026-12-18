// Sandbox for the STEELWAKE environment module (src/render/env) on the WebGPU engine (src/gpu).
//
//   dev/env.html?preset=golden&q=high&x=0&t=12
//     preset  dawn|noon|overcast|golden|dusk|storm|night        (keys 1–7 switch at runtime)
//     q       low|medium|high|ultra
//     x       camera x (lane coordinate)            d   camera distance to the lane (default 150)
//     el      camera elevation in degrees (3.2)      ty  look-at height (10 = middle of the frame band)
//     t       fixed time in seconds → deterministic still frame (no animation loop)
//     ships=0 hide the placeholder props            hud=0 hide the HUD
//     fov     vertical field of view in degrees (30 = game camera; small values for close-ups)
//     test=1  numeric check: CPU waterHeight vs the GPU swell height field (read back) → window.__test
//
// Harness: window.__ready (pipelines compiled, frames rendered), window.__errors (page / GPU errors),
// window.__stats (draw calls, triangles, timings).
import {
  BoxGeometry,
  CapsuleGeometry,
  ConeGeometry,
  CylinderGeometry,
  Group,
  MathUtils,
  Mesh,
  RoundedBoxGeometry,
  StandardMaterial,
  Vector3,
  type BufferAttribute,
  type Material,
} from '../src/gpu';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import { createEnvironment } from '../src/render/env';
import { ENV_PRESETS, type EnvPresetId } from '../src/game/ids';
import { WORLD } from '../src/game/world';

const params = new URLSearchParams(location.search);
const num = (k: string, d: number) => {
  const v = params.get(k);
  return v !== null && v !== '' && Number.isFinite(+v) ? +v : d;
};
const presetParam = params.get('preset') as EnvPresetId | null;
let preset: EnvPresetId = presetParam && (ENV_PRESETS as readonly string[]).includes(presetParam) ? presetParam : 'golden';
const quality = qualityFromUrl('high');
if (params.get('bloom') === '0') quality.bloom = false;
const expOverride = params.has('exp') ? num('exp', 1) : null;
const camX = num('x', 0);
const camD = num('d', 150);
const camEl = MathUtils.degToRad(num('el', 3.2));
const camTy = num('ty', 10);
const fixedT = params.has('t') ? num('t', 0) : null;
const showShips = params.get('ships') !== '0';
const showHud = params.get('hud') !== '0';

const errors: string[] = [];
const W = window as unknown as Record<string, unknown> & { __errors: string[]; __ready: boolean };
W.__errors = errors;
const origErr = console.error;
console.error = (...a: unknown[]) => {
  errors.push(a.map(String).join(' '));
  origErr(...a);
};
window.addEventListener('error', (e) => errors.push('pageerror: ' + e.message));
window.addEventListener('unhandledrejection', (e) => errors.push('rejection: ' + String((e.reason as Error)?.stack ?? e.reason)));

/** IEEE half → float. */
function half(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const hud = document.getElementById('hud') as HTMLElement;
  const engine = await createEngine(canvas, {
    quality,
    adaptive: false,
    fov: num('fov', 30),
    onGPUError: (m) => errors.push('gpu: ' + m),
    onDeviceLost: (i) => errors.push('lost: ' + i.reason + ' ' + i.message),
  });
  engine.resize(innerWidth, innerHeight);
  const { renderer, scene, camera } = engine;
  camera.near = 0.5;
  camera.far = 24000;

  function placeCamera(): void {
    camera.position.set(camX, camTy + Math.sin(camEl) * camD, Math.cos(camEl) * camD);
    camera.lookAt(camX, camTy, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }
  placeCamera();

  const t0 = performance.now();
  const env = createEnvironment({ renderer, scene, camera, quality }, preset);
  const createMs = performance.now() - t0;
  env.setViewSize(canvas.width, canvas.height);

  function applyLook(): void {
    engine.setExposure(expOverride ?? env.exposure);
    engine.setBloom(env.bloomStrength);
  }
  applyLook();

  // ───────────────────────────────────────────── placeholder props (plain engine materials: env is built in)
  const props = new Group();
  props.visible = showShips;
  scene.add(props);
  const mat = (color: number, roughness: number, metalness = 0.2) => new StandardMaterial({ color, roughness, metalness });
  const hullMat = mat(0x5f6870, 0.55, 0.35);
  const deckMat = mat(0x3b3f44, 0.8, 0.1);
  const superMat = mat(0x9aa3ab, 0.5, 0.25);
  const darkMat = mat(0x24282c, 0.6, 0.3);
  const emberMat = mat(0x6e5a4e, 0.55, 0.3);

  interface Ship {
    root: Group;
    x: number;
    z: number;
    v: number;
    len: number;
    beam: number;
    pitch: number;
    roll: number;
    y: number;
  }
  const ships: Ship[] = [];

  function makeShip(len: number, beam: number, hull: Material): Group {
    const g = new Group();
    const free = 2.2;
    const draft = 1.6;
    const h = new Mesh(new RoundedBoxGeometry(len, free + draft, beam, 4, Math.min(beam, free + draft) * 0.3), hull);
    h.position.y = (free - draft) / 2;
    const bow = new Mesh(new ConeGeometry(beam * 0.5, len * 0.22, 4, 1), hull);
    bow.rotation.z = -Math.PI / 2;
    bow.rotation.x = Math.PI / 4;
    bow.scale.set(1, 1, (free + draft) / beam);
    bow.position.set(len / 2 + len * 0.1, (free - draft) / 2, 0);
    const deck = new Mesh(new RoundedBoxGeometry(len * 0.96, 0.25, beam * 0.92, 2, 0.1), deckMat);
    deck.position.y = free;
    const sup = new Mesh(new RoundedBoxGeometry(len * 0.3, 2.6, beam * 0.62, 3, 0.25), superMat);
    sup.position.set(-len * 0.05, free + 1.3, 0);
    const bridge = new Mesh(new RoundedBoxGeometry(len * 0.14, 1.6, beam * 0.7, 3, 0.2), superMat);
    bridge.position.set(len * 0.06, free + 3.3, 0);
    const funnel = new Mesh(new CylinderGeometry(0.55, 0.7, 2.6, 20), darkMat);
    funnel.position.set(-len * 0.12, free + 3.6, 0);
    const mast = new Mesh(new CylinderGeometry(0.08, 0.12, 5.5, 8), darkMat);
    mast.position.set(len * 0.02, free + 5.4, 0);
    const turret = new Mesh(new RoundedBoxGeometry(2.4, 1.0, 1.9, 3, 0.3), superMat);
    turret.position.set(len * 0.3, free + 0.6, 0);
    const barrel = new Mesh(new CylinderGeometry(0.12, 0.14, 2.6, 10), darkMat);
    barrel.rotation.z = Math.PI / 2 - 0.12;
    barrel.position.set(len * 0.3 + 1.8, free + 0.85, 0);
    g.add(h, bow, deck, sup, bridge, funnel, mast, turret, barrel);
    g.traverse((o) => {
      if ((o as Mesh).isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    return g;
  }

  const shipSpecs: [number, number, number, number, Material][] = [
    // x, z, speed, length, material
    [-150, -5, 5.5, 24, hullMat],
    [-70, 1, 4.0, 18, hullMat],
    [-12, -2, 6.5, 14, hullMat],
    [48, -6, -4.5, 26, emberMat],
    [110, 0, -5.0, 20, emberMat],
    [176, -3, -3.5, 22, emberMat],
  ];
  for (const [x, z, v, len, m] of shipSpecs) {
    const root = makeShip(len, len * 0.16, m);
    if (v < 0) root.rotation.y = Math.PI;
    props.add(root);
    ships.push({ root, x, z, v, len, beam: len * 0.16, pitch: 0, roll: 0, y: 0 });
  }

  // submarine at y = -10
  const sub = new Group();
  {
    const body = new Mesh(new CapsuleGeometry(1.7, 20, 10, 28), darkMat);
    body.rotation.z = Math.PI / 2;
    const sail = new Mesh(new RoundedBoxGeometry(3.4, 3.0, 1.1, 3, 0.4), darkMat);
    sail.position.set(3, 2.6, 0);
    const fin = new Mesh(new RoundedBoxGeometry(1.4, 0.2, 5, 2, 0.08), darkMat);
    fin.position.set(-10, 0, 0);
    sub.add(body, sail, fin);
    sub.traverse((o) => {
      if ((o as Mesh).isMesh) o.castShadow = o.receiveShadow = true;
    });
    sub.position.set(20, -10, -3);
    props.add(sub);
  }

  // cliff-like block near x = -310 (shoreline foam + underwater tint check)
  {
    const g = new BoxGeometry(140, 72, 62, 56, 30, 24);
    g.translate(-377, -6, -19);
    const p = g.getAttribute('position') as BufferAttribute;
    const v = new Vector3();
    const n = (x: number, y: number, z: number) =>
      Math.sin(x * 0.21 + y * 0.13) * 0.5 + Math.sin(y * 0.37 - z * 0.23 + 1.7) * 0.35 + Math.sin(x * 0.71 + z * 0.53) * 0.2 + Math.sin(y * 1.3 + x * 0.9) * 0.1;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      if (v.x > -310) v.x += n(v.x, v.y, v.z) * 3.2 - 1.5 + Math.max(0, -v.y - 10) * 0.35;
      if (v.y > 25) v.y += n(v.z, v.x, v.y) * 1.6;
      v.z = Math.min(v.z, WORLD.zFront - 0.02);
      p.setXYZ(i, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
    const cliff = new Mesh(g, mat(0x7d7466, 0.92, 0.0));
    cliff.castShadow = cliff.receiveShadow = true;
    props.add(cliff);
  }

  // ───────────────────────────────────────────── frame callbacks
  let envUpdateMs = 0;
  let envBeforeMs = 0;
  engine.onFrame((f) => {
    const a = performance.now();
    env.update(f);
    envUpdateMs = envUpdateMs * 0.9 + (performance.now() - a) * 0.1;
  });
  const nrm = new Vector3();
  engine.onFrame((f) => {
    for (const s of ships) {
      s.x += s.v * f.dt;
      if (s.x > 260) s.x -= 520;
      if (s.x < -260) s.x += 520;
      const dir = Math.sign(s.v);
      const hb = env.waterHeight(s.x + dir * s.len * 0.45, s.z);
      const hs = env.waterHeight(s.x - dir * s.len * 0.45, s.z);
      const hp = env.waterHeight(s.x, s.z - s.beam * 0.5);
      const hq = env.waterHeight(s.x, s.z + s.beam * 0.5);
      const hc = env.waterHeight(s.x, s.z);
      const k = 1 - Math.exp(-f.dt * 3);
      s.y += ((hb + hs + hp + hq + hc * 2) / 6 - s.y) * (f.dt > 0 ? k : 1);
      s.pitch += (Math.atan2(hb - hs, s.len * 0.9) - s.pitch) * (f.dt > 0 ? k : 1);
      s.roll += (Math.atan2(hp - hq, s.beam) - s.roll) * (f.dt > 0 ? k : 1);
      s.root.position.set(s.x, s.y, s.z);
      s.root.rotation.set(s.roll * dir, dir > 0 ? 0 : Math.PI, s.pitch);
      // wakes: stern + bow, as the integration does
      const sp = Math.min(1, Math.abs(s.v) / 6);
      env.addFoam(s.x - dir * s.len * 0.52, s.z, s.beam * 0.75, 0.22 * sp);
      env.addFoam(s.x + dir * s.len * 0.55, s.z, s.beam * 0.55, 0.16 * sp);
    }
    sub.position.x = 20 + Math.sin(f.time * 0.05) * 30;
    sub.position.y = -10 + Math.sin(f.time * 0.4) * 0.15;
    env.waterNormal(0, 0, nrm);
  });
  engine.onBeforeRender((r, s, c) => {
    const a = performance.now();
    env.setViewSize(canvas.width, canvas.height);
    env.beforeRender(r, s, c);
    envBeforeMs = envBeforeMs * 0.9 + (performance.now() - a) * 0.1;
  });

  // ───────────────────────────────────────────── HUD / keys
  let frames = 0;
  let lastHud = 0;
  function updateHud(): void {
    if (!showHud) {
      hud.textContent = '';
      return;
    }
    const st = engine.stats();
    hud.textContent = [
      `env sandbox  preset=${env.preset} (1-7)  q=${quality.level}  x=${camX} d=${camD}`,
      `exposure=${env.exposure.toFixed(2)} bloom=${env.bloomStrength.toFixed(2)}  create=${createMs.toFixed(0)}ms  update=${envUpdateMs.toFixed(2)}ms beforeRender=${envBeforeMs.toFixed(2)}ms`,
      `calls=${st.calls} tris=${st.triangles} cpu=${st.frameMs.toFixed(1)}ms fps=${engine.fps.toFixed(0)} pipelines=${st.pipelines}`,
      `waterHeight(0,0)=${env.waterHeight(0, 0).toFixed(3)} seabed(0)=${env.seabedHeight(0).toFixed(2)} seabed(-300)=${env.seabedHeight(-300).toFixed(2)}`,
    ].join('\n');
  }
  addEventListener('keydown', (e) => {
    const i = Number(e.key) - 1;
    if (i >= 0 && i < ENV_PRESETS.length) {
      preset = ENV_PRESETS[i];
      env.setPreset(preset);
      applyLook();
    }
  });
  addEventListener('resize', () => {
    engine.resize(innerWidth, innerHeight);
    placeCamera();
  });

  W.__env = env;
  W.__engine = engine;
  const stats = () => ({
    ...engine.stats(),
    createMs: +createMs.toFixed(1),
    compileMs: +compileMs.toFixed(1),
    envUpdateMs: +envUpdateMs.toFixed(3),
    envBeforeMs: +envBeforeMs.toFixed(3),
    preset: env.preset,
    quality: quality.level,
    maxSampledTextures: renderer.device.limits.maxSampledTexturesPerShaderStage,
  });

  /** CPU waterHeight vs the GPU swell height field (read back): the two must be the same function. */
  async function heightTest(): Promise<unknown> {
    const hf = env.internals.heightField;
    const rt = hf.target;
    const bytes = await renderer.readPixels(rt);
    const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    const nx = rt.width;
    const nz = rt.height;
    const r = hf.rect;
    let maxErr = 0;
    let sumErr = 0;
    let maxH = 0;
    let n = 0;
    let worst = [0, 0, 0, 0];
    for (let j = 0; j < nz; j += 3) {
      for (let i = 0; i < nx; i += 7) {
        const x = r.x + ((i + 0.5) / nx) / r.z;
        const z = r.y + ((j + 0.5) / nz) / r.w;
        const g = half(u16[(j * nx + i) * 4]);
        const c = env.waterHeight(x, z);
        const e = Math.abs(g - c);
        // half-float storage: quantisation step grows with |h|
        if (e > maxErr) {
          maxErr = e;
          worst = [x, z, c, g];
        }
        sumErr += e;
        maxH = Math.max(maxH, Math.abs(c));
        n++;
      }
    }
    return {
      samples: n,
      maxAbsErr: +maxErr.toPrecision(3),
      meanAbsErr: +(sumErr / n).toPrecision(3),
      maxAbsHeight: +maxH.toFixed(3),
      halfStepAtMax: +(Math.pow(2, Math.floor(Math.log2(Math.max(maxH, 1e-6))) - 10)).toPrecision(3),
      worst: worst.map((v) => +v.toFixed(4)),
    };
  }

  // compile every pipeline behind "loading" (like the game's warm-up)
  const tC = performance.now();
  scene.updateMatrixWorld();
  env.update({ time: 0, dt: 0, camera });
  await renderer.compile(scene, camera, engine.hdr);
  const compileMs = performance.now() - tC;

  if (fixedT !== null) {
    // deterministic still: fast-forward the simulation clock without drawing, then draw at that instant
    let t = 0;
    while (t < fixedT - 1e-9) {
      const dt = Math.min(0.1, fixedT - t);
      // the last second is drawn so the temporal passes (clouds, foam) converge
      engine.renderFrame(dt, fixedT - t <= 1.0);
      t += dt;
    }
    for (let i = 0; i < 8; i++) engine.renderFrame(0, true);
    await engine.idle();
    updateHud();
    if (params.get('test') === '1') W.__test = await heightTest();
    W.__stats = stats();
    W.__ready = true;
  } else {
    engine.onFrame((f) => {
      frames++;
      if (frames === 8) {
        void engine.idle().then(async () => {
          if (params.get('test') === '1') W.__test = await heightTest();
          W.__stats = stats();
          W.__ready = true;
        });
      }
      if (f.time - lastHud > 0.25) {
        lastHud = f.time;
        updateHud();
        W.__stats = stats();
      }
    });
    engine.start();
  }
}

main().catch((e) => {
  errors.push(String((e as Error)?.stack ?? e));
  W.__ready = true;
});
