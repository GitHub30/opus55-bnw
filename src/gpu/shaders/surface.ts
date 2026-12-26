/**
 * Template for StandardMaterial / PhysicalMaterial (LIT) and BasicMaterial (unlit). Variants are selected
 * with preprocessor defines; ShaderExtension hooks are spliced in at the marked points:
 *
 *   EXT_VERTEX        local space   — var p: vec3f, var n: vec3f; in: VIn (in.<attribute>), write out.<varying>
 *   EXT_VERTEX_WORLD  world space   — var wp: vec3f, var wn: vec3f (world position / normal), model: mat4x4f
 *   EXT_FRAGMENT      surface       — var s: Surface (albedo, alpha, roughness, metalness, ao, normal,
 *                                     emissive, …); in: VOut (in.worldPos, in.uv, in.<varying>); front: bool
 *   EXT_OUTPUT        after shading — var color: vec3f (linear HDR), var alpha: f32; before envFog
 *
 * Vertex attribute locations: 0 position, 1 normal, 2 uv, 3 color, 4 uv1, 5 skinIndex, 6 skinWeight,
 * 8+ extension attributes. Varying locations: 0..5 built-in, 8+ extension varyings.
 */

export const SURFACE_TEMPLATE_WGSL = /* wgsl */ `
struct VIn {
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32,
  @location(0) position: vec3f,
#ifdef HAS_NORMAL
  @location(1) normal: vec3f,
#endif
#ifdef HAS_UV
  @location(2) uv: vec2f,
#endif
#ifdef HAS_COLOR
  @location(3) color: vec4f,
#endif
#ifdef HAS_UV1
  @location(4) uv1: vec2f,
#endif
#ifdef SKINNED
  @location(5) skinIndex: vec4u,
  @location(6) skinWeight: vec4f,
#endif
/*EXT_ATTRIBUTES*/
}

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) color: vec4f,
  @location(4) uv1: vec2f,
  @location(5) instColor: vec4f,
/*EXT_VARYINGS*/
}

/*EXT_FUNCTIONS*/

fn uvT(uv: vec2f, r0: vec4f, r1: vec4f) -> vec2f {
  // rows of the 3x3 UV transform
  return vec2f(dot(r0.xyz, vec3f(uv, 1.0)), dot(r1.xyz, vec3f(uv, 1.0)));
}

@vertex
fn vs(in: VIn) -> VOut {
  var out: VOut;
  let inst = instances[in.instance];
  var model = inst.model;
  var p = in.position;
#ifdef HAS_NORMAL
  var n = in.normal;
#else
  var n = vec3f(0.0, 1.0, 0.0);
#endif
#ifdef HAS_UV
  out.uv = in.uv;
#else
  out.uv = vec2f(0.0);
#endif
#ifdef HAS_UV1
  out.uv1 = in.uv1;
#else
  out.uv1 = out.uv;
#endif
#ifdef HAS_COLOR
  out.color = in.color;
#else
  out.color = vec4f(1.0);
#endif
  out.instColor = inst.color;
/*EXT_VERTEX*/
#ifdef SKINNED
  // rigid / linear-blend skinning: bone matrices follow the mesh matrix in the instance block
  var skin = mat4x4f(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  let w = in.skinWeight;
  skin += instances[in.instance + 1u + in.skinIndex.x].model * w.x;
  skin += instances[in.instance + 1u + in.skinIndex.y].model * w.y;
  skin += instances[in.instance + 1u + in.skinIndex.z].model * w.z;
  skin += instances[in.instance + 1u + in.skinIndex.w].model * w.w;
  model = model * skin;
#endif
  var wp = (model * vec4f(p, 1.0)).xyz;
#ifdef SHADOW_DEPTH_ONLY
  var wn = vec3f(0.0, 1.0, 0.0);
#else
  var wn = normalize(normalMatrix(model) * n);
#endif
/*EXT_VERTEX_WORLD*/
  out.clip = frame.viewProj * vec4f(wp, 1.0);
  out.worldPos = wp;
  out.normal = wn;
  return out;
}

#ifndef SHADOW_DEPTH_ONLY
fn glDdy2(v: vec2f) -> vec2f { return -dpdy(v); }
fn glDdy3(v: vec3f) -> vec3f { return -dpdy(v); }

/** Cotangent-frame normal perturbation (no precomputed tangents). y derivative in GL orientation. */
fn perturbNormal(p: vec3f, N: vec3f, uv: vec2f, mapN: vec3f, faceSign: f32) -> vec3f {
  let q0 = dpdx(p);
  let q1 = glDdy3(p);
  let st0 = dpdx(uv);
  let st1 = glDdy2(uv);
  let q1perp = cross(q1, N);
  let q0perp = cross(N, q0);
  let T = q1perp * st0.x + q0perp * st1.x;
  let B = q1perp * st0.y + q0perp * st1.y;
  let det = max(dot(T, T), dot(B, B));
  let scale = select(inverseSqrt(det), 0.0, det == 0.0) * faceSign;
  return normalize(T * scale * mapN.x + B * scale * mapN.y + N * mapN.z);
}

fn buildSurface(in: VOut, front: bool) -> Surface {
  var s = defaultSurface();
  let faceSign = select(-1.0, 1.0, front);
  var albedo = material.color.rgb * in.instColor.rgb;
  var alpha = material.color.a * in.instColor.a;
#ifdef VERTEX_COLORS
  albedo *= in.color.rgb;
  alpha *= in.color.a;
#endif
#ifdef USE_MAP
  let texel = textureSample(map, map_s, uvT(in.uv, material.mapT0, material.mapT1));
  albedo *= texel.rgb;
  alpha *= texel.a;
#endif
  s.albedo = albedo;
  s.alpha = alpha;
#if defined(LIT) && !defined(SHADOW_PASS)
  var geomN = normalize(in.normal);
#ifdef FLAT_SHADING
  geomN = normalize(cross(dpdx(in.worldPos), glDdy3(in.worldPos)));
#else
  geomN = geomN * faceSign;
#endif
  var rough = material.params.x;
  var metal = material.params.y;
#ifdef USE_ROUGHNESS_MAP
  let ormTex = textureSample(roughnessMap, roughnessMap_s, uvT(in.uv, material.ormT0, material.ormT1));
  rough *= ormTex.g;
#ifdef ORM_SHARED_METAL
  metal *= ormTex.b;
#endif
#ifdef ORM_SHARED_AO
  s.ao = (ormTex.r - 1.0) * material.params.z + 1.0;
#endif
#endif
#ifdef USE_METALNESS_MAP
  metal *= textureSample(metalnessMap, metalnessMap_s, uvT(in.uv, material.ormT0, material.ormT1)).b;
#endif
#ifdef USE_AO_MAP
  let aoTex = textureSample(aoMap, aoMap_s, uvT(in.uv1, material.ormT0, material.ormT1)).r;
  s.ao = (aoTex - 1.0) * material.params.z + 1.0;
#endif
  var N = geomN;
#ifdef USE_NORMAL_MAP
  var mapN = textureSample(normalMap, normalMap_s, uvT(in.uv, material.normalT0, material.normalT1)).xyz * 2.0 - 1.0;
  mapN = vec3f(mapN.xy * material.params2.xy, mapN.z);
  N = perturbNormal(in.worldPos, geomN, in.uv, mapN, faceSign);
#endif
  s.normal = N;
  s.geomNormal = geomN;
  s.roughness = clamp(rough, 0.045, 1.0);
  s.metalness = saturate(metal);
  s.envIntensity = material.params2.z;
  s.clearcoat = material.params2.w;
  s.clearcoatRoughness = clamp(material.params3.x, 0.045, 1.0);
  s.sheenColor = material.sheenColor.rgb;
  s.sheenRoughness = material.params3.y;
  s.specularIntensity = material.params3.z;
  s.specularColor = material.specularColor.rgb;
  var emissive = material.emissive.rgb;
#ifdef USE_EMISSIVE_MAP
  emissive *= textureSample(emissiveMap, emissiveMap_s, uvT(in.uv, material.emissiveT0, material.emissiveT1)).rgb;
#endif
  s.emissive = emissive;
#else
  s.normal = normalize(in.normal) * faceSign;
  s.geomNormal = s.normal;
#endif
  return s;
}

#ifdef SHADOW_PASS
@fragment
fn fsShadow(in: VOut, @builtin(front_facing) front: bool) {
  var s = buildSurface(in, front);
/*EXT_FRAGMENT*/
  if (s.alpha < material.params.w) { discard; }
}
#else
@fragment
fn fs(in: VOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  var s = buildSurface(in, front);
/*EXT_FRAGMENT*/
#ifdef LIT
  // Compute derivatives in uniform control flow before any clipDiscard / ALPHA_TEST discard
  let dNdx = dpdx(s.normal);
  let dNdy = dpdy(s.normal);
  let normalVar = min(2.0 * (dot(dNdx, dNdx) + dot(dNdy, dNdy)), 0.18);
  let dGdx = dpdx(s.geomNormal);
  let dGdy = dpdy(s.geomNormal);
  let geomVar = min(2.0 * (dot(dGdx, dGdx) + dot(dGdy, dGdy)), 0.18);
#endif
  if (clipDiscard(in.worldPos)) { discard; }
#ifdef ALPHA_TEST
  if (s.alpha < material.params.w) { discard; }
#endif
#ifdef LIT
  // Kaplanyan-Hill / Filament specular AA applied ONCE after extensions (covers wet hulls, triplanar rock, and normal maps)
  let baseR = max(s.roughness, 0.045);
  let baseCC = max(s.clearcoatRoughness, 0.045);
  s.roughness = clamp(sqrt(baseR * baseR + normalVar), 0.045, 1.0);
  s.clearcoatRoughness = clamp(sqrt(baseCC * baseCC + geomVar), 0.045, 1.0);
  var color = shadeSurface(s, in.worldPos, in.clip.xy);
#else
  var color = s.albedo + s.emissive;
#endif
  var alpha = s.alpha;
/*EXT_OUTPUT*/
#ifdef USE_FOG
  color = envFog(color, in.worldPos);
#endif
#ifdef PREMULTIPLIED
  return vec4f(color * alpha, alpha);
#else
  return vec4f(color, alpha);
#endif
}
#endif
#endif
`;
