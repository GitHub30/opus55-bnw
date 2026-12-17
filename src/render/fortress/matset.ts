/**
 * Per-fortress material set (one instance per fortress: uniforms such as damage differ per team).
 * Every material created here is listed in `all` (FortressVisual.materials()).
 */
import * as THREE from 'three';
import type { Team } from '../../game/ids';
import { makeBeamMaterial, makeDepthMaterial, makeFortMaterial, makeLightMaterial, type FortUniforms } from './materials';
import type { FortressTextures } from './textures';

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
  get(k: MatKey): THREE.Material;
  depth: THREE.MeshDepthMaterial;
  flag: THREE.MeshStandardMaterial;
  all: THREE.Material[];
  team: Team;
  paint: THREE.Color;
  accent: THREE.Color;
}

/** Livery: Azure = cool haze grey + teal; Ember = warm dark gunmetal + amber. */
export const LIVERY = {
  0: { paint: 0x8a949c, accent: 0x1fb5a2, concrete: 0xa29f98, flagBg: '#0f5f63', flagFg: '#5eead4' },
  1: { paint: 0x4a4744, accent: 0xe08a12, concrete: 0x968f86, flagBg: '#6b2a0c', flagFg: '#fbbf24' },
} as const;

function flagTexture(team: Team): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 160;
  const g = c.getContext('2d')!;
  const L = LIVERY[team];
  g.fillStyle = L.flagBg;
  g.fillRect(0, 0, 256, 160);
  // hoist stripe
  g.fillStyle = 'rgba(255,255,255,0.9)';
  g.fillRect(0, 0, 22, 160);
  g.strokeStyle = L.flagFg;
  g.fillStyle = L.flagFg;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (team === 0) {
    // Azure emblem: double wave chevron
    g.lineWidth = 14;
    for (let k = 0; k < 2; k++) {
      const y = 62 + k * 34;
      g.beginPath();
      g.moveTo(70, y + 18);
      g.quadraticCurveTo(105, y - 26, 140, y + 2);
      g.quadraticCurveTo(170, y + 24, 205, y - 18);
      g.stroke();
    }
  } else {
    // Ember emblem: stylised flame over an anchor crown
    g.beginPath();
    g.moveTo(138, 26);
    g.bezierCurveTo(180, 64, 176, 104, 138, 126);
    g.bezierCurveTo(108, 108, 104, 76, 124, 58);
    g.bezierCurveTo(124, 80, 134, 88, 140, 92);
    g.bezierCurveTo(150, 72, 150, 50, 138, 26);
    g.fill();
    g.lineWidth = 10;
    g.beginPath();
    g.arc(138, 104, 34, Math.PI * 0.15, Math.PI * 0.85);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export function createMaterialSet(u: FortUniforms, tex: FortressTextures, team: Team): MaterialSet {
  const L = LIVERY[team];
  const map = new Map<MatKey, THREE.Material>();
  const all: THREE.Material[] = [];
  const reg = (k: MatKey, m: THREE.Material) => {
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
      grass: new THREE.Color().setRGB(0.064, 0.072, 0.036),
      envMapIntensity: 0.9,
    }),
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
    }),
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
    }),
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
    }),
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
    }),
  );
  reg(
    'galv',
    makeFortMaterial(u, {
      name: 'fortress.galv',
      color: 0x8d9093,
      roughness: 0.5,
      metalness: 0.7,
      marine: true,
    }),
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
    }),
  );
  reg(
    'plain',
    makeFortMaterial(u, {
      name: 'fortress.plain',
      color: 0xffffff,
      roughness: 0.6,
      metalness: 0.05,
      marine: true,
    }),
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
    }),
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
      side: THREE.DoubleSide,
    }),
  );
  // skinned (rig) variants: object-space triplanar without normal perturbation
  reg(
    'rigPaint',
    makeFortMaterial(u, {
      name: 'fortress.rigPaint',
      surface: tex.metal,
      scale: 1 / 3,
      color: L.paint,
      roughness: 0.58,
      metalness: 0.3,
      metal: true,
      noNormalMap: true,
    }),
  );
  reg(
    'rigSteel',
    makeFortMaterial(u, {
      name: 'fortress.rigSteel',
      surface: tex.metal,
      scale: 1 / 2,
      color: 0x26292b,
      roughness: 0.42,
      metalness: 0.7,
      metal: true,
      noNormalMap: true,
    }),
  );
  reg(
    'rigPlain',
    makeFortMaterial(u, {
      name: 'fortress.rigPlain',
      color: 0xffffff,
      roughness: 0.5,
      metalness: 0.1,
    }),
  );
  const flagTex = flagTexture(team);
  const flag = makeFortMaterial(u, {
    name: 'fortress.flag',
    color: 0xffffff,
    roughness: 0.85,
    metalness: 0,
    flag: { map: flagTex, pole: 0 },
    side: THREE.DoubleSide,
    vertexColors: false,
  });
  all.push(flag);
  const depth = makeDepthMaterial(u);
  all.push(depth);
  return {
    get(k: MatKey) {
      const m = map.get(k);
      if (!m) throw new Error('fortress material ' + k);
      return m;
    },
    depth,
    flag,
    all,
    team,
    paint: new THREE.Color(L.paint),
    accent: new THREE.Color(L.accent),
  };
}
