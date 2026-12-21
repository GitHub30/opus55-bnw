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

// ───────────────────────────────────────────── sun shadows (cascaded, PCF)

const POISSON = array<vec2f, 12>(
  vec2f(-0.326, -0.406), vec2f(-0.840, -0.074), vec2f(-0.696, 0.457), vec2f(-0.203, 0.621),
  vec2f(0.962, -0.195), vec2f(0.473, -0.480), vec2f(0.519, 0.767), vec2f(0.185, -0.893),
  vec2f(0.507, 0.064), vec2f(0.896, 0.412), vec2f(-0.322, -0.933), vec2f(-0.792, -0.598)
);

fn shadowCascadeSample(ci: i32, worldPos: vec3f, fragCoord: vec2f) -> f32 {
  let clip = frame.cascades[ci] * vec4f(worldPos, 1.0);
  let ndc = clip.xyz / clip.w;
  let uv = ndcToUV(ndc.xy);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ndc.z > 1.0) { return 1.0; }
  // reversed-Z light depth: lit when our depth >= stored depth (minus bias)
  let refZ = ndc.z + frame.shadowParams.x;
  let texel = frame.shadowParams.z;
  // Cascade-adaptive PCF: full 12-tap on hero cascade 0, 8-tap mid-range, 4-tap distant cascades
  let taps = select(select(12, 8, ci == 1), 4, ci > 1);
  let radius = frame.shadowParams2.x * texel * select(select(1.0, 0.78, ci == 1), 0.55, ci > 1);
  let a = ign(fragCoord) * 6.2831853;
  let cs = vec2f(cos(a), sin(a));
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
  // normal offset grows with the cascade's texel size (world units ≈ split distance · texel)
  let texWorld = frame.cascadeSplits[ci] * frame.shadowParams.z * 2.0;
  let p = worldPos + worldNormal * (frame.shadowParams.y * texWorld * (1.0 - ndl * 0.5));
  var s = shadowCascadeSample(ci, p, fragCoord);
  // blend into the next cascade over the last 12% of this one
  let start = select(0.0, frame.cascadeSplits[max(ci - 1, 0)], ci > 0);
  let end = frame.cascadeSplits[ci];
  let f = (viewDist - start) / max(end - start, 1e-3);
  if (f > 0.88 && ci + 1 < count) {
    let s2 = shadowCascadeSample(ci + 1, p, fragCoord);
    s = mix(s, s2, smoothstep(0.88, 1.0, f));
  }
  // fade out at the end of the shadowed range
  if (ci == count - 1) {
    s = mix(s, 1.0, smoothstep(frame.shadowParams2.y, 1.0, f));
  }
  return s;
}

fn pointAttenuation(dist: f32, cutoff: f32, decay: f32) -> f32 {
  var f = 1.0 / max(pow(dist, decay), 0.01);
  if (cutoff > 0.0) { f *= pow2(saturate(1.0 - pow4(dist / cutoff))); }
  return f;
}

/** Full PBR shading of a surface (direct sun + point lights + IBL + ambient + environment hooks). */
/**
 * Screen-space ambient visibility at worldPos, from the AO history the renderer computed last frame
 * (renderer/ssao.ts), reprojected with frame.prevViewProj. 1 when off, off-screen or disoccluded.
 */
fn screenAO(worldPos: vec3f) -> f32 {
  let strength = frame.shadowParams2.z;
  if (strength <= 0.0) { return 1.0; }
  let clip = frame.prevViewProj * vec4f(worldPos, 1.0);
  if (clip.w <= 1e-4) { return 1.0; }
  let uv = ndcToUV(clip.xy / clip.w);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return 1.0; }
  let dims = vec2i(textureDimensions(aoTex));
  let p = uv * vec2f(dims) - 0.5;
  let base = vec2i(floor(p));
  let f = p - floor(p);
  // expected linear depth: clip.w (perspective) or the view-space z of the point (orthographic)
  let expected = select(clip.w, -(frame.view * vec4f(worldPos, 1.0)).z, frame.ambientGround.w > 0.5);
  var sum = 0.0;
  var wsum = 0.0;
  for (var j = 0; j < 4; j++) {
    let o = vec2i(j & 1, j >> 1);
    let t = textureLoad(aoTex, clamp(base + o, vec2i(0), dims - 1), 0).xy;
    let bw = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1);
    let w = bw * max(0.0, 1.0 - abs(t.y - expected) / max(expected * 0.04, 0.05));
    sum += t.x * w;
    wsum += w;
  }
  if (wsum < 1e-3) { return 1.0; }
  return mix(1.0, sum / wsum, strength);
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

  var directDiffuse = vec3f(0.0);
  var directSpecular = vec3f(0.0);
  var ccSpecular = vec3f(0.0);
  let ccN = s.geomNormal;

  // ── sun
  if (frame.sunColor.w > 0.5) {
    let L = frame.sunDir.xyz;
    let dotNL = saturate(dot(N, L));
    if (dotNL > 0.0) {
      let sh = sunShadow(worldPos, s.geomNormal, fragCoord);
      // Lagarde micro-shadowing: recessed weld seams, deck crevices, and strata cavities cast fine directional shadow
      let microAperture = saturate(2.0 * s.ao - 1.0 + dotNL);
      let microSh = mix(1.0, microAperture * microAperture, 0.5);
      let radiance = frame.sunColor.rgb * envSunVisibility(worldPos) * sh * microSh;
      let irr = radiance * dotNL;
      directDiffuse += irr * diffuseColor * RECIPROCAL_PI;
      directSpecular += irr * BRDF_GGX(L, V, N, f0, f90, roughness) * msDirect;
      if (s.sheenRoughness < 1.0 || any(s.sheenColor > vec3f(0.0))) {
        directSpecular += irr * BRDF_Sheen(L, V, N, s.sheenColor, s.sheenRoughness);
      }
      if (s.clearcoat > 0.0) {
        let ccIrr = radiance * saturate(dot(ccN, L));
        ccSpecular += ccIrr * BRDF_GGX(L, V, ccN, vec3f(0.04), 1.0, s.clearcoatRoughness);
      }
    }
  }

  // ── point lights
  let np = i32(frame.pointInfo.x);
  for (var i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= np) { break; }
    let pl = frame.points[i];
    let toL = pl.posRange.xyz - worldPos;
    let dist = length(toL);
    if (pl.posRange.w > 0.0 && dist > pl.posRange.w) { continue; }
    let L = toL / max(dist, 1e-4);
    let dotNL = saturate(dot(N, L));
    if (dotNL <= 0.0) { continue; }
    let irr = pl.color.rgb * (pointAttenuation(dist, pl.posRange.w, pl.color.w) * dotNL);
    directDiffuse += irr * diffuseColor * RECIPROCAL_PI;
    directSpecular += irr * BRDF_GGX(L, V, N, f0, f90, roughness) * msDirect;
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
  // material AO × screen-space AO (indirect light only: direct sun keeps its contact shadows from the shadow map)
  let ao = s.ao * screenAO(worldPos);
  if (frame.shadowParams2.w > 0.5) { return vec3f(ao); } // renderer.ao.debug
  let indirectDiffuse = diffuseColor * (1.0 - total) * irradiance * ao;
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
    let ccRad = envRadiance(reflect(-V, ccN), s.clearcoatRoughness) * iblI;
    ccSpecular += ccRad * (vec3f(0.04) * ccfab.x + vec3f(ccfab.y)) * specOcc;
    color = color * (1.0 - s.clearcoat * Fcc) + ccSpecular * s.clearcoat * s.lightScale;
  }
  return color + s.emissive;
}
`;
