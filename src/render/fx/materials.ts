/**
 * Shared FX uniforms (one set of `{ value }` objects referenced by every FX material, re-read each draw)
 * and the particle-pool material factory.
 *
 * Scene lighting needs no CPU probe any more: the particle shaders read the sun, shadow cascades, sky SH
 * irradiance, hemisphere/ambient and point lights straight from the engine's per-view Frame uniforms, and
 * the environment's WGSL chunk (envFog / envUnderwater / envSunVisibility / envModulateLighting) is
 * compiled into every shader. Only the fx clock, wind and a few gains live here.
 */
import { AddEquation, CustomBlending, OneFactor, OneMinusSrcAlphaFactor, ShaderMaterial, Vector3 } from '../../gpu';
import type { Texture, UniformValue } from '../../gpu';
import type { Environment } from '../contracts';
import type { EnvPresetId } from '../../game/ids';
import { PARTICLE_WGSL } from './shaders';

export interface FxUniforms {
  /** fx clock (s): particles store absolute birth times in this clock. */
  time: { value: number };
  wind: { value: Vector3 };
  /** Blackbody radiance multiplier. */
  fireGain: { value: number };
  /** Soft-particle distance multiplier (0 disables the depth fade). */
  softness: { value: number };
  atlas: { value: Texture; type: 'texture_2d' };
}

export function createFxUniforms(atlas: Texture): FxUniforms {
  return {
    time: { value: 0 },
    wind: { value: new Vector3(-1.1, 0, -0.35) },
    fireGain: { value: 1 },
    softness: { value: 1 },
    atlas: { value: atlas, type: 'texture_2d' },
  };
}

export type PoolKind = 'alpha' | 'additive' | 'under';

/** Spawn attributes (8 × vec4) after the quad position. */
export const PARTICLE_ATTRIBUTES = ['position', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];

/** Material for a particle pool. Premultiplied output: (one, one-minus-src-alpha) or additive (one, one). */
export function createParticleMaterial(kind: PoolKind, u: FxUniforms): ShaderMaterial {
  const uniforms: Record<string, UniformValue> = {
    time: u.time,
    fireGain: u.fireGain,
    softness: u.softness,
    wind: u.wind,
    fxAtlas: u.atlas,
  };
  const defines: Record<string, number> = {};
  if (kind === 'additive') defines.ADDITIVE = 1;
  if (kind === 'under') defines.UNDER = 1;
  const add = kind === 'additive';
  return new ShaderMaterial({
    name: 'fx.particles.' + kind,
    code: PARTICLE_WGSL,
    uniforms,
    attributes: PARTICLE_ATTRIBUTES,
    defines,
    lit: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: CustomBlending,
    blendEquation: AddEquation,
    blendSrc: OneFactor,
    blendDst: add ? OneFactor : OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: add ? OneFactor : OneMinusSrcAlphaFactor,
  });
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

/** Per-frame update of the shared uniforms that depend on the environment. */
export function updateFxUniforms(u: FxUniforms, env: Environment, now: number): void {
  u.time.value = now;
  const w = WIND[env.preset] ?? 1;
  u.wind.value.set(-0.95 * w, 0, -0.32 * w);
}
