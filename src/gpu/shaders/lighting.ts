/**
 * Physically based shading (GGX specular, height-correlated Smith visibility, Lambert diffuse, split-sum
 * IBL with multiple-scattering energy compensation, clearcoat and sheen lobes) + cascaded sun shadows.
 * Light units follow the conventions the scene content was authored with: directional radiance = color ·
 * intensity, diffuse = albedo/π · E; IBL radiance from the prefiltered sky cube; SH gives E/π.
 */

import { MAX_POINT_LIGHTS } from './frame';

export const LIGHTING_WGSL = /* wgsl */ `
struct Surface {
  albedo: vec3f,
  alpha: f32,
  roughness: f32,
  metalness: f32,
  ao: f32,
  normal: vec3f,        // shading normal (world)
  geomNormal: vec3f,    // interpolated vertex normal (world, facing the viewer)
  emissive: vec3f,
  specularIntensity: f32,
  specularColor: vec3f,
  clearcoat: f32,
  clearcoatRoughness: f32,
  sheenColor: vec3f,
  sheenRoughness: f32,
  envIntensity: f32,
  /** 0..1 — scales all direct + indirect light (e.g. darkening inside hulls); 1 = unchanged. */
  lightScale: f32,
}

fn defaultSurface() -> Surface {
  var s: Surface;
  s.albedo = vec3f(1.0);
  s.alpha = 1.0;
  s.roughness = 1.0;
  s.metalness = 0.0;
  s.ao = 1.0;
  s.normal = vec3f(0.0, 1.0, 0.0);
  s.geomNormal = vec3f(0.0, 1.0, 0.0);
  s.emissive = vec3f(0.0);
  s.specularIntensity = 1.0;
  s.specularColor = vec3f(1.0);
  s.clearcoat = 0.0;
  s.clearcoatRoughness = 0.0;
  s.sheenColor = vec3f(0.0);
  s.sheenRoughness = 1.0;
  s.envIntensity = 1.0;
  s.lightScale = 1.0;
  return s;
}

fn F_Schlick(f0: vec3f, f90: f32, dotVH: f32) -> vec3f {
  let fresnel = exp2((-5.55473 * dotVH - 6.98316) * dotVH);
  return f0 * (1.0 - fresnel) + vec3f(f90 * fresnel);
}

fn V_GGX_SmithCorrelated(alpha: f32, dotNL: f32, dotNV: f32) -> f32 {
  let a2 = alpha * alpha;
  let gv = dotNL * sqrt(a2 + (1.0 - a2) * dotNV * dotNV);
  let gl = dotNV * sqrt(a2 + (1.0 - a2) * dotNL * dotNL);
  return 0.5 / max(gv + gl, EPSILON);
}

fn D_GGX(alpha: f32, dotNH: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = dotNH * dotNH * (a2 - 1.0) + 1.0;
  return RECIPROCAL_PI * a2 / (d * d);
}

fn BRDF_GGX(L: vec3f, V: vec3f, N: vec3f, f0: vec3f, f90: f32, roughness: f32) -> vec3f {
  let alpha = roughness * roughness;
  let H = normalize(L + V);
  let dotNL = saturate(dot(N, L));
  let dotNV = saturate(dot(N, V));
  let dotNH = saturate(dot(N, H));
  let dotVH = saturate(dot(V, H));
  let F = F_Schlick(f0, f90, dotVH);
  return F * (V_GGX_SmithCorrelated(alpha, dotNL, dotNV) * D_GGX(alpha, dotNH));
}

fn D_Charlie(roughness: f32, dotNH: f32) -> f32 {
  let alpha = max(roughness * roughness, 0.0078125);
  let invAlpha = 1.0 / alpha;
  let cos2h = dotNH * dotNH;
  let sin2h = max(1.0 - cos2h, 0.0078125);
  return (2.0 + invAlpha) * pow(sin2h, invAlpha * 0.5) / (2.0 * PI);
}

fn V_Neubelt(dotNV: f32, dotNL: f32) -> f32 {
  return saturate(1.0 / (4.0 * (dotNL + dotNV - dotNL * dotNV)));
}

fn BRDF_Sheen(L: vec3f, V: vec3f, N: vec3f, sheenColor: vec3f, sheenRoughness: f32) -> vec3f {
  let H = normalize(L + V);
  let dotNL = saturate(dot(N, L));
  let dotNV = saturate(dot(N, V));
  let dotNH = saturate(dot(N, H));
  return sheenColor * (D_Charlie(sheenRoughness, dotNH) * V_Neubelt(dotNV, dotNL));
}

fn envDFG(dotNV: f32, roughness: f32) -> vec2f {
  return textureSampleLevel(brdfLUT, linearClamp, vec2f(dotNV, roughness), 0.0).rg;
}

/** Prefiltered sky radiance for a reflection direction and roughness. */
fn envRadiance(R: vec3f, roughness: f32) -> vec3f {
  let levels = f32(textureNumLevels(envSpecular));
  let lod = clamp(roughness * (levels - 1.0), 0.0, levels - 1.0);
  return textureSampleLevel(envSpecular, linearClamp, R, lod).rgb;
}

fn specularOcclusion(dotNV: f32, ao: f32, roughness: f32) -> f32 {
  return saturate(pow(dotNV + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao);
}

// ───────────────────────────────────────────── sun shadows (cascaded, contact-hardening PCSS + PCF)

// Balanced progressive Vogel-spiral Poisson disk (even 4-quadrant coverage at 4, 8, and 12 taps)
const POISSON = array<vec2f, 12>(
  vec2f( 0.289,  0.000), vec2f(-0.369,  0.340), vec2f( 0.056, -0.643), vec2f( 0.569,  0.517),
  vec2f(-0.822, -0.264), vec2f( 0.653, -0.592), vec2f(-0.145,  0.916), vec2f(-0.629, -0.714),
  vec2f( 0.949,  0.068), vec2f(-0.684,  0.692), vec2f( 0.023, -0.977), vec2f( 0.671,  0.714)
);

fn shadowCascadeSample(ci: i32, worldPos: vec3f, cs: vec2f) -> f32 {
  let clip = frame.cascades[ci] * vec4f(worldPos, 1.0);
  let ndc = clip.xyz / clip.w;
  let uv = ndcToUV(ndc.xy);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ndc.z > 1.0) { return 1.0; }
  // reversed-Z light depth: lit when our depth >= stored depth (minus bias)
  let refZ = ndc.z + frame.shadowParams.x;
  let texel = frame.shadowParams.z;
  let taps = select(select(12, 8, ci == 1), 4, ci > 1);
  var radius = frame.shadowParams2.x * texel * select(select(1.0, 0.78, ci == 1), 0.55, ci > 1);
  // Hero cascade-0 contact-hardening PCSS: 6-tap blocker search via textureLoad (spec-safe on depth arrays)
  if (ci == 0) {
    let mapDim = vec2i(textureDimensions(shadowMap));
    let basePx = vec2f(uv) * vec2f(mapDim);
    let searchPx = max(frame.shadowParams2.x * 2.4, 3.0);
    var blockerSum = 0.0;
    var blockers = 0.0;
    for (var b = 0; b < 6; b++) {
      let p = POISSON[b * 2];
      let o = vec2f(p.x * cs.x - p.y * cs.y, p.x * cs.y + p.y * cs.x) * searchPx;
      let spx = clamp(vec2i(basePx + o), vec2i(0), mapDim - 1);
      let d = textureLoad(shadowMap, spx, 0, 0);
      if (d > refZ) {
        blockerSum += d;
        blockers += 1.0;
      }
    }
    if (blockers > 0.0) {
      let avgDelta = max(blockerSum / blockers - refZ, 0.0);
      // Tight penumbra at turret/mast contact edges, softening smoothly across decks & cliffs
      let penumbra = smoothstep(0.00015, 0.0055, avgDelta);
      radius *= mix(0.48, 1.55, penumbra);
    } else {
      radius *= 0.65;
    }
  }
  var sum = 0.0;
  for (var i = 0; i < 12; i++) {
    if (i >= taps) { break; }
    let p = POISSON[i];
    let o = vec2f(p.x * cs.x - p.y * cs.y, p.x * cs.y + p.y * cs.x) * radius;
    sum += textureSampleCompareLevel(shadowMap, shadowSamp, uv + o, ci, refZ);
  }
  return sum / f32(taps);
}

/** 1 = fully lit by the sun, 0 = in shadow. worldNormal is used for the normal-offset bias. */
fn sunShadow(worldPos: vec3f, worldNormal: vec3f, fragCoord: vec2f) -> f32 {
  if (frame.sunDir.w < 0.5) { return 1.0; }
  let count = i32(frame.shadowParams.w);
  let viewDist = dot(worldPos - frame.cameraPos.xyz, frame.cameraDir.xyz);
  var ci = -1;
  for (var i = 0; i < 4; i++) {
    if (i < count && ci < 0 && viewDist < frame.cascadeSplits[i]) { ci = i; }
  }
  if (ci < 0) { return 1.0; }
  let ndl = saturate(dot(worldNormal, frame.sunDir.xyz));
  // Exact per-cascade world-space texel size eliminates ~2.5x normal-bias overestimation / Peter-Panning
  let exactTex = frame.cascadeTexels[ci];
  let texWorld = select(frame.cascadeSplits[ci] * frame.shadowParams.z * 2.0, exactTex, exactTex > 0.0);
  let p = worldPos + worldNormal * (frame.shadowParams.y * texWorld * (1.0 - ndl * 0.55));
  let a = ign(fragCoord) * 6.2831853;
  let cs = vec2f(cos(a), sin(a));
  var s = shadowCascadeSample(ci, p, cs);
  // blend into the next cascade over the last 12% of this one
  let start = select(0.0, frame.cascadeSplits[max(ci - 1, 0)], ci > 0);
  let end = frame.cascadeSplits[ci];
  let f = (viewDist - start) / max(end - start, 1e-3);
  if (f > 0.88 && ci + 1 < count) {
    let s2 = shadowCascadeSample(ci + 1, p, cs);
    s = mix(s, s2, smoothstep(0.88, 1.0, f));
  }
  // fade out at the end of the shadowed range
  if (ci == count - 1) {
    s = mix(s, 1.0, smoothstep(frame.shadowParams2.y, 1.0, f));
  }
  return s;
}

fn pointAttenuationSq(distSq: f32, dist: f32, cutoff: f32, decay: f32) -> f32 {
  let inv = select(1.0 / max(pow(dist, decay), 0.01), 1.0 / max(distSq, 0.01), abs(decay - 2.0) < 0.01);
  if (cutoff > 0.0) { return inv * pow2(saturate(1.0 - pow4(dist / cutoff))); }
  return inv;
}

fn pointAttenuation(dist: f32, cutoff: f32, decay: f32) -> f32 {
  return pointAttenuationSq(dist * dist, dist, cutoff, decay);
}

/** Jimenez multi-bounce colored AO approximation: replaces grey-black crevices with warm inter-reflection. */
fn gtaoMultiBounce(visibility: f32, albedo: vec3f) -> vec3f {
  let a = 2.0404 * albedo - 0.3324;
  let b = -4.7951 * albedo + 0.6417;
  let c = 2.7552 * albedo + 0.6903;
  return max(vec3f(visibility), ((visibility * a + b) * visibility + c) * visibility);
}

/**
 * Screen-space ambient visibility (.x) and sun contact shadow (.y) at worldPos, from the AO history
 * computed last frame (renderer/ssao.ts), reprojected with frame.prevViewProj.
 */
fn screenAOAndContact(worldPos: vec3f) -> vec2f {
  let strength = frame.shadowParams2.z;
  if (strength <= 0.0) { return vec2f(1.0, 1.0); }
  // Early-out beyond AO effective screen radius (skips mat4 mul + 4 textureLoads on distant terrain/ships)
  let viewDist = dot(worldPos - frame.cameraPos.xyz, frame.cameraDir.xyz);
  if (viewDist > 420.0 && frame.ambientGround.w < 0.5) { return vec2f(1.0, 1.0); }
  let clip = frame.prevViewProj * vec4f(worldPos, 1.0);
  if (clip.w <= 1e-4) { return vec2f(1.0, 1.0); }
  let uv = ndcToUV(clip.xy / clip.w);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec2f(1.0, 1.0); }
  let dims = vec2i(textureDimensions(aoTex));
  let p = uv * vec2f(dims) - 0.5;
  let base = vec2i(floor(p));
  let f = p - floor(p);
  let expected = select(clip.w, -(frame.view * vec4f(worldPos, 1.0)).z, frame.ambientGround.w > 0.5);
  var sumAO = 0.0;
  var sumCS = 0.0;
  var wsum = 0.0;
  let invTol = 1.0 / max(expected * 0.04, 0.05);
  for (var j = 0; j < 4; j++) {
    let o = vec2i(j & 1, j >> 1);
    let t = textureLoad(aoTex, clamp(base + o, vec2i(0), dims - 1), 0).xyz;
    let bw = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1);
    let w = bw * max(0.0, 1.0 - abs(t.y - expected) * invTol);
    sumAO += t.x * w;
    sumCS += t.z * w;
    wsum += w;
  }
  if (wsum < 1e-3) { return vec2f(1.0, 1.0); }
  let invW = 1.0 / wsum;
  return vec2f(mix(1.0, sumAO * invW, strength), mix(1.0, sumCS * invW, strength * 0.85));
}

fn screenAO(worldPos: vec3f) -> f32 {
  return screenAOAndContact(worldPos).x;
}

fn shadeSurface(s: Surface, worldPos: vec3f, fragCoord: vec2f) -> vec3f {
  let V = normalize(frame.cameraPos.xyz - worldPos);
  let N = s.normal;
  let dotNV = saturate(dot(N, V));
  let diffuseColor = s.albedo * (1.0 - s.metalness);
  let f0 = mix(min(vec3f(0.04) * s.specularColor, vec3f(1.0)) * s.specularIntensity, s.albedo, s.metalness);
  let f90 = mix(s.specularIntensity, 1.0, s.metalness);
  let roughness = s.roughness;

  // Split-sum DFG lookup shared by both direct multi-scattering energy compensation and IBL
  let fab = envDFG(dotNV, roughness);
  let Ess = fab.x + fab.y;
  let msDirect = vec3f(1.0) + f0 * (1.0 / max(Ess, 0.12) - 1.0);

  // Sample screen-space AO + sun contact shadow once (4 textureLoads shared for both direct & indirect)
  let screenData = screenAOAndContact(worldPos);
  let ao = s.ao * screenData.x;
  if (frame.shadowParams2.w > 0.5) { return vec3f(ao); } // renderer.ao.debug

  var directDiffuse = vec3f(0.0);
  var directSpecular = vec3f(0.0);
  var ccSpecular = vec3f(0.0);
  let ccN = s.geomNormal;

  // ── sun
  if (frame.sunColor.w > 0.5) {
    let L = frame.sunDir.xyz;
    let dotNL = saturate(dot(N, L));
    if (dotNL > 0.0) {
      let sh = sunShadow(worldPos, s.geomNormal, fragCoord) * screenData.y;
      // Lagarde micro-shadowing: recessed weld seams, deck crevices, and strata cavities cast fine directional shadow
      let microAperture = saturate(2.0 * s.ao - 1.0 + dotNL);
      let microSh = mix(1.0, microAperture * microAperture, 0.5);
      let radiance = frame.sunColor.rgb * envSunVisibility(worldPos) * sh * microSh;
      let irr = radiance * dotNL;
      let H = normalize(L + V);
      let dotVH = saturate(dot(V, H));
      let dotNH = saturate(dot(N, H));
      let F = F_Schlick(f0, f90, dotVH);
      let alpha = roughness * roughness;
      directDiffuse += irr * diffuseColor * (vec3f(1.0) - F) * RECIPROCAL_PI;
      directSpecular += irr * F * (V_GGX_SmithCorrelated(alpha, dotNL, dotNV) * D_GGX(alpha, dotNH)) * msDirect;
      if (s.sheenRoughness < 1.0 || any(s.sheenColor > vec3f(0.0))) {
        directSpecular += irr * BRDF_Sheen(L, V, N, s.sheenColor, s.sheenRoughness);
      }
      if (s.clearcoat > 0.0) {
        let ccIrr = radiance * saturate(dot(ccN, L));
        ccSpecular += ccIrr * BRDF_GGX(L, V, ccN, vec3f(0.04), 1.0, s.clearcoatRoughness);
      }
    }
  }

  // ── point lights (muzzle flashes, explosions, fires)
  let np = i32(frame.pointInfo.x);
  for (var i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= np) { break; }
    let pl = frame.points[i];
    let toL = pl.posRange.xyz - worldPos;
    let distSq = dot(toL, toL);
    let cutoff = pl.posRange.w;
    if (cutoff > 0.0 && distSq > cutoff * cutoff) { continue; }
    let dist = sqrt(distSq);
    let L = toL / max(dist, 1e-4);
    let dotNL = saturate(dot(N, L));
    if (dotNL <= 0.0) { continue; }
    let atten = pointAttenuationSq(distSq, dist, cutoff, pl.color.w);
    let rad = pl.color.rgb * atten;
    let irr = rad * dotNL;
    let H = normalize(L + V);
    let dotVH = saturate(dot(V, H));
    let dotNH = saturate(dot(N, H));
    let F = F_Schlick(f0, f90, dotVH);
    let alpha = roughness * roughness;
    directDiffuse += irr * diffuseColor * (vec3f(1.0) - F) * RECIPROCAL_PI;
    directSpecular += irr * F * (V_GGX_SmithCorrelated(alpha, dotNL, dotNV) * D_GGX(alpha, dotNH)) * msDirect;
    // Wet hulls, glossy bridge windows, and canopies catch fiery glints from muzzle flashes & blasts
    if (s.clearcoat > 0.0) {
      let ccDotNL = saturate(dot(ccN, L));
      if (ccDotNL > 0.0) {
        ccSpecular += (rad * ccDotNL) * BRDF_GGX(L, V, ccN, vec3f(0.04), 1.0, s.clearcoatRoughness);
      }
    }
  }

  // ── indirect: SH irradiance + hemisphere/ambient + prefiltered specular with multi-scattering
  let hemi = mix(frame.ambientGround.rgb, frame.ambientSky.rgb, 0.5 * N.y + 0.5) * RECIPROCAL_PI;
  let iblI = frame.ambientSky.w * s.envIntensity;
  let irradiance = shIrradiance(N) * iblI + hemi;
  var R = reflect(-V, N);
  R = normalize(mix(R, N, roughness * roughness));
  // keep reflections of surfaces facing away from the sky from picking up sky below the horizon
  let horizon = saturate(1.0 + 1.1 * dot(R, s.geomNormal));
  let radiance = envRadiance(R, roughness) * iblI * horizon * horizon;

  let singleScatter = f0 * fab.x + vec3f(f90 * fab.y);
  let Ems = 1.0 - Ess;
  let Favg = f0 + (1.0 - f0) * 0.047619;
  let Fms = singleScatter * Favg / (1.0 - Ems * Favg);
  let multiScatter = Fms * Ems;
  let total = singleScatter + multiScatter;
  // Jimenez multi-bounce colored AO keeps indirect shading rich and natural in crevices
  let aoColor = gtaoMultiBounce(ao, s.albedo);
  let indirectDiffuse = diffuseColor * (1.0 - total) * irradiance * aoColor;
  let specOcc = specularOcclusion(dotNV, ao, roughness);
  let indirectSpecular = (singleScatter * radiance + multiScatter * irradiance) * specOcc;

  var terms: LightingTerms;
  terms.directDiffuse = directDiffuse;
  terms.directSpecular = directSpecular;
  terms.indirectDiffuse = indirectDiffuse;
  terms.indirectSpecular = indirectSpecular;
  envModulateLighting(worldPos, N, &terms);
  var color = (terms.directDiffuse + terms.directSpecular + terms.indirectDiffuse + terms.indirectSpecular) * s.lightScale;

  if (s.clearcoat > 0.0) {
    let dotNVcc = saturate(dot(ccN, V));
    let Fcc = F_Schlick(vec3f(0.04), 1.0, dotNVcc);
    let ccfab = envDFG(dotNVcc, s.clearcoatRoughness);
    let ccR = reflect(-V, ccN);
    let ccH = saturate(1.0 + 1.1 * dot(ccR, ccN));
    let ccRad = envRadiance(ccR, s.clearcoatRoughness) * iblI * ccH * ccH;
    ccSpecular += ccRad * (vec3f(0.04) * ccfab.x + vec3f(ccfab.y)) * specOcc;
    color = color * (1.0 - s.clearcoat * Fcc) + ccSpecular * s.clearcoat * s.lightScale;
  }
  return color + s.emissive;
}
`;
