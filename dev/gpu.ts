/**
 * Core engine sandbox: PBR spheres (roughness × metalness grid), shadows from a sun, instanced cubes,
 * a skinned-free transparent pane, emissive bloom, default studio IBL. ?q=low|medium|high|ultra
 */
import {
  createEngine,
  StandardMaterial,
  PhysicalMaterial,
  BasicMaterial,
  SphereGeometry,
  BoxGeometry,
  PlaneGeometry,
  TorusGeometry,
  Mesh,
  InstancedMesh,
  DirectionalLight,
  HemisphereLight,
  PointLight,
  Matrix4,
  Color,
  Object3D,
  DoubleSide,
} from '../src/gpu';

const PRESETS = {
  low: { level: 'low', maxPixelRatio: 1, shadows: false, shadowMapSize: 1024, bloom: false, msaa: 0, smaa: false, grade: false },
  medium: { level: 'medium', maxPixelRatio: 1.25, shadows: true, shadowMapSize: 1024, bloom: true, msaa: 0, smaa: true, grade: true },
  high: { level: 'high', maxPixelRatio: 1.75, shadows: true, shadowMapSize: 2048, bloom: true, msaa: 4, smaa: false, grade: true },
  ultra: { level: 'ultra', maxPixelRatio: 2, shadows: true, shadowMapSize: 4096, bloom: true, msaa: 4, smaa: false, grade: true, supersample: 1.5 },
};
const q = (new URLSearchParams(location.search).get('q') ?? 'high') as keyof typeof PRESETS;
const errors: string[] = [];
(window as unknown as { __errors: string[] }).__errors = errors;
const origErr = console.error;
console.error = (...a: unknown[]) => {
  errors.push(a.map(String).join(' '));
  origErr(...a);
};

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const engine = await createEngine(canvas, { quality: PRESETS[q] ?? PRESETS.high, adaptive: false, fov: 40, onGPUError: (m) => errors.push('gpu: ' + m), onDeviceLost: (i) => errors.push('lost: ' + i.reason + ' ' + i.message) });
  const sp = new URLSearchParams(location.search);
  if (sp.has('ao')) engine.renderer.ao.enabled = sp.get('ao') !== '0';
  engine.renderer.ao.debug = sp.has('aodebug');
  for (const k of ['radius', 'intensity', 'strength'] as const) if (sp.has(k)) engine.renderer.ao[k] = Number(sp.get(k));
  const { scene, camera } = engine;
  scene.background = new Color(0x202428);
  camera.position.set(0, 9, 26);
  camera.lookAt(0, 2, 0);

  const sun = new DirectionalLight(0xfff4e0, 3.2);
  sun.position.set(30, 40, 20);
  sun.castShadow = true;
  scene.add(sun, sun.target);
  scene.add(new HemisphereLight(0x9bb6d6, 0x3a3020, 0.4));

  const ground = new Mesh(new PlaneGeometry(200, 200), new StandardMaterial({ color: 0x8a8378, roughness: 0.9 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const sphere = new SphereGeometry(0.9, 48, 32);
  for (let i = 0; i < 6; i++)
    for (let j = 0; j < 3; j++) {
      const m = new StandardMaterial({ color: j === 2 ? 0xd4a24a : 0xb83a2a, roughness: 0.05 + i * 0.19, metalness: j / 2 });
      const s = new Mesh(sphere, m);
      s.position.set(-6 + i * 2.4, 1, -2 + j * 2.4);
      s.castShadow = true;
      scene.add(s);
    }

  const glass = new PhysicalMaterial({ color: 0x223344, roughness: 0.05, metalness: 0, clearcoat: 1, transparent: true, opacity: 0.45, side: DoubleSide });
  const pane = new Mesh(new BoxGeometry(6, 3, 0.1), glass);
  pane.position.set(0, 1.5, 4);
  scene.add(pane);

  const torus = new Mesh(new TorusGeometry(1.4, 0.35, 32, 96), new StandardMaterial({ color: 0x111111, emissive: 0xff7733, emissiveIntensity: 6 }));
  torus.position.set(8, 2.4, 0);
  torus.castShadow = true;
  scene.add(torus);

  const lamp = new PointLight(0xff8844, 40, 12, 2);
  lamp.position.set(8, 2.4, 1.6);
  scene.add(lamp);

  const box = new BoxGeometry(0.6, 0.6, 0.6);
  const inst = new InstancedMesh(box, new StandardMaterial({ color: 0xffffff, roughness: 0.5 }), 400);
  const dummy = new Object3D();
  const c = new Color();
  for (let i = 0; i < 400; i++) {
    const a = i * 0.37;
    const r = 11 + (i % 20) * 0.3;
    dummy.position.set(Math.cos(a) * r, 0.3 + (i % 5) * 0.7, Math.sin(a) * r - 6);
    dummy.rotation.set(i, i * 0.5, 0);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
    inst.setColorAt(i, c.setHSL((i % 40) / 40, 0.6, 0.5));
  }
  inst.castShadow = true;
  scene.add(inst);

  const unlit = new Mesh(new BoxGeometry(1, 1, 1), new BasicMaterial({ color: 0x44ff88 }));
  unlit.position.set(-9, 0.5, 3);
  scene.add(unlit);

  engine.onFrame((f) => {
    torus.rotation.y = f.time * 0.5;
    const m = new Matrix4();
    void m;
  });
  const hud = document.getElementById('hud')!;
  engine.onFrame(() => {
    const s = engine.stats();
    hud.textContent = `${q} ${engine.fps.toFixed(0)} fps · ${s.calls} calls · ${(s.triangles / 1000).toFixed(0)}k tris · ${s.pipelines} pipelines · ${canvas.width}x${canvas.height}`;
  });
  engine.start();
  // let the harness know
  for (let i = 0; i < 3; i++) engine.renderFrame(1 / 60);
  await engine.idle();
  (window as unknown as { __ready: boolean }).__ready = true;
}

main().catch((e) => {
  errors.push(String(e?.stack ?? e));
  (window as unknown as { __ready: boolean }).__ready = true;
});
