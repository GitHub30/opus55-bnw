/**
 * Fortress materials. All are built-in MeshStandardMaterial / MeshBasicMaterial instances extended with
 * onBeforeCompile (so env.patchMaterial can chain its own patch on top):
 *
 *  triplanar  rock / concrete / metal: object-space triplanar albedo + normal + roughness from the
 *             procedural textures, vertex tint/AO (color attribute), waterline effects from world y
 *             (wet splash zone, dark tidal band, submerged algae), damage scorch around anchor points
 *             (uScorch), ember glow at high damage, per-vertex collapse window (aShow) for destroyable
 *             chunks / ruins that appear.
 *  rock       + grass/moss blending (aRock.x) and baked AO (aRock.y).
 *  lights     MeshBasic, HDR vertex colours, per-vertex blink / night-only / damage threshold (aLight).
 *  glass      dark reflective panes with night-time interior glow (aWin).
 *  flag/kelp  vertex animated cloth / fronds.
 *
 * Uniform values are per fortress (shared objects in FortUniforms). Variants are selected with
 * `defines`, so programs are shared between materials and never recompiled at runtime.
 */
import * as THREE from 'three';
import type { FortressTextures, SurfaceTex } from './textures';

export const N_SCORCH = 14;
/** Collapse buckets: a breakable piece with aShow.y = th ∈ [0.85, 1.0] falls with bucket round((th − 0.85)·100). */
export const N_FALL = 16;
export const fallBucket = (th: number): number => Math.min(N_FALL - 1, Math.max(0, Math.round((th - 0.85) * 100)));

export interface FortUniforms {
  uDamage: { value: number };
  uTime: { value: number };
  uNight: { value: number };
  uScorch: { value: THREE.Vector4[] };
  /** Per collapse bucket: pivot xyz + mode (0 vanish, ±1 topple in the X–Y plane, 2 sink straight down). */
  uFallPivot: { value: THREE.Vector4[] };
  /** Per collapse bucket: seconds since the bucket's threshold was passed. */
  uFallT: { value: Float32Array };
}

export function createUniforms(): FortUniforms {
  const sc: THREE.Vector4[] = [];
  for (let i = 0; i < N_SCORCH; i++) sc.push(new THREE.Vector4(0, -999, 0, 0));
  return {
    uDamage: { value: 0 },
    uTime: { value: 0 },
    uNight: { value: 0 },
    uScorch: { value: sc },
    uFallPivot: { value: Array.from({ length: N_FALL }, () => new THREE.Vector4()) },
    uFallT: { value: new Float32Array(N_FALL) },
  };
}

/**
 * Shared vertex GLSL: damage window + collapse animation of breakable pieces. Needs the aShow attribute
 * and the uDamage uniform declared before it. fortFall() returns false when the vertex must be hidden.
 */
const FALL_GLSL = /* glsl */ `
uniform vec4 uFallPivot[${N_FALL}];
uniform float uFallT[${N_FALL}];
bool fortFall(inout vec3 p, inout vec3 n) {
  if (aShow.y <= 0.0) return true;
  if (uDamage < aShow.x) return false;
  if (uDamage < aShow.y) return true;
  if (aShow.y > 1.001) return true;
  int bi = int(clamp(floor((aShow.y - 0.85) * 100.0 + 0.5), 0.0, ${N_FALL - 1}.0));
  vec4 pv = uFallPivot[bi];
  float t = uFallT[bi];
  if (pv.w == 0.0 || t > 3.4) return false;
  // topple about the pivot (angular acceleration, then a hard stop), then drop out of sight
  float a = abs(pv.w) < 1.5 ? sign(pv.w) * min(1.35, 0.62 * t * t) : 0.0;
  float td = max(t - (abs(pv.w) < 1.5 ? 1.25 : 0.15), 0.0);
  float c = cos(a);
  float s = sin(a);
  vec3 r = p - pv.xyz;
  r.xy = vec2(c * r.x - s * r.y, s * r.x + c * r.y);
  p = pv.xyz + r;
  p.y -= 4.9 * td * td + (abs(pv.w) < 1.5 ? 0.0 : 0.6 * t);
  n.xy = vec2(c * n.x - s * n.y, s * n.x + c * n.y);
  return true;
}
`;

const KEY = 'steelwake-fortress-v1';

const VERT_PARS = /* glsl */ `
attribute vec2 aShow;
uniform float uDamage;
uniform float uTime;
varying vec3 vTriPos;
varying vec3 vTriNrm;
varying vec3 vFWPos;
#ifdef FORT_ROCK
attribute vec2 aRock;
varying vec2 vRock;
#endif
#ifdef FORT_GLASS
attribute float aWin;
varying float vWin;
#endif
${FALL_GLSL}
`;

/**
 * Cloth wave of the flag (local space, hoist edge at x = uFlagPole): travelling waves whose amplitude
 * grows from the hoist, folds slightly diagonal. Returns (z offset, ∂z/∂x, ∂z/∂y, phase).
 */
const FLAG_VERT_PARS = /* glsl */ `
uniform float uFlagPole;
vec4 fortFlagWave(vec3 p) {
  float fx = max(p.x - uFlagPole, 0.0);
  float ph = fx * 1.7 - uTime * 6.0 + p.y * 0.45;
  float amp = fx * 0.16;
  float w = sin(ph) + 0.35 * sin(ph * 2.3 + 1.0);
  float dw = cos(ph) + 0.805 * cos(ph * 2.3 + 1.0);
  float dx = p.x > uFlagPole ? 0.16 * w + amp * 1.7 * dw : 0.0;
  return vec4(w * amp, dx, amp * 0.45 * dw, ph);
}
`;

const VERT_FALL_NORMAL = /* glsl */ `
#include <beginnormal_vertex>
vec3 fortFallP = position;
bool fortVis = fortFall(fortFallP, objectNormal);
`;

const VERT_BEGIN = /* glsl */ `
#include <begin_vertex>
if (aShow.y > 0.0) transformed = fortFallP;
vTriPos = position;
vTriNrm = normal;
#ifdef FORT_ROCK
vRock = aRock;
#endif
#ifdef FORT_GLASS
vWin = aWin;
#endif
#ifdef FORT_FLAG
{
  vec4 fw = fortFlagWave(position);
  transformed.z += fw.x;
  transformed.y += sin(fw.w * 0.7 + 0.5) * max(position.x - uFlagPole, 0.0) * 0.04;
}
#endif
#ifdef FORT_KELP
{
  float k = max(position.y - aKelp.x, 0.0);
  float sway = sin(uTime * 0.9 + aKelp.y + position.y * 0.35) * 0.18 + sin(uTime * 1.7 + aKelp.y * 1.3) * 0.07;
  transformed.x += sway * k;
  transformed.z += cos(uTime * 0.7 + aKelp.y) * 0.08 * k;
}
#endif
if (!fortVis) transformed = vec3(0.0);
`;

const VERT_PROJECT = /* glsl */ `
vFWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
#include <project_vertex>
`;

const FRAG_PARS = /* glsl */ `
uniform float uDamage;
uniform float uTime;
uniform float uNight;
uniform vec4 uScorch[${N_SCORCH}];
uniform mat3 normalMatrix;
varying vec3 vTriPos;
varying vec3 vTriNrm;
varying vec3 vFWPos;
#ifdef FORT_TRI
uniform sampler2D tFA;
uniform sampler2D tFB;
uniform float uFScale;
uniform float uFNormal;
#endif
#ifdef FORT_ROCK
uniform sampler2D tFGA;
uniform sampler2D tFGB;
uniform vec3 uGrass;
varying vec2 vRock;
#endif
#ifdef FORT_GLASS
varying float vWin;
#endif
float fortHash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float fortVN(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(fortHash(i), fortHash(i + vec3(1.0, 0.0, 0.0)), f.x), mix(fortHash(i + vec3(0.0, 1.0, 0.0)), fortHash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(fortHash(i + vec3(0.0, 0.0, 1.0)), fortHash(i + vec3(1.0, 0.0, 1.0)), f.x), mix(fortHash(i + vec3(0.0, 1.0, 1.0)), fortHash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
float fortScorch(vec3 p, float hgt) {
  if (uDamage <= 0.0) return 0.0;
  // ragged soot: noisy radius, plumes stretched upward, streaky in x
  float n = fortVN(p * vec3(0.32, 0.12, 0.32)) * 0.55 + fortVN(p * 1.3) * 0.3 + fortVN(p * vec3(2.6, 0.5, 2.6)) * 0.15;
  float s = 0.0;
  for (int i = 0; i < ${N_SCORCH}; i++) {
    vec4 a = uScorch[i];
    if (a.w <= 0.0) continue;
    vec3 d = p - a.xyz;
    d.y *= d.y > 0.0 ? 0.36 : 1.7;
    s = max(s, 1.0 - length(d) / (a.w * (0.55 + 0.9 * n)));
  }
  return smoothstep(0.0, 0.32, s + (hgt - 0.5) * 0.5 + (n - 0.5) * 0.35);
}
`;

const FRAG_MAP = /* glsl */ `
#include <map_fragment>
vec3 fN = normalize(vTriNrm);
float fHgt = 0.5;
float fCav = 1.0;
#ifdef FORT_TRI
vec3 fTp = vTriPos * uFScale;
vec3 fBw = pow(abs(fN), vec3(4.0));
fBw /= (fBw.x + fBw.y + fBw.z);
vec4 fA = texture2D(tFA, fTp.zy) * fBw.x + texture2D(tFA, fTp.xz) * fBw.y + texture2D(tFA, fTp.xy) * fBw.z;
vec4 fBX = texture2D(tFB, fTp.zy);
vec4 fBY = texture2D(tFB, fTp.xz);
vec4 fBZ = texture2D(tFB, fTp.xy);
vec4 fB = fBX * fBw.x + fBY * fBw.y + fBZ * fBw.z;
#ifdef FORT_METAL
diffuseColor.rgb *= mix(vec3(1.0), fA.rgb * 2.0, 0.6);
fHgt = fA.a;
#else
diffuseColor.rgb *= fA.rgb * 2.0;
fHgt = fA.a;
fCav = fB.a;
#endif
#endif
`;

const FRAG_COLOR = /* glsl */ `
#include <color_fragment>
float fWetR = 0.0;
float fGm = 0.0;
#ifdef FORT_ROCK
{
  // grass / moss on ledges and gentle slopes (top projection of the ground texture)
  vec2 gUv = vTriPos.xz * uFScale * 1.7;
  vec4 gA = texture2D(tFGA, gUv);
  fGm = smoothstep(0.5, 0.66, vRock.x + (fHgt - 0.5) * 0.7 + (gA.a - 0.5) * 0.45);
  vec3 grass = uGrass * gA.rgb * 2.0;
  diffuseColor.rgb = mix(diffuseColor.rgb, grass, fGm);
  diffuseColor.rgb *= vRock.y;
}
#endif
#ifdef FORT_TRI
diffuseColor.rgb *= mix(1.0, fCav, 0.65);
#endif
#ifdef FORT_MARINE
{
  float y = vFWPos.y + (fHgt - 0.5) * 1.4;
  float sub = smoothstep(0.1, -1.3, y);
  float tidal = smoothstep(2.4, 1.3, y) * smoothstep(-1.0, 0.3, y);
  float wet = smoothstep(3.4, 0.4, y);
  // black tidal lichen / algae band, then submerged weed + barnacle crust
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.2, 0.2, 0.17) + vec3(0.01), tidal * (0.65 + 0.35 * fHgt));
  vec3 weed = mix(vec3(0.13, 0.14, 0.06), vec3(0.3, 0.27, 0.18), smoothstep(0.35, 0.75, fHgt));
  diffuseColor.rgb = mix(diffuseColor.rgb, weed, sub * 0.78);
  diffuseColor.rgb *= mix(1.0, 0.58, wet * (1.0 - sub));
  fWetR = wet * (1.0 - sub);
}
#endif
float fSc = fortScorch(vFWPos, fHgt);
diffuseColor.rgb *= 1.0 - uDamage * 0.18;
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.02, 0.018, 0.016), fSc * 0.94);
`;

const FRAG_ROUGH = /* glsl */ `
#include <roughnessmap_fragment>
#ifdef FORT_TRI
roughnessFactor *= fB.b * 2.0;
#endif
roughnessFactor = mix(roughnessFactor, 0.22, fWetR * 0.85);
#ifdef FORT_ROCK
roughnessFactor = mix(roughnessFactor, 0.93, fGm);
#endif
roughnessFactor = mix(roughnessFactor, 0.97, fSc);
roughnessFactor = clamp(roughnessFactor, 0.04, 1.0);
`;

const FRAG_NORMAL = /* glsl */ `
#include <normal_fragment_maps>
#if defined(FORT_TRI) && !defined(FORT_NO_NMAP)
{
  float s = uFNormal;
  #ifdef FORT_ROCK
  s *= 1.0 - fGm * 0.6;
  #endif
  vec3 tnX = vec3((fBX.xy * 2.0 - 1.0) * s, 1.0);
  vec3 tnY = vec3((fBY.xy * 2.0 - 1.0) * s, 1.0);
  vec3 tnZ = vec3((fBZ.xy * 2.0 - 1.0) * s, 1.0);
  tnX = vec3(tnX.xy + fN.zy, abs(tnX.z) * fN.x);
  tnY = vec3(tnY.xy + fN.xz, abs(tnY.z) * fN.y);
  tnZ = vec3(tnZ.xy + fN.xy, abs(tnZ.z) * fN.z);
  vec3 nObj = normalize(tnX.zyx * fBw.x + tnY.xzy * fBw.y + tnZ.xyz * fBw.z);
  vec3 nV = normalize(normalMatrix * nObj);
  #ifdef DOUBLE_SIDED
  nV *= faceDirection;
  #endif
  normal = nV;
}
#endif
`;

const FRAG_EMISSIVE = /* glsl */ `
#include <emissivemap_fragment>
#if defined(FORT_FLAG) && NUM_DIR_LIGHTS > 0
{
  // thin cloth: sun light falling on the far side diffuses through the weave (unshadowed — the flag
  // flies clear of the structures, and its own shadow-map texel would otherwise block it)
  float fBack = max(dot(-normal, directionalLights[0].direction), 0.0);
  totalEmissiveRadiance += uFlagTrans * diffuseColor.rgb * directionalLights[0].color * fBack * RECIPROCAL_PI;
}
#endif
#ifdef FORT_GLASS
totalEmissiveRadiance *= vWin * mix(0.05, 1.0, uNight) * (1.0 - smoothstep(0.55, 0.95, uDamage + vWin * 0.05));
#endif
if (fSc > 0.6 && uDamage > 0.55) {
  float fl = 0.6 + 0.4 * sin(uTime * 7.0 + vFWPos.x * 3.1 + vFWPos.y * 2.3);
  totalEmissiveRadiance += vec3(1.0, 0.32, 0.06) * smoothstep(0.86, 1.0, fSc) * smoothstep(0.62, 0.68, fHgt) * fl * (uDamage - 0.55) * 6.0;
}
`;

export interface TriOpts {
  name: string;
  surface?: SurfaceTex;
  /** Texture tiles per world unit. */
  scale?: number;
  normal?: number;
  color: THREE.ColorRepresentation;
  roughness: number;
  metalness: number;
  envMapIntensity?: number;
  rock?: boolean;
  ground?: SurfaceTex;
  grass?: THREE.ColorRepresentation;
  metal?: boolean;
  marine?: boolean;
  noNormalMap?: boolean;
  glass?: boolean;
  emissive?: THREE.ColorRepresentation;
  emissiveIntensity?: number;
  side?: THREE.Side;
  vertexColors?: boolean;
  physical?: { clearcoat?: number; clearcoatRoughness?: number; sheen?: number; sheenRoughness?: number; sheenColor?: THREE.ColorRepresentation };
  /** Cloth: albedo map, local x of the hoist edge, back-light transmission (0..1, thin fabric ≈ 0.3). */
  flag?: { map: THREE.Texture; pole: number; translucency?: number };
  kelp?: boolean;
}

export function makeFortMaterial(u: FortUniforms, o: TriOpts): THREE.MeshStandardMaterial {
  const params: THREE.MeshStandardMaterialParameters = {
    name: o.name,
    color: o.color,
    roughness: o.roughness,
    metalness: o.metalness,
    envMapIntensity: o.envMapIntensity ?? 1,
    vertexColors: o.vertexColors ?? true,
    side: o.side ?? THREE.FrontSide,
  };
  if (o.emissive !== undefined) {
    params.emissive = new THREE.Color(o.emissive);
    params.emissiveIntensity = o.emissiveIntensity ?? 1;
  }
  if (o.flag) params.map = o.flag.map;
  let m: THREE.MeshStandardMaterial;
  if (o.physical) {
    const { sheenColor, ...rest } = o.physical;
    m = new THREE.MeshPhysicalMaterial({ ...params, ...rest, ...(sheenColor !== undefined ? { sheenColor: new THREE.Color(sheenColor) } : {}) });
  } else m = new THREE.MeshStandardMaterial(params);
  const defines: Record<string, string> = {};
  if (o.surface) defines.FORT_TRI = '';
  if (o.rock) defines.FORT_ROCK = '';
  if (o.metal) defines.FORT_METAL = '';
  if (o.marine) defines.FORT_MARINE = '';
  if (o.noNormalMap) defines.FORT_NO_NMAP = '';
  if (o.glass) defines.FORT_GLASS = '';
  if (o.flag) defines.FORT_FLAG = '';
  if (o.kelp) defines.FORT_KELP = '';
  m.defines = defines;
  const own: Record<string, THREE.IUniform> = {
    uDamage: u.uDamage,
    uTime: u.uTime,
    uNight: u.uNight,
    uScorch: u.uScorch,
    uFallPivot: u.uFallPivot,
    uFallT: u.uFallT,
    tFA: { value: o.surface?.a ?? null },
    tFB: { value: o.surface?.b ?? null },
    uFScale: { value: o.scale ?? 0.1 },
    uFNormal: { value: o.normal ?? 1 },
    tFGA: { value: o.ground?.a ?? null },
    tFGB: { value: o.ground?.b ?? null },
    uGrass: { value: new THREE.Color(o.grass ?? 0x56603a) },
    uFlagPole: { value: o.flag?.pole ?? 0 },
    uFlagTrans: { value: o.flag?.translucency ?? 0 },
  };
  m.userData.fortUniforms = own;
  m.onBeforeCompile = (shader) => {
    for (const k in own) shader.uniforms[k] = own[k];
    let vs = shader.vertexShader;
    let fs = shader.fragmentShader;
    let vpars = VERT_PARS;
    if (o.flag) vpars += FLAG_VERT_PARS;
    if (o.kelp) vpars += 'attribute vec2 aKelp;\n';
    vs = vs.replace('#include <common>', '#include <common>\n' + vpars);
    vs = vs.replace('#include <beginnormal_vertex>', VERT_FALL_NORMAL);
    vs = vs.replace('#include <begin_vertex>', VERT_BEGIN);
    vs = vs.replace('#include <project_vertex>', VERT_PROJECT);
    if (o.flag) {
      vs = vs.replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        {
          vec4 fwN = fortFlagWave(position);
          objectNormal = normalize(vec3(-fwN.y, -fwN.z, 1.0));
        }`,
      );
    }
    fs = fs.replace('#include <common>', '#include <common>\n' + FRAG_PARS + (o.flag ? 'uniform float uFlagTrans;\n' : ''));
    fs = fs.replace('#include <map_fragment>', FRAG_MAP);
    fs = fs.replace('#include <color_fragment>', FRAG_COLOR);
    fs = fs.replace('#include <roughnessmap_fragment>', FRAG_ROUGH);
    fs = fs.replace('#include <normal_fragment_maps>', FRAG_NORMAL);
    fs = fs.replace('#include <emissivemap_fragment>', FRAG_EMISSIVE);
    shader.vertexShader = vs;
    shader.fragmentShader = fs;
  };
  m.customProgramCacheKey = () => KEY;
  return m;
}

// ─────────────────────────────────────────────────────────────── lights (emissive, unlit)

const LIGHT_VERT_PARS = /* glsl */ `
attribute vec2 aShow;
attribute vec4 aLight;
uniform float uDamage;
uniform float uTime;
uniform float uNight;
varying float vLightK;
${FALL_GLSL}
`;
const LIGHT_VERT = /* glsl */ `
#include <begin_vertex>
{
  float k = 1.0;
  // blink: aLight.x = frequency (Hz, 0 = steady), aLight.y = phase
  if (aLight.x > 0.0) k *= smoothstep(0.55, 0.75, fract(uTime * aLight.x + aLight.y)) * (1.0 - smoothstep(0.85, 0.95, fract(uTime * aLight.x + aLight.y)));
  // night-only weight
  k *= mix(1.0, 0.04 + 0.96 * uNight, aLight.w);
  // damage: flicker before failing at threshold aLight.z
  float th = aLight.z;
  if (uDamage >= th) k = 0.0;
  else if (uDamage > th - 0.2) {
    float f = fract(sin(floor(uTime * 14.0 + aLight.y * 13.0) * 12.9898 + aLight.y * 78.233) * 43758.5453);
    k *= step(0.35 * (uDamage - th + 0.2) / 0.2, f);
  }
  vLightK = k;
}
{
  vec3 fn = vec3(0.0, 1.0, 0.0);
  if (!fortFall(transformed, fn)) transformed = vec3(0.0);
}
`;

export function makeLightMaterial(u: FortUniforms, name = 'fortress.lights'): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({ name, color: 0xffffff, vertexColors: true });
  const own: Record<string, THREE.IUniform> = { uDamage: u.uDamage, uTime: u.uTime, uNight: u.uNight, uFallPivot: u.uFallPivot, uFallT: u.uFallT };
  m.onBeforeCompile = (shader) => {
    for (const k in own) shader.uniforms[k] = own[k];
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + LIGHT_VERT_PARS)
      .replace('#include <begin_vertex>', LIGHT_VERT);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vLightK;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vLightK;');
  };
  m.customProgramCacheKey = () => KEY + '-lights';
  return m;
}

/** Additive light beams (lighthouse / floodlight cones), fade along the beam (uv.y) and at night only. */
export function makeBeamMaterial(u: FortUniforms, name = 'fortress.beams'): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    name,
    color: 0xffffff,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
  const own: Record<string, THREE.IUniform> = { uDamage: u.uDamage, uTime: u.uTime, uNight: u.uNight, uFallPivot: u.uFallPivot, uFallT: u.uFallT };
  m.onBeforeCompile = (shader) => {
    for (const k in own) shader.uniforms[k] = own[k];
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute vec4 aLight;\nattribute vec2 aShow;\nuniform float uDamage;\nuniform float uNight;\nuniform float uTime;\nvarying float vBeam;\nvarying float vBeamF;\n' + FALL_GLSL,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vBeam = aLight.x * mix(0.0, 1.0, uNight) * (uDamage >= aLight.z ? 0.0 : 1.0);
        {
          // soft volumetric look: fade where the cone surface is seen edge-on
          vec3 nV = normalize(normalMatrix * normal);
          vec4 mvB = modelViewMatrix * vec4(position, 1.0);
          vBeamF = abs(dot(nV, normalize(-mvB.xyz)));
        }
        { vec3 fn = vec3(0.0, 1.0, 0.0); if (!fortFall(transformed, fn)) transformed = vec3(0.0); }`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vBeam;\nvarying float vBeamF;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vBeam * vBeamF * vBeamF * vBeamF;');
  };
  m.customProgramCacheKey = () => KEY + '-beam';
  return m;
}

/** Depth material for shadow casting that honours the aShow collapse window. */
export function makeDepthMaterial(u: FortUniforms): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uDamage = u.uDamage;
    shader.uniforms.uFallPivot = u.uFallPivot;
    shader.uniforms.uFallT = u.uFallT;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aShow;\nuniform float uDamage;\n' + FALL_GLSL)
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n{ vec3 fn = vec3(0.0, 1.0, 0.0); if (!fortFall(transformed, fn)) transformed = vec3(0.0); }',
      );
  };
  m.customProgramCacheKey = () => KEY + '-depth';
  return m;
}

export type { FortressTextures };
