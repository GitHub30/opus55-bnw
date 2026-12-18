/**
 * Per-fortress material set (one instance per fortress: uniforms such as damage differ per team).
 * Every material created here is listed in `all` (FortressVisual.materials()).
 */
import { Color, DoubleSide, type Material, type StandardMaterial } from '../../gpu';
import type { Team } from '../../game/ids';
import { makeBeamMaterial, makeFortMaterial, makeLightMaterial, type FortUniforms, type MatQuality } from './materials';
import type { FortressTextures } from './textures';
import { flagTextureHeight, nationalFlagTexture } from './flags';

export type MatKey =
  | 'rock'
  | 'concrete'
  | 'paint'
  | 'steel'
  | 'galv'
  | 'accent'
  | 'plain'
  | 'asphalt'
  | 'glass'
  | 'lights'
  | 'beams'
  | 'kelp'
  | 'rigPaint'
  | 'rigSteel'
  | 'rigPlain';

export interface MaterialSet {
  get(k: MatKey): Material;
  flag: StandardMaterial;
  all: Material[];
  team: Team;
  paint: Color;
  accent: Color;
}

/** Livery: Azure = cool haze grey + teal; Ember = warm dark gunmetal + amber. */
export const LIVERY = {
  0: { paint: 0x8a949c, accent: 0x1fb5a2, concrete: 0xa29f98 },
  1: { paint: 0x4a4744, accent: 0xe08a12, concrete: 0x968f86 },
} as const;

export function createMaterialSet(u: FortUniforms, tex: FortressTextures, team: Team, lod: 0 | 1 | 2 = 0, mq: MatQuality = { detail: false }): MaterialSet {
  const L = LIVERY[team];
  const map = new Map<MatKey, Material>();
  const all: Material[] = [];
  const reg = (k: MatKey, m: Material) => {
    map.set(k, m);
    all.push(m);
  };
  reg(
    'rock',
    makeFortMaterial(u, {
      name: 'fortress.rock',
      surface: tex.rock,
      ground: tex.ground,
      scale: 1 / 9,
      normal: 1.0,
      color: 0xffffff,
      roughness: 1.0,
      metalness: 0,
      rock: true,
      marine: true,
      grass: new Color().setRGB(0.064, 0.072, 0.036),
      envMapIntensity: 0.9,
    }, mq),
  );
  reg(
    'concrete',
    makeFortMaterial(u, {
      name: 'fortress.concrete',
      surface: tex.concrete,
      scale: 1 / 7,
      normal: 0.9,
      color: L.concrete,
      roughness: 1.0,
      metalness: 0,
      marine: true,
      envMapIntensity: 0.9,
    }, mq),
  );
  reg(
    'asphalt',
    makeFortMaterial(u, {
      name: 'fortress.asphalt',
      surface: tex.concrete,
      scale: 1 / 5,
      normal: 0.5,
      color: 0x34383a,
      roughness: 1.0,
      metalness: 0,
      envMapIntensity: 0.7,
    }, mq),
  );
  reg(
    'paint',
    makeFortMaterial(u, {
      name: 'fortress.paint',
      surface: tex.metal,
      scale: 1 / 4,
      normal: 0.7,
      color: L.paint,
      roughness: 0.62,
      metalness: 0.25,
      metal: true,
      marine: true,
    }, mq),
  );
  reg(
    'steel',
    makeFortMaterial(u, {
      name: 'fortress.steel',
      surface: tex.metal,
      scale: 1 / 3,
      normal: 0.5,
      color: 0x2c2f31,
      roughness: 0.48,
      metalness: 0.65,
      metal: true,
      marine: true,
    }, mq),
  );
  reg(
    'galv',
    makeFortMaterial(u, {
      name: 'fortress.galv',
      color: 0x8d9093,
      roughness: 0.5,
      metalness: 0.7,
      marine: true,
    }, mq),
  );
  reg(
    'accent',
    makeFortMaterial(u, {
      name: 'fortress.accent',
      surface: tex.metal,
      scale: 1 / 4,
      normal: 0.4,
      color: L.accent,
      roughness: 0.55,
      metalness: 0.15,
      metal: true,
    }, mq),
  );
  reg(
    'plain',
    makeFortMaterial(u, {
      name: 'fortress.plain',
      color: 0xffffff,
      roughness: 0.6,
      metalness: 0.05,
      marine: true,
    }, mq),
  );
  reg(
    'glass',
    makeFortMaterial(u, {
      name: 'fortress.glass',
      color: 0x0d1418,
      roughness: 0.06,
      metalness: 0.0,
      envMapIntensity: 1.4,
      glass: true,
      vertexColors: false,
      emissive: 0xffc982,
      emissiveIntensity: 2.4,
    }, mq),
  );
  reg('lights', makeLightMaterial(u));
  reg('beams', makeBeamMaterial(u));
  reg(
    'kelp',
    makeFortMaterial(u, {
      name: 'fortress.kelp',
      color: 0x4a4a1c,
      roughness: 0.55,
      metalness: 0,
      kelp: true,
      side: DoubleSide,
    }, mq),
  );
  // skinned (rig) variants: triplanar in the bind (rest) space, so the plates stick to the moving parts; the
  // perturbed normal is rotated by the bone
  reg(
    'rigPaint',
    makeFortMaterial(u, {
      name: 'fortress.rigPaint',
      surface: tex.metal,
      scale: 1 / 3,
      normal: 0.6,
      color: L.paint,
      roughness: 0.58,
      metalness: 0.3,
      metal: true,
      skinned: true,
    }, mq),
  );
  reg(
    'rigSteel',
    makeFortMaterial(u, {
      name: 'fortress.rigSteel',
      surface: tex.metal,
      scale: 1 / 2,
      normal: 0.45,
      color: 0x26292b,
      roughness: 0.42,
      metalness: 0.7,
      metal: true,
      skinned: true,
    }, mq),
  );
  reg(
    'rigPlain',
    makeFortMaterial(u, {
      name: 'fortress.rigPlain',
      color: 0xffffff,
      roughness: 0.5,
      metalness: 0.1,
    }, mq),
  );
  // national flag (team 0: Republic of China / Taiwan, team 1: People's Republic of China): woven
  // polyester bunting — matte, a soft grazing sheen, thin enough to glow when back-lit
  const flag = makeFortMaterial(u, {
    name: 'fortress.flag',
    color: 0xffffff,
    roughness: 0.78,
    metalness: 0,
    envMapIntensity: 0.9,
    flag: { map: nationalFlagTexture(team, flagTextureHeight(lod)), pole: 0, translucency: 0.3 },
    physical: { sheen: 0.45, sheenRoughness: 0.55, sheenColor: 0xffffff },
    side: DoubleSide,
    vertexColors: false,
  }) as StandardMaterial;
  all.push(flag);
  return {
    get(k: MatKey) {
      const m = map.get(k);
      if (!m) throw new Error('fortress material ' + k);
      return m;
    },
    flag,
    all,
    team,
    paint: new Color(L.paint),
    accent: new Color(L.accent),
  };
}
