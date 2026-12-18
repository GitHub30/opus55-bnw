// Sandbox template: copy this pattern for your module (dev/<name>.html + dev/<name>.ts).
import { BoxGeometry, Mesh, StandardMaterial } from '../src/gpu';
import { createEngine, qualityFromUrl } from '../src/render/engine';
import { createStubEnvironment } from '../src/render/stubs';

const errors: string[] = [];
(window as unknown as { __errors: string[] }).__errors = errors;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const quality = qualityFromUrl('high');
  const engine = await createEngine(canvas, { quality, adaptive: false, onGPUError: (m) => errors.push('gpu: ' + m) });
  const env = createStubEnvironment({ renderer: engine.renderer, scene: engine.scene, camera: engine.camera, quality }, 'noon');
  const box = new Mesh(new BoxGeometry(10, 4, 3), new StandardMaterial({ color: 0x8899aa, roughness: 0.5, metalness: 0.3 }));
  box.position.y = 1;
  box.castShadow = true;
  engine.scene.add(box);
  let frames = 0;
  engine.onFrame((f) => {
    env.update(f);
    box.rotation.y += f.dt * 0.4;
    if (++frames === 5) (window as unknown as { __ready: boolean }).__ready = true;
    (document.getElementById('hud') as HTMLElement).textContent = JSON.stringify(engine.stats());
  });
  window.addEventListener('resize', () => engine.resize(innerWidth, innerHeight));
  engine.resize(innerWidth, innerHeight);
  engine.start();
}
main().catch((e) => {
  errors.push(String(e));
  (window as unknown as { __ready: boolean }).__ready = true;
});
