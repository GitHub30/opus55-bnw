/**
 * The environment's WGSL chunk — compiled by the renderer into EVERY shader (materials, custom ShaderMaterials,
 * the IBL capture), installed once with renderer.setEnvironment(). It implements the engine's environment
 * interface (src/gpu/shaders/frame.ts):
 *
 *   envSkyRadiance(dir)                 sky (+ 2D cloud deck) for the IBL capture; sea colour below the horizon
 *   envSunVisibility(worldPos)          cloud shadows on the direct sun
 *   envModulateLighting(P, N, &terms)   cutaway water body: depth-attenuated sun with caustics, blue-green ambient
 *   envFog(color, worldPos)             under-water absorption + in-scatter, then sky-coloured height haze
 *   envUnderwater(worldPos)             1 below the live water surface inside the cutaway
 *
 * plus helpers custom shaders may call: envFogTransmit (attenuation only, for additive glows), envWaterHeight,
 * envSkyColor, envHazeAir, envWaterInscatter, envCaustics.
 *
 * Everything is evaluated with explicit-LOD sampling (no derivatives), so the same functions work in vertex,
 * fragment and compute stages. The planar reflection pass is recognised by its clip plane (frame.clipPlane.y > 0):
 * there every point counts as above water.
 */
import { Vector4 } from '../../gpu';
import type { Texture, TextureBindingType } from '../../gpu';

export function createEnvUniforms() {
  return {
    /** xyz: direction toward the sun / moon, w: time (s). */
    sunDir: { value: new Vector4(0, 1, 0, 0) },
    /** x: haze density at sea level, y: 1/scale height, z: tint mix, w: reference horizon luminance. */
    haze: { value: new Vector4(0.001, 1 / 50, 0, 1) },
    /** rgb: haze tint, w: lightning flash 0..1. */
    hazeTint: { value: new Vector4(1, 1, 1, 0) },
    /** Water height field rectangle: x0, z0, 1/width, 1/depth. */
    heightRect: { value: new Vector4(-256, -50, 1 / 512, 1 / 64) },
    /** rgb: beam attenuation per unit, w: cutaway front plane z. */
    waterAbsorb: { value: new Vector4(0.055, 0.02, 0.014, 12) },
    /** rgb: diffuse downwelling attenuation per unit depth, w: caustics world → uv scale. */
    waterKd: { value: new Vector4(0.045, 0.016, 0.011, 1 / 9) },
    /** rgb: in-scatter per unit length at the surface, w: caustics strength. */
    waterScatter: { value: new Vector4(0.001, 0.002, 0.002, 1) },
    /** rgb: faint ambient surviving at depth, w: caustics depth fade per unit. */
    waterDeep: { value: new Vector4(0.003, 0.005, 0.018, 0.05) },
    /** rgb: tint of the sky light on submerged surfaces, w: cloud-shadow strength. */
    waterAmbient: { value: new Vector4(0.3, 0.7, 0.9, 0) },
    /** xyz: sun direction seen from under water (refracted), w: phase anisotropy g. */
    refract: { value: new Vector4(0, 1, 0, 0.7) },
    /** rgb: sea colour below the horizon (IBL), w: unused. */
    seaColor: { value: new Vector4(0.02, 0.05, 0.08, 0) },
    /** Cloud-shadow map rectangle: x0, z0, 1/width, 1/depth. */
    cloudRect: { value: new Vector4(-1200, -1700, 1 / 2400, 1 / 2400) },
  };
}
export type EnvUniforms = ReturnType<typeof createEnvUniforms>;

export function createEnvTextureSlots(): Record<string, { value: Texture | null; type: TextureBindingType }> {
  return {
    /**
     * Sky-view LUT array (u = azimuth from -Z toward +X, v = sqrt(elevation)), radiance. Layer 0: clear sky;
     * layer 1: sky × horizon tint with the 2D cloud deck composited (IBL source).
     */
    tEnvSky: { value: null, type: 'texture_2d_array' },
    /** Swell height field around the lane: r = height, g/b = normal xz, a = Jacobian. */
    tEnvHeight: { value: null, type: 'texture_2d' },
    /** Tiling caustics pattern (mean ≈ 1 after the shader's normalisation), mip-mapped. */
    tEnvCaustics: { value: null, type: 'texture_2d' },
    /** Cloud transmittance toward the sun for ground points (r), over env.cloudRect. */
    tEnvCloudShadow: { value: null, type: 'texture_2d' },
  };
}

export const ENV_WGSL = /* wgsl */ `
const ENV_PI: f32 = 3.14159265359;

/** True while rendering the planar reflection (its clip plane keeps y >= 0): nothing is under water there. */
fn envReflPass() -> bool { return frame.clipPlane.y > 0.5; }
fn envTime() -> f32 { return env.sunDir.w; }

fn envSkyUV(dir: vec3f) -> vec2f {
  let az = atan2(dir.x, -dir.z);
  let el = asin(clamp(dir.y, 0.0, 1.0));
  let h = f32(textureDimensions(tEnvSky).y);
  return vec2f(az * (0.5 / ENV_PI) + 0.5, clamp(sqrt(el * (2.0 / ENV_PI)), 0.5 / h, 1.0 - 0.5 / h));
}
/** 0..1 surface wetness from rain/storm spray (packed in env.seaColor.w). */
fn envWetness() -> f32 { return env.seaColor.w; }

/** Clear-sky radiance (atmosphere LUT) toward dir (directions below the horizon read the horizon). */
fn envSkyColor(dir: vec3f) -> vec3f {
  return textureSampleLevel(tEnvSky, linearRepeat, envSkyUV(dir), 0, 0.0).rgb;
}
/** Haze / mist grading near the horizon (identical for sky, clouds, reflections and fog). */
fn envHorizonTint(dir: vec3f) -> vec3f {
  let k = env.haze.z * exp(-max(dir.y, 0.0) * 9.0);
  return mix(vec3f(1.0), env.hazeTint.rgb, k);
}

fn envSkyRadiance(dir: vec3f) -> vec3f {
  if (dir.y >= 0.0) {
    return textureSampleLevel(tEnvSky, linearRepeat, envSkyUV(dir), 1, 0.0).rgb;
  }
  // the sea below the horizon: dim reflection of the horizon blending into the water body colour
  let k = clamp(-dir.y * 3.0, 0.0, 1.0);
  let hd = normalize(vec3f(dir.x, 0.0, dir.z - 1e-5));
  let hz = envSkyColor(hd) * envHorizonTint(hd);
  return mix(hz * 0.55, env.seaColor.rgb, k);
}

/** Water surface height at world XZ (swell height field around the lane, mean level elsewhere). */
fn envWaterHeight(xz: vec2f) -> f32 {
  let uv = (xz - env.heightRect.xy) * env.heightRect.zw;
  let e = min(uv, vec2f(1.0) - uv);
  let w = clamp(min(e.x, e.y) * 40.0, 0.0, 1.0);
  if (w <= 0.0) { return 0.0; }
  return textureSampleLevel(tEnvHeight, linearClamp, uv, 0.0).r * w;
}

/** 1 below the local water surface inside the cutaway water body, else 0. */
fn envUnderwater(p: vec3f) -> f32 {
  if (envReflPass() || p.z >= env.waterAbsorb.w) { return 0.0; }
  return select(0.0, 1.0, p.y < envWaterHeight(p.xz));
}

/** Direct-sun visibility through the cloud deck (cloud shadows). */
fn envSunVisibility(p: vec3f) -> vec3f {
  let k = env.waterAmbient.w;
  if (k <= 0.0) { return vec3f(1.0); }
  // shadow map holds ground (y = 0) points: slide along the sun ray to the point's height
  let s = env.sunDir.xyz;
  let q = p.xz + s.xz / max(s.y, 0.08) * max(p.y, 0.0);
  let uv = (q - env.cloudRect.xy) * env.cloudRect.zw;
  let e = min(uv, vec2f(1.0) - uv);
  let w = clamp(min(e.x, e.y) * 12.0, 0.0, 1.0);
  let T = textureSampleLevel(tEnvCloudShadow, linearClamp, uv, 0.0).r;
  return vec3f(mix(1.0, T, k * w));
}

struct EnvAir { col: vec3f, T: f32 }

/** Air transmittance + in-scatter between C and P (height haze, sky-coloured, sun-aware through the LUT). */
fn envAir(P: vec3f, C: vec3f) -> EnvAir {
  let v = P - C;
  let dir = normalize(v + vec3f(0.0, 0.0, -1e-5));
  // lateral offsets count less, so iso-haze lines stay straight across the wide side-on frame
  let d = length(vec3f(v.x * 0.35, v.y, v.z));
  let k = env.haze.y;
  let y0 = max(C.y, 0.0) * k;
  let y1 = max(P.y, 0.0) * k;
  let h0 = exp(-y0);
  let dy = y1 - y0;
  let prof = select(h0, (h0 - exp(-y1)) / dy, abs(dy) > 1e-3);
  // haze builds up beyond a clear near field (soft knee at 260 units): the battle lane and the cutaway stay
  // crisp, the far sea, scenery and horizon fade into the sky
  let kx = 6.0 * (d - 260.0) / 260.0;
  let dd = (260.0 / 6.0) * select(log(1.0 + exp(kx)), kx, kx > 20.0);
  var a: EnvAir;
  a.T = exp(-env.haze.x * dd * prof);
  let hd = normalize(vec3f(dir.x, max(dir.y, 0.0), dir.z));
  let suv = envSkyUV(hd);
  var fc = textureSampleLevel(tEnvSky, linearRepeat, suv, 0, 0.0).rgb * envHorizonTint(hd);
  // Subtle horizon blend with the cloud-composited sky layer removes luminance seams under cloudy decks
  let cloudMix = env.waterAmbient.w * 0.22 * exp(-max(hd.y, 0.0) * 14.0);
  if (cloudMix > 0.01) {
    let fcc = textureSampleLevel(tEnvSky, linearRepeat, suv, 1, 0.0).rgb;
    fc = mix(fc, fcc, cloudMix);
  }
  // an optically thin layer of haze cannot glow like the optically thick horizon: limit the forward-scattering
  // peak (toward a low sun) for short paths; long paths converge to the sky exactly
  let lumF = dot(fc, vec3f(0.2126, 0.7152, 0.0722));
  let cap = env.haze.w * mix(1.5, 400.0, pow(1.0 - a.T, 8.0));
  fc *= min(1.0, cap / max(lumF, 1e-6));
  fc += env.hazeTint.w * vec3f(0.55, 0.6, 0.75) * 0.6;
  a.col = fc;
  return a;
}
fn envHazeAir(color: vec3f, P: vec3f, C: vec3f) -> vec3f {
  let a = envAir(P, C);
  return color * a.T + a.col * (1.0 - a.T);
}

fn envPhase(mu: f32) -> f32 {
  let g = env.refract.w;
  let g2 = g * g;
  let hg = (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * mu, 1e-3), 1.5);
  return 0.55 + 0.45 * hg;
}

/**
 * Light scattered by the water body along a path of length L whose depth goes linearly from dE to dP
 * (single scattering with depth-attenuated downwelling light; analytic integral).
 */
fn envWaterInscatter(L: f32, dE: f32, dP: f32, rd: vec3f) -> vec3f {
  let m = (dP - dE) / max(L, 1e-3);
  var a = env.waterAbsorb.rgb + env.waterKd.rgb * m;
  a = select(vec3f(1e-4), a, abs(a) >= vec3f(1e-4));
  let f = (vec3f(1.0) - exp(-a * L)) / a;
  let light = env.waterScatter.rgb * exp(-env.waterKd.rgb * max(dE, 0.0)) * envPhase(dot(rd, env.refract.xyz));
  return light * f + env.waterDeep.rgb * (vec3f(1.0) - exp(-env.waterAbsorb.rgb * L));
}

struct EnvEntry { E: vec3f, dE: f32 }

/**
 * Entry point of the view ray C→P into the cutaway water body (front plane z = zFront below the local surface,
 * otherwise the top surface); dE = depth below the surface at the entry.
 */
fn envWaterEntry(P: vec3f, C: vec3f, etaP: f32) -> EnvEntry {
  let rd = P - C;
  let zf = env.waterAbsorb.w;
  var r: EnvEntry;
  r.dE = 0.0;
  if (C.z > zf && rd.z < -1e-4) {
    let t = (zf - C.z) / rd.z;
    if (t > 0.0 && t < 1.0) {
      let E = C + rd * t;
      let etaE = envWaterHeight(vec2f(E.x, zf));
      if (E.y < etaE) {
        r.E = E;
        r.dE = etaE - E.y;
        return r;
      }
    }
  }
  let ts = clamp((C.y - etaP) / max(C.y - P.y, 1e-4), 0.0, 1.0);
  r.E = C + rd * ts;
  return r;
}

/** Single-pass fog decomposition (fog(c) = c * T + S) so transparent shaders never evaluate envFog twice. */
struct EnvFog { T: vec3f, S: vec3f }
fn envFogParts(P: vec3f) -> EnvFog {
  let C = frame.cameraPos.xyz;
  var r: EnvFog;
  if (envReflPass() || P.z >= env.waterAbsorb.w) {
    let a = envAir(P, C);
    r.T = vec3f(a.T);
    r.S = a.col * (1.0 - a.T);
    return r;
  }
  let etaP = envWaterHeight(P.xz);
  if (P.y >= etaP) {
    let a = envAir(P, C);
    r.T = vec3f(a.T);
    r.S = a.col * (1.0 - a.T);
    return r;
  }
  let en = envWaterEntry(P, C, etaP);
  let L = length(P - en.E);
  let rd = (P - C) / max(length(P - C), 1e-4);
  let Tw = exp(-env.waterAbsorb.rgb * L);
  let Sw = envWaterInscatter(L, en.dE, etaP - P.y, rd);
  let a = envAir(en.E, C);
  r.T = Tw * a.T;
  r.S = Sw * a.T + a.col * (1.0 - a.T);
  return r;
}

/** Full fog for an opaque surface point P seen from C: under-water optics + haze along the air part. */
fn envFogFrom(color: vec3f, P: vec3f, C: vec3f) -> vec3f {
  if (envReflPass() || P.z >= env.waterAbsorb.w) { return envHazeAir(color, P, C); }
  let etaP = envWaterHeight(P.xz);
  if (P.y >= etaP) { return envHazeAir(color, P, C); }
  let en = envWaterEntry(P, C, etaP);
  let L = length(P - en.E);
  let rd = (P - C) / max(length(P - C), 1e-4);
  let T = exp(-env.waterAbsorb.rgb * L);
  let c = color * T + envWaterInscatter(L, en.dE, etaP - P.y, rd);
  return envHazeAir(c, en.E, C);
}
fn envFog(color: vec3f, worldPos: vec3f) -> vec3f { return envFogFrom(color, worldPos, frame.cameraPos.xyz); }

/** Attenuation only (additive glows, emissive particles, rain): no in-scatter is added. */
fn envFogTransmit(color: vec3f, P: vec3f) -> vec3f {
  let C = frame.cameraPos.xyz;
  if (envReflPass() || P.z >= env.waterAbsorb.w) { return color * envAir(P, C).T; }
  let etaP = envWaterHeight(P.xz);
  if (P.y >= etaP) { return color * envAir(P, C).T; }
  let en = envWaterEntry(P, C, etaP);
  return color * exp(-env.waterAbsorb.rgb * length(P - en.E)) * envAir(en.E, C).T;
}

fn envCausticTap(uv1: vec2f, uv2: vec2f, lod: f32) -> f32 {
  let c1 = textureSampleLevel(tEnvCaustics, linearRepeat, uv1, lod).r;
  let c2 = textureSampleLevel(tEnvCaustics, linearRepeat, uv2, lod).r;
  return min(c1, c2);
}

/** Caustic light factor (mean ≈ 1, slightly dispersed per channel) on a submerged surface at depth d, normal n. */
fn envCaustics(P: vec3f, n: vec3f, d: f32) -> vec3f {
  let strength = env.waterScatter.w;
  if (strength <= 0.0) { return vec3f(1.0); }
  let r = env.refract.xyz;
  let q = P.xz + r.xz / max(r.y, 0.25) * d;
  let s = env.waterKd.w;
  let t = env.sunDir.w;
  // pixel footprint → mip level (no derivatives, so this works in any stage), plus blur growing with depth
  let dist = distance(P, frame.cameraPos.xyz);
  let px = dist * 2.0 / max(frame.proj[1][1] * frame.viewport.y, 1e-4);
  let texN = f32(textureDimensions(tEnvCaustics).x);
  let lod = log2(max(px * s * texN, 1.0)) + clamp(d * 0.12, 0.0, 3.5);
  let uv1 = q * s + vec2f(0.021, 0.013) * t;
  let uv2 = q * s * 1.31 + vec2f(-0.017, 0.019) * t + vec2f(0.37);
  // dispersion: red and blue focus at slightly different depths
  let o = r.xz * (0.0025 + d * 0.00012);
  let c = vec3f(envCausticTap(uv1 - o, uv2 - o * 1.31, lod), envCausticTap(uv1, uv2, lod), envCausticTap(uv1 + o, uv2 + o * 1.31, lod)) * 1.9;
  let facing = smoothstep(-0.15, 0.7, dot(n, r));
  let fade = exp(-d * env.waterDeep.w) * smoothstep(0.0, 0.8, d);
  return vec3f(1.0) + (c - vec3f(1.0)) * (strength * facing * fade);
}

/** Cutaway water body: depth-attenuated sun (with caustics) and blue-green sky light on submerged surfaces. */
fn envModulateLighting(P: vec3f, N: vec3f, t: ptr<function, LightingTerms>) {
  if (envReflPass() || P.z >= env.waterAbsorb.w) { return; }
  let depth = envWaterHeight(P.xz) - P.y;
  if (depth <= -0.05) { return; }
  let w = smoothstep(-0.05, 0.5, depth);
  let d = max(depth, 0.0);
  let kd = exp(-env.waterKd.rgb * d);
  let c = envCaustics(P, N, d);
  let one = vec3f(1.0);
  (*t).directDiffuse *= mix(one, kd * c, w);
  (*t).directSpecular *= mix(one, kd * 0.35, w);
  (*t).indirectDiffuse *= mix(one, kd * env.waterAmbient.rgb, w);
  (*t).indirectSpecular *= mix(one, kd * env.waterAmbient.rgb * 0.3, w);
}
`;
