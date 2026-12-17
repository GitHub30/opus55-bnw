// Sandbox for the STEELWAKE environment module (src/render/env).
//
//   dev/env.html?preset=golden&q=high&x=0&t=12
//     preset  dawn|noon|overcast|golden|dusk|storm|night        (keys 1–7 switch at runtime)
//     q       low|medium|high|ultra
//     x       camera x (lane coordinate)            d   camera distance to the lane (default 150)
//     el      camera elevation in degrees (3.2)      ty  look-at height (10 = middle of the frame band)
//     t       fixed time in seconds → deterministic still frame (no animation loop)
//     ships=0 hide the placeholder props            hud=0 hide the HUD
//     gpu=1   GPU frame timing (EXT_disjoint_timer_query_webgl2, live mode only)
//     fov     vertical field of view in degrees (30 = game camera; small values for close-ups)
//     wire=0  do not wire env.beforeRender (exercises the module's scene.onBeforeRender safety net)
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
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
const camEl = THREE.MathUtils.degToRad(num('el', 3.2));
const camTy = num('ty', 10);
const fixedT = params.has('t') ? num('t', 0) : null;
const showShips = params.get('ships') !== '0';
const showHud = params.get('hud') !== '0';

const canvas = document.getElementById('c') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLElement;
const engine = createEngine(canvas, { quality, adaptive: false, fov: num('fov', 30) });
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

function applyLook(): void {
  scene.environment = env.envMap;
  engine.setExposure(expOverride ?? env.exposure);
  engine.setBloom(env.bloomStrength);
}
applyLook();

// ───────────────────────────────────────────── placeholder props (patched built-in materials)
const props = new THREE.Group();
props.visible = showShips;
scene.add(props);
const mat = (color: number, roughness: number, metalness = 0.2) =>
  env.patchMaterial(new THREE.MeshStandardMaterial({ color, roughness, metalness }));
const hullMat = mat(0x5f6870, 0.55, 0.35);
const deckMat = mat(0x3b3f44, 0.8, 0.1);
const superMat = mat(0x9aa3ab, 0.5, 0.25);
const darkMat = mat(0x24282c, 0.6, 0.3);
const emberMat = mat(0x6e5a4e, 0.55, 0.3);

interface Ship {
  root: THREE.Group;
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

function makeShip(len: number, beam: number, hull: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const free = 2.2;
  const draft = 1.6;
  const h = new THREE.Mesh(new RoundedBoxGeometry(len, free + draft, beam, 4, Math.min(beam, free + draft) * 0.3), hull);
  h.position.y = (free - draft) / 2;
  const bow = new THREE.Mesh(new THREE.ConeGeometry(beam * 0.5, len * 0.22, 4, 1), hull);
  bow.rotation.z = -Math.PI / 2;
  bow.rotation.x = Math.PI / 4;
  bow.scale.set(1, 1, (free + draft) / beam);
  bow.position.set(len / 2 + len * 0.1, (free - draft) / 2, 0);
  const deck = new THREE.Mesh(new RoundedBoxGeometry(len * 0.96, 0.25, beam * 0.92, 2, 0.1), deckMat);
  deck.position.y = free;
  const sup = new THREE.Mesh(new RoundedBoxGeometry(len * 0.3, 2.6, beam * 0.62, 3, 0.25), superMat);
  sup.position.set(-len * 0.05, free + 1.3, 0);
  const bridge = new THREE.Mesh(new RoundedBoxGeometry(len * 0.14, 1.6, beam * 0.7, 3, 0.2), superMat);
  bridge.position.set(len * 0.06, free + 3.3, 0);
  const funnel = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.7, 2.6, 20), darkMat);
  funnel.position.set(-len * 0.12, free + 3.6, 0);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.12, 5.5, 8), darkMat);
  mast.position.set(len * 0.02, free + 5.4, 0);
  const turret = new THREE.Mesh(new RoundedBoxGeometry(2.4, 1.0, 1.9, 3, 0.3), superMat);
  turret.position.set(len * 0.3, free + 0.6, 0);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 2.6, 10), darkMat);
  barrel.rotation.z = Math.PI / 2 - 0.12;
  barrel.position.set(len * 0.3 + 1.8, free + 0.85, 0);
  g.add(h, bow, deck, sup, bridge, funnel, mast, turret, barrel);
  g.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  return g;
}

const shipSpecs: [number, number, number, number, THREE.Material][] = [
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
const sub = new THREE.Group();
{
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(1.7, 20, 10, 28), darkMat);
  body.rotation.z = Math.PI / 2;
  const sail = new THREE.Mesh(new RoundedBoxGeometry(3.4, 3.0, 1.1, 3, 0.4), darkMat);
  sail.position.set(3, 2.6, 0);
  const fin = new THREE.Mesh(new RoundedBoxGeometry(1.4, 0.2, 5, 2, 0.08), darkMat);
  fin.position.set(-10, 0, 0);
  sub.add(body, sail, fin);
  sub.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true;
  });
  sub.position.set(20, -10, -3);
  props.add(sub);
}

// cliff-like block near x = -310 (shoreline foam + underwater tint check)
{
  const g = new THREE.BoxGeometry(140, 72, 62, 56, 30, 24);
  g.translate(-377, -6, -19);
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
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
  const cliff = new THREE.Mesh(g, mat(0x7d7466, 0.92, 0.0));
  cliff.castShadow = cliff.receiveShadow = true;
  props.add(cliff);
}

// ───────────────────────────────────────────── frame callbacks
let gpuMs = 0;
const gpu = params.get('gpu') === '1' && fixedT === null ? setupGpuTimer() : null;
engine.onFrame((f) => {
  gpu?.end();
  env.update(f);
});
const nrm = new THREE.Vector3();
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
engine.onBeforeRender(() => gpu?.begin());
if (params.get('wire') !== '0') engine.onBeforeRender((r, s, c) => env.beforeRender(r, s, c));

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
    `exposure=${env.exposure.toFixed(2)} bloom=${env.bloomStrength.toFixed(2)}  create=${createMs.toFixed(0)}ms`,
    `calls=${st.calls} tris=${st.triangles} cpu=${st.frameMs.toFixed(1)}ms fps=${engine.fps.toFixed(0)}${gpu ? ` gpu=${gpuMs.toFixed(2)}ms` : ''}`,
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

const w = window as unknown as Record<string, unknown> & { __ready?: boolean };
w.__env = env;
w.__engine = engine;
w.__THREE = THREE;
// HDR probe: linear scene radiance (before exposure / tone mapping) at canvas pixels
w.__probe = (pts: [number, number][]) => {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.FloatType, depthBuffer: true });
  env.beforeRender(renderer, scene, camera);
  renderer.setRenderTarget(rt);
  renderer.render(scene, camera);
  const buf = new Float32Array(4);
  const out = pts.map(([x, y]) => {
    renderer.readRenderTargetPixels(rt, x, size.y - 1 - y, 1, 1, buf);
    return [buf[0], buf[1], buf[2]].map((v) => +v.toFixed(3));
  });
  renderer.setRenderTarget(null);
  rt.dispose();
  return out;
};
w.__envStats = () => ({ ...engine.stats(), createMs, gpuMs, preset: env.preset, quality: quality.level });

if (fixedT !== null) {
  // deterministic still: fast-forward the simulation clock without drawing, then draw at that instant
  let t = 0;
  while (t < fixedT - 1e-9) {
    const dt = Math.min(0.1, fixedT - t);
    engine.renderFrame(dt, false);
    t += dt;
  }
  for (let i = 0; i < 4; i++) engine.renderFrame(0, true);
  updateHud();
  w.__ready = true;
} else {
  engine.onFrame((f) => {
    frames++;
    if (frames === 8) w.__ready = true;
    if (f.time - lastHud > 0.25) {
      lastHud = f.time;
      updateHud();
    }
  });
  engine.start();
}

function setupGpuTimer() {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  if (!ext) return null;
  let active: WebGLQuery | null = null;
  const pending: WebGLQuery[] = [];
  return {
    begin() {
      if (active) return;
      active = gl.createQuery();
      if (active) gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
    },
    end() {
      if (active) {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        pending.push(active);
        active = null;
      }
      while (pending.length) {
        const q = pending[0];
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
        const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
        if (!disjoint) gpuMs = gpuMs * 0.9 + (ns / 1e6) * 0.1;
        gl.deleteQuery(q);
        pending.shift();
      }
    },
  };
}
