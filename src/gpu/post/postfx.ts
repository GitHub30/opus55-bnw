/**
 * HDR post-processing: physically-based bloom (13-tap Karis-weighted downsample chain + tent upsample),
 * exposure + tone mapping (ACES fitted, identical curve to the previous renderer so exposure presets keep
 * their look; or AgX / Khronos neutral), sRGB encode, film grade (vignette, chromatic aberration, grain),
 * and FXAA 3.11-style edge AA on the LDR image.
 */
import { TextureUsage } from '../core/flags';
import type { Resources } from '../renderer/resources';
import { FULLSCREEN_VS_WGSL } from './fullscreen';

export type ToneMapping = 'aces' | 'agx' | 'neutral' | 'none';

export interface PostSettings {
  exposure: number;
  toneMapping: ToneMapping;
  bloom: boolean;
  /** Additive bloom strength (≈ the old UnrealBloom strength). */
  bloomStrength: number;
  /** Soft threshold (scene-referred luminance) and knee. */
  bloomThreshold: number;
  bloomKnee: number;
  /** Bloom radius 0..1 (upsample tent spread). */
  bloomRadius: number;
  grade: boolean;
  vignette: number;
  grain: number;
  aberration: number;
  fxaa: boolean;
  /** Output alpha = scene alpha (thumbnails) instead of 1. */
  keepAlpha: boolean;
  /** Mild saturation/contrast adjustment after tone mapping (1 = none). */
  saturation: number;
  contrast: number;
  /** Fused Robust Contrast-Adaptive Sharpening (0..0.5, applied ring-free in the LDR pass). */
  sharpen: number;
}

const COMMON = /* wgsl */ `
${FULLSCREEN_VS_WGSL}
struct Post {
  exposure: f32, bloomStrength: f32, threshold: f32, knee: f32,
  texel: vec2f, radius: f32, time: f32,
  vignette: f32, grain: f32, aberration: f32, toneMap: f32,
  resolution: vec2f, keepAlpha: f32, saturation: f32,
  contrast: f32, bloomOn: f32, sharpen: f32, pad1: f32,
}
@group(0) @binding(0) var<uniform> P: Post;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var bloomTex: texture_2d<f32>;
/**
 * NaN / ±Inf → 0, then clamp. One non-finite or absurd pixel (a shader bug, a degenerate particle) must
 * never reach the bloom pyramid: it would be spread into a screen-sized white blob.
 * Bit test instead of x != x, which compilers may fold away.
 */
fn sane(c: vec3f) -> vec3f {
  let e = bitcast<vec3u>(c) & vec3u(0x7f800000u);
  let bad = e == vec3u(0x7f800000u);
  return clamp(select(c, vec3f(0.0), bad), vec3f(0.0), vec3f(4096.0));
}
fn lum(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
`;

const DOWNSAMPLE_WGSL = /* wgsl */ `
${COMMON}
fn karis(c: vec3f) -> f32 { return 1.0 / (1.0 + lum(c)); }
fn prefilter(c: vec3f) -> vec3f {
  // soft knee threshold (scene-referred)
  let br = max(c.r, max(c.g, c.b));
  var rq = clamp(br - P.threshold + P.knee, 0.0, 2.0 * P.knee);
  rq = (rq * rq) / (4.0 * P.knee + 1e-4);
  let w = max(rq, br - P.threshold) / max(br, 1e-4);
  return c * w;
}
@fragment fn first(in: FSIn) -> @location(0) vec4f {
  let t = P.texel;
  let uv = in.uv;
  let a = sane(textureSampleLevel(src, samp, uv + t * vec2f(-2.0, -2.0), 0.0).rgb);
  let b = sane(textureSampleLevel(src, samp, uv + t * vec2f(0.0, -2.0), 0.0).rgb);
  let c = sane(textureSampleLevel(src, samp, uv + t * vec2f(2.0, -2.0), 0.0).rgb);
  let d = sane(textureSampleLevel(src, samp, uv + t * vec2f(-2.0, 0.0), 0.0).rgb);
  let e = sane(textureSampleLevel(src, samp, uv, 0.0).rgb);
  let f = sane(textureSampleLevel(src, samp, uv + t * vec2f(2.0, 0.0), 0.0).rgb);
  let g = sane(textureSampleLevel(src, samp, uv + t * vec2f(-2.0, 2.0), 0.0).rgb);
  let h = sane(textureSampleLevel(src, samp, uv + t * vec2f(0.0, 2.0), 0.0).rgb);
  let i = sane(textureSampleLevel(src, samp, uv + t * vec2f(2.0, 2.0), 0.0).rgb);
  let j = sane(textureSampleLevel(src, samp, uv + t * vec2f(-1.0, -1.0), 0.0).rgb);
  let k = sane(textureSampleLevel(src, samp, uv + t * vec2f(1.0, -1.0), 0.0).rgb);
  let l = sane(textureSampleLevel(src, samp, uv + t * vec2f(-1.0, 1.0), 0.0).rgb);
  let m = sane(textureSampleLevel(src, samp, uv + t * vec2f(1.0, 1.0), 0.0).rgb);
  // Karis average per 2x2 group (kills fireflies from tiny HDR highlights)
  var g0 = (a + b + d + e) * 0.25; var g1 = (b + c + e + f) * 0.25; var g2 = (d + e + g + h) * 0.25;
  var g3 = (e + f + h + i) * 0.25; var g4 = (j + k + l + m) * 0.25;
  let w0 = karis(g0) * 0.125; let w1 = karis(g1) * 0.125; let w2 = karis(g2) * 0.125; let w3 = karis(g3) * 0.125; let w4 = karis(g4) * 0.5;
  var col = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
  col = min(prefilter(col), vec3f(4096.0));
  return vec4f(col, 1.0);
}
@fragment fn down(in: FSIn) -> @location(0) vec4f {
  let t = P.texel;
  let uv = in.uv;
  let a = textureSampleLevel(src, samp, uv + t * vec2f(-2.0, -2.0), 0.0).rgb;
  let b = textureSampleLevel(src, samp, uv + t * vec2f(0.0, -2.0), 0.0).rgb;
  let c = textureSampleLevel(src, samp, uv + t * vec2f(2.0, -2.0), 0.0).rgb;
  let d = textureSampleLevel(src, samp, uv + t * vec2f(-2.0, 0.0), 0.0).rgb;
  let e = textureSampleLevel(src, samp, uv, 0.0).rgb;
  let f = textureSampleLevel(src, samp, uv + t * vec2f(2.0, 0.0), 0.0).rgb;
  let g = textureSampleLevel(src, samp, uv + t * vec2f(-2.0, 2.0), 0.0).rgb;
  let h = textureSampleLevel(src, samp, uv + t * vec2f(0.0, 2.0), 0.0).rgb;
  let i = textureSampleLevel(src, samp, uv + t * vec2f(2.0, 2.0), 0.0).rgb;
  let j = textureSampleLevel(src, samp, uv + t * vec2f(-1.0, -1.0), 0.0).rgb;
  let k = textureSampleLevel(src, samp, uv + t * vec2f(1.0, -1.0), 0.0).rgb;
  let l = textureSampleLevel(src, samp, uv + t * vec2f(-1.0, 1.0), 0.0).rgb;
  let m = textureSampleLevel(src, samp, uv + t * vec2f(1.0, 1.0), 0.0).rgb;
  var col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  return vec4f(col, 1.0);
}
@fragment fn up(in: FSIn) -> @location(0) vec4f {
  let t = P.texel * mix(1.0, 2.5, P.radius);
  let uv = in.uv;
  var s = textureSampleLevel(src, samp, uv + vec2f(-t.x, -t.y), 0.0).rgb;
  s += textureSampleLevel(src, samp, uv + vec2f(0.0, -t.y), 0.0).rgb * 2.0;
  s += textureSampleLevel(src, samp, uv + vec2f(t.x, -t.y), 0.0).rgb;
  s += textureSampleLevel(src, samp, uv + vec2f(-t.x, 0.0), 0.0).rgb * 2.0;
  s += textureSampleLevel(src, samp, uv, 0.0).rgb * 4.0;
  s += textureSampleLevel(src, samp, uv + vec2f(t.x, 0.0), 0.0).rgb * 2.0;
  s += textureSampleLevel(src, samp, uv + vec2f(-t.x, t.y), 0.0).rgb;
  s += textureSampleLevel(src, samp, uv + vec2f(0.0, t.y), 0.0).rgb * 2.0;
  s += textureSampleLevel(src, samp, uv + vec2f(t.x, t.y), 0.0).rgb;
  return vec4f(s / 16.0, 1.0);
}
`;

const COMPOSITE_WGSL = /* wgsl */ `
${COMMON}
fn RRTAndODTFit(v: vec3f) -> vec3f {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
fn acesFilmic(c0: vec3f) -> vec3f {
  let ACESInputMat = mat3x3f(vec3f(0.59719, 0.07600, 0.02840), vec3f(0.35458, 0.90834, 0.13383), vec3f(0.04823, 0.01566, 0.83777));
  let ACESOutputMat = mat3x3f(vec3f(1.60475, -0.10208, -0.00327), vec3f(-0.53108, 1.10813, -0.07276), vec3f(-0.07367, -0.00605, 1.07602));
  var c = c0 / 0.6;
  c = ACESInputMat * c;
  c = RRTAndODTFit(c);
  c = ACESOutputMat * c;
  return clamp(c, vec3f(0.0), vec3f(1.0));
}
fn agxContrast(x: vec3f) -> vec3f {
  let x2 = x * x; let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
fn agx(c0: vec3f) -> vec3f {
  let inset = mat3x3f(vec3f(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3f(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3f(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  let outset = mat3x3f(vec3f(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3f(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3f(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  let minEv = -12.47393; let maxEv = 4.026069;
  // Gain 1.23 calibrates AgX Punchy mid-grey (0.18 → 0.213) to ACES so every preset exposure stays identical
  var c = inset * max(c0 * 1.23, vec3f(1e-10));
  c = clamp(log2(c), vec3f(minEv), vec3f(maxEv));
  c = (c - minEv) / (maxEv - minEv);
  c = agxContrast(c);
  // AgX Punchy look: natural highlight desaturation to clean white without neon-yellow fire or purple skies
  let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  c = pow(max(c, vec3f(0.0)), vec3f(1.12));
  c = mix(vec3f(l), c, 1.14);
  c = outset * c;
  c = pow(max(c, vec3f(0.0)), vec3f(2.2)); // back to linear for the shared sRGB encode
  return clamp(c, vec3f(0.0), vec3f(1.0));
}
fn neutral(c0: vec3f) -> vec3f {
  let startCompression = 0.8 - 0.04; let desaturation = 0.15;
  var c = c0;
  let x = min(c.r, min(c.g, c.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  c -= offset;
  let peak = max(c.r, max(c.g, c.b));
  if (peak < startCompression) { return c; }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  c *= newPeak / peak;
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(c, vec3f(newPeak), g);
}
fn srgbEncode(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}
fn hash(p: vec2f) -> f32 { var q = fract(p * vec2f(443.897, 441.423)); q += dot(q, q.yx + 19.19); return fract((q.x + q.y) * q.x); }
fn postIgn(p: vec2f) -> f32 { return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))); }

@fragment fn composite(in: FSIn) -> @location(0) vec4f {
  let uv = in.uv;
  let cc = uv - 0.5;
  let r2 = dot(cc, cc);
  let centerSample = textureSampleLevel(src, samp, uv, 0.0);
  var hdr: vec3f = centerSample.rgb;
  let alpha = centerSample.a;
  if (P.aberration > 0.0) {
    let off = cc * P.aberration * (1.0 + 4.0 * r2);
    hdr = vec3f(textureSampleLevel(src, samp, uv + off, 0.0).r, centerSample.g, textureSampleLevel(src, samp, uv - off, 0.0).b);
  }
  if (P.sharpen > 0.001) {
    let t = P.texel;
    // Measure RCAS gain from unaberrated center luminance so chromatic aberration never causes color ringing
    let cM = sane(centerSample.rgb) * P.exposure;
    let cN = sane(textureSampleLevel(src, samp, uv + vec2f(0.0, -t.y), 0.0).rgb) * P.exposure;
    let cS = sane(textureSampleLevel(src, samp, uv + vec2f(0.0, t.y), 0.0).rgb) * P.exposure;
    let cW = sane(textureSampleLevel(src, samp, uv + vec2f(-t.x, 0.0), 0.0).rgb) * P.exposure;
    let cE = sane(textureSampleLevel(src, samp, uv + vec2f(t.x, 0.0), 0.0).rgb) * P.exposure;
    let lM = lum(cM);
    let pM = lM / (1.0 + lM);
    let lN = lum(cN); let pN = lN / (1.0 + lN);
    let lS = lum(cS); let pS = lS / (1.0 + lS);
    let lW = lum(cW); let pW = lW / (1.0 + lW);
    let lE = lum(cE); let pE = lE / (1.0 + lE);
    let mn = min(pM, min(min(pN, pS), min(pW, pE)));
    let mx = max(pM, max(max(pN, pS), max(pW, pE)));
    let amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
    let w = amp * (-0.18 * P.sharpen);
    let pSharp = clamp((pM + (pN + pS + pW + pE) * w) / (1.0 + 4.0 * w), 0.0, 0.999);
    let lSharp = pSharp / (1.0 - pSharp);
    let gain = select(1.0, clamp(lSharp / lM, 0.72, 1.38), lM > 1e-4 && amp > 1e-4);
    hdr *= gain;
  }
  if (P.bloomOn > 0.5) {
    let bl = textureSampleLevel(bloomTex, samp, uv, 0.0).rgb * P.bloomStrength;
    // Soft highlight roll-off preserves bloom clarity without washing out intense blasts
    hdr += bl / (vec3f(1.0) + bl * 0.08);
  }
  hdr = sane(hdr) * P.exposure;
  var c: vec3f;
  if (P.toneMap < 0.5) { c = clamp(hdr, vec3f(0.0), vec3f(1.0)); }
  else if (P.toneMap < 1.5) { c = acesFilmic(hdr); }
  else if (P.toneMap < 2.5) { c = agx(hdr); }
  else { c = clamp(neutral(hdr), vec3f(0.0), vec3f(1.0)); }
  // gentle grade in linear display space
  let l = lum(c);
  c = max(mix(vec3f(l), c, P.saturation), vec3f(0.0));
  c = clamp((c - 0.18) * P.contrast + 0.18, vec3f(0.0), vec3f(1.0));
  // vignette (aspect aware)
  if (P.vignette > 0.0) {
    let aspect = P.resolution.x / max(P.resolution.y, 1.0);
    let cv = cc * vec2f(aspect, 1.0) / max(aspect, 1.0);
    let v = smoothstep(0.95, 0.18, length(cv) * 1.25);
    c *= mix(1.0 - P.vignette, 1.0, v);
  }
  var o = srgbEncode(c);
  let px = uv * P.resolution;
  if (P.grain > 0.0) {
    let n = hash(px + fract(P.time * 13.7) * 91.0) - 0.5;
    o += n * P.grain * (1.0 - lum(o) * 0.7);
  }
  // Triangular-PDF IGN dithering eliminates 8-bit banding across smooth sunset skies and deep water gradients
  let tri = (postIgn(px) + postIgn(px + vec2f(17.3, 31.1)) - 1.0) * (0.75 / 255.0);
  o = clamp(o + tri, vec3f(0.0), vec3f(1.0));
  // alpha: scene alpha (thumbnails) or luma for FXAA
  let a = select(dot(o, vec3f(0.299, 0.587, 0.114)), alpha, P.keepAlpha > 0.5);
  return vec4f(o, a);
}
`;

const FXAA_WGSL = /* wgsl */ `
${COMMON}
@fragment fn fxaa(in: FSIn) -> @location(0) vec4f {
  let rcp = P.texel;
  let uv = in.uv;
  let rgbM = textureSampleLevel(src, samp, uv, 0.0);
  let sN = textureSampleLevel(src, samp, uv + vec2f(0.0, -rcp.y), 0.0);
  let sS = textureSampleLevel(src, samp, uv + vec2f(0.0, rcp.y), 0.0);
  let sW = textureSampleLevel(src, samp, uv + vec2f(-rcp.x, 0.0), 0.0);
  let sE = textureSampleLevel(src, samp, uv + vec2f(rcp.x, 0.0), 0.0);
  let lM = rgbM.a;
  let lN = sN.a;
  let lS = sS.a;
  let lW = sW.a;
  let lE = sE.a;
  let lMin = min(lM, min(min(lN, lS), min(lW, lE)));
  let lMax = max(lM, max(max(lN, lS), max(lW, lE)));
  let lRange = lMax - lMin;

  var outCol = rgbM.rgb;
  let edgeThresh = max(0.0312, lMax * 0.125);
  if (lRange >= edgeThresh) {
    let lNW = textureSampleLevel(src, samp, uv + vec2f(-rcp.x, -rcp.y), 0.0).a;
    let lNE = textureSampleLevel(src, samp, uv + vec2f(rcp.x, -rcp.y), 0.0).a;
    let lSW = textureSampleLevel(src, samp, uv + vec2f(-rcp.x, rcp.y), 0.0).a;
    let lSE = textureSampleLevel(src, samp, uv + vec2f(rcp.x, rcp.y), 0.0).a;
    let lNS = lN + lS;
    let lWE = lW + lE;
    let subAvg = (2.0 * (lNS + lWE) + lNW + lNE + lSW + lSE) * (1.0 / 12.0);
    var subBlend = clamp(abs(subAvg - lM) / lRange, 0.0, 1.0);
    subBlend = smoothstep(0.0, 1.0, subBlend);
    subBlend = subBlend * subBlend * 0.75;

    let edgeH = abs(-2.0 * lW + lNW + lSW) + abs(-2.0 * lM + lN + lS) * 2.0 + abs(-2.0 * lE + lNE + lSE);
    let edgeV = abs(-2.0 * lN + lNW + lNE) + abs(-2.0 * lM + lW + lE) * 2.0 + abs(-2.0 * lS + lSW + lSE);
    let isHoriz = edgeH >= edgeV;
    let l1 = select(lW, lN, isHoriz);
    let l2 = select(lE, lS, isHoriz);
    let g1 = abs(l1 - lM);
    let g2 = abs(l2 - lM);
    let stepSign = select(1.0, -1.0, g1 >= g2);
    let stepLen = select(rcp.x, rcp.y, isHoriz) * stepSign;
    let gradScaled = 0.25 * max(g1, g2);
    let lLocalAvg = 0.5 * (select(l2, l1, g1 >= g2) + lM);

    var curUV = uv;
    if (isHoriz) { curUV.y += stepLen * 0.5; } else { curUV.x += stepLen * 0.5; }
    let offset = select(vec2f(0.0, rcp.y), vec2f(rcp.x, 0.0), isHoriz);
    var uv1 = curUV - offset;
    var uv2 = curUV + offset;
    var lEnd1 = textureSampleLevel(src, samp, uv1, 0.0).a - lLocalAvg;
    var lEnd2 = textureSampleLevel(src, samp, uv2, 0.0).a - lLocalAvg;
    var reached1 = abs(lEnd1) >= gradScaled;
    var reached2 = abs(lEnd2) >= gradScaled;
    var STEPS = array<f32, 8>(1.0, 1.5, 2.0, 2.0, 2.0, 2.0, 4.0, 8.0);
    for (var i = 0; i < 8; i++) {
      if (reached1 && reached2) { break; }
      if (!reached1) {
        uv1 -= offset * STEPS[i];
        lEnd1 = textureSampleLevel(src, samp, uv1, 0.0).a - lLocalAvg;
        reached1 = abs(lEnd1) >= gradScaled;
      }
      if (!reached2) {
        uv2 += offset * STEPS[i];
        lEnd2 = textureSampleLevel(src, samp, uv2, 0.0).a - lLocalAvg;
        reached2 = abs(lEnd2) >= gradScaled;
      }
    }
    let d1 = select(uv.y - uv1.y, uv.x - uv1.x, isHoriz);
    let d2 = select(uv2.y - uv.y, uv2.x - uv.x, isHoriz);
    let distMin = min(d1, d2);
    let span = max(d1 + d2, 1e-5);
    let isSmaller = lM < lLocalAvg;
    let goodSpan = select((lEnd2 < 0.0) != isSmaller, (lEnd1 < 0.0) != isSmaller, d1 < d2);
    let edgeBlend = select(0.0, 0.5 - distMin / span, goodSpan);
    let finalBlend = max(edgeBlend, subBlend);
    var sampleUV = uv;
    if (isHoriz) { sampleUV.y += finalBlend * stepLen; } else { sampleUV.x += finalBlend * stepLen; }
    outCol = textureSampleLevel(src, samp, sampleUV, 0.0).rgb;
  }

  // Fused Robust Contrast-Adaptive Sharpening (RCAS): restores crisp warship/horizon micro-detail
  // ring-free in LDR space with zero extra render passes (suppressed along already-antialiased edges).
  if (P.sharpen > 0.001) {
    let minC = min(outCol, min(min(sN.rgb, sS.rgb), min(sW.rgb, sE.rgb)));
    let maxC = max(outCol, max(max(sN.rgb, sS.rgb), max(sW.rgb, sE.rgb)));
    let amp = sqrt(clamp(min(minC, vec3f(1.0) - maxC) / max(maxC, vec3f(1e-4)), vec3f(0.0), vec3f(1.0)));
    let w = amp * (-0.16 * P.sharpen);
    let crossSum = sN.rgb + sS.rgb + sW.rgb + sE.rgb;
    outCol = clamp((outCol + crossSum * w) / (vec3f(1.0) + 4.0 * w), vec3f(0.0), vec3f(1.0));
  }
  return vec4f(outCol, 1.0);
}
`;

const BLOOM_LEVELS = 6;

export class PostFX {
  readonly settings: PostSettings = {
    exposure: 1,
    toneMapping: 'agx',
    bloom: true,
    bloomStrength: 0.6,
    bloomThreshold: 0.92,
    bloomKnee: 0.35,
    bloomRadius: 0.55,
    grade: true,
    vignette: 0.32,
    grain: 0.035,
    aberration: 0.0012,
    fxaa: false,
    keepAlpha: false,
    saturation: 1,
    contrast: 1,
    sharpen: 0.2,
  };
  time = 0;
  private ubos: GPUBuffer[] = [];
  private uboUsed = 0;
  private uboData = new Float32Array(20);
  private pipes = new Map<string, GPURenderPipeline>();
  private layout: GPUBindGroupLayout;
  private pipelineLayout: GPUPipelineLayout;
  private modules: Record<string, GPUShaderModule>;
  private sampler: GPUSampler;
  private bloomTex: GPUTexture | null = null;
  private bloomMipViews: GPUTextureView[] = [];
  private ldrTex: GPUTexture | null = null;
  private ldrView: GPUTextureView | null = null;
  private hdrTex: GPUTexture | null = null;
  private hdrView: GPUTextureView | null = null;
  private bgSlots: ({ ubo: GPUBuffer; src: GPUTextureView; bloom: GPUTextureView; bg: GPUBindGroup } | undefined)[] = [];
  private bloomFormat: GPUTextureFormat;
  private black: GPUTextureView;

  constructor(
    readonly device: GPUDevice,
    readonly resources: Resources,
    rg11b10: boolean,
  ) {
    this.bloomFormat = rg11b10 ? 'rg11b10ufloat' : 'rgba16float';
    this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    this.layout = device.createBindGroupLayout({
      label: 'post',
      entries: [
        { binding: 0, visibility: 2, buffer: { type: 'uniform' } },
        { binding: 1, visibility: 2, texture: { sampleType: 'float' } },
        { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 3, visibility: 2, texture: { sampleType: 'float' } },
      ],
    });
    this.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.modules = {
      down: device.createShaderModule({ label: 'bloom-down', code: DOWNSAMPLE_WGSL }),
      composite: device.createShaderModule({ label: 'composite', code: COMPOSITE_WGSL }),
      fxaa: device.createShaderModule({ label: 'fxaa', code: FXAA_WGSL }),
    };
    this.black = resources.placeholder('2d', 'float');
  }

  /**
   * Build every post pipeline either path (FXAA on or off, bloom) may draw with, off the GPU queue, so a
   * quality change mid-game does not compile on the queue and stall the frame.
   */
  async warm(outFormat: GPUTextureFormat): Promise<void> {
    const jobs: [Parameters<PostFX['pipe']>[0], string, GPUTextureFormat, boolean][] = [
      ['down', 'first', this.bloomFormat, false],
      ['down', 'down', this.bloomFormat, false],
      ['down', 'up', this.bloomFormat, true],
      ['composite', 'composite', 'rgba8unorm', false],
      ['fxaa', 'fxaa', outFormat, false],
      ['composite', 'composite', outFormat, false],
    ];
    await Promise.all(
      jobs.map(async ([module, entry, format, additive]) => {
        const k = `${entry}|${format}|${additive}`;
        if (this.pipes.has(k)) return;
        try {
          const p = await this.device.createRenderPipelineAsync(this.pipeDesc(module, entry, format, additive));
          if (!this.pipes.has(k)) this.pipes.set(k, p);
        } catch {
          /* built on first use instead */
        }
      }),
    );
  }

  private pipe(module: 'down' | 'composite' | 'fxaa', entry: string, format: GPUTextureFormat, additive = false): GPURenderPipeline {
    const k = `${entry}|${format}|${additive}`;
    let p = this.pipes.get(k);
    if (!p) {
      p = this.device.createRenderPipeline(this.pipeDesc(module, entry, format, additive));
      this.pipes.set(k, p);
    }
    return p;
  }

  private pipeDesc(module: 'down' | 'composite' | 'fxaa', entry: string, format: GPUTextureFormat, additive: boolean): GPURenderPipelineDescriptor {
    return {
      label: `post-${entry}`,
      layout: this.pipelineLayout,
      vertex: { module: this.modules[module], entryPoint: 'fsVert' },
      fragment: {
        module: this.modules[module],
        entryPoint: entry,
        targets: [{ format, blend: additive ? { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } } : undefined }],
      },
      primitive: { topology: 'triangle-list' },
    };
  }

  private ubo(texelW: number, texelH: number, resW: number, resH: number, sharpen = 0): { slot: number; buf: GPUBuffer } {
    const slot = this.uboUsed++;
    if (slot >= this.ubos.length) this.ubos.push(this.device.createBuffer({ size: 80, usage: 0x40 | 0x8 }));
    const b = this.ubos[slot];
    const s = this.settings;
    const tm = s.toneMapping === 'none' ? 0 : s.toneMapping === 'aces' ? 1 : s.toneMapping === 'agx' ? 2 : 3;
    const d = this.uboData;
    d[0] = s.exposure;
    d[1] = s.bloomStrength;
    d[2] = s.bloomThreshold;
    d[3] = s.bloomKnee;
    d[4] = texelW;
    d[5] = texelH;
    d[6] = s.bloomRadius;
    d[7] = this.time;
    d[8] = s.grade ? s.vignette : 0;
    d[9] = s.grade ? s.grain : 0;
    d[10] = s.grade ? s.aberration : 0;
    d[11] = tm;
    d[12] = resW;
    d[13] = resH;
    d[14] = s.keepAlpha ? 1 : 0;
    d[15] = s.saturation;
    d[16] = s.contrast;
    d[17] = s.bloom ? 1 : 0;
    d[18] = sharpen;
    d[19] = 0;
    this.device.queue.writeBuffer(b, 0, d.buffer, 0, 80);
    return { slot, buf: b };
  }

  private bg(slot: number, ubo: GPUBuffer, src: GPUTextureView, bloom?: GPUTextureView): GPUBindGroup {
    const bView = bloom ?? this.black;
    const cached = this.bgSlots[slot];
    if (cached && cached.ubo === ubo && cached.src === src && cached.bloom === bView) return cached.bg;
    const bg = this.device.createBindGroup({
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: ubo } },
        { binding: 1, resource: src },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: bView },
      ],
    });
    this.bgSlots[slot] = { ubo, src, bloom: bView, bg };
    return bg;
  }

  private draw(enc: GPUCommandEncoder, pipe: GPURenderPipeline, bg: GPUBindGroup, view: GPUTextureView, load = false): void {
    const pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: load ? 'load' : 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  /** Run the chain: HDR texture → output view (canvas or LDR target). */
  /** Call once per submitted frame (uniform buffers are reused across frames, never within one). */
  newFrame(): void {
    this.uboUsed = 0;
  }

  render(enc: GPUCommandEncoder, hdr: GPUTexture, out: GPUTextureView, outFormat: GPUTextureFormat): void {
    const s = this.settings;
    const W = hdr.width;
    const H = hdr.height;
    if (this.hdrTex !== hdr) {
      this.hdrTex = hdr;
      this.hdrView = hdr.createView();
    }
    const hdrView = this.hdrView!;
    let bloomView: GPUTextureView | undefined;
    if (s.bloom && s.bloomStrength > 0) {
      const bw = Math.max(1, W >> 1);
      const bh = Math.max(1, H >> 1);
      const levels = Math.max(1, Math.min(BLOOM_LEVELS, Math.floor(Math.log2(Math.min(bw, bh))) - 1));
      if (!this.bloomTex || this.bloomTex.width !== bw || this.bloomTex.height !== bh || this.bloomTex.mipLevelCount !== levels) {
        this.bloomTex?.destroy();
        this.bloomTex = this.device.createTexture({
          label: 'bloom',
          size: [bw, bh],
          format: this.bloomFormat,
          mipLevelCount: levels,
          usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING,
        });
        this.bloomMipViews = [];
        for (let m = 0; m < levels; m++) {
          this.bloomMipViews.push(this.bloomTex.createView({ baseMipLevel: m, mipLevelCount: 1 }));
        }
      }
      const mips = this.bloomMipViews;
      // downsample chain
      const u0 = this.ubo(1 / W, 1 / H, W, H);
      this.draw(enc, this.pipe('down', 'first', this.bloomFormat), this.bg(u0.slot, u0.buf, hdrView), mips[0]);
      for (let m = 1; m < levels; m++) {
        const sw = Math.max(1, bw >> (m - 1));
        const sh = Math.max(1, bh >> (m - 1));
        const um = this.ubo(1 / sw, 1 / sh, W, H);
        this.draw(enc, this.pipe('down', 'down', this.bloomFormat), this.bg(um.slot, um.buf, mips[m - 1]), mips[m]);
      }
      // upsample (additive into the next larger level)
      for (let m = levels - 1; m > 0; m--) {
        const sw = Math.max(1, bw >> m);
        const sh = Math.max(1, bh >> m);
        const um = this.ubo(1 / sw, 1 / sh, W, H);
        this.draw(enc, this.pipe('down', 'up', this.bloomFormat, true), this.bg(um.slot, um.buf, mips[m]), mips[m - 1], true);
      }
      bloomView = mips[0];
    }
    const sharpen = s.keepAlpha ? 0 : s.sharpen;
    if (s.fxaa) {
      if (!this.ldrTex || this.ldrTex.width !== W || this.ldrTex.height !== H) {
        this.ldrTex?.destroy();
        this.ldrTex = this.device.createTexture({ label: 'ldr', size: [W, H], format: 'rgba8unorm', usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING });
        this.ldrView = this.ldrTex.createView();
      }
      const ldr = this.ldrView!;
      const uc = this.ubo(1 / W, 1 / H, W, H, 0);
      this.draw(enc, this.pipe('composite', 'composite', 'rgba8unorm'), this.bg(uc.slot, uc.buf, hdrView, bloomView), ldr);
      const uf = this.ubo(1 / W, 1 / H, W, H, sharpen);
      this.draw(enc, this.pipe('fxaa', 'fxaa', outFormat), this.bg(uf.slot, uf.buf, ldr), out);
    } else {
      const uc = this.ubo(1 / W, 1 / H, W, H, sharpen);
      this.draw(enc, this.pipe('composite', 'composite', outFormat), this.bg(uc.slot, uc.buf, hdrView, bloomView), out);
    }
  }

  dispose(): void {
    this.bloomTex?.destroy();
    this.ldrTex?.destroy();
    this.bloomTex = null;
    this.ldrTex = null;
    this.bloomMipViews = [];
    this.ldrView = null;
    this.hdrTex = null;
    this.hdrView = null;
    this.bgSlots.length = 0;
    for (const b of this.ubos) b.destroy();
  }
}
