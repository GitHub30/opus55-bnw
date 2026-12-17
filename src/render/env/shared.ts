/**
 * Uniforms and GLSL shared by every environment shader AND injected into patched built-in materials.
 * One set of uniform objects exists per Environment; every material references the same objects, so a
 * value written once per frame reaches all programs (no per-material bookkeeping, no recompiles).
 */
import * as THREE from 'three';

export function createSharedUniforms() {
  return {
    uEnvTime: { value: 0 },
    uEnvSunDir: { value: new THREE.Vector3(0, 1, 0) },
    /** Sky-view LUT (radiance, our units). */
    uEnvSkyLUT: { value: null as THREE.Texture | null },
    /** x: haze density at sea level, y: 1/scale height, z: tint mix, w: reference horizon luminance */
    uEnvHaze: { value: new THREE.Vector4(0.001, 1 / 50, 0, 0) },
    uEnvHazeTint: { value: new THREE.Vector3(1, 1, 1) },
    uEnvZFront: { value: 12 },
    /** Water height field around the lane (R = height). */
    uEnvHeightTex: { value: null as THREE.Texture | null },
    /** x0, z0, 1/width, 1/depth of the height-field rectangle */
    uEnvHeightRect: { value: new THREE.Vector4(-256, -50, 1 / 512, 1 / 64) },
    uEnvWaterAbsorb: { value: new THREE.Vector3(0.055, 0.02, 0.014) },
    uEnvWaterKd: { value: new THREE.Vector3(0.045, 0.016, 0.011) },
    /** scatter colour × absorb (in-scatter per unit length at the surface, isotropic phase = 1) */
    uEnvWaterScatter: { value: new THREE.Vector3(0.001, 0.002, 0.002) },
    uEnvWaterDeep: { value: new THREE.Vector3(0.003, 0.005, 0.018) },
    /** Tint applied to sky (IBL) light on submerged surfaces. */
    uEnvWaterAmbient: { value: new THREE.Vector3(0.3, 0.7, 0.9) },
    /** xyz: direction toward the sun as seen from under water (refracted), w: phase anisotropy g */
    uEnvRefract: { value: new THREE.Vector4(0, 1, 0, 0.7) },
    uEnvCaustics: { value: null as THREE.Texture | null },
    /** x: strength, y: world→uv scale, z: (unused), w: depth fade per unit */
    uEnvCausticParams: { value: new THREE.Vector4(1, 1 / 9, 0, 0.05) },
    /** 1 while rendering the planar reflection (everything is treated as above water). */
    uEnvReflPass: { value: 0 },
    /** Lightning flash 0..1 */
    uEnvFlash: { value: 0 },
    /** Distant terrain detail (see terrain.ts): x = max relief octaves, y = relief strength, z = snowline, w = enable */
    uEnvTerrain: { value: new THREE.Vector4(7, 1, 285, 1) },
  };
}
export type SharedUniforms = ReturnType<typeof createSharedUniforms>;

/** Uniform declarations + helper functions. Safe to include in any fragment shader once. */
export const ENV_COMMON_GLSL = /* glsl */ `
#ifndef ENV_COMMON
#define ENV_COMMON
uniform float uEnvTime;
uniform vec3 uEnvSunDir;
uniform sampler2D uEnvSkyLUT;
uniform vec4 uEnvHaze;
uniform vec3 uEnvHazeTint;
uniform float uEnvZFront;
uniform sampler2D uEnvHeightTex;
uniform vec4 uEnvHeightRect;
uniform vec3 uEnvWaterAbsorb;
uniform vec3 uEnvWaterKd;
uniform vec3 uEnvWaterScatter;
uniform vec3 uEnvWaterDeep;
uniform vec3 uEnvWaterAmbient;
uniform vec4 uEnvRefract;
uniform sampler2D uEnvCaustics;
uniform vec4 uEnvCausticParams;
uniform float uEnvReflPass;
uniform float uEnvFlash;
uniform vec4 uEnvTerrain;

#define ENV_PI 3.14159265359

vec2 envSkyUV(vec3 dir) {
  float az = atan(dir.x, -dir.z);
  float el = asin(clamp(dir.y, 0.0, 1.0));
  return vec2(az * (0.5 / ENV_PI) + 0.5, sqrt(el * (2.0 / ENV_PI)));
}
vec3 envSkyColor(vec3 dir) {
  return texture2D(uEnvSkyLUT, envSkyUV(dir)).rgb;
}
/** Haze / mist grading applied near the horizon (identical for sky, clouds, reflections and fog). */
vec3 envHorizonTint(vec3 dir) {
  float k = uEnvHaze.z * exp(-max(dir.y, 0.0) * 9.0);
  return mix(vec3(1.0), uEnvHazeTint, k);
}

/** Water surface height at world XZ (height field around the lane, mean level elsewhere). */
float envWaterHeight(vec2 xz) {
  vec2 uv = (xz - uEnvHeightRect.xy) * uEnvHeightRect.zw;
  vec2 e = min(uv, 1.0 - uv);
  float w = clamp(min(e.x, e.y) * 40.0, 0.0, 1.0);
  if (w <= 0.0) return 0.0;
  return texture2D(uEnvHeightTex, uv).r * w;
}

/** 1 below the local water surface inside the cutaway water body, else 0. */
float envUnderwater(vec3 p) {
  if (uEnvReflPass > 0.5 || p.z >= uEnvZFront) return 0.0;
  return p.y < envWaterHeight(p.xz) ? 1.0 : 0.0;
}

/** Air transmittance + in-scatter between C and P (height fog, sky-coloured, sun-aware via the LUT). */
float envAirTransmittance(vec3 P, vec3 C, out vec3 fogCol) {
  vec3 v = P - C;
  vec3 dir = normalize(v + vec3(0.0, 0.0, -1e-5));
  // lateral offsets count less, so iso-haze lines stay straight across the wide side-on frame
  float d = length(vec3(v.x * 0.35, v.y, v.z));
  float k = uEnvHaze.y;
  float y0 = max(C.y, 0.0) * k;
  float y1 = max(P.y, 0.0) * k;
  float h0 = exp(-y0);
  float dy = y1 - y0;
  float prof = abs(dy) > 1e-3 ? (h0 - exp(-y1)) / dy : h0;
  // haze builds up beyond a clear near field (soft knee at 260 units): the battle lane and the
  // cutaway stay crisp, the far sea, scenery and horizon fade into the sky
  float kx = 6.0 * (d - 260.0) / 260.0;
  float dd = (260.0 / 6.0) * (kx > 20.0 ? kx : log(1.0 + exp(kx)));
  float T = exp(-uEnvHaze.x * dd * prof);
  vec3 hd = normalize(vec3(dir.x, max(dir.y, 0.0), dir.z));
  fogCol = envSkyColor(hd) * envHorizonTint(hd);
  // an optically thin layer of haze cannot glow like the optically thick horizon: limit the
  // forward-scattering peak (toward a low sun) for short paths; long paths converge to the sky exactly
  float lumF = dot(fogCol, vec3(0.2126, 0.7152, 0.0722));
  float cap = uEnvHaze.w * mix(1.5, 400.0, pow(1.0 - T, 8.0));
  fogCol *= min(1.0, cap / max(lumF, 1e-6));
  fogCol += uEnvFlash * vec3(0.55, 0.6, 0.75) * 0.6;
  return T;
}
vec3 envHazeAir(vec3 color, vec3 P, vec3 C) {
  vec3 fc;
  float T = envAirTransmittance(P, C, fc);
  return color * T + fc * (1.0 - T);
}

float envPhase(float mu) {
  float g = uEnvRefract.w;
  float g2 = g * g;
  float hg = (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * mu, 1e-3), 1.5);
  return 0.55 + 0.45 * hg;
}

/**
 * Light scattered by the water body along a path of length L whose depth goes linearly from dE to dP
 * (single scattering with depth-attenuated downwelling light; analytic integral).
 */
vec3 envWaterInscatter(float L, float dE, float dP, vec3 rd) {
  float m = (dP - dE) / max(L, 1e-3);
  vec3 a = uEnvWaterAbsorb + uEnvWaterKd * m;
  a = mix(vec3(1e-4), a, step(vec3(1e-4), abs(a)));
  vec3 f = (1.0 - exp(-a * L)) / a;
  vec3 light = uEnvWaterScatter * exp(-uEnvWaterKd * max(dE, 0.0)) * envPhase(dot(rd, uEnvRefract.xyz));
  return light * f + uEnvWaterDeep * (1.0 - exp(-uEnvWaterAbsorb * L));
}

/**
 * Entry point of the view ray C→P into the cutaway water body (front plane z = zFront below the
 * local surface, otherwise the top surface). Returns the entry point; dE = depth below the surface at entry.
 */
vec3 envWaterEntry(vec3 P, vec3 C, float etaP, out float dE) {
  vec3 rd = P - C;
  dE = 0.0;
  if (C.z > uEnvZFront && rd.z < -1e-4) {
    float t = (uEnvZFront - C.z) / rd.z;
    if (t > 0.0 && t < 1.0) {
      vec3 E = C + rd * t;
      float etaE = envWaterHeight(vec2(E.x, uEnvZFront));
      if (E.y < etaE) {
        dE = etaE - E.y;
        return E;
      }
    }
  }
  float ts = clamp((C.y - etaP) / max(C.y - P.y, 1e-4), 0.0, 1.0);
  return C + rd * ts;
}

/** Full fog for an opaque surface point P seen from C: under-water optics + haze along the air part. */
vec3 envFogFrom(vec3 color, vec3 P, vec3 C) {
  if (uEnvReflPass > 0.5) return envHazeAir(color, P, C);
  float etaP = envWaterHeight(P.xz);
  if (P.z >= uEnvZFront || P.y >= etaP) return envHazeAir(color, P, C);
  float dE;
  vec3 E = envWaterEntry(P, C, etaP, dE);
  float L = length(P - E);
  vec3 rd = (P - C) / max(length(P - C), 1e-4);
  vec3 T = exp(-uEnvWaterAbsorb * L);
  color = color * T + envWaterInscatter(L, dE, etaP - P.y, rd);
  return envHazeAir(color, E, C);
}
vec3 envFog(vec3 color, vec3 worldPos) { return envFogFrom(color, worldPos, cameraPosition); }

/** Attenuation only (for additive glows / emissive particles): no in-scatter is added. */
vec3 envFogTransmit(vec3 color, vec3 P) {
  vec3 C = cameraPosition;
  vec3 fc;
  if (uEnvReflPass > 0.5) return color * envAirTransmittance(P, C, fc);
  float etaP = envWaterHeight(P.xz);
  if (P.z >= uEnvZFront || P.y >= etaP) return color * envAirTransmittance(P, C, fc);
  float dE;
  vec3 E = envWaterEntry(P, C, etaP, dE);
  return color * exp(-uEnvWaterAbsorb * length(P - E)) * envAirTransmittance(E, C, fc);
}

/** Caustic light factor (mean ≈ 1) on a submerged surface at depth d with world normal n. */
float envCaustics(vec3 P, vec3 n, float d) {
  if (uEnvCausticParams.x <= 0.0) return 1.0;
  vec3 r = uEnvRefract.xyz;
  vec2 q = P.xz + r.xz / max(r.y, 0.25) * d;
  float s = uEnvCausticParams.y;
  float t = uEnvTime;
  float blur = clamp(d * 0.12, 0.0, 3.5);
  float c1 = texture2D(uEnvCaustics, q * s + vec2(0.021, 0.013) * t, blur).r;
  float c2 = texture2D(uEnvCaustics, q * s * 1.31 + vec2(-0.017, 0.019) * t + 0.37, blur).r;
  float c = min(c1, c2) * 1.9;
  float facing = smoothstep(-0.15, 0.7, dot(n, r));
  float fade = exp(-d * uEnvCausticParams.w) * smoothstep(0.0, 0.8, d);
  return 1.0 + (c - 1.0) * uEnvCausticParams.x * facing * fade;
}
#endif
`;
