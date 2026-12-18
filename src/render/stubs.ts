/**
 * Minimal stand-ins used by sandbox pages so a module can be developed before the others exist.
 * NOT used by the real game.
 */
import * as THREE from '../gpu';
import type { EnvPresetId } from '../game/ids';
import type { Environment, FrameInfo, QualitySettings, RenderDeps } from './contracts';

/** Stub optics: studio-like sky gradient, flat sea at y = 0 with simple underwater tint and extinction. */
const STUB_ENV_WGSL = /* wgsl */ `
fn envSkyRadiance(dir: vec3f) -> vec3f {
  let t = clamp(dir.y, -1.0, 1.0);
  let zenith = vec3f(0.18, 0.36, 0.72);
  let horizon = vec3f(0.62, 0.74, 0.86);
  let ground = vec3f(0.05, 0.12, 0.16);
  var c = select(mix(horizon, ground, saturate(-t * 4.0)), mix(horizon, zenith, pow(saturate(t), 0.6)), t >= 0.0);
  let sd = max(dot(dir, env.sunDir.xyz), 0.0);
  c += vec3f(1.0, 0.95, 0.85) * (pow(sd, 900.0) * 60.0 + pow(sd, 12.0) * 0.35);
  return c * env.sunDir.w;
}
fn envSunVisibility(worldPos: vec3f) -> vec3f {
  return select(vec3f(1.0), exp(-vec3f(0.30, 0.09, 0.06) * (env.waterY - worldPos.y)), worldPos.y < env.waterY);
}
fn envModulateLighting(worldPos: vec3f, N: vec3f, t: ptr<function, LightingTerms>) {
  if (worldPos.y < env.waterY) {
    let k = exp(-vec3f(0.22, 0.07, 0.05) * (env.waterY - worldPos.y));
    (*t).indirectDiffuse *= k;
    (*t).indirectSpecular *= k;
  }
}
fn envUnderwater(worldPos: vec3f) -> f32 { return select(0.0, 1.0, worldPos.y < env.waterY); }
fn envFog(color: vec3f, worldPos: vec3f) -> vec3f {
  if (worldPos.y < env.waterY) { return mix(color, vec3f(0.02, 0.18, 0.24), 0.45); }
  let d = distance(worldPos, frame.cameraPos.xyz);
  return mix(color, vec3f(0.55, 0.66, 0.78) * env.sunDir.w, 1.0 - exp(-d * 0.00018));
}
`;

/** Flat calm ocean, simple sky colour, one sun. Good enough to test models / FX in isolation. */
export function createStubEnvironment(deps: RenderDeps, preset: EnvPresetId = 'noon'): Environment {
  const group = new THREE.Group();
  group.name = 'stub-env';
  const sunDirection = new THREE.Vector3(-0.45, 0.55, 0.7).normalize();
  const sun = new THREE.DirectionalLight(0xfff1dd, 3.2);
  sun.position.copy(sunDirection).multiplyScalar(200);
  sun.castShadow = deps.quality.shadows;
  group.add(sun, sun.target);
  group.add(new THREE.HemisphereLight(0xbfd8ff, 0x1d3340, 0.9));

  deps.scene.background = new THREE.Color(0x9fc3e0);
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2),
    new THREE.StandardMaterial({ color: 0x0d3a52, roughness: 0.15, metalness: 0.0, transparent: true, opacity: 0.85 }),
  );
  water.receiveShadow = true;
  group.add(water);
  deps.scene.add(group);

  const shader: THREE.EnvironmentShader = {
    functions: STUB_ENV_WGSL,
    uniforms: {
      sunDir: { value: new THREE.Vector4(sunDirection.x, sunDirection.y, sunDirection.z, 1) },
      waterY: { value: 0 },
    },
  };
  deps.renderer.setEnvironment(shader);

  return {
    group,
    sun,
    sunDirection,
    preset,
    exposure: 1,
    bloomStrength: 0.6,
    shader,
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
    dispose() {
      deps.scene.remove(group);
      deps.renderer.setEnvironment(null);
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
