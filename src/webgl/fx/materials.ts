/**
 * Shared FX uniforms (one set of uniform objects, referenced by every FX material) and the per-frame
 * scene-lighting probe that keeps them in sync with the environment: sun (env.sun colour × intensity,
 * env.sunDirection), image-based ambient (scene.environment PMREM sampled at max roughness, exactly
 * like MeshStandardMaterial's diffuse IBL), hemisphere / ambient lights found in the scene, and wind.
 */
import * as THREE from 'three';
import type { Environment } from '../contracts';
import type { EnvPresetId } from '../../game/ids';
import { PARTICLE_VERT, particleFrag } from './shaders';
import type { FlashLights } from './lights';

export interface FxUniforms {
  uTime: THREE.IUniform<number>;
  uWind: THREE.IUniform<THREE.Vector3>;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uSunColor: THREE.IUniform<THREE.Vector3>;
  uHemiSky: THREE.IUniform<THREE.Vector3>;
  uHemiGround: THREE.IUniform<THREE.Vector3>;
  uEnvMap: THREE.IUniform<THREE.Texture | null>;
  uEnvMaxLod: THREE.IUniform<number>;
  uEnvIntensity: THREE.IUniform<number>;
  uEnvRot: THREE.IUniform<THREE.Matrix3>;
  uFlashPos: THREE.IUniform<THREE.Vector4[]>;
  uFlashCol: THREE.IUniform<THREE.Vector3[]>;
  uWaterKd: THREE.IUniform<THREE.Vector3>;
  uWaterTint: THREE.IUniform<THREE.Vector3>;
  uAtlas: THREE.IUniform<THREE.Texture | null>;
  uFireGain: THREE.IUniform<number>;
}

export function createFxUniforms(env: Environment, lights: FlashLights, atlas: THREE.Texture): FxUniforms {
  return {
    uTime: { value: 0 },
    uWind: { value: new THREE.Vector3(-1.1, 0, -0.35) },
    // the environment's own vector (mutated in place when the preset changes)
    uSunDir: { value: env.sunDirection },
    uSunColor: { value: new THREE.Vector3(3, 3, 3) },
    uHemiSky: { value: new THREE.Vector3(0.5, 0.6, 0.8) },
    uHemiGround: { value: new THREE.Vector3(0.1, 0.12, 0.15) },
    uEnvMap: { value: null },
    uEnvMaxLod: { value: 0 },
    uEnvIntensity: { value: 0 },
    uEnvRot: { value: new THREE.Matrix3() },
    uFlashPos: { value: lights.posUniform },
    uFlashCol: { value: lights.colUniform },
    uWaterKd: { value: new THREE.Vector3(0.045, 0.016, 0.011) },
    uWaterTint: { value: new THREE.Vector3(0.45, 0.8, 0.95) },
    uAtlas: { value: atlas },
    uFireGain: { value: 1 },
  };
}

export type PoolKind = 'alpha' | 'additive' | 'under';

/** Material for a particle pool; env.fogShader uniforms are merged by reference (never cloned). */
export function createParticleMaterial(kind: PoolKind, u: FxUniforms, env: Environment): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = {};
  const envU = env.fogShader.uniforms;
  for (const k in envU) uniforms[k] = envU[k];
  const mine = u as unknown as Record<string, THREE.IUniform>;
  for (const k in mine) uniforms[k] = mine[k];
  const defines: Record<string, string> = {};
  if (kind === 'additive') defines.ADDITIVE = '';
  if (kind === 'under') defines.UNDER = '';
  const m = new THREE.ShaderMaterial({
    name: 'fx.particles.' + kind,
    vertexShader: PARTICLE_VERT,
    fragmentShader: particleFrag(env.fogShader.glsl),
    uniforms,
    defines,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: kind === 'additive' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: kind === 'additive' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
  });
  return m;
}

const WIND: Record<EnvPresetId, number> = {
  dawn: 0.9,
  noon: 1.2,
  overcast: 2.0,
  golden: 1.0,
  dusk: 0.9,
  storm: 4.2,
  night: 0.7,
};

const _e = new THREE.Euler();
const _m4 = new THREE.Matrix4();

/** Tracks scene lighting for the FX shaders. Re-scans the scene for fill lights every ~2 s (cheap). */
export class SceneLighting {
  private hemis: THREE.HemisphereLight[] = [];
  private ambients: THREE.AmbientLight[] = [];
  private scanT = -1e9;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly env: Environment,
    private readonly u: FxUniforms,
  ) {}

  private scan(): void {
    this.hemis.length = 0;
    this.ambients.length = 0;
    const hemis = this.hemis;
    const ambients = this.ambients;
    this.scene.traverse((o) => {
      if ((o as THREE.HemisphereLight).isHemisphereLight) hemis.push(o as THREE.HemisphereLight);
      else if ((o as THREE.AmbientLight).isAmbientLight) ambients.push(o as THREE.AmbientLight);
    });
  }

  update(now: number): void {
    if (now - this.scanT > 2 || now < this.scanT) {
      this.scanT = now;
      this.scan();
    }
    const u = this.u;
    const sun = this.env.sun;
    const si = sun.visible ? sun.intensity : 0;
    u.uSunColor.value.set(sun.color.r * si, sun.color.g * si, sun.color.b * si);
    if (u.uSunDir.value !== this.env.sunDirection) u.uSunDir.value = this.env.sunDirection;

    const sky = u.uHemiSky.value.set(0, 0, 0);
    const gnd = u.uHemiGround.value.set(0, 0, 0);
    for (const h of this.hemis) {
      if (!h.visible || !h.parent) continue;
      sky.x += h.color.r * h.intensity;
      sky.y += h.color.g * h.intensity;
      sky.z += h.color.b * h.intensity;
      gnd.x += h.groundColor.r * h.intensity;
      gnd.y += h.groundColor.g * h.intensity;
      gnd.z += h.groundColor.b * h.intensity;
    }
    for (const a of this.ambients) {
      if (!a.visible || !a.parent) continue;
      sky.x += a.color.r * a.intensity;
      sky.y += a.color.g * a.intensity;
      sky.z += a.color.b * a.intensity;
      gnd.x += a.color.r * a.intensity;
      gnd.y += a.color.g * a.intensity;
      gnd.z += a.color.b * a.intensity;
    }

    // image-based ambient from the scene environment (PMREM cube, or a plain cube map)
    const em = this.scene.environment as (THREE.Texture & { isPMREMTexture?: boolean; isCubeTexture?: boolean }) | null;
    if (em && (em.isPMREMTexture || em.isCubeTexture)) {
      u.uEnvMap.value = em;
      const mips = em.mipmaps ? em.mipmaps.length : 0;
      u.uEnvMaxLod.value = em.isPMREMTexture ? Math.max(0, mips - 1) : 8;
      u.uEnvIntensity.value = this.scene.environmentIntensity ?? 1;
      const r = this.scene.environmentRotation;
      _e.set(-r.x, -r.y, -r.z, r.order);
      u.uEnvRot.value.setFromMatrix4(_m4.makeRotationFromEuler(_e));
    } else {
      u.uEnvMap.value = null;
      u.uEnvIntensity.value = 0;
    }

    const w = WIND[this.env.preset] ?? 1;
    u.uWind.value.set(-0.95 * w, 0, -0.32 * w);
  }
}
