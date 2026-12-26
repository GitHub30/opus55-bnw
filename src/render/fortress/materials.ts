/**
 * Fortress materials: engine StandardMaterial / PhysicalMaterial / BasicMaterial instances with one WGSL
 * ShaderExtension each (variants selected with extension `defines`, so equal variants share one program
 * and nothing recompiles at runtime). Every extension's vertex stage also runs in the shadow pass, so the
 * shadow casters break apart / sway exactly like the visible geometry.
 *
 *  triplanar  rock / concrete / metal: object-space triplanar albedo + normal + roughness from the GPU
 *             generated surface textures (whiteout-blended normals), a close-range detail normal layer on
 *             high/ultra, vertex tint/AO (color attribute), waterline effects from world y (wet splash zone
 *             with flattened micro relief, dark tidal band, submerged weed, pale salt crust above the
 *             splash line, rust blooms on marine steel), damage scorch around anchor points (uScorch),
 *             ember glow at high damage, per-vertex collapse window (aShow) for destroyable chunks / ruins
 *             that appear, and collapse animation of breakable pieces (topple / sink about a pivot).
 *  rock       + grass/moss blending (aRock.x) and baked SDF AO (aRock.y).
 *  skinned    rig parts: same triplanar look in rest space; the detail normal is rotated by the bone.
 *  lights     lit lamp lenses with HDR emission per vertex: blink / night-only / damage flicker (aLight).
 *  beams      additive light cones (night only), faded edge-on and attenuated (not fogged) by the haze.
 *  glass      dark reflective panes with night-time interior glow (aWin).
 *  flag/kelp  vertex animated cloth (sheen + sun translucency) / fronds.
 *
 * Uniform values are per fortress (shared `{ value }` objects in FortUniforms).
 */
import {
  AdditiveBlending,
  BasicMaterial,
  Color,
  DoubleSide,
  FrontSide,
  PhysicalMaterial,
  StandardMaterial,
  Vector4,
  type ColorRepresentation,
  type ShaderExtension,
  type Side,
  type Texture,
} from '../../gpu';
import type { FortressTextures, SurfaceTex } from './textures';

export const N_SCORCH = 14;
/** Collapse buckets: a breakable piece with aShow.y = th ∈ [0.85, 1.0] falls with bucket round((th − 0.85)·100). */
export const N_FALL = 16;
export const fallBucket = (th: number): number => Math.min(N_FALL - 1, Math.max(0, Math.round((th - 0.85) * 100)));

type U<T> = { value: T };

export interface FortUniforms {
  uDamage: U<number>;
  uTime: U<number>;
  uNight: U<number>;
  uScorch: U<Vector4[]>;
  /** Per collapse bucket: pivot xyz + mode (0 vanish, ±1 topple in the X–Y plane, 2 sink straight down). */
  uFallPivot: U<Vector4[]>;
  /** Per collapse bucket: seconds since the bucket's threshold was passed (array<vec4f, 4> in WGSL). */
  uFallT: U<Float32Array>;
}

export function createUniforms(): FortUniforms {
  const sc: Vector4[] = [];
  for (let i = 0; i < N_SCORCH; i++) sc.push(new Vector4(0, -999, 0, 0));
  return {
    uDamage: { value: 0 },
    uTime: { value: 0 },
    uNight: { value: 0 },
    uScorch: { value: sc },
    uFallPivot: { value: Array.from({ length: N_FALL }, () => new Vector4()) },
    uFallT: { value: new Float32Array(N_FALL) },
  };
}

/** Material quality switches (from the quality level, not the model LOD). */
export interface MatQuality {
  /** Close-range detail normal layer (high / ultra). */
  detail: boolean;
}

// ─────────────────────────────────────────────────────────────── WGSL

/** Shared helpers: collapse animation, flag wave, value noise, scorch. */
const FUNCS = /* wgsl */ `
/** Damage window + collapse animation of breakable pieces; false when the vertex must be hidden. */
fn fortFall(p: ptr<function, vec3f>, n: ptr<function, vec3f>, show: vec2f) -> bool {
  let dmg = material.uDamage;
  if (show.y <= 0.0) { return true; }
  if (dmg < show.x) { return false; }
  if (dmg < show.y) { return true; }
  if (show.y > 1.001) { return true; }
  let bi = u32(clamp(floor((show.y - 0.85) * 100.0 + 0.5), 0.0, ${N_FALL - 1}.0));
  let pv = material.uFallPivot[bi];
  let t = material.uFallT[bi >> 2u][bi & 3u];
  if (pv.w == 0.0 || t > 3.4) { return false; }
  // topple about the pivot (angular acceleration, then a hard stop), then drop out of sight
  let topple = abs(pv.w) < 1.5;
  let a = select(0.0, sign(pv.w) * min(1.35, 0.62 * t * t), topple);
  let td = max(t - select(0.15, 1.25, topple), 0.0);
  let c = cos(a);
  let sn = sin(a);
  var r = *p - pv.xyz;
  r = vec3f(c * r.x - sn * r.y, sn * r.x + c * r.y, r.z);
  var q = pv.xyz + r;
  q.y -= 4.9 * td * td + select(0.6 * t, 0.0, topple);
  *p = q;
  let nn = *n;
  *n = vec3f(c * nn.x - sn * nn.y, sn * nn.x + c * nn.y, nn.z);
  return true;
}

#ifdef FORT_FLAG
/**
 * Cloth wave of the flag (local space, hoist edge at x = uFlagPole): travelling waves whose amplitude grows
 * from the hoist, folds slightly diagonal. Returns (z offset, dz/dx, dz/dy, phase).
 */
fn fortFlagWave(p: vec3f) -> vec4f {
  let fx = max(p.x - material.uFlagPole, 0.0);
  let ph = fx * 1.7 - material.uTime * 6.0 + p.y * 0.45;
  let amp = fx * 0.16;
  let w = sin(ph) + 0.35 * sin(ph * 2.3 + 1.0);
  let dw = cos(ph) + 0.805 * cos(ph * 2.3 + 1.0);
  let dx = select(0.0, 0.16 * w + amp * 1.7 * dw, p.x > material.uFlagPole);
  return vec4f(w * amp, dx, amp * 0.45 * dw, ph);
}
#endif

fn fortHash(p0: vec3f) -> f32 {
  var p = fract(p0 * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
fn fortVN(x: vec3f) -> f32 {
  let i = floor(x);
  var f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(fortHash(i), fortHash(i + vec3f(1.0, 0.0, 0.0)), f.x), mix(fortHash(i + vec3f(0.0, 1.0, 0.0)), fortHash(i + vec3f(1.0, 1.0, 0.0)), f.x), f.y),
    mix(mix(fortHash(i + vec3f(0.0, 0.0, 1.0)), fortHash(i + vec3f(1.0, 0.0, 1.0)), f.x), mix(fortHash(i + vec3f(0.0, 1.0, 1.0)), fortHash(i + vec3f(1.0, 1.0, 1.0)), f.x), f.y),
    f.z);
}
/** Ragged soot around the scorch anchors: noisy radius, plumes stretched upward, streaky in x. */
fn fortScorch(p: vec3f, hgt: f32) -> f32 {
  if (material.uDamage <= 0.0) { return 0.0; }
  let n = fortVN(p * vec3f(0.32, 0.12, 0.32)) * 0.55 + fortVN(p * 1.3) * 0.3 + fortVN(p * vec3f(2.6, 0.5, 2.6)) * 0.15;
  var sc = 0.0;
  for (var i = 0; i < ${N_SCORCH}; i++) {
    let a = material.uScorch[i];
    if (a.w <= 0.0) { continue; }
    var d = p - a.xyz;
    d.y *= select(1.7, 0.36, d.y > 0.0);
    sc = max(sc, 1.0 - length(d) / (a.w * (0.55 + 0.9 * n)));
  }
  return smoothstep(0.0, 0.32, sc + (hgt - 0.5) * 0.5 + (n - 0.5) * 0.35);
}
`;

const VERT = /* wgsl */ `
{
  out.triPos = in.position;
  out.triNrm = in.normal;
#ifdef FORT_ROCK
  out.rock = in.aRock;
#endif
#ifdef FORT_GLASS
  out.win = in.aWin;
#endif
#ifdef FORT_SHOW
  let fortVis = fortFall(&p, &n, in.aShow);
#else
  let fortVis = true;
#endif
#ifdef FORT_FLAG
  let fw = fortFlagWave(in.position);
  p.z += fw.x;
  p.y += sin(fw.w * 0.7 + 0.5) * max(in.position.x - material.uFlagPole, 0.0) * 0.04;
  n = normalize(vec3f(-fw.y, -fw.z, 1.0));
#endif
#ifdef FORT_KELP
  let kk = max(in.position.y - in.aKelp.x, 0.0);
  let kt = material.uTime;
  let sway = sin(kt * 0.9 + in.aKelp.y + in.position.y * 0.35) * 0.18 + sin(kt * 1.7 + in.aKelp.y * 1.3) * 0.07;
  p.x += sway * kk;
  p.z += cos(kt * 0.7 + in.aKelp.y) * 0.08 * kk;
#endif
  if (!fortVis) { p = vec3f(0.0); }
}
`;

/** Skinned rig: bone rotation for the detail normal (model already includes the skin matrix here). */
const VERT_WORLD_SKIN = /* wgsl */ `
out.m0 = normalize(model[0].xyz);
out.m1 = normalize(model[1].xyz);
out.m2 = normalize(model[2].xyz);
`;

const FRAG = /* wgsl */ `
#ifndef SHADOW_PASS
{
  let fN = normalize(in.triNrm);
  var fHgt = 0.5;
  var fCav = 1.0;
  var fRoughK = 1.0;
  var fRust = 0.0;
#ifdef FORT_TRI
  let fTp = in.triPos * material.fScale;
  var fBw = pow(abs(fN), vec3f(4.0));
  fBw /= (fBw.x + fBw.y + fBw.z);
  let fA = textureSample(tFA, tFA_s, fTp.zy) * fBw.x + textureSample(tFA, tFA_s, fTp.xz) * fBw.y + textureSample(tFA, tFA_s, fTp.xy) * fBw.z;
  let fBX = textureSample(tFB, tFB_s, fTp.zy);
  let fBY = textureSample(tFB, tFB_s, fTp.xz);
  let fBZ = textureSample(tFB, tFB_s, fTp.xy);
  let fB = fBX * fBw.x + fBY * fBw.y + fBZ * fBw.z;
#ifdef FORT_DETAIL
  // close-range detail: compute derivatives in uniform control flow, then skip 3 triplanar fetches beyond fDetail.y
  let fDp = vec3f(fTp.z * 0.8 - fTp.x * 0.6, fTp.y, fTp.x * 0.8 + fTp.z * 0.6) * material.fDetail.x + vec3f(0.37, 0.61, 0.13);
  let dFdpX = dpdx(fDp);
  let dFdpY = dpdy(fDp);
  let fDist = distance(frame.cameraPos.xyz, in.worldPos);
  let fDk = (1.0 - smoothstep(material.fDetail.y * 0.35, material.fDetail.y, fDist)) * material.fDetail.z;
  var fDX = vec4f(0.5, 0.5, 0.5, 1.0);
  var fDY = vec4f(0.5, 0.5, 0.5, 1.0);
  var fDZ = vec4f(0.5, 0.5, 0.5, 1.0);
  if (fDk > 0.002) {
    fDX = textureSampleGrad(tFB, tFB_s, fDp.zy, dFdpX.zy, dFdpY.zy);
    fDY = textureSampleGrad(tFB, tFB_s, fDp.xz, dFdpX.xz, dFdpY.xz);
    fDZ = textureSampleGrad(tFB, tFB_s, fDp.xy, dFdpX.xy, dFdpY.xy);
  }
#endif
#ifdef FORT_METAL
  s.albedo *= mix(vec3f(1.0), fA.rgb * 2.0, 0.6);
  fHgt = fA.a;
  fRust = fB.a;
#else
  s.albedo *= fA.rgb * 2.0;
  fHgt = fA.a;
  fCav = fB.a;
#ifdef FORT_DETAIL
  if (fDk > 0.002) {
    fCav *= mix(1.0, (fDX.a * fBw.x + fDY.a * fBw.y + fDZ.a * fBw.z) * 1.15, 0.5 * fDk);
  }
#endif
#endif
  fRoughK = fB.b * 2.0;
#endif
  var fGm = 0.0;
#ifdef FORT_ROCK
  {
    // grass / moss on ledges and gentle slopes (top projection of the ground texture)
    let gA = textureSample(tFGA, tFGA_s, in.triPos.xz * material.fScale * 1.7);
    fGm = smoothstep(0.5, 0.66, in.rock.x + (fHgt - 0.5) * 0.7 + (gA.a - 0.5) * 0.45);
    s.albedo = mix(s.albedo, material.fGrass * gA.rgb * 2.0, fGm);
    s.albedo *= in.rock.y;
  }
#endif
#ifdef FORT_TRI
  s.albedo *= mix(1.0, fCav, 0.65);
#endif
  var fWetR = 0.0;
#ifdef FORT_MARINE
  {
    let my = in.worldPos.y - envWaterHeight(in.worldPos.xz) + (fHgt - 0.5) * 1.4;
    let sub = smoothstep(0.1, -1.3, my);
    let tidal = smoothstep(2.4, 1.3, my) * smoothstep(-1.0, 0.3, my);
    let wet = smoothstep(3.4, 0.4, my);
    // black tidal lichen / algae band, then submerged weed + barnacle crust
    s.albedo = mix(s.albedo, s.albedo * vec3f(0.2, 0.2, 0.17) + vec3f(0.01), tidal * (0.65 + 0.35 * fHgt));
    let weed = mix(vec3f(0.13, 0.14, 0.06), vec3f(0.3, 0.27, 0.18), smoothstep(0.35, 0.75, fHgt));
    s.albedo = mix(s.albedo, weed, sub * 0.78);
    // pale salt crust just above the splash line: dried spray collecting in the pores and run-off streaks
    if (my > 2.5 && my < 8.1) {
      let saltN = fortVN(in.worldPos * vec3f(0.55, 0.11, 0.55)) * 0.65 + fortVN(in.worldPos * 2.3) * 0.35;
      let salt = smoothstep(2.6, 4.0, my) * smoothstep(8.0, 4.4, my) * smoothstep(0.5, 0.78, saltN + (1.0 - fCav) * 0.5 + (0.5 - fHgt) * 0.4);
      s.albedo = mix(s.albedo, vec3f(0.5, 0.49, 0.46), salt * 0.3);
    }
#ifdef FORT_METAL
    // rust blooms on marine steel: the rust/chip mask grows toward the splash zone and with damage
    let rz = smoothstep(6.0, 1.2, my) * (1.0 - sub);
    let rk = smoothstep(0.35, 0.85, fRust * (0.42 + 0.75 * rz + 0.35 * material.uDamage));
    s.albedo = mix(s.albedo, vec3f(0.11, 0.05, 0.022) * (0.8 + 0.4 * fHgt), rk * 0.7);
    fRoughK = mix(fRoughK, 1.7, rk * 0.6);
#endif
    s.albedo *= mix(1.0, 0.58, wet * (1.0 - sub));
    fWetR = wet * (1.0 - sub);
  }
#endif
  // storm/rain wetness on exposed upward-facing concrete, rock & steel
  let fRain = envWetness() * smoothstep(-0.15, 0.65, s.geomNormal.y) * smoothstep(0.0, 1.0, in.worldPos.y);
  if (fRain > 0.01) {
    s.albedo *= 1.0 - 0.28 * fRain * (1.0 - s.metalness * 0.6);
    fWetR = max(fWetR, fRain * 0.75);
  }
  let fSc = fortScorch(in.worldPos, fHgt);
  s.albedo *= 1.0 - material.uDamage * 0.18;
  s.albedo = mix(s.albedo, vec3f(0.02, 0.018, 0.016), fSc * 0.94);

  // roughness: base × texture, wet film, grass, soot (specular AA runs once in surface.ts after EXT_FRAGMENT)
  var fr = material.params.x * fRoughK;
  fr = mix(fr, 0.22, fWetR * 0.85);
#ifdef FORT_ROCK
  fr = mix(fr, 0.93, fGm);
#endif
  fr = mix(fr, 0.97, fSc);
  s.roughness = clamp(fr, 0.045, 1.0);
  // Glossy dielectric seawater / rain film on wet fortress concrete, rock, and steel
  let fCoat = fWetR * (1.0 - fGm * 0.75) * (1.0 - fSc);
  if (fCoat > 0.01) {
    s.clearcoat = max(s.clearcoat, fCoat * 0.55);
    s.clearcoatRoughness = mix(s.clearcoatRoughness, 0.08, fCoat * 0.85);
  }

#if defined(FORT_TRI) && !defined(FORT_NO_NMAP)
  {
    // triplanar tangent-space normals, whiteout-blended onto the object-space normal; a water film
    // fills the micro relief in the splash zone
    var ns = material.fNormal * (1.0 - 0.45 * fWetR);
#ifdef FORT_ROCK
    ns *= 1.0 - fGm * 0.6;
#endif
    var nX = (fBX.xy * 2.0 - 1.0) * ns;
    var nY = (fBY.xy * 2.0 - 1.0) * ns;
    var nZ = (fBZ.xy * 2.0 - 1.0) * ns;
#ifdef FORT_DETAIL
    let dk = ns * fDk;
    nX += (fDX.xy * 2.0 - 1.0) * dk;
    nY += (fDY.xy * 2.0 - 1.0) * dk;
    nZ += (fDZ.xy * 2.0 - 1.0) * dk;
#endif
    let tnX = vec3f(nX + fN.zy, fN.x);
    let tnY = vec3f(nY + fN.xz, fN.y);
    let tnZ = vec3f(nZ + fN.xy, fN.z);
    var nObj = normalize(tnX.zyx * fBw.x + tnY.xzy * fBw.y + tnZ.xyz * fBw.z);
#ifdef FORT_SKIN
    nObj = normalize(mat3x3f(in.m0, in.m1, in.m2) * nObj);
#endif
    s.normal = nObj;
  }
#endif

#ifdef FORT_FLAG
  {
    // thin cloth: sun light falling on the far side diffuses through the weave (unshadowed — the flag
    // flies clear of the structures, and its own shadow-map texel would otherwise block it)
    let fBack = max(dot(-s.normal, frame.sunDir.xyz), 0.0);
    s.emissive += material.uFlagTrans * s.albedo * frame.sunColor.rgb * fBack * RECIPROCAL_PI;
  }
#endif
#ifdef FORT_GLASS
  s.emissive *= in.win * mix(0.05, 1.0, material.uNight) * (1.0 - smoothstep(0.55, 0.95, material.uDamage + in.win * 0.05));
#endif
  if (fSc > 0.6 && material.uDamage > 0.55) {
    let fl = 0.6 + 0.4 * sin(material.uTime * 7.0 + in.worldPos.x * 3.1 + in.worldPos.y * 2.3);
    s.emissive += vec3f(1.0, 0.32, 0.06) * smoothstep(0.86, 1.0, fSc) * smoothstep(0.62, 0.68, fHgt) * fl * (material.uDamage - 0.55) * 6.0;
  }
}
#endif
`;

export interface TriOpts {
  name: string;
  surface?: SurfaceTex;
  /** Texture tiles per world unit. */
  scale?: number;
  normal?: number;
  color: ColorRepresentation;
  roughness: number;
  metalness: number;
  envMapIntensity?: number;
  rock?: boolean;
  ground?: SurfaceTex;
  grass?: ColorRepresentation;
  metal?: boolean;
  marine?: boolean;
  noNormalMap?: boolean;
  /** Skinned rig material (bone-rotated detail normals). */
  skinned?: boolean;
  glass?: boolean;
  emissive?: ColorRepresentation;
  emissiveIntensity?: number;
  side?: Side;
  vertexColors?: boolean;
  physical?: { clearcoat?: number; clearcoatRoughness?: number; sheen?: number; sheenRoughness?: number; sheenColor?: ColorRepresentation };
  /** Cloth: albedo map, local x of the hoist edge, back-light transmission (0..1, thin fabric ≈ 0.3). */
  flag?: { map: Texture; pole: number; translucency?: number };
  kelp?: boolean;
}

function commonUniforms(u: FortUniforms): Record<string, { value: unknown }> {
  return { uDamage: u.uDamage, uTime: u.uTime, uNight: u.uNight, uScorch: u.uScorch, uFallPivot: u.uFallPivot, uFallT: u.uFallT };
}

export function makeFortMaterial(u: FortUniforms, o: TriOpts, mq: MatQuality = { detail: false }): StandardMaterial {
  const defines: Record<string, number> = {};
  const uniforms: Record<string, { value: unknown }> = commonUniforms(u);
  const attributes: Record<string, string> = {};
  const varyings: Record<string, string> = { triPos: 'vec3f', triNrm: 'vec3f' };
  if (!o.flag) {
    defines.FORT_SHOW = 1;
    attributes.aShow = 'vec2f';
  }
  if (o.surface) {
    defines.FORT_TRI = 1;
    uniforms.tFA = { value: o.surface.a };
    uniforms.tFB = { value: o.surface.b };
    uniforms.fScale = { value: o.scale ?? 0.1 };
    uniforms.fNormal = { value: o.normal ?? 1 };
    if (mq.detail) {
      defines.FORT_DETAIL = 1;
      // x: frequency multiplier, y: fade-out distance (m), z: strength
      uniforms.fDetail = { value: new Vector4(4.7, o.metal ? 14 : 22, o.metal ? 0.45 : 0.7, 0) };
    }
  }
  if (o.rock) {
    defines.FORT_ROCK = 1;
    attributes.aRock = 'vec2f';
    varyings.rock = 'vec2f';
    uniforms.tFGA = { value: o.ground!.a };
    uniforms.fGrass = { value: new Color(o.grass ?? 0x56603a) };
  }
  if (o.metal) defines.FORT_METAL = 1;
  if (o.marine) defines.FORT_MARINE = 1;
  if (o.noNormalMap) defines.FORT_NO_NMAP = 1;
  if (o.skinned) {
    defines.FORT_SKIN = 1;
    varyings.m0 = 'vec3f';
    varyings.m1 = 'vec3f';
    varyings.m2 = 'vec3f';
  }
  if (o.glass) {
    defines.FORT_GLASS = 1;
    attributes.aWin = 'f32';
    varyings.win = 'f32';
  }
  if (o.flag) {
    defines.FORT_FLAG = 1;
    uniforms.uFlagPole = { value: o.flag.pole };
    uniforms.uFlagTrans = { value: o.flag.translucency ?? 0 };
  }
  if (o.kelp) {
    defines.FORT_KELP = 1;
    attributes.aKelp = 'vec2f';
  }
  const extension: ShaderExtension = {
    uniforms,
    attributes,
    varyings,
    functions: FUNCS,
    vertex: VERT,
    vertexWorld: o.skinned ? VERT_WORLD_SKIN : undefined,
    fragment: FRAG,
    defines,
  };
  const params = {
    name: o.name,
    color: o.color,
    roughness: o.roughness,
    metalness: o.metalness,
    envMapIntensity: o.envMapIntensity ?? 1,
    vertexColors: o.vertexColors ?? true,
    side: o.side ?? FrontSide,
    emissive: o.emissive !== undefined ? new Color(o.emissive) : undefined,
    emissiveIntensity: o.emissive !== undefined ? (o.emissiveIntensity ?? 1) : undefined,
    map: o.flag?.map,
    extension,
  };
  if (o.physical) {
    const { sheenColor, ...rest } = o.physical;
    return new PhysicalMaterial({ ...params, ...rest, ...(sheenColor !== undefined ? { sheenColor: new Color(sheenColor) } : {}) });
  }
  return new StandardMaterial(params);
}

// ─────────────────────────────────────────────────────────────── lamps (lit lenses, HDR emission)

const LIGHT_VERT = /* wgsl */ `
{
  var k = 1.0;
  let L = in.aLight;
  let lt = material.uTime;
  // blink: aLight.x = frequency (Hz, 0 = steady), aLight.y = phase
  if (L.x > 0.0) {
    let ph = fract(lt * L.x + L.y);
    k *= smoothstep(0.55, 0.75, ph) * (1.0 - smoothstep(0.85, 0.95, ph));
  }
  // night-only weight
  k *= mix(1.0, 0.04 + 0.96 * material.uNight, L.w);
  // damage: flicker before failing at threshold aLight.z
  let th = L.z;
  let dmg = material.uDamage;
  if (dmg >= th) {
    k = 0.0;
  } else if (dmg > th - 0.2) {
    let fl = fract(sin(floor(lt * 14.0 + L.y * 13.0) * 12.9898 + L.y * 78.233) * 43758.5453);
    k *= step(0.35 * (dmg - th + 0.2) / 0.2, fl);
  }
  out.lightK = k;
  var fn0 = vec3f(0.0, 1.0, 0.0);
  if (!fortFall(&p, &fn0, in.aShow)) { p = vec3f(0.0); }
}
`;

const LIGHT_FRAG = /* wgsl */ `
{
  // vertex colour = HDR emission; the lens itself is a pale tinted glass lit by sun and sky
  let hdr = in.color.rgb;
  let tint = hdr / max(max(hdr.r, max(hdr.g, hdr.b)), 1e-3);
  s.albedo = mix(vec3f(0.55), tint * 0.75, 0.45);
  s.roughness = 0.22;
  s.metalness = 0.0;
  s.emissive = hdr * in.lightK;
}
`;

export function makeLightMaterial(u: FortUniforms, name = 'fortress.lights'): StandardMaterial {
  return new StandardMaterial({
    name,
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.22,
    metalness: 0,
    extension: {
      uniforms: commonUniforms(u),
      attributes: { aShow: 'vec2f', aLight: 'vec4f' },
      varyings: { lightK: 'f32' },
      functions: FUNCS,
      vertex: LIGHT_VERT,
      fragment: LIGHT_FRAG,
      defines: { FORT_LIGHT: 1 },
    },
  });
}

// ─────────────────────────────────────────────────────────────── beams (additive cones)

const BEAM_VERT = /* wgsl */ `
{
  let L = in.aLight;
  out.beam = L.x * material.uNight * select(1.0, 0.0, material.uDamage >= L.z);
  var fn0 = vec3f(0.0, 1.0, 0.0);
  if (!fortFall(&p, &fn0, in.aShow)) { p = vec3f(0.0); }
}
`;
/** Soft volumetric look: fade where the cone surface is seen edge-on. */
const BEAM_VERT_WORLD = /* wgsl */ `
out.beamF = abs(dot(wn, normalize(frame.cameraPos.xyz - wp)));
`;
const BEAM_FRAG = /* wgsl */ `
s.albedo *= in.beam * in.beamF * in.beamF * in.beamF;
`;
/** Additive light is attenuated by the haze (transmittance only), never fogged toward the haze colour. */
const BEAM_OUT = /* wgsl */ `
color = envFogTransmit(color, in.worldPos);
`;

export function makeBeamMaterial(u: FortUniforms, name = 'fortress.beams'): BasicMaterial {
  return new BasicMaterial({
    name,
    color: 0xffffff,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    fog: false,
    extension: {
      uniforms: commonUniforms(u),
      attributes: { aShow: 'vec2f', aLight: 'vec4f' },
      varyings: { beam: 'f32', beamF: 'f32' },
      functions: FUNCS,
      vertex: BEAM_VERT,
      vertexWorld: BEAM_VERT_WORLD,
      fragment: BEAM_FRAG,
      output: BEAM_OUT,
      defines: { FORT_BEAM: 1 },
    },
  });
}

export type { FortressTextures };
