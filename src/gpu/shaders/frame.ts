/**
 * WGSL shared by every render pipeline: the per-view Frame uniforms (group 0), the environment hook
 * functions, instance storage (group 2) and small helpers.
 *
 * Group 0 (per view):
 *   0 frame        uniform Frame
 *   1 shadowMap    texture_depth_2d_array   (sun cascades)
 *   2 shadowSamp   sampler_comparison
 *   3 envSpecular  texture_cube<f32>         (GGX-prefiltered sky, roughness → mip)
 *   4 linearClamp  sampler
 *   5 brdfLUT      texture_2d<f32>           (split-sum DFG: x = scale, y = bias)
 *   6 sceneColor   texture_2d<f32>           (opaque HDR color — valid in the transparent pass only)
 *   7 sceneDepth   texture_2d<f32>           (opaque raw depth, r32float, textureLoad — transparent pass only)
 *   8 envSH        storage array<vec4f, 9>   (irradiance SH of the sky / π: diffuse = albedo · shIrradiance(n))
 *   9 linearRepeat sampler
 *  10 env          uniform EnvUniforms       (struct defined by the environment module)
 *  11+ environment textures (declared by the environment module)
 *
 * Group 2 (per draw): 0 instances: storage array<Instance> (dynamic offset). Plain meshes have one instance,
 * InstancedMesh one per instance, SkinnedMesh [mesh, bone0, bone1, …].
 */

export const MAX_POINT_LIGHTS = 16;
export const MAX_CASCADES = 4;

export const FRAME_STRUCT_WGSL = /* wgsl */ `
struct PointLight {
  posRange: vec4f,   // xyz world position, w = cutoff distance (0 = infinite)
  color: vec4f,      // rgb = color * intensity, w = decay exponent
}

struct Frame {
  view: mat4x4f,
  proj: mat4x4f,
  viewProj: mat4x4f,
  invView: mat4x4f,
  invProj: mat4x4f,
  invViewProj: mat4x4f,
  prevViewProj: mat4x4f,
  cameraPos: vec4f,      // xyz, w = time (s)
  cameraDir: vec4f,      // xyz forward, w = near
  viewport: vec4f,       // width, height, 1/width, 1/height (render target pixels)
  params: vec4f,         // x = far, y = exposure, z = dt, w = frame index
  sunDir: vec4f,         // xyz toward the sun (normalized), w = 1 if shadows are on
  sunColor: vec4f,       // rgb radiance (color * intensity), w = 1 if the sun is on
  ambientSky: vec4f,     // hemisphere/ambient sky radiance, w = IBL intensity
  ambientGround: vec4f,  // hemisphere ground radiance, w = 1 when the view is orthographic
  clipPlane: vec4f,      // world plane (n, d): keep n·p + d >= 0 (reflection pass)
  cascades: array<mat4x4f, ${MAX_CASCADES}>,
  cascadeSplits: vec4f,  // view-space distance where each cascade ends
  cascadeTexels: vec4f,  // exact world-space texel width of each cascade (tightens normal bias)
  shadowParams: vec4f,   // x = depth bias, y = normal bias (texels), z = 1 / map size, w = cascade count
  shadowParams2: vec4f,  // x = softness (texels), y = fade start (fraction of last split), z = screen AO strength (0 = off), w = 1: AO debug view
  pointInfo: vec4f,      // x = point light count
  points: array<PointLight, ${MAX_POINT_LIGHTS}>,
}

struct Instance {
  model: mat4x4f,
  color: vec4f,
}

/** Lighting of a lit surface before it is summed (see envModulateLighting). */
struct LightingTerms {
  directDiffuse: vec3f,
  directSpecular: vec3f,
  indirectDiffuse: vec3f,
  indirectSpecular: vec3f,
}
`;

export const FRAME_BINDINGS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var shadowMap: texture_depth_2d_array;
@group(0) @binding(2) var shadowSamp: sampler_comparison;
@group(0) @binding(3) var envSpecular: texture_cube<f32>;
@group(0) @binding(4) var linearClamp: sampler;
@group(0) @binding(5) var brdfLUT: texture_2d<f32>;
@group(0) @binding(6) var sceneColor: texture_2d<f32>;
@group(0) @binding(7) var sceneDepth: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> envSH: array<vec4f, 9>;
@group(0) @binding(9) var linearRepeat: sampler;
/** Screen-space AO + sun contact-shadow history (R = AO visibility, G = linear depth, B = sun contact shadow); see renderer/ssao.ts. */
@group(0) @binding(40) var aoTex: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> instances: array<Instance>;
`;

/** Helpers every shader gets (after the bindings and the environment chunk). */
export const HELPERS_WGSL = /* wgsl */ `
const PI: f32 = 3.141592653589793;
const RECIPROCAL_PI: f32 = 0.3183098861837907;
const EPSILON: f32 = 1e-6;

fn saturate(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }
fn saturate3(x: vec3f) -> vec3f { return clamp(x, vec3f(0.0), vec3f(1.0)); }
fn pow2(x: f32) -> f32 { return x * x; }
fn pow4(x: f32) -> f32 { let x2 = x * x; return x2 * x2; }
fn luminance(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

/** Clip-space xy/w (NDC) → texture uv (v down, WebGPU framebuffer convention). */
fn ndcToUV(ndc: vec2f) -> vec2f { return vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5); }
/** @builtin(position).xy → uv of the current render target. */
fn screenUV(fragCoord: vec2f) -> vec2f { return fragCoord * frame.viewport.zw; }
fn timeSeconds() -> f32 { return frame.cameraPos.w; }

/** Reversed-Z raw depth → positive view-space distance along the view axis. */
fn linearDepth(d: f32) -> f32 {
  if (frame.ambientGround.w > 0.5) {
    // orthographic: z_ndc = (z_view + far) / (far - near)  →  -z_view = far - d (far - near)
    let n = frame.cameraDir.w;
    let f = frame.params.x;
    return f - d * (f - n);
  }
  let p = frame.proj;
  // z_clip = p22 z + p32, w = -z  →  d = -p22 + p32 / (-z)  →  -z = p32 / (d + p22)
  return p[3][2] / max(d + p[2][2], 1e-7);
}

/** Opaque scene depth (raw) at a fragment (transparent pass only). */
fn sceneDepthAt(fragCoord: vec2f) -> f32 {
  let dims = vec2i(textureDimensions(sceneDepth));
  let c = clamp(vec2i(fragCoord), vec2i(0), dims - vec2i(1));
  return textureLoad(sceneDepth, c, 0).r;
}

/** World position reconstructed from uv + raw depth. */
fn worldFromDepth(uv: vec2f, d: f32) -> vec3f {
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let w = frame.invViewProj * ndc;
  return w.xyz / w.w;
}

fn instanceModel(ii: u32) -> mat4x4f { return instances[ii].model; }

/** Inverse-transpose of the upper 3x3 (up to scale) via cofactors: correct normals for non-uniform scale. */
fn normalMatrix(m: mat4x4f) -> mat3x3f {
  let a = m[0].xyz;
  let b = m[1].xyz;
  let c = m[2].xyz;
  let det = dot(a, cross(b, c));
  let s = select(1.0, -1.0, det < 0.0);
  return mat3x3f(cross(b, c) * s, cross(c, a) * s, cross(a, b) * s);
}

/** Irradiance / π from the environment SH (multiply by the diffuse color). */
fn shIrradiance(n: vec3f) -> vec3f {
  let x = n.x; let y = n.y; let z = n.z;
  var r = envSH[0].rgb * 0.886227;
  r += envSH[1].rgb * (2.0 * 0.511664 * y);
  r += envSH[2].rgb * (2.0 * 0.511664 * z);
  r += envSH[3].rgb * (2.0 * 0.511664 * x);
  r += envSH[4].rgb * (2.0 * 0.429043 * x * y);
  r += envSH[5].rgb * (2.0 * 0.429043 * y * z);
  r += envSH[6].rgb * (0.743125 * z * z - 0.247708);
  r += envSH[7].rgb * (2.0 * 0.429043 * x * z);
  r += envSH[8].rgb * (0.429043 * (x * x - y * y));
  return max(r, vec3f(0.0)) * RECIPROCAL_PI;
}

fn hash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

/** Interleaved gradient noise (per-pixel dither / rotation). */
fn ign(fragCoord: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(fragCoord, vec2f(0.06711056, 0.00583715))));
}

/** Discard fragments below the reflection clip plane (no-op unless CLIP_PLANE is defined). */
fn clipDiscard(worldPos: vec3f) -> bool {
#ifdef CLIP_PLANE
  return dot(frame.clipPlane.xyz, worldPos) + frame.clipPlane.w < 0.0;
#else
  return false;
#endif
}
`;

/**
 * Environment interface. The environment module provides EnvUniforms + these functions; this is the
 * neutral default (studio-like sky) used until one is registered.
 */
export const DEFAULT_ENV_WGSL = /* wgsl */ `
struct EnvUniforms { tint: vec4f, }
@group(0) @binding(10) var<uniform> env: EnvUniforms;

/** Radiance of the sky/environment seen in direction dir (used for IBL capture and backgrounds). */
fn envSkyRadiance(dir: vec3f) -> vec3f {
  let t = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  let sky = mix(vec3f(0.30, 0.31, 0.33), vec3f(0.85, 0.88, 0.93), smoothstep(0.35, 0.95, t));
  let key = pow(max(dot(dir, normalize(vec3f(0.4, 0.8, 0.45))), 0.0), 24.0) * 6.0;
  return (sky + vec3f(key)) * env.tint.rgb;
}
/** Multiplier on direct sunlight at a point (cloud shadows). */
fn envSunVisibility(worldPos: vec3f) -> vec3f { return vec3f(1.0); }
/**
 * Adjust the lighting terms of a lit surface (underwater attenuation, caustics…). N = shading normal (world).
 * Not called in the reflection pass when the environment says so (it can test frame.clipPlane).
 */
fn envModulateLighting(worldPos: vec3f, N: vec3f, t: ptr<function, LightingTerms>) {}
/** Aerial perspective / underwater fog applied to a shaded color seen at worldPos. */
fn envFog(color: vec3f, worldPos: vec3f) -> vec3f { return color; }
/** 1 below the local water surface, else 0. */
fn envUnderwater(worldPos: vec3f) -> f32 { return 0.0; }
`;

export const DEFAULT_ENV_UNIFORMS = [{ name: 'tint', type: 'vec4f' as const }];
