/**
 * Ocean surface (the hero).
 *
 * Geometry: a camera-following, frustum-shaped grid. Rows are spaced uniformly in 1/depth (≈ one row per
 * screen pixel band from the cutaway front edge to within a pixel of the horizon), columns fan out with the
 * view width. Row 0 lies exactly on the cutaway plane z = zFront and follows the wave profile. Vertices carry
 * the CPU-mirrored Gerstner swell (wvGerstner, the same function as waterHeight) plus the GPU-only FFT detail
 * displacement (mip-filtered by the grid spacing, faded to zero at the cutaway so the cut matches the height
 * field exactly).
 *
 * Shading: exact dielectric Fresnel (IOR 1.333), sky + cloud reflection (sky LUT + the very cloud buffer the
 * sky shows, mirrored; 2D clouds elsewhere), planar reflection of ships with depth parallax (or the baked
 * terrain skyline without it), GGX sun glints with a sharp HDR lobe and a broad lobe whose roughness grows with
 * the slope variance lost to filtering/geometry LOD, upwelling body colour from the same analytic in-scatter
 * model as the cross-section, crest subsurface scattering, whitecaps from the Jacobian (Gerstner × FFT
 * cascades), dynamic foam map, shoreline foam, shallow-water tint and the shared haze.
 * Fragments seen from inside the water through the cutaway render total internal reflection of the depths.
 */
import { BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Mesh, ShaderMaterial, Sphere, Vector3, Vector4, type Texture, type TextureBindingType } from '../../gpu';
import type { CloudUniforms } from './clouds';
import { gerstnerWGSL, type WaveSet } from './waves';

export const SKYLINE_BINS = 256;

const OCEAN_COMMON = /* wgsl */ `
${gerstnerWGSL('material')}
`;

const VERT = /* wgsl */ `
struct VIn { @location(0) position: vec3f }
struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) normalG: vec3f,
  @location(2) wave: vec4f,     // jacobian, height, lost slope variance, view depth
  @location(3) lag: vec3f,      // Lagrangian xz of the FFT field, z: edge factor
}
@vertex fn vs(in: VIn) -> VOut {
  let g = material.grid;
  let invd = mix(g.x, g.y, in.position.y);
  let d = 1.0 / invd;
  let z0 = select(material.waveCam.y - d, material.waveCam.z, in.position.y <= 0.0);
  let x0 = material.waveCam.x + in.position.x * (d * g.z + g.w);
  let e = wvGerstner(vec2f(x0, z0));
  var wp = vec3f(x0 + e.D.x, e.D.y, z0 + e.D.z);
  let lag = wp.xz;
  // FFT detail displacement, mip-filtered by the grid spacing (no aliasing far away)
  let nC = i32(material.ocean3.z + 0.5);
  let rowSp = d * d * material.waveFade.x;
  let colSp = (d * g.z + g.w) * material.waveFade.y;
  let sp = max(rowSp, colSp);
  var fd = vec3f(0.0);
  for (var c = 0; c < 3; c++) {
    if (c >= nC) { break; }
    let L = 1.0 / material.fftScale[c];
    let lod = log2(max(sp * 2.0 * material.fftScale.w / L, 1.0));
    fd += textureSampleLevel(tFFT, tFFT_s, lag * material.fftScale[c], c * 2, lod).xyz;
  }
  fd *= e.edge;
  wp += vec3f(fd.x, fd.y, fd.z * e.edge);
  var o: VOut;
  o.world = wp;
  o.normalG = wvNormal(e);
  o.wave = vec4f(wvJacobian(e), e.D.y + fd.y, e.lost, d);
  o.lag = vec3f(lag, e.edge);
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
`;

const FRAG = /* wgsl */ `
fn fresnelWater(ci: f32) -> f32 {
  let cosi = clamp(ci, 0.0, 1.0);
  let s2 = (1.0 / 1.333) * (1.0 / 1.333) * (1.0 - cosi * cosi);
  let cost = sqrt(max(0.0, 1.0 - s2));
  let rs = (cosi - 1.333 * cost) / (cosi + 1.333 * cost);
  let rp = (1.333 * cosi - cost) / (1.333 * cosi + cost);
  return 0.5 * (rs * rs + rp * rp);
}
fn ggx(nh: f32, a2: f32) -> f32 {
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159265 * d * d);
}
struct Grad { dx: vec2f, dy: vec2f }
fn detailSlope(uv: vec2f, g: Grad, s: f32) -> vec2f {
  let t = textureSampleGrad(tDetail, tDetail_s, uv, 0, g.dx, g.dy).rgb * 2.0 - 1.0;
  return -t.xy / max(t.z, 0.2) * s;
}
fn rot2(m: vec4f, p: vec2f) -> vec2f { return vec2f(m.x * p.x + m.z * p.y, m.y * p.x + m.w * p.y); }

// Compact 4-tap PCF sun shadow on the ocean surface (cascades 0..2) so ships, low aircraft, and fortresses
// cast real shadows onto waves, glints, upwelling colour, and wakes.
fn oceanSunShadow(P: vec3f, fragCoord: vec2f) -> f32 {
  if (frame.sunDir.w < 0.5) { return 1.0; }
  let viewDist = dot(P - frame.cameraPos.xyz, frame.cameraDir.xyz);
  if (viewDist > 900.0) { return 1.0; }
  let count = min(i32(frame.shadowParams.w), 3);
  var ci = -1;
  for (var i = 0; i < 3; i++) {
    if (i < count && ci < 0 && viewDist < frame.cascadeSplits[i]) { ci = i; }
  }
  if (ci < 0) { return 1.0; }
  let exactTex = frame.cascadeTexels[ci];
  let texWorld = select(frame.cascadeSplits[ci] * frame.shadowParams.z * 2.0, exactTex, exactTex > 0.0);
  let p = P + vec3f(0.0, 1.0, 0.0) * (frame.shadowParams.y * texWorld * 0.65);
  let clip = frame.cascades[ci] * vec4f(p, 1.0);
  let ndc = clip.xyz / clip.w;
  let uv = ndcToUV(ndc.xy);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ndc.z > 1.0) { return 1.0; }
  let refZ = ndc.z + frame.shadowParams.x * 1.4;
  let r = frame.shadowParams2.x * frame.shadowParams.z * select(0.95, 0.65, ci > 0);
  let a = ign(fragCoord) * 6.2831853;
  let cs = vec2f(cos(a), sin(a));
  let d0 = vec2f( 0.289,  0.000);
  let d1 = vec2f(-0.369,  0.340);
  let d2 = vec2f( 0.056, -0.643);
  let d3 = vec2f( 0.569,  0.517);
  var sum = 0.0;
  sum += textureSampleCompareLevel(shadowMap, shadowSamp, uv + vec2f(d0.x * cs.x - d0.y * cs.y, d0.x * cs.y + d0.y * cs.x) * r, ci, refZ);
  sum += textureSampleCompareLevel(shadowMap, shadowSamp, uv + vec2f(d1.x * cs.x - d1.y * cs.y, d1.x * cs.y + d1.y * cs.x) * r, ci, refZ);
  sum += textureSampleCompareLevel(shadowMap, shadowSamp, uv + vec2f(d2.x * cs.x - d2.y * cs.y, d2.x * cs.y + d2.y * cs.x) * r, ci, refZ);
  sum += textureSampleCompareLevel(shadowMap, shadowSamp, uv + vec2f(d3.x * cs.x - d3.y * cs.y, d3.x * cs.y + d3.y * cs.x) * r, ci, refZ);
  let fade = 1.0 - smoothstep(720.0, 900.0, viewDist);
  return mix(1.0, sum * 0.25, fade);
}

// spread: angular radius (rad) of the reflected lobe left unresolved by the normals → blurred cloud mip
fn skyReflection(Rin: vec3f, spread: f32) -> vec3f {
  var R = Rin;
  R.y = max(R.y, 0.0005);
  if (material.ocean4.w > 0.5) {
    let cp = frame.proj * vec4f((frame.view * vec4f(R, 0.0)).xyz, 0.0);
    if (cp.w > 0.0) {
      let n = cp.xy / cp.w;
      let suv = vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5);
      let e = min(suv, vec2f(1.0) - suv);
      let inside = clamp(min(e.x, e.y) * 30.0, 0.0, 1.0);
      if (inside > 0.0) {
        let sky = envSkyColor(R) * envHorizonTint(R);
        let texels = spread * f32(textureDimensions(tClouds).y) * frame.proj[1][1] * 0.5;
        let lod = clamp(log2(max(texels, 1.0)), 0.0, 4.0);
        let cb = textureSampleLevel(tClouds, tClouds_s, clamp(suv, vec2f(0.001), vec2f(0.999)), lod);
        let vol = sky * cb.a + cb.rgb;
        if (inside >= 0.999) { return vol; }
        let lut = textureSampleLevel(tEnvSky, linearRepeat, envSkyUV(R), 1, 0.0).rgb;
        return mix(lut, vol, inside);
      }
    }
  }
  // Out-of-frustum reflections use tEnvSky layer 1 (pre-composited sky × horizon tint + 2D cloud deck) in 1 fetch
  return textureSampleLevel(tEnvSky, linearRepeat, envSkyUV(R), 1, 0.0).rgb;
}

// Planar reflection (rgb, coverage) of what a ray leaving the sea point Pf along R meets at distance 1/invS.
fn planarReflection(Pf: vec3f, R: vec3f, invS: f32, lod: f32) -> vec4f {
  let rc = material.reflMatrix * vec4f(Pf * invS + R, invS);
  if (rc.w <= 1e-6) { return vec4f(0.0); }
  let uv = rc.xy / rc.w;
  let e = min(uv, vec2f(1.0) - uv);
  let inside = clamp(min(e.x, e.y) * 24.0, 0.0, 1.0);
  if (inside <= 0.0) { return vec4f(0.0); }
  return textureSampleLevel(tRefl, tRefl_s, clamp(uv, vec2f(0.0005), vec2f(0.9995)), 0, lod) * inside;
}

// Distance (world units) from xz to the waterline of the Azure headland (team 0, x < 0).
fn azureCoastDist(p: vec2f) -> f32 {
  if (p.x > -205.0 || p.x < -790.0 || p.y < -240.0 || p.y > 95.0) { return 1e4; }
  var c = array<vec2f, 15>(
    vec2f(-700.0, 7.2), vec2f(-388.0, 7.4), vec2f(-328.0, 7.6), vec2f(-311.0, 6.6), vec2f(-303.1, 2.0),
    vec2f(-300.9, -5.5), vec2f(-302.4, -15.0), vec2f(-307.6, -28.0), vec2f(-318.0, -45.0), vec2f(-336.0, -65.0),
    vec2f(-362.0, -87.0), vec2f(-402.0, -110.0), vec2f(-470.0, -132.0), vec2f(-600.0, -148.0), vec2f(-700.0, -152.0));
  var d = 1e4;
  for (var i = 0; i < 14; i++) {
    let pa = p - c[i];
    let ba = c[i + 1] - c[i];
    let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    d = min(d, length(pa - ba * h));
  }
  return d;
}

// Distance (world units) from xz to Ember sea-citadel caissons and gravity-base shafts (team 1, x > 0).
fn emberCaissonDist(p: vec2f) -> f32 {
  if (p.x < 280.0 || p.x > 410.0 || p.y < -42.0 || p.y > 24.0) { return 1e4; }
  // Bastion caisson box: x in [296.3, 310.5], z in [-11.0, 4.4]
  let bq = abs(p - vec2f(303.4, -3.3)) - vec2f(7.1, 7.7);
  var d = length(max(bq, vec2f(0.0))) + min(max(bq.x, bq.y), 0.0);
  // Gun caisson tower (311.8, -1.2, r = 6.5)
  d = min(d, length(p - vec2f(311.8, -1.2)) - 6.5);
  // 4 main gravity-base shafts (r = 3.3 at waterline)
  d = min(d, length(p - vec2f(333.0,   0.2)) - 3.3);
  d = min(d, length(p - vec2f(371.0,   0.2)) - 3.3);
  d = min(d, length(p - vec2f(333.0, -17.0)) - 3.3);
  d = min(d, length(p - vec2f(371.0, -17.0)) - 3.3);
  return max(d, 0.0);
}

// baked terrain skyline (per azimuth around skylineC.xy): x = height, y = distance
fn skylineAt(az: f32) -> vec2f {
  let u = fract(az * 0.15915494 + 0.5) * ${SKYLINE_BINS}.0 - 0.5;
  let i0 = i32(floor(u));
  let f = u - floor(u);
  let a = (i0 + ${SKYLINE_BINS}) % ${SKYLINE_BINS};
  let b = (a + 1) % ${SKYLINE_BINS};
  let va = material.skyline[a / 2];
  let vb = material.skyline[b / 2];
  let sa = select(va.xy, va.zw, (a & 1) == 1);
  let sb = select(vb.xy, vb.zw, (b & 1) == 1);
  return mix(sa, sb, f);
}
struct Sky { tanS: f32, dist: f32 }
fn skylineTan(Pxz: vec2f, d: vec2f) -> Sky {
  var r: Sky;
  r.tanS = -1.0;
  r.dist = 1e4;
  let o = Pxz - material.skylineC.xy;
  let b = dot(o, d);
  let oo = dot(o, o);
  var s = skylineAt(atan2(d.x, -d.y));
  var disc = b * b - oo + s.y * s.y;
  if (disc <= 0.0) { return r; }
  let h = o + d * (sqrt(disc) - b);
  s = skylineAt(atan2(h.x, -h.y));
  disc = b * b - oo + s.y * s.y;
  if (disc <= 0.0 || s.x <= 0.0) { return r; }
  r.dist = max(sqrt(disc) - b, 1.0);
  r.tanS = s.x / r.dist;
  return r;
}
fn reflectedLand(Pf: vec3f, d: vec2f, dist: f32, tanS: f32) -> vec3f {
  let X = vec3f(Pf.x + d.x * dist, tanS * dist * 0.55, Pf.z + d.y * dist);
  let nl = normalize(vec3f(-d.x * 0.55, 0.8, -d.y * 0.55));
  let L = env.sunDir.xyz;
  let E = material.sunLight.rgb * max(dot(nl, L), 0.0) * smoothstep(-0.02, 0.08, L.y) + material.skyIrr.rgb * 0.8;
  return envHazeAir(vec3f(0.16, 0.155, 0.15) * E / 3.14159265, X, Pf);
}

struct Refl { c: vec3f, F: f32 }
/** Reflected radiance of a wind-roughened sea filtered over the unresolved slope variance (see header). */
fn roughReflection(P: vec3f, V: vec3f, N: vec3f, varU: f32, dist: f32) -> Refl {
  let NV = clamp(dot(N, V), 1e-3, 1.0);
  let sinT = sqrt(max(1.0 - NV * NV, 1e-6));
  let sig = sqrt(max(varU, 1e-6));
  let tanT = NV / sinT;
  let shiftS = sig * 1.25 / (1.0 + 1.25 * tanT / sig);
  var out: Refl;
  out.F = fresnelWater(clamp(NV + shiftS * sinT, 1e-3, 1.0));
  var R = reflect(-V, N);
  R.y = abs(R.y);
  R = normalize(vec3f(R.x, R.y + 2.0 * shiftS + 0.004, R.z));
  let sv = 2.0 * sig * 0.85;
  let sh = 2.0 * sig * max(V.y, 0.05) + 0.002;
  // Adaptive tap count: full taps in foreground/mid-field, smoothly tapered at extreme horizon distances
  // or ultra-calm mirrors where mip filtering and aerial haze already converge.
  var taps = i32(material.ocean4.y + 0.5);
  if (dist > 4500.0 || sv < 0.006) {
    taps = 1;
  } else if (dist > 1600.0) {
    taps = min(taps, 2);
  }
  let pxPerRad = frame.proj[1][1] * 0.5;
  let Pf = vec3f(P.x, 0.0, P.z);
  var invS = 0.0;
  var lodP = 0.0;
  let planar = material.ocean3.w > 0.0 && dist < 4800.0;
  if (planar) {
    let rc0 = material.reflMatrix * vec4f(Pf, 1.0);
    let uv0 = clamp(rc0.xy / rc0.w, vec2f(0.0), vec2f(1.0));
    invS = textureSampleLevel(tRefl, tRefl_s, uv0, 1, 0.0).r;
    let texH = f32(textureDimensions(tRefl).y);
    let spacing = select(0.0, sv * 2.0 / f32(taps), taps > 1);
    lodP = log2(max(max(sh, spacing * 0.6) * texH * pxPerRad, 1.0));
  }
  var sk: Sky;
  sk.tanS = -1.0;
  var landCol = vec3f(0.0);
  let tapW = select(sv, sv / f32(taps), taps > 1);
  if (!planar && material.skylineC.z > 0.5) {
    let dh = normalize(R.xz + vec2f(1e-6, 0.0));
    sk = skylineTan(Pf.xz, dh);
    if (sk.tanS > 0.0) { landCol = reflectedLand(Pf, dh, sk.dist, sk.tanS); }
  }
  var acc = vec3f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 6; k++) {
    if (k >= taps) { break; }
    let u = select(0.0, (f32(k) + 0.5) / f32(taps) * 2.0 - 1.0, taps > 1);
    let w = 1.0 - 0.55 * abs(u);
    let Rk = normalize(vec3f(R.x, max(R.y + u * sv, 0.0005), R.z));
    var c = skyReflection(Rk, sh + tapW);
    if (planar) {
      let ob = planarReflection(Pf, Rk, invS, lodP);
      c = c * (1.0 - ob.a * material.ocean3.w) + ob.rgb * material.ocean3.w;
    } else if (sk.tanS > 0.0) {
      let e = 0.5 * tapW + 0.002;
      c = mix(c, landCol, smoothstep(-e, e, sk.tanS - Rk.y / max(length(Rk.xz), 1e-4)));
    }
    acc += c * w;
    wsum += w;
  }
  out.c = acc / wsum * material.ocean4.z;
  return out;
}

@fragment fn fs(in: VOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  let P = in.world;
  let C = frame.cameraPos.xyz;
  let toC = C - P;
  let dist = length(toC);
  let V = toC / dist;
  let Ng = normalize(in.normalG);
  let t = envTime();

  // ── derivatives first (uniform control flow)
  let dPx = dpdx(P.xz);
  let dPy = dpdy(P.xz);
  let fw = abs(dPx) + abs(dPy);
  let pxw = max(max(fw.x, fw.y) * 0.25, min(fw.x, fw.y));
  let lag = in.lag.xy;
  let dLx = dpdx(lag);
  let dLy = dpdy(lag);
  let det = material.ocean.x;

  // ── detail normals: FFT cascades (+ tiling normal-map layers for the bands no cascade covers)
  var sl = vec2f(0.0);
  var lostDetail = 0.0;
  var jacF = 0.0;
  let nC = i32(material.ocean3.z + 0.5);
  for (var c = 0; c < 3; c++) {
    if (c >= nC) { break; }
    let s = material.fftScale[c];
    let L = 1.0 / s;
    let k = clamp(1.6 - pxw / L * 512.0 * 0.1, 0.0, 1.0);
    if (k > 0.001) {
      let v = textureSampleGrad(tFFT, tFFT_s, lag * s, c * 2 + 1, dLx * s, dLy * s).xyz;
      sl += -v.xy * k * in.lag.z;
      jacF += v.z * in.lag.z;
    }
    lostDetail += (1.0 - k) * material.fftVar[c];
  }
  let dw = material.detW;
  if (dw.x + dw.y + dw.z > 0.0) {
    let mA = vec4f(1.0, 0.0, 0.0, 1.0);
    let mB = vec4f(0.8, 0.6, -0.6, 0.8);
    let mC = vec4f(0.28, -0.96, 0.96, 0.28);
    let kA = clamp(1.6 - pxw / 37.0 * 512.0 * 0.1, 0.0, 1.0) * dw.x;
    let kB = clamp(1.6 - pxw / 13.3 * 512.0 * 0.1, 0.0, 1.0) * dw.y;
    let kC = clamp(1.6 - pxw / 4.7 * 512.0 * 0.1, 0.0, 1.0) * dw.z;
    if (kA > 0.001) {
      let uvA = rot2(mA, P.xz) * (1.0 / 37.0) + vec2f(0.0061, 0.0093) * t;
      sl += detailSlope(uvA, Grad(rot2(mA, dPx) / 37.0, rot2(mA, dPy) / 37.0), 0.55 * det) * kA;
    }
    if (kB > 0.001) {
      let uvB = rot2(mB, P.xz) * (1.0 / 13.3) + vec2f(-0.0170, 0.0071) * t;
      sl += detailSlope(uvB, Grad(rot2(mB, dPx) / 13.3, rot2(mB, dPy) / 13.3), 0.42 * det) * kB;
    }
    if (kC > 0.001) {
      let uvC = rot2(mC, P.xz) * (1.0 / 4.7) + vec2f(0.0310, -0.0224) * t;
      sl += detailSlope(uvC, Grad(rot2(mC, dPx) / 4.7, rot2(mC, dPy) / 4.7), 0.3 * det) * kC;
      if (material.ocean2.w > 0.0) {
        let r1 = detailSlope(P.xz * 0.9 + vec2f(0.0, t * 0.7), Grad(dPx * 0.9, dPy * 0.9), 0.25) + detailSlope(P.xz * 1.7 - vec2f(t * 0.6, 0.0), Grad(dPx * 1.7, dPy * 1.7), 0.2);
        sl += r1 * material.ocean2.w * kC;
      }
    }
    lostDetail += ((dw.x - kA) * 0.012 + (dw.y - kB) * 0.008 + (dw.z - kC) * 0.006) * det * det;
  } else {
    // Close-range wind-driven capillary micro-ripples on top of FFT cascades (fades cleanly by pxw)
    let kCap = clamp(1.3 - pxw * 2.2, 0.0, 1.0) * (0.35 + 0.65 * det) * in.lag.z;
    if (kCap > 0.002) {
      let mCap = vec4f(0.6, 0.8, -0.8, 0.6);
      let c1 = detailSlope(P.xz * 0.52 + material.ocean3.xy * (t * 8.5) + vec2f(0.03, -0.02) * t, Grad(dPx * 0.52, dPy * 0.52), 0.065);
      let c2 = detailSlope(rot2(mCap, P.xz) * 1.15 - material.ocean3.xy * (t * 6.0) + vec2f(-0.04, 0.035) * t, Grad(rot2(mCap, dPx) * 1.15, rot2(mCap, dPy) * 1.15), 0.045);
      sl += (c1 + c2) * kCap;
    }
    if (material.ocean2.w > 0.0) {
      // rain rings / spatter (storm) on top of the FFT detail
      let kR = clamp(1.6 - pxw / 4.7 * 512.0 * 0.1, 0.0, 1.0);
      if (kR > 0.001) {
        let r1 = detailSlope(P.xz * 0.9 + vec2f(0.0, t * 0.7), Grad(dPx * 0.9, dPy * 0.9), 0.25) + detailSlope(P.xz * 1.7 - vec2f(t * 0.6, 0.0), Grad(dPx * 1.7, dPy * 1.7), 0.2);
        sl += r1 * material.ocean2.w * kR;
      }
    }
  }

  let gs = vec2f(-Ng.x, -Ng.z) / max(Ng.y, 0.2);
  let N = normalize(vec3f(-(gs.x + sl.x), 1.0, -(gs.y + sl.y)));

  // seen from inside the water body (the view ray crossed the cutaway plane below the surface)?
  let zf = env.waterAbsorb.w;
  var under = false;
  if (C.z > zf && P.z < zf - 1e-3) {
    let tz = (zf - C.z) / (P.z - C.z);
    let E = C + (P - C) * tz;
    under = E.y < envWaterHeight(vec2f(E.x, zf)) - 0.02;
  } else if (C.z <= zf) {
    under = C.y < P.y;
  }
  if (under) {
    let rd = -V;
    var body = envWaterInscatter(60.0, 0.6, 0.6, vec3f(rd.x, 0.0, rd.z)) * 1.08;
    let tir = smoothstep(0.62, 0.8, 1.0 - abs(dot(V, N)));
    body = mix(body * 1.25, body, tir);
    return vec4f(envFogFrom(body, P, C), 1.0);
  }

  let NV = max(dot(N, V), 1e-3);
  // ── reflection filtered over the unresolved slope variance
  let varU = in.wave.z + lostDetail * 0.6 + material.ocean4.x;
  let rr = roughReflection(P, V, N, varU, dist);
  let F = rr.F;
  let sunVis = envSunVisibility(P).x;
  let sunSh = oceanSunShadow(P, in.clip.xy);
  let sunLit = sunVis * sunSh;

  // ── sun / moon glints
  let L = env.sunDir.xyz;
  let H = normalize(L + V);
  let NH = max(dot(N, H), 0.0);
  let NL = dot(N, L);
  let VH = max(dot(V, H), 0.0);
  let vr = in.wave.z + lostDetail;
  let sunA = material.ocean.w;
  let a2s = 0.0009 + sunA * sunA * 2.0 + vr * 0.25;
  let a2b = 0.012 + sunA * sunA * 2.0 + vr * 2.0;
  let Fh = fresnelWater(VH);
  let vis = 1.0 / (4.0 * NV + 0.05);
  var glint = material.sunLight.rgb * Fh * (ggx(NH, a2s) * 0.5 + ggx(NH, a2b) * 0.14) * vis * clamp(NL * 4.0, 0.0, 1.0) * select(0.0, 1.0, NL > 0.0);
  glint *= material.ocean2.z * sunLit;
  glint /= 1.0 + dot(glint, vec3f(0.2126, 0.7152, 0.0722)) / 36.0;

  // ── dynamic point lights (muzzle flashes, explosions, lamps): shimmering GGX wave glints + warm upwelling bounce
  var ptGlint = vec3f(0.0);
  var ptDiff = vec3f(0.0);
  let np = i32(frame.pointInfo.x);
  if (np > 0) {
    let a2p = max(a2b, 0.025);
    let a2ps = max(a2s * 4.0, 0.004);
    for (var i = 0; i < 16; i++) {
      if (i >= np) { break; }
      let pl = frame.points[i];
      let toL = pl.posRange.xyz - P;
      let d2 = dot(toL, toL);
      let range = pl.posRange.w;
      if (range > 0.0 && d2 > range * range) { continue; }
      let d = max(sqrt(d2), 0.25);
      let decay = pl.color.w;
      var att = select(1.0 / max(pow(d, decay), 0.01), 1.0 / max(d2, 0.01), abs(decay - 2.0) < 0.01);
      if (range > 0.0) { att *= pow2(saturate(1.0 - pow4(d / range))); }
      let Lp = toL / d;
      let NLp = max(dot(N, Lp), 0.0);
      if (NLp <= 0.0) { continue; }
      let Hp = normalize(Lp + V);
      let NHp = max(dot(N, Hp), 0.0);
      let Fp = fresnelWater(max(dot(V, Hp), 0.0));
      let pRad = pl.color.rgb * att;
      ptGlint += pRad * Fp * (ggx(NHp, a2p) * 0.45 + ggx(NHp, a2ps) * 0.2) * vis * clamp(NLp * 3.0, 0.0, 1.0);
      ptDiff += pRad * NLp * 0.14 * material.shallow.rgb;
    }
    ptGlint /= 1.0 + dot(ptGlint, vec3f(0.2126, 0.7152, 0.0722)) / 18.0;
  }

  // ── body colour: upwelling light along the refracted ray (modulated by ship/fortress sun shadows)
  let rt = refract(-V, N, 1.0 / 1.333);
  let m = max(-rt.y, 0.05);
  let a = env.waterAbsorb.rgb + env.waterKd.rgb * m;
  var up = env.waterScatter.rgb * envPhase(dot(rt, env.refract.xyz)) / a * (0.42 + 0.58 * sunLit) + env.waterDeep.rgb;
  let dCoast = azureCoastDist(P.xz);
  let dEmber = emberCaissonDist(P.xz);
  let shallowA = 1.0 - smoothstep(4.0, 80.0, dCoast);
  let shallowE = (1.0 - smoothstep(3.0, 46.0, dEmber)) * 0.72;
  let shallow = max(shallowA, shallowE);
  up = mix(up, material.shallow.rgb * (material.skyIrr.g * 0.35 + material.sunLight.g * max(L.y, 0.0) * sunLit * 0.12) * 0.35, shallow * 0.75);

  // ── crest subsurface scattering (backlit + noon top-down grazing emerald-turquoise wave crests)
  let crest = clamp(in.wave.y / max(material.ocean.z, 0.05) * 0.8 + 0.35, 0.0, 1.0);
  let Ls = normalize(L + N * 0.45);
  let back = pow(clamp(dot(V, -Ls), 0.0, 1.0), 4.0);
  let side = pow(clamp(1.0 - NV, 0.0, 1.0), 2.0);
  let top = clamp(L.y, 0.0, 1.0) * (0.35 + 0.65 * side) * 0.026;
  var sss = material.shallow.rgb * material.sunLight.rgb * (back * 0.105 + side * 0.015 + top) * crest * crest * material.ocean2.y;
  sss *= smoothstep(-0.05, 0.25, L.y) * (0.35 + 0.65 * sunLit);

  var col = rr.c * F + (up + sss + ptDiff) * (1.0 - F) + glint + ptGlint;

  // ── foam: whitecaps (Jacobian), dynamic wake map, Azure shoreline & Ember caisson surf wash
  let jac = in.wave.x + jacF * 0.8;
  let crestK = smoothstep(-0.2, 0.6, in.wave.y / max(material.ocean.z, 0.05));
  var wc = smoothstep(0.86, 0.45, jac);
  let lostSd = sqrt(max(in.wave.z, 0.0));
  if (material.ocean.y * crestK > 0.005 && lostSd > 0.05) {
    let bp = P.xz * (1.0 / 61.0) + material.ocean3.xy * t;
    let fb1 = textureSampleGrad(tDetail, tDetail_s, bp, 1, dPx / 61.0, dPy / 61.0);
    let bp2 = bp * 2.7 + vec2f(0.37, 0.71) - material.ocean3.xy * t * 0.6;
    let fb2 = textureSampleGrad(tDetail, tDetail_s, bp2, 1, dPx * (2.7 / 61.0), dPy * (2.7 / 61.0));
    let brk = fb1.g * 0.6 + fb2.b * 0.4;
    wc += smoothstep(0.6, 0.82, brk) * smoothstep(0.05, 0.13, lostSd) * 0.9;
  }
  wc *= material.ocean.y * crestK;
  let fuv = (P.xz - material.foamRect.xy) * material.foamRect.zw;
  var fm = 0.0;
  if (fuv.x > 0.0 && fuv.x < 1.0 && fuv.y > 0.0 && fuv.y < 1.0) { fm = textureSampleLevel(tFoamMap, tFoamMap_s, fuv, 0.0).r; }
  fm = 1.0 - exp(-fm * 1.3);
  var sh = 0.0;
  if (dCoast < 45.0) {
    let wob = sin((P.z - P.x) * 0.35 + 1.3) * 2.0 + sin((P.z + P.x) * 0.11 + 4.0) * 3.0;
    let dshore = dCoast + wob;
    let surge = 0.5 + 0.5 * sin(t * 0.9 + dCoast * 0.35 + (P.z - P.x) * 0.05);
    sh = smoothstep(9.0 + surge * 6.0, 0.0, dshore) * 0.95 + smoothstep(25.0, 2.0, dshore) * 0.25;
  }
  if (dEmber < 18.0) {
    let wobE = sin((P.z + P.x) * 0.55 + 0.7) * 0.8 + sin((P.z - P.x) * 0.23 - 1.9) * 0.9;
    let surgeE = 0.5 + 0.5 * sin(t * 1.15 + dEmber * 0.55 + P.x * 0.09);
    let shE = smoothstep(3.6 + surgeE * 2.6, 0.0, dEmber + wobE) * 0.88 + smoothstep(11.0, 1.5, dEmber) * 0.2;
    sh = max(sh, shE);
  }
  let amount = clamp(wc + fm + sh, 0.0, 1.6);
  if (amount > 0.005) {
    let lace = textureSampleGrad(tDetail, tDetail_s, P.xz * (1.0 / 11.0) + vec2f(0.003, 0.002) * t, 1, dPx / 11.0, dPy / 11.0);
    let lace2 = textureSampleGrad(tDetail, tDetail_s, P.xz * (1.0 / 3.7) - vec2f(0.004, 0.001) * t, 1, dPx / 3.7, dPy / 3.7);
    let pattern = lace.r * 0.65 + lace2.r * 0.35;
    var cov = smoothstep(1.02 - amount * 0.75, 1.25 - amount * 0.75, pattern + amount * 0.35);
    cov = max(cov, smoothstep(0.95, 1.4, amount) * 0.9);
    // Dual-layer foam: sunken aerated turquoise bubble wake beneath crisp sunlit whitecap froth
    let subFoam = smoothstep(0.08, 0.78, amount) * (1.0 - cov * 0.6) * (0.45 + 0.55 * lace.r);
    let bubbleCol = (material.shallow.rgb * 0.85 + vec3f(0.06, 0.12, 0.13)) * (material.sunLight.rgb * sunLit * 0.13 + material.skyIrr.rgb * 0.22);
    col = mix(col, bubbleCol, subFoam * 0.42 * (1.0 - F * 0.6));
    // Froth micro-relief shading: subtle sunlit bubble highlights so foam reads 3D instead of flat matte
    let frothRelief = clamp(0.86 + (lace2.r - 0.5) * 0.28 + (lace.g - 0.5) * 0.14, 0.72, 1.16);
    let foamDiffuse = max(dot(N, L), 0.0) * 0.85 + 0.15;
    let foamCol = (material.sunLight.rgb * sunLit * foamDiffuse * frothRelief + material.skyIrr.rgb * (0.94 + 0.12 * lace.r)) * 0.78 / 3.14159265;
    col = mix(col, foamCol, cov * 0.92);
  }

  // ── air haze, consistent with the sky (no seam at the horizon)
  col = envHazeAir(col, P, C);
  return vec4f(col, 1.0);
}
`;

// ─────────────────────────────────────────────────────────────── cutaway meniscus strip

const EDGE_WGSL = /* wgsl */ `
${OCEAN_COMMON}
struct VIn { @location(0) position: vec3f }
struct VOut { @builtin(position) clip: vec4f, @location(0) t: f32, @location(1) world: vec3f }
@vertex fn vs(in: VIn) -> VOut {
  let d = 1.0 / material.grid.x;
  let x0 = material.waveCam.x + in.position.x * (d * material.grid.z + material.grid.w);
  let e = wvGerstner(vec2f(x0, material.waveCam.z));
  let depth = in.position.y * 0.42;
  let wp = vec3f(x0 + e.D.x, e.D.y - depth, material.waveCam.z);
  var o: VOut;
  o.t = in.position.y;
  o.world = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let w = fwidth(in.t);
  let line = 1.0 - smoothstep(0.0, w * 1.6, in.t);
  let dark = smoothstep(w * 1.6, w * 3.0, in.t) * (1.0 - smoothstep(w * 3.0, w * 6.0, in.t));
  let band = exp(-in.t * 5.0) * (1.0 - line);
  let ins = envWaterInscatter(40.0, 0.2, 0.2, vec3f(0.0, 0.0, -1.0));
  var c = material.edgeColor.rgb * line * 1.1 + ins * band * 0.65;
  let a = clamp(line * 0.85 + band * 0.4 + dark * 0.15, 0.0, 1.0);
  c = envHazeAir(c, in.world, frame.cameraPos.xyz);
  return vec4f(c * a, a);
}
`;

export interface OceanGridSpec {
  cols: number;
  rows: number;
}

export function gridSpecFor(detail: number): OceanGridSpec {
  return { cols: Math.round(320 * detail), rows: Math.round(176 * detail) };
}

function buildGrid(spec: OceanGridSpec): BufferGeometry {
  const { cols, rows } = spec;
  const nx = cols + 1;
  const nz = rows + 1;
  const pos = new Float32Array(nx * nz * 3);
  let k = 0;
  for (let j = 0; j < nz; j++) {
    const v = j / rows;
    for (let i = 0; i < nx; i++) {
      pos[k++] = (i / cols) * 2 - 1;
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
      idx[k++] = a;
      idx[k++] = b;
      idx[k++] = c;
      idx[k++] = b;
      idx[k++] = d;
      idx[k++] = c;
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setIndex(new BufferAttribute(idx, 1));
  g.boundingSphere = new Sphere(new Vector3(), 1e9);
  return g;
}

function buildEdge(cols: number): BufferGeometry {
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
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(new BufferAttribute(new Uint32Array(idx), 1));
  g.boundingSphere = new Sphere(new Vector3(), 1e9);
  return g;
}

type Tex = { value: Texture | null; type: TextureBindingType };

export class Ocean {
  readonly mesh: Mesh;
  readonly edge: Mesh;
  readonly material: ShaderMaterial;
  readonly edgeMaterial: ShaderMaterial;
  spec: OceanGridSpec;
  readonly u = {
    grid: { value: new Vector4() },
    /** detail, whitecaps, maxAmp, sun angular radius */
    ocean: { value: new Vector4(1, 0, 1, 0.005) },
    /** unused, sss strength, glint scale, rain ripples */
    ocean2: { value: new Vector4(0, 1, 1, 0) },
    /** xy: whitecap field drift (uv/s), z: FFT cascades, w: planar reflection strength */
    ocean3: { value: new Vector4(0, 0, 0, 0) },
    /** x: sub-pixel slope variance, y: reflection taps, z: reflection exposure, w: 1 = volumetric cloud buffer */
    ocean4: { value: new Vector4(0.003, 4, 1, 0) },
    /** xyz: 1/L of the FFT cascades, w: FFT size */
    fftScale: { value: new Vector4(1 / 40, 1 / 9.7, 1 / 2.3, 256) },
    /** slope variance carried by each cascade (→ roughness when filtered away) */
    fftVar: { value: new Vector4() },
    /** weights of the three tiling normal-map layers (bands not covered by the FFT) */
    detW: { value: new Vector4(1, 1, 1, 0) },
    sunLight: { value: new Vector4(3, 3, 3, 0) },
    skyIrr: { value: new Vector4(1, 1, 1, 0) },
    shallow: { value: new Vector4(0.1, 0.5, 0.5, 0) },
    foamRect: { value: new Vector4(-460, -40, 1 / 920, 1 / 54) },
    /** xy: skyline centre (world x, z), z: 1 when terrain exists */
    skylineC: { value: new Vector4() },
    reflMatrix: { value: new Matrix4() },
    skyline: { value: Array.from({ length: SKYLINE_BINS / 2 }, () => new Vector4()) },
    edgeColor: { value: new Vector4(1, 1, 1, 0) },
    tDetail: { value: null, type: 'texture_2d_array' } as Tex,
    tFFT: { value: null, type: 'texture_2d_array' } as Tex,
    tFoamMap: { value: null, type: 'texture_2d' } as Tex,
    tRefl: { value: null, type: 'texture_2d_array' } as Tex,
    tClouds: { value: null, type: 'texture_2d' } as Tex,
    tWeather: { value: null, type: 'texture_2d' } as Tex,
  };

  constructor(cloud: CloudUniforms, waves: WaveSet, spec: OceanGridSpec) {
    void cloud;
    this.spec = spec;
    const u = this.u;
    this.material = new ShaderMaterial({
      name: 'env.ocean',
      code: OCEAN_COMMON + VERT + FRAG,
      uniforms: {
        ...waves.uniforms,
        grid: u.grid,
        ocean: u.ocean,
        ocean2: u.ocean2,
        ocean3: u.ocean3,
        ocean4: u.ocean4,
        fftScale: u.fftScale,
        fftVar: u.fftVar,
        detW: u.detW,
        sunLight: u.sunLight,
        skyIrr: u.skyIrr,
        shallow: u.shallow,
        foamRect: u.foamRect,
        skylineC: u.skylineC,
        reflMatrix: u.reflMatrix,
        skyline: u.skyline,
        tDetail: u.tDetail,
        tFFT: u.tFFT,
        tFoamMap: u.tFoamMap,
        tRefl: u.tRefl,
        tClouds: u.tClouds,
      },
      side: DoubleSide,
      fog: false,
    });
    this.mesh = new Mesh(buildGrid(spec), this.material);
    this.mesh.name = 'env.ocean';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;

    this.edgeMaterial = new ShaderMaterial({
      name: 'env.oceanEdge',
      code: EDGE_WGSL,
      uniforms: { ...waves.uniforms, grid: u.grid, edgeColor: u.edgeColor },
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
      fog: false,
    });
    this.edge = new Mesh(buildEdge(spec.cols), this.edgeMaterial);
    this.edge.name = 'env.oceanEdge';
    this.edge.frustumCulled = false;
    this.edge.matrixAutoUpdate = false;
    this.edge.renderOrder = 10;
  }

  setSpec(spec: OceanGridSpec): void {
    if (spec.cols === this.spec.cols && spec.rows === this.spec.rows) return;
    this.spec = spec;
    disposeOwnedGeometry(this.mesh.geometry);
    this.mesh.geometry = buildGrid(spec);
    disposeOwnedGeometry(this.edge.geometry);
    this.edge.geometry = buildEdge(spec.cols);
  }

  dispose(): void {
    disposeOwnedGeometry(this.mesh.geometry);
    disposeOwnedGeometry(this.edge.geometry);
    this.material.dispose();
    this.edgeMaterial.dispose();
  }
}

function disposeOwnedGeometry(g: BufferGeometry): void {
  g.getIndex()?.dispose();
  for (const attr of Object.values(g.attributes)) {
    if ('dispose' in attr && typeof attr.dispose === 'function') attr.dispose();
  }
  g.dispose();
}
