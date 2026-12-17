/**
 * Ocean surface (the hero).
 *
 * Geometry: a camera-following, frustum-shaped grid. Rows are spaced uniformly in 1/depth (≈ one row per
 * screen pixel band from the cutaway front edge to within a pixel of the horizon), columns fan out with
 * the view width. Row 0 lies exactly on the cutaway plane z = zFront and follows the wave profile.
 *
 * Shading: exact dielectric Fresnel (IOR 1.333), sky + cloud reflection (LUT + the very cloud buffer the
 * sky shows, mirrored), optional planar reflection of ships, GGX sun glints with a sharp HDR lobe and a
 * broad lobe whose roughness grows with the slope variance lost to filtering/geometry LOD, upwelling body
 * colour from the same analytic in-scatter model as the cross-section, crest subsurface scattering,
 * whitecaps (Jacobian), dynamic foam map, shoreline foam, shallow-water tint and the shared haze.
 * Back faces (seen from inside the water through the cutaway) render total internal reflection.
 */
import * as THREE from 'three';
import { ENV_COMMON_GLSL, type SharedUniforms } from './shared';
import { CLOUD_GLSL, type CloudUniforms } from './clouds';
import { GERSTNER_GLSL, type WaveSet } from './waves';

const VERT = /* glsl */ `
uniform vec4 uGrid;     // 1/dNear, 1/dFar, halfTan, marginX
${GERSTNER_GLSL}
varying vec3 vWorld;
varying vec3 vNormalG;
varying vec4 vWave;     // jacobian, height, lost slope variance, view depth
void main() {
  float invd = mix(uGrid.x, uGrid.y, position.y);
  float d = 1.0 / invd;
  float z0 = position.y <= 0.0 ? uWaveCam.z : uWaveCam.y - d;
  float x0 = uWaveCam.x + position.x * (d * uGrid.z + uGrid.w);
  vec3 D; vec3 S; vec2 Hg; float lost;
  float edge = envGerstner(vec2(x0, z0), D, S, Hg, lost);
  vec3 wp = vec3(x0 + D.x, D.y, z0 + D.z);
  vNormalG = envGerstnerNormal(S, Hg, edge);
  float jac = (1.0 - S.x) * (1.0 - S.y * edge) - S.z * S.z * edge;
  vWave = vec4(jac, D.y, lost, d);
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform mat4 projectionMatrix;
varying vec3 vWorld;
varying vec3 vNormalG;
varying vec4 vWave;
uniform sampler2D uNormalTex;
uniform sampler2D uFoamTex;
uniform sampler2D uFoamMap;
uniform vec4 uFoamRect;
uniform sampler2D uReflTex;
uniform sampler2D uReflDepth;
uniform mat4 uReflMatrix;
uniform mat4 uReflInv;
uniform float uReflStrength;
uniform vec4 uOcean4;        // x: sub-pixel (capillary) slope variance, y: reflection taps, z: reflection exposure
uniform sampler2D uSkyline;  // per azimuth around uSkylineC.xy: r = terrain skyline height, g = its distance
uniform vec4 uSkylineC;      // xy: skyline centre (world x, z), z: 1 when terrain exists
uniform sampler2D uCloudTex;
uniform float uCloudMode;
uniform vec3 uSunRadiance;   // glint source (light irradiance)
uniform vec3 uSunLight;      // directional irradiance for diffuse terms
uniform vec3 uSkyIrr;        // sky irradiance (foam ambient)
uniform vec4 uOcean;         // detail, whitecaps, maxAmp, sun angular radius
uniform vec4 uOcean2;        // (unused), sss strength, glint scale, rain ripples
uniform vec4 uOcean3;        // xy: whitecap field drift (uv/s)
uniform vec3 uShallow;
${ENV_COMMON_GLSL}
${CLOUD_GLSL}

float fresnelWater(float cosi) {
  cosi = clamp(cosi, 0.0, 1.0);
  float n1 = 1.0;
  float n2 = 1.333;
  float s2 = (n1 / n2) * (n1 / n2) * (1.0 - cosi * cosi);
  float cost = sqrt(max(0.0, 1.0 - s2));
  float rs = (n1 * cosi - n2 * cost) / (n1 * cosi + n2 * cost);
  float rp = (n2 * cosi - n1 * cost) / (n2 * cosi + n1 * cost);
  return 0.5 * (rs * rs + rp * rp);
}
float ggx(float nh, float a2) {
  float d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159265 * d * d);
}
vec2 detailSlope(vec2 uv, float s) {
  vec3 t = texture2D(uNormalTex, uv).rgb * 2.0 - 1.0;
  return -t.xy / max(t.z, 0.2) * s;
}
// spread: angular radius (rad) of the reflected lobe left unresolved by the normals → blurred cloud mip
vec3 skyReflection(vec3 R, float spread) {
  R.y = max(R.y, 0.0005);
  vec3 sky = envSkyColor(R) * envHorizonTint(R);
  vec4 cl;
  if (uCloudMode > 0.5) {
    vec4 cp = projectionMatrix * vec4(mat3(viewMatrix) * R, 0.0);
    vec2 suv = cp.xy / max(cp.w, 1e-4) * 0.5 + 0.5;
    vec2 e = min(suv, 1.0 - suv);
    float inside = cp.w > 0.0 ? clamp(min(e.x, e.y) * 30.0, 0.0, 1.0) : 0.0;
    float texels = spread * float(textureSize(uCloudTex, 0).y) * projectionMatrix[1][1] * 0.5;
    float lod = clamp(log2(max(texels, 1.0)), 0.0, 6.0);
    cl = inside > 0.0 ? textureLod(uCloudTex, clamp(suv, 0.001, 0.999), lod) : vec4(0.0, 0.0, 0.0, 1.0);
    if (inside < 1.0) cl = mix(envCloud2DL(R, spread), cl, inside);
  } else {
    cl = envCloud2DL(R, spread);
  }
  return sky * cl.a + cl.rgb;
}

// Planar reflection (premultiplied: rgb, coverage) of what a ray leaving the sea point Pf along R meets at
// distance 1/invS. Written as uReflMatrix · (Pf·invS + R, invS) so that very far objects (and empty sky,
// invS → 0) project as a direction without precision loss.
vec4 planarReflection(vec3 Pf, vec3 R, float invS, float lod) {
  vec4 rc = uReflMatrix * vec4(Pf * invS + R, invS);
  if (rc.w <= 1e-6) return vec4(0.0);
  vec2 uv = rc.xy / rc.w;
  vec2 e = min(uv, 1.0 - uv);
  float inside = clamp(min(e.x, e.y) * 24.0, 0.0, 1.0);
  if (inside <= 0.0) return vec4(0.0);
  return textureLod(uReflTex, clamp(uv, 0.0005, 0.9995), lod) * inside;
}

// Distance (world units) from xz to the waterline of the Azure headland (team 0, x < 0): its front edge, the tip
// and the +X shore receding to the back (simplified copy of the COAST polyline in fortress/headland.ts). The
// Ember citadel (x > 0) stands offshore on caissons and the open sea behind the headland has no shore.
float azureCoastDist(vec2 p) {
  // bounds: the polyline's box grown by the 80-unit reach of the shallow tint (no seam where it stops)
  if (p.x > -205.0 || p.x < -790.0 || p.y < -240.0 || p.y > 95.0) return 1e4;
  vec2 c[15] = vec2[15](
    vec2(-700.0, 7.2), vec2(-388.0, 7.4), vec2(-328.0, 7.6), vec2(-311.0, 6.6), vec2(-303.1, 2.0),
    vec2(-300.9, -5.5), vec2(-302.4, -15.0), vec2(-307.6, -28.0), vec2(-318.0, -45.0), vec2(-336.0, -65.0),
    vec2(-362.0, -87.0), vec2(-402.0, -110.0), vec2(-470.0, -132.0), vec2(-600.0, -148.0), vec2(-700.0, -152.0));
  float d = 1e4;
  for (int i = 0; i < 14; i++) {
    vec2 pa = p - c[i];
    vec2 ba = c[i + 1] - c[i];
    float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    d = min(d, length(pa - ba * h));
  }
  return d;
}

// Tangent of the terrain skyline's elevation seen from the sea point Pxz along the horizontal direction d,
// re-read once at the azimuth (from the baked centre) of the first hit for parallax; dist: its distance.
// Returns < 0 where no terrain stands in that direction.
float skylineTan(vec2 Pxz, vec2 d, out float dist) {
  vec2 o = Pxz - uSkylineC.xy;
  float b = dot(o, d);
  float oo = dot(o, o);
  dist = 1e4;
  vec2 s = texture2D(uSkyline, vec2(atan(d.x, -d.y) * 0.15915494 + 0.5, 0.5)).rg;
  float disc = b * b - oo + s.y * s.y;
  if (disc <= 0.0) return -1.0;
  vec2 h = o + d * (sqrt(disc) - b);
  s = texture2D(uSkyline, vec2(atan(h.x, -h.y) * 0.15915494 + 0.5, 0.5)).rg;
  disc = b * b - oo + s.y * s.y;
  if (disc <= 0.0 || s.x <= 0.0) return -1.0;
  dist = max(sqrt(disc) - b, 1.0);
  return s.x / dist;
}
// Radiance of distant land (mixed rock / forest / snow, lit by sun and sky) seen through the haze from the sea.
vec3 reflectedLand(vec3 Pf, vec2 d, float dist, float tanS) {
  vec3 X = vec3(Pf.x + d.x * dist, tanS * dist * 0.55, Pf.z + d.y * dist);
  vec3 nl = normalize(vec3(-d.x * 0.55, 0.8, -d.y * 0.55));
  vec3 E = uSunLight * max(dot(nl, uEnvSunDir), 0.0) * smoothstep(-0.02, 0.08, uEnvSunDir.y) + uSkyIrr * 0.8;
  return envHazeAir(vec3(0.16, 0.155, 0.15) * E / 3.14159265, X, Pf);
}

/**
 * Reflected radiance of a wind-roughened sea (sky + clouds + planar scene reflection) for the resolved facet
 * normal N, filtered over the slope variance left unresolved inside the pixel (varU: capillaries, faded
 * normal-map layers, faded Gerstner waves). Physically:
 *  - visible-facet bias: at grazing incidence the facets turned toward the viewer dominate, so the mean
 *    reflected ray rises (reflects higher, darker sky) and the effective Fresnel drops;
 *  - a normal tilt in the plane of incidence moves the reflected ray by twice the tilt in elevation, a
 *    sideways tilt only by ~2·tilt·sin(grazing): reflections smear into vertical streaks, integrated here
 *    with a few taps along elevation (planar target: mip-filtered horizontally, depth-aware parallax).
 * Without the planar pass (low / medium quality) low rays toward the land reflect the baked terrain skyline
 * (hazy land) instead of the bright horizon sky.
 * Returns the reflected radiance; F (out) is the facet-averaged Fresnel factor.
 */
vec3 roughReflection(vec3 P, vec3 V, vec3 N, float varU, out float F) {
  float NV = clamp(dot(N, V), 1e-3, 1.0);
  float sinT = sqrt(max(1.0 - NV * NV, 1e-6));
  float sig = sqrt(max(varU, 1e-6));
  // mean slope (toward the viewer) of the visible sub-pixel facets: E[s·w]/E[w], w = max(0, tanθ + s)
  float tanT = NV / sinT;
  float shiftS = sig * 1.25 / (1.0 + 1.25 * tanT / sig);
  F = fresnelWater(clamp(NV + shiftS * sinT, 1e-3, 1.0));
  vec3 R = reflect(-V, N);
  // rays sent below the horizon by facets tilted away hit the next wave: reflect them back up
  R.y = abs(R.y);
  R = normalize(vec3(R.x, R.y + 2.0 * shiftS + 0.004, R.z));
  // elevation spread (2σ in the plane of incidence) and the much smaller azimuthal spread
  float sv = 2.0 * sig * 0.85;
  float sh = 2.0 * sig * max(V.y, 0.05) + 0.002;
  int taps = int(uOcean4.y + 0.5);
  float pxPerRad = projectionMatrix[1][1] * 0.5;   // texels per radian / texture height
  // planar reflection: distance of the reflected object (depth of the flat-mirror texel) for parallax
  vec3 Pf = vec3(P.x, 0.0, P.z);
  float invS = 0.0;
  float lodP = 0.0;
  bool planar = uReflStrength > 0.0;
  if (planar) {
    vec4 rc0 = uReflMatrix * vec4(Pf, 1.0);
    vec2 uv0 = clamp(rc0.xy / rc0.w, 0.0, 1.0);
    float zb = textureLod(uReflDepth, uv0, 0.0).r;
    vec4 wo = uReflInv * vec4(uv0 * 2.0 - 1.0, zb * 2.0 - 1.0, 1.0);
    vec3 X = wo.xyz / wo.w;
    invS = zb >= 0.99999 ? 0.0 : 1.0 / max(length(X - Pf), 1.0);
    float texH = float(textureSize(uReflTex, 0).y);
    float spacing = taps > 1 ? sv * 2.0 / float(taps) : 0.0;
    lodP = log2(max(max(sh, spacing * 0.6) * texH * pxPerRad, 1.0));
  }
  // no planar pass: distant land from the baked skyline (all taps share the azimuth)
  float tanS = -1.0;
  vec3 landCol = vec3(0.0);
  float tapW = taps > 1 ? sv / float(taps) : sv;
  if (!planar && uSkylineC.z > 0.5) {
    vec2 dh = normalize(R.xz + vec2(1e-6, 0.0));
    float dist;
    tanS = skylineTan(Pf.xz, dh, dist);
    if (tanS > 0.0) landCol = reflectedLand(Pf, dh, dist, tanS);
  }
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int k = 0; k < 6; k++) {
    if (k >= taps) break;
    // stratified offsets over ±σv (tent-weighted toward the centre)
    float u = taps > 1 ? (float(k) + 0.5) / float(taps) * 2.0 - 1.0 : 0.0;
    float w = 1.0 - 0.55 * abs(u);
    vec3 Rk = normalize(vec3(R.x, max(R.y + u * sv, 0.0005), R.z));
    vec3 c = skyReflection(Rk, sh + tapW);
    if (planar) {
      vec4 ob = planarReflection(Pf, Rk, invS, lodP);
      c = c * (1.0 - ob.a * uReflStrength) + ob.rgb * uReflStrength;
    } else if (tanS > 0.0) {
      float e = 0.5 * tapW + 0.002;
      c = mix(c, landCol, smoothstep(-e, e, tanS - Rk.y / max(length(Rk.xz), 1e-4)));
    }
    acc += c * w;
    wsum += w;
  }
  return acc / wsum * uOcean4.z;
}

void main() {
  vec3 P = vWorld;
  vec3 C = cameraPosition;
  vec3 toC = C - P;
  float dist = length(toC);
  vec3 V = toC / dist;
  vec3 Ng = normalize(vNormalG);
  float t = uEnvTime;

  // ── detail normals: three scrolling layers, mip-filtered; lost variance → roughness
  vec2 uvA = P.xz * (1.0 / 37.0) + vec2(0.0061, 0.0093) * t;
  vec2 uvB = mat2(0.8, -0.6, 0.6, 0.8) * P.xz * (1.0 / 13.3) + vec2(-0.0170, 0.0071) * t;
  vec2 uvC = mat2(0.28, 0.96, -0.96, 0.28) * P.xz * (1.0 / 4.7) + vec2(0.0310, -0.0224) * t;
  float det = uOcean.x;
  vec2 fw = fwidth(P.xz);
  // footprint left after 4x anisotropic filtering (the layers are mip-mapped; fade before they shimmer)
  float pxw = max(max(fw.x, fw.y) * 0.25, min(fw.x, fw.y));
  float kA = clamp(1.6 - pxw / 37.0 * 512.0 * 0.1, 0.0, 1.0);
  float kB = clamp(1.6 - pxw / 13.3 * 512.0 * 0.1, 0.0, 1.0);
  float kC = clamp(1.6 - pxw / 4.7 * 512.0 * 0.1, 0.0, 1.0);
  vec2 sl = detailSlope(uvA, 0.55 * det) * kA + detailSlope(uvB, 0.42 * det) * kB + detailSlope(uvC, 0.3 * det) * kC;
  // rain rings / spatter (storm)
  if (uOcean2.w > 0.0) {
    vec2 r1 = detailSlope(P.xz * 0.9 + vec2(0.0, t * 0.7), 0.25) + detailSlope(P.xz * 1.7 - vec2(t * 0.6, 0.0), 0.2);
    sl += r1 * uOcean2.w * kC;
  }
  float lostDetail = (1.0 - kA) * 0.012 + (1.0 - kB) * 0.008 + (1.0 - kC) * 0.006;
  lostDetail *= det * det;
  vec2 gs = vec2(-Ng.x, -Ng.z) / max(Ng.y, 0.2);
  vec3 N = normalize(vec3(-(gs.x + sl.x), 1.0, -(gs.y + sl.y)));

  vec3 col;
  // seen from inside the water body? (the view ray crossed the cutaway plane below the surface).
  // Decided geometrically, not by triangle facing, so back-facing crest silhouettes stay top-side.
  bool under = false;
  if (C.z > uEnvZFront && P.z < uEnvZFront - 1e-3) {
    float tz = (uEnvZFront - C.z) / (P.z - C.z);
    vec3 E = C + (P - C) * tz;
    under = E.y < envWaterHeight(vec2(E.x, uEnvZFront)) - 0.02;
  } else if (C.z <= uEnvZFront) {
    under = C.y < P.y;
  }
  if (under) {
    // ── seen from inside the water body (through the cutaway): total internal reflection of the depths
    float etaP = P.y;
    vec3 rd = -V;
    vec3 body = envWaterInscatter(60.0, 0.6, 0.6, vec3(rd.x, 0.0, rd.z)) * 1.08;
    float tir = smoothstep(0.62, 0.8, 1.0 - abs(dot(V, N)));
    body = mix(body * 1.25, body, tir);
    col = envFogFrom(body, P, C);
    gl_FragColor = vec4(col, 1.0);
    return;
  }

  float NV = max(dot(N, V), 1e-3);
  // ── reflection (sky, clouds, planar scene) filtered over the unresolved slope variance
  float varU = vWave.z + lostDetail * 0.6 + uOcean4.x;
  float F;
  vec3 refl = roughReflection(P, V, N, varU, F);

  // ── sun / moon glints: sharp HDR lobe + broad lobe (roughness from unresolved slope variance)
  vec3 L = uEnvSunDir;
  vec3 H = normalize(L + V);
  float NH = max(dot(N, H), 0.0);
  float NL = dot(N, L);
  float VH = max(dot(V, H), 0.0);
  float var = vWave.z + lostDetail;
  float sunA = uOcean.w;
  float a2s = 0.0009 + sunA * sunA * 2.0 + var * 0.25;
  float a2b = 0.012 + sunA * sunA * 2.0 + var * 2.0;
  float Fh = fresnelWater(VH);
  float G = clamp(NL, 0.0, 1.0) > 0.0 ? 1.0 : 0.0;
  float vis = 1.0 / (4.0 * NV + 0.05);
  vec3 glint = uSunRadiance * Fh * (ggx(NH, a2s) * 0.5 + ggx(NH, a2b) * 0.14) * vis * clamp(NL * 4.0, 0.0, 1.0) * G;
  glint *= uOcean2.z;
  // soft HDR ceiling: sparkles stay bright without flooding the bloom
  glint /= 1.0 + dot(glint, vec3(0.2126, 0.7152, 0.0722)) / 36.0;

  // ── body colour: upwelling light along the refracted ray (same model as the cross-section)
  vec3 rt = refract(-V, N, 1.0 / 1.333);
  float m = max(-rt.y, 0.05);
  vec3 a = uEnvWaterAbsorb + uEnvWaterKd * m;
  vec3 up = uEnvWaterScatter * envPhase(dot(rt, uEnvRefract.xyz)) / a + uEnvWaterDeep;
  // shallow coastal shelves: turquoise, brighter
  // coastline only along the Azure headland (x < 0); the Ember citadel stands offshore on caissons
  float dCoast = azureCoastDist(P.xz);
  float shallow = 1.0 - smoothstep(4.0, 80.0, dCoast);
  up = mix(up, uShallow * (uSkyIrr.g * 0.35 + uSunLight.g * max(uEnvSunDir.y, 0.0) * 0.12) * 0.35, shallow * 0.75);

  // ── crest subsurface scattering (backlit thin crests glow turquoise)
  float crest = clamp(vWave.y / max(uOcean.z, 0.05) * 0.8 + 0.35, 0.0, 1.0);
  vec3 Ls = normalize(L + N * 0.45);
  float back = pow(clamp(dot(V, -Ls), 0.0, 1.0), 4.0);
  float side = pow(clamp(1.0 - NV, 0.0, 1.0), 2.0);
  vec3 sss = uShallow * uSunLight * (back * 0.09 + side * 0.012) * crest * crest * uOcean2.y;
  sss *= smoothstep(-0.05, 0.25, uEnvSunDir.y);

  col = refl * F + (up + sss) * (1.0 - F) + glint;

  // ── foam: whitecaps (Jacobian), dynamic wake map, shoreline band — lace texture thresholded by amount
  float jac = vWave.x;
  float crestK = smoothstep(-0.2, 0.6, vWave.y / max(uOcean.z, 0.05));
  float wc = smoothstep(0.86, 0.45, jac);
  // breaking of the short waves the grid could not resolve (their slope deviation is vWave.z): patches on a
  // wind-advected field, so whitecaps keep the same statistics all the way to the horizon
  float lostSd = sqrt(max(vWave.z, 0.0));
  vec2 bp = P.xz * (1.0 / 61.0) + uOcean3.xy * t;
  float brk = texture2D(uFoamTex, bp).g * 0.6 + texture2D(uFoamTex, bp * 2.7 + vec2(0.37, 0.71) - uOcean3.xy * t * 0.6).b * 0.4;
  wc += smoothstep(0.6, 0.82, brk) * smoothstep(0.05, 0.13, lostSd) * 0.9;
  wc *= uOcean.y * crestK;
  vec2 fuv = (P.xz - uFoamRect.xy) * uFoamRect.zw;
  float fm = 0.0;
  if (fuv.x > 0.0 && fuv.x < 1.0 && fuv.y > 0.0 && fuv.y < 1.0) fm = texture2D(uFoamMap, fuv).r;
  fm = 1.0 - exp(-fm * 1.3);
  float sh = 0.0;
  if (dCoast < 45.0) {
    float wob = sin((P.z - P.x) * 0.35 + 1.3) * 2.0 + sin((P.z + P.x) * 0.11 + 4.0) * 3.0;
    float dshore = dCoast + wob;
    float surge = 0.5 + 0.5 * sin(t * 0.9 + dCoast * 0.35 + (P.z - P.x) * 0.05);
    sh = smoothstep(9.0 + surge * 6.0, 0.0, dshore) * 0.95 + smoothstep(25.0, 2.0, dshore) * 0.25;
  }
  float amount = clamp(wc + fm + sh, 0.0, 1.6);
  vec4 lace = texture2D(uFoamTex, P.xz * (1.0 / 11.0) + vec2(0.003, 0.002) * t);
  vec4 lace2 = texture2D(uFoamTex, P.xz * (1.0 / 3.7) - vec2(0.004, 0.001) * t);
  float pattern = lace.r * 0.65 + lace2.r * 0.35;
  float cov = smoothstep(1.02 - amount * 0.75, 1.25 - amount * 0.75, pattern + amount * 0.35);
  cov = max(cov, smoothstep(0.95, 1.4, amount) * 0.9);
  float foamDiffuse = max(dot(N, L), 0.0) * 0.85 + 0.15;
  vec3 foamCol = (uSunLight * foamDiffuse + uSkyIrr) * 0.78 / 3.14159265;
  col = mix(col, foamCol, cov * 0.92);

  // ── air haze, consistent with the sky (no seam at the horizon)
  col = envHazeAir(col, P, C);
  gl_FragColor = vec4(col, 1.0);
}
`;

// ─────────────────────────────────────────────────────────────── cutaway meniscus strip

const EDGE_VERT = /* glsl */ `
uniform vec4 uGrid;
${GERSTNER_GLSL}
varying float vT;
varying vec3 vWorld;
void main() {
  float d = 1.0 / uGrid.x;
  float x0 = uWaveCam.x + position.x * (d * uGrid.z + uGrid.w);
  vec3 D; vec3 S; vec2 Hg; float lost;
  envGerstner(vec2(x0, uWaveCam.z), D, S, Hg, lost);
  float depth = position.y * 0.42;
  vec3 wp = vec3(x0 + D.x, D.y - depth, uWaveCam.z);
  vT = position.y;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;
const EDGE_FRAG = /* glsl */ `
varying float vT;
varying vec3 vWorld;
uniform vec3 uEdgeColor;
${ENV_COMMON_GLSL}
void main() {
  float w = fwidth(vT);
  float line = 1.0 - smoothstep(0.0, w * 1.6, vT);
  float dark = smoothstep(w * 1.6, w * 3.0, vT) * (1.0 - smoothstep(w * 3.0, w * 6.0, vT));
  float band = exp(-vT * 5.0) * (1.0 - line);
  vec3 ins = envWaterInscatter(40.0, 0.2, 0.2, vec3(0.0, 0.0, -1.0));
  vec3 c = uEdgeColor * line * 1.1 + ins * band * 0.65;
  float a = clamp(line * 0.85 + band * 0.4 + dark * 0.15, 0.0, 1.0);
  c = envHazeAir(c, vWorld, cameraPosition);
  gl_FragColor = vec4(c, a);
}
`;

export interface OceanGridSpec {
  cols: number;
  rows: number;
}

export function gridSpecFor(detail: number): OceanGridSpec {
  return { cols: Math.round(320 * detail), rows: Math.round(176 * detail) };
}

function buildGrid(spec: OceanGridSpec): THREE.BufferGeometry {
  const { cols, rows } = spec;
  const nx = cols + 1;
  const nz = rows + 1;
  const pos = new Float32Array(nx * nz * 3);
  let k = 0;
  for (let j = 0; j < nz; j++) {
    // rows: uniform in 1/d (screen space); a tiny bias packs extra rows near the front edge
    const v = j / rows;
    for (let i = 0; i < nx; i++) {
      const u = (i / cols) * 2 - 1;
      pos[k++] = u;
      pos[k++] = v;
      pos[k++] = 0;
    }
  }
  const idx = new Uint32Array(cols * rows * 6);
  k = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a = j * nx + i;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      // counter-clockwise seen from above (rows run away from the camera) → front faces = sea surface
      idx[k++] = a;
      idx[k++] = b;
      idx[k++] = c;
      idx[k++] = b;
      idx[k++] = d;
      idx[k++] = c;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

function buildEdge(cols: number): THREE.BufferGeometry {
  const nx = cols * 2 + 1;
  const pos = new Float32Array(nx * 2 * 3);
  let k = 0;
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < nx; i++) {
      pos[k++] = (i / (nx - 1)) * 2 - 1;
      pos[k++] = r;
      pos[k++] = 0;
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < nx - 1; i++) {
    const a = i;
    const b = i + 1;
    const c = i + nx;
    const d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

export class Ocean {
  readonly mesh: THREE.Mesh;
  readonly edge: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly edgeMaterial: THREE.ShaderMaterial;
  spec: OceanGridSpec;
  readonly gridUniform = { value: new THREE.Vector4() };

  constructor(shared: SharedUniforms, cloud: CloudUniforms, waves: WaveSet, spec: OceanGridSpec) {
    this.spec = spec;
    const common = {
      ...(shared as unknown as Record<string, THREE.IUniform>),
      ...(waves.uniforms as unknown as Record<string, THREE.IUniform>),
      uGrid: this.gridUniform,
    };
    this.material = new THREE.ShaderMaterial({
      name: 'env.ocean',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        ...common,
        ...(cloud as unknown as Record<string, THREE.IUniform>),
        uNormalTex: { value: null },
        uFoamTex: { value: null },
        uFoamMap: { value: null },
        uFoamRect: { value: new THREE.Vector4(-460, -40, 1 / 920, 1 / 54) },
        uReflTex: { value: null },
        uReflDepth: { value: null },
        uReflMatrix: { value: new THREE.Matrix4() },
        uReflInv: { value: new THREE.Matrix4() },
        uReflStrength: { value: 0 },
        uOcean4: { value: new THREE.Vector4(0.003, 4, 1, 0) },
        uSkyline: { value: null as THREE.Texture | null },
        uSkylineC: { value: new THREE.Vector4(0, 0, 0, 0) },
        uCloudTex: { value: null },
        uCloudMode: { value: 0 },
        uSunRadiance: { value: new THREE.Vector3(3, 3, 3) },
        uSunLight: { value: new THREE.Vector3(3, 3, 3) },
        uSkyIrr: { value: new THREE.Vector3(1, 1, 1) },
        uOcean: { value: new THREE.Vector4(1, 0, 1, 0.005) },
        uOcean2: { value: new THREE.Vector4(305, 1, 1, 0) },
        uOcean3: { value: new THREE.Vector4(0, 0, 0, 0) },
        uShallow: { value: new THREE.Vector3(0.1, 0.5, 0.5) },
      },
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(buildGrid(spec), this.material);
    this.mesh.name = 'env.ocean';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;

    this.edgeMaterial = new THREE.ShaderMaterial({
      name: 'env.oceanEdge',
      vertexShader: EDGE_VERT,
      fragmentShader: EDGE_FRAG,
      uniforms: { ...common, uEdgeColor: { value: new THREE.Vector3(1, 1, 1) } },
      transparent: true,
      depthWrite: false,
    });
    this.edge = new THREE.Mesh(buildEdge(spec.cols), this.edgeMaterial);
    this.edge.name = 'env.oceanEdge';
    this.edge.frustumCulled = false;
    this.edge.matrixAutoUpdate = false;
    this.edge.renderOrder = 10;
  }

  setSpec(spec: OceanGridSpec): void {
    if (spec.cols === this.spec.cols && spec.rows === this.spec.rows) return;
    this.spec = spec;
    this.mesh.geometry.dispose();
    this.mesh.geometry = buildGrid(spec);
    this.edge.geometry.dispose();
    this.edge.geometry = buildEdge(spec.cols);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.edge.geometry.dispose();
    this.material.dispose();
    this.edgeMaterial.dispose();
  }
}
