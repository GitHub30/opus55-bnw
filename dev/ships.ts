/**
 * Ship model sandbox.
 *
 *   /dev/ships.html                                 lineup of the six ships at the game framing (x, 9, 105) → (x, 9, 0)
 *   ?view=lineup&x=-30&team=mix                     pan the lineup; team 0 | 1 | mix
 *   ?view=fit                                       whole lineup (camera pulled back)
 *   ?ship=destroyer&view=close&lod=0&team=1         3/4 bow close-up (views: close | side | stern | top | bow | low)
 *   &az=35&el=12&dist=1.0&ty=0.35                   camera overrides (degrees, × ship length, × height)
 *   &q=ultra|high|medium|low  &hud=0  &table=1 (build all LODs and print a stats table)  &spin=0
 *   &env=stub  (flat stub ocean, default)  &water=0 (hide the water plane to see the underwater hull)
 *
 * Prints triangle counts and build times (HUD + console). Sets window.__ready after a few frames and
 * exposes window.__ships for --eval scripting.
 */
import * as THREE from 'three';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';
import { createModelLibrary, registeredModels, validateModel, buildModel } from '../src/render/models';
import type { ModelDesc } from '../src/render/contracts';
import type { Team, UnitTypeId } from '../src/game/ids';

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);
const SHIPS: UnitTypeId[] = ['patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier'];

const canvas = document.getElementById('c') as HTMLCanvasElement;
const quality = qualityFromUrl('ultra');
const engine = createEngine(canvas, { quality, adaptive: false });
const deps = { renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality };
const env = createStubEnvironment(deps, 'noon');
engine.resize(innerWidth, innerHeight);

// sky radiance for reflections (simple physically-plausible gradient, PMREM-filtered)
{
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
  // sun glow
  const sx = W * 0.62;
  const sy = H * 0.2;
  const rg = g.createRadialGradient(sx, sy, 0, sx, sy, 60);
  rg.addColorStop(0, 'rgba(255,250,235,1)');
  rg.addColorStop(1, 'rgba(255,250,235,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, W, H);
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  const pm = new THREE.PMREMGenerator(engine.renderer);
  engine.scene.environment = pm.fromEquirectangular(tex).texture;
  engine.scene.environmentIntensity = num('envI', 0.55);
  tex.dispose();
  pm.dispose();
}
if (q.get('water') === '0') {
  env.group.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) o.visible = false;
  });
}

const lib = createModelLibrary(deps);
const teamParam = q.get('team') ?? '0';
const lod = Math.max(0, Math.min(2, num('lod', quality.modelLod))) as 0 | 1 | 2;

interface Built {
  id: UnitTypeId;
  team: Team;
  root: THREE.Group;
  desc: ModelDesc;
  spins: { obj: THREE.Object3D; axis: THREE.Vector3; speed: number }[];
}

function instantiate(desc: ModelDesc, team: Team): Built {
  const objs: THREE.Object3D[] = [];
  const root = new THREE.Group();
  const spins: Built['spins'] = [];
  desc.nodes.forEach((n) => {
    const g = new THREE.Group();
    g.name = n.name;
    g.position.fromArray(n.position);
    if (n.rotation) g.rotation.set(n.rotation[0], n.rotation[1], n.rotation[2]);
    for (const p of n.parts) {
      const m = new THREE.Mesh(p.geometry, env.patchMaterial(lib.material(p.material, team)));
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    }
    if (n.kind === 'spin' && n.axis) spins.push({ obj: g, axis: new THREE.Vector3().fromArray(n.axis).normalize(), speed: n.spinSpeed ?? 1 });
    (n.parent >= 0 ? objs[n.parent] : root).add(g);
    objs.push(g);
  });
  return { id: desc.id, team, root, desc, spins };
}

const built: Built[] = [];
const view = q.get('view') ?? (q.has('ship') ? 'close' : 'lineup');
const list: UnitTypeId[] = q.has('ship') ? (q.get('ship')!.split(',') as UnitTypeId[]) : SHIPS.filter((s) => registeredModels().includes(s));
const lines: string[] = [];
const t0 = performance.now();
let xCursor = 0;
const gap = num('gap', 3);
const descs: ModelDesc[] = [];
for (const id of list) {
  const desc = lib.get(id, lod);
  descs.push(desc);
  const errs = validateModel(desc);
  for (const e of errs) console.error(`[ships] ${id}: ${e}`);
  lines.push(`${id.padEnd(11)} lod${lod} ${String(desc.triangles).padStart(7)} tris  ${(lib.buildTimes.get(`${id}:${lod}`) ?? 0).toFixed(0).padStart(4)} ms  nodes ${desc.nodes.length}  L ${desc.bounds.length.toFixed(2)} B ${desc.bounds.beam.toFixed(2)} H ${desc.bounds.height.toFixed(2)} T ${desc.bounds.draft.toFixed(2)}${errs.length ? '  ERR ' + errs.length : ''}`);
}
const buildMs = performance.now() - t0;
const tt = performance.now();
lib.warmMaterials();
const texMs = performance.now() - tt;

list.forEach((id, i) => {
  const team = (teamParam === 'mix' ? i % 2 : Number(teamParam) || 0) as Team;
  const b = instantiate(descs[i], team);
  if (list.length > 1) {
    const L = descs[i].bounds.length;
    b.root.position.x = xCursor + L / 2;
    xCursor += L + gap;
  }
  engine.scene.add(b.root);
  built.push(b);
});
if (list.length > 1) {
  const off = (xCursor - gap) / 2;
  for (const b of built) b.root.position.x -= off;
}

// optional full stats table (all registered models × 3 LODs, uncached builds)
if (q.get('table') === '1') {
  const rows: Record<string, unknown>[] = [];
  for (const id of registeredModels()) {
    const r: Record<string, unknown> = { id };
    const tris: number[] = [];
    for (const l of [0, 1, 2] as const) {
      const s = performance.now();
      const d = buildModel(id, l);
      const ms = performance.now() - s;
      tris.push(d.triangles);
      r[`lod${l}`] = d.triangles;
      r[`ms${l}`] = Math.round(ms);
      if (l === 0) r.errors = validateModel(d).length;
    }
    r.r1 = (tris[1] / tris[0]).toFixed(2);
    r.r2 = (tris[2] / tris[0]).toFixed(2);
    rows.push(r);
  }
  console.table(rows);
  lines.push('', ...rows.map((r) => `${String(r.id).padEnd(11)} ${String(r.lod0).padStart(7)} ${String(r.lod1).padStart(7)} ${String(r.lod2).padStart(6)}  r1 ${r.r1} r2 ${r.r2}  ms ${r.ms0}/${r.ms1}/${r.ms2}  err ${r.errors}`));
}
console.log(`[ships] built ${list.length} models in ${buildMs.toFixed(0)} ms; textures ${lib.textureMs.toFixed(0)} ms (warm ${texMs.toFixed(0)} ms)\n` + lines.join('\n'));

// ── camera
const cam = engine.camera;
function place(): void {
  const fov = num('fov', 30);
  cam.fov = fov;
  if (view === 'lineup' || view === 'fit') {
    const x = num('x', 0);
    const far = view === 'fit' ? 1.3 : 1;
    cam.position.set(x, num('cy', 9), 105 * far);
    cam.lookAt(x, num('cy', 9), 0);
  } else {
    const b = built[0];
    const d = b.desc.bounds;
    const L = d.length;
    const presets: Record<string, [number, number, number]> = {
      close: [38, 11, 0.95],
      bow: [12, 7, 0.8],
      side: [90, 4, 1.05],
      stern: [148, 12, 0.95],
      top: [60, 62, 1.0],
      low: [30, 2.5, 0.75],
    };
    const p = presets[view] ?? presets.close;
    const az = (num('az', p[0]) * Math.PI) / 180;
    const el = (num('el', p[1]) * Math.PI) / 180;
    const dist = num('dist', p[2]) * L * (30 / fov);
    const ty = num('ty', 0.3) * d.height;
    const tx = num('tx', 0) * L;
    cam.position.set(tx + Math.cos(az) * Math.cos(el) * dist, ty + Math.sin(el) * dist, Math.sin(az) * Math.cos(el) * dist);
    cam.lookAt(tx, ty, 0);
  }
  cam.near = 0.05;
  cam.far = 3000;
  cam.updateProjectionMatrix();
}
place();
engine.setExposure(num('exp', 1));

const hud = document.getElementById('hud') as HTMLElement;
if (q.get('hud') === '0') hud.classList.add('off');
hud.textContent = `${lines.join('\n')}\nbuild ${buildMs.toFixed(0)} ms · textures ${lib.textureMs.toFixed(0)} ms`;

let frames = 0;
const spin = q.get('spin') !== '0';
engine.onFrame((f) => {
  env.update(f);
  if (spin) for (const b of built) for (const s of b.spins) s.obj.quaternion.setFromAxisAngle(s.axis, f.time * s.speed);
  if (++frames === 6) (window as unknown as { __ready: boolean }).__ready = true;
  if (frames % 30 === 0 && q.get('hud') !== '0') {
    const st = engine.stats();
    hud.textContent = `${lines.join('\n')}\nbuild ${buildMs.toFixed(0)} ms · textures ${lib.textureMs.toFixed(0)} ms · draw ${st.calls} calls ${st.triangles} tris ${st.frameMs.toFixed(1)} ms`;
  }
});
window.addEventListener('resize', () => {
  engine.resize(innerWidth, innerHeight);
  place();
});
(window as unknown as { __ships: unknown }).__ships = { lib, built, descs, engine, place, THREE };
engine.start();
