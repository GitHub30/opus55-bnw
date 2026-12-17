/**
 * Minimal stand-ins used by sandbox pages so a module can be developed before the others exist.
 * NOT used by the real game.
 */
import * as THREE from 'three';
import type { EnvPresetId } from '../game/ids';
import type { Environment, FrameInfo, QualitySettings, RenderDeps } from './contracts';

/** Flat calm ocean, simple sky colour, one sun. Good enough to test models / FX in isolation. */
export function createStubEnvironment(deps: RenderDeps, preset: EnvPresetId = 'noon'): Environment {
  const group = new THREE.Group();
  group.name = 'stub-env';
  const sunDirection = new THREE.Vector3(-0.45, 0.55, 0.7).normalize();
  const sun = new THREE.DirectionalLight(0xfff1dd, 3.2);
  sun.position.copy(sunDirection).multiplyScalar(200);
  sun.castShadow = deps.quality.shadows;
  sun.shadow.mapSize.set(deps.quality.shadowMapSize, deps.quality.shadowMapSize);
  const sc = sun.shadow.camera;
  sc.left = -80; sc.right = 80; sc.top = 60; sc.bottom = -60; sc.near = 1; sc.far = 600;
  group.add(sun, sun.target);
  group.add(new THREE.HemisphereLight(0xbfd8ff, 0x1d3340, 0.9));

  deps.scene.background = new THREE.Color(0x9fc3e0);
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x0d3a52, roughness: 0.15, metalness: 0.0, transparent: true, opacity: 0.85 }),
  );
  water.receiveShadow = true;
  group.add(water);
  deps.scene.add(group);

  const fogShader = {
    uniforms: { uStubWaterY: { value: 0 } } as Record<string, THREE.IUniform>,
    glsl: /* glsl */ `
      uniform float uStubWaterY;
      float envUnderwater(vec3 worldPos) { return worldPos.y < uStubWaterY ? 1.0 : 0.0; }
      vec3 envFog(vec3 color, vec3 worldPos) {
        if (worldPos.y < uStubWaterY) return mix(color, vec3(0.02, 0.18, 0.24), 0.45);
        return color;
      }
    `,
  };

  return {
    group,
    sun,
    sunDirection,
    preset,
    exposure: 1,
    bloomStrength: 0.6,
    envMap: null,
    setPreset() {},
    setQuality(q: QualitySettings) {
      sun.castShadow = q.shadows;
    },
    update(frame: FrameInfo) {
      sun.target.position.set(frame.camera.position.x, 0, 0);
      sun.position.copy(sun.target.position).addScaledVector(sunDirection, 200);
    },
    beforeRender() {},
    waterHeight: () => 0,
    waterNormal: (_x, _z, target) => target.set(0, 1, 0),
    seabedHeight: () => -34,
    addFoam() {},
    patchMaterial: (m) => m,
    fogShader,
    dispose() {
      deps.scene.remove(group);
    },
  };
}

/** Simple orbit-ish sandbox camera controls: drag to orbit, wheel to zoom, keys 1-9 presets. */
export function attachSandboxOrbit(camera: THREE.PerspectiveCamera, dom: HTMLElement, target = new THREE.Vector3()): () => void {
  let az = 0;
  let el = 0.08;
  let dist = camera.position.distanceTo(target);
  const apply = () => {
    camera.position.set(
      target.x + dist * Math.sin(az) * Math.cos(el),
      target.y + dist * Math.sin(el),
      target.z + dist * Math.cos(az) * Math.cos(el),
    );
    camera.lookAt(target);
  };
  let dragging = false;
  let lx = 0;
  let ly = 0;
  const down = (e: PointerEvent) => {
    dragging = true;
    lx = e.clientX;
    ly = e.clientY;
  };
  const move = (e: PointerEvent) => {
    if (!dragging) return;
    az -= (e.clientX - lx) * 0.005;
    el = Math.max(-0.6, Math.min(1.4, el + (e.clientY - ly) * 0.004));
    lx = e.clientX;
    ly = e.clientY;
    apply();
  };
  const up = () => (dragging = false);
  const wheel = (e: WheelEvent) => {
    dist = Math.max(3, dist * (1 + Math.sign(e.deltaY) * 0.1));
    apply();
  };
  dom.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  dom.addEventListener('wheel', wheel, { passive: true });
  apply();
  return () => {
    dom.removeEventListener('pointerdown', down);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    dom.removeEventListener('wheel', wheel);
  };
}
