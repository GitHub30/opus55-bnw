/**
 * Clouds.
 *  - CloudPass (compute): volumetric ray-marched cloud slab (weather-map coverage eroding a tiling 3D
 *    Perlin–Worley shape, light march toward the sun with multiple-scattering octaves, dual-lobe phase, powder,
 *    two-stream ambient, aerial perspective) into a reduced-resolution buffer. Temporal stability: the start of
 *    every ray is jittered with interleaved gradient noise rotated per frame, and the result is blended with the
 *    reprojected history (clouds are direction-only, so reprojection is the camera rotation alone). On 'quarter'
 *    mode only one pixel of every 2×2 block is marched per frame (checkerboard order); the others reproject.
 *  - Cloud shadows (compute): transmittance of the deck toward the sun for ground points over env.cloudRect,
 *    consumed by envSunVisibility.
 *  - SkyEnvPass: layer 1 of the sky LUT array = clear sky × horizon tint with the 2D cloud deck composited
 *    (IBL source, envSkyRadiance).
 *  - cloudWGSL(U): uniforms access + cheap 2D cloud layer (cloud2D) for the sky on low quality, reflections
 *    outside the buffer and the env bake. U is the uniform struct prefix (material / u / C).
 */
import { ExternalTexture, FullscreenPass, Matrix4, Vector4, type Renderer, type RenderTarget, type Texture, type ComputeKernel, type PerspectiveCamera } from '../../gpu';
import { Params, kernel, linearSampler, sampleView, storageTarget, storageView } from './gpu';

export function createCloudUniforms() {
  return {
    /** cover, density, base (m), thickness (m) */
    cloudA: { value: new Vector4(0.4, 1, 1500, 1500) },
    /** layer (0 cumulus..1 stratus), scale, ambient, darkness */
    cloudB: { value: new Vector4(0, 1, 1, 0.5) },
    /** wind offset x, z (m), cirrus amount, seed */
    cloudC: { value: new Vector4(0, 0, 0, 0) },
    /** rgb: sun light reaching the clouds, w: aerial-perspective distance (m) */
    cloudSun: { value: new Vector4(3, 3, 3, 55000) },
    /** rgb: ambient sky light at the top of the layer, w: time (s) */
    cloudAmb: { value: new Vector4(0.6, 0.7, 0.9, 0) },
    /** rgb: ambient at the bottom of the layer */
    cloudAmbLow: { value: new Vector4(0.3, 0.33, 0.4, 0) },
    /** lightning: xyz direction of the bolt, w: intensity */
    cloudFlash: { value: new Vector4(0, 0.2, -1, 0) },
    /** xyz: direction toward the sun / moon */
    cloudSunDir: { value: new Vector4(0, 1, 0, 0) },
  };
}
export type CloudUniforms = ReturnType<typeof createCloudUniforms>;

/** Cloud helpers + the 2D layer. Requires textures tWeather / tWeather_s. */
export function cloudWGSL(U: string): string {
  return /* wgsl */ `
const CL_R: f32 = 6360000.0;
fn clShell(dir: vec3f, h: f32) -> f32 {
  let b = CL_R * dir.y;
  return -b + sqrt(b * b + (2.0 * CL_R + h) * h);
}
fn clHG(mu: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
}
fn clRemap(v: f32, a: f32, b: f32, c: f32, d: f32) -> f32 {
  return c + (v - a) / max(b - a, 1e-4) * (d - c);
}
/** x: coverage 0..1, y: cell field. lod: weather-map mip. */
fn clCoverageL(xz: vec2f, lod: f32) -> vec2f {
  let uv = (xz + ${U}.cloudC.xy) / (26000.0 * ${U}.cloudB.y) + ${U}.cloudC.w * 0.173;
  let w = textureSampleLevel(tWeather, tWeather_s, uv, lod);
  let w2 = textureSampleLevel(tWeather, tWeather_s, uv * 3.3 + 0.41, lod + 1.7);
  let raw = w.r * 0.45 + w.g * 0.42 + w2.g * 0.08 + w2.b * 0.05;
  let c = ${U}.cloudA.x;
  let th = 0.66 - 0.34 * c - smoothstep(0.92, 1.0, c) * 0.2;
  return vec2f(smoothstep(th - 0.05, th + 0.17 + 0.02 * ${U}.cloudB.x, raw), w.g);
}
fn clCirrus(dir: vec3f) -> f32 {
  if (${U}.cloudC.z <= 0.0) { return 0.0; }
  let tc = clShell(dir, 8500.0);
  let cuv = (dir.xz * tc + ${U}.cloudC.xy * 2.5) / 60000.0 + 0.31;
  let c = textureSampleLevel(tWeather, tWeather_s, cuv, 0.0).a;
  let c2 = textureSampleLevel(tWeather, tWeather_s, cuv * 2.3 + 0.2, 0.0).a;
  return smoothstep(0.52, 0.85, c * 0.7 + c2 * 0.3) * ${U}.cloudC.z * smoothstep(0.0, 0.06, dir.y);
}
/** Cheap single-layer clouds: premultiplied colour + transmittance. spread: cone radius (rad) → weather mip. */
fn cloud2D(dir: vec3f, spread: f32) -> vec4f {
  if (dir.y <= 0.002 || ${U}.cloudA.x <= 0.001) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let hMid = ${U}.cloudA.z + ${U}.cloudA.w * 0.45;
  let t = clShell(dir, hMid);
  let xz = dir.xz * t;
  var lod = 0.0;
  if (spread > 0.0) {
    let texelW = 26000.0 * ${U}.cloudB.y / f32(textureDimensions(tWeather).x);
    lod = log2(max(t * spread / max(dir.y, 0.06) / texelW, 1.0));
  }
  let sunD = ${U}.cloudSunDir.xyz;
  let d = clCoverageL(xz, lod).x;
  let so = sunD.xz / max(sunD.y, 0.08);
  let ds = clCoverageL(xz + so * (${U}.cloudA.w * 0.35), lod).x;
  let slant = 1.0 / max(dir.y, 0.12);
  let od = d * ${U}.cloudA.y * (2.5 + 2.0 * ${U}.cloudB.x) * mix(1.0, slant, 0.35);
  let T = exp(-od);
  let mu = dot(dir, sunD);
  let phase = mix(clHG(mu, 0.7), clHG(mu, -0.2), 0.4) * 4.0 * 3.14159265;
  let shade = exp(-ds * ${U}.cloudA.y * 3.0) * 0.8 + 0.2;
  let amb = mix(${U}.cloudAmbLow.rgb, ${U}.cloudAmb.rgb, 0.65 - 0.35 * d) * ${U}.cloudB.z * (1.0 - ${U}.cloudB.w * d * 0.6);
  let col = ${U}.cloudSun.rgb * (0.16 * shade * phase + 0.06) + amb;
  let cirrus = clCirrus(dir);
  let fade = exp(-t / ${U}.cloudSun.w) * smoothstep(0.0, 0.03, dir.y);
  let cirCol = (${U}.cloudSun.rgb * (0.08 * phase + 0.05) + ${U}.cloudAmb.rgb * 0.9) * cirrus * 0.35;
  let a = (1.0 - T) * fade;
  let ac = cirrus * 0.35;
  let rgb = col * (1.0 - T) * fade + cirCol * (1.0 - a);
  return vec4f(rgb, (1.0 - a) * (1.0 - ac));
}
`;
}

/** Volumetric density (Schneider-style: 3D shape eroded by the weather coverage). Needs tNoise / sRep. */
function densityWGSL(U: string): string {
  return /* wgsl */ `
struct ClD { d: f32, colH: f32 }
fn clDensityC(p: vec3f, hf: f32, lod: f32) -> ClD {
  var r: ClD;
  r.d = 0.0;
  r.colH = 0.0;
  let cv = clCoverageL(p.xz, lod * 1.5);
  let cov = cv.x;
  if (cov <= 0.002) { return r; }
  let layer = ${U}.cloudB.x;
  let h = clamp(hf - (0.5 - cv.y) * 0.22 * layer, 0.0, 1.0);
  let topH = mix(0.2 + 0.8 * cov * (0.5 + 0.5 * cv.y), 0.16 + 0.84 * cv.y * cv.y, layer);
  r.colH = max(topH - h, 0.0) * cov;
  let prof = smoothstep(0.0, mix(0.1, 0.14, layer), h) * (1.0 - smoothstep(topH * mix(0.3, 0.62, layer), topH, h));
  if (prof <= 0.002) { return r; }
  let q = (p + vec3f(${U}.cloudC.x, 0.0, ${U}.cloudC.y) * 1.15 + vec3f(0.0, ${U}.cloudAmb.w * 0.4, 0.0)) / (4200.0 * ${U}.cloudB.y);
  let n = textureSampleLevel(tNoise, sRep, q, 0.0);
  var shape = clamp(clRemap(n.r, -(1.0 - n.g), 1.0, 0.0, 1.0), 0.0, 1.0);
  shape = mix(shape, 0.45 + 0.55 * shape, layer);
  let base = shape * prof;
  var d = clamp(clRemap(base, 1.0 - cov, 1.0, 0.0, 1.0), 0.0, 1.0) * cov;
  if (lod < 0.5 && d > 0.0 && d < 0.45) {
    let n2 = textureSampleLevel(tNoise, sRep, q * 4.7 + 0.17, 0.0);
    let hfreq = mix(n2.g, 1.0 - n2.g, clamp(h * 4.0, 0.0, 1.0));
    d = clamp(clRemap(d, hfreq * 0.32, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  r.d = d;
  return r;
}
fn clDensity(p: vec3f, lod: f32) -> f32 {
  let yb = ${U}.cloudA.z;
  let yt = ${U}.cloudA.z + ${U}.cloudA.w;
  return clDensityC(p, clamp((p.y - yb) / max(yt - yb, 1.0), 0.0, 1.0), lod).d;
}
`;
}

function marchParams() {
  return {
    projInv: { value: new Matrix4() },
    camRot: { value: new Matrix4() },
    prevVP: { value: new Matrix4() },
    /** buffer w, h, frame index, steps */
    info: { value: new Vector4(1, 1, 0, 40) },
    /** x: 1 = march every pixel, y: history valid, z: history weight, w: unused */
    info2: { value: new Vector4(1, 0, 0.6, 0) },
    /** rgb: haze tint, w: horizon tint mix */
    haze: { value: new Vector4(1, 1, 1, 0) },
  };
}

function marchWGSL(C: Params<CloudUniforms>, M: Params<ReturnType<typeof marchParams>>): string {
  return /* wgsl */ `
${C.decl(0, 0, 'C')}
${M.decl(0, 1, 'M')}
@group(0) @binding(2) var tWeather: texture_2d<f32>;
@group(0) @binding(3) var tWeather_s: sampler;
@group(0) @binding(4) var tNoise: texture_3d<f32>;
@group(0) @binding(5) var sRep: sampler;
@group(0) @binding(6) var tHist: texture_2d<f32>;
@group(0) @binding(7) var sClamp: sampler;
@group(0) @binding(8) var tSky: texture_2d_array<f32>;
@group(0) @binding(9) var dst: texture_storage_2d<rgba16float, write>;
${cloudWGSL('C')}
${densityWGSL('C')}
fn clSkyHorizon(dir: vec3f) -> vec3f {
  let az = atan2(dir.x, -dir.z);
  let el = asin(clamp(dir.y, 0.0, 1.0));
  let h = f32(textureDimensions(tSky).y);
  let uv = vec2f(az * (0.5 / 3.14159265) + 0.5, clamp(sqrt(el * (2.0 / 3.14159265)), 0.5 / h, 1.0 - 0.5 / h));
  let sky = textureSampleLevel(tSky, sRep, uv, 0, 0.0).rgb;
  let k = M.haze.w * exp(-max(dir.y, 0.0) * 9.0);
  return sky * mix(vec3f(1.0), M.haze.rgb, k);
}
fn march(dir: vec3f, jit: f32) -> vec4f {
  if (dir.y < -0.002 || C.cloudA.x <= 0.001) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let yb = C.cloudA.z;
  let yt = C.cloudA.z + C.cloudA.w;
  let t0 = clShell(dir, yb);
  let tMaxV = C.cloudSun.w * 3.2;
  if (t0 > tMaxV) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let t1 = min(min(clShell(dir, yt), t0 + 30000.0), tMaxV);
  let steps = M.info.w;
  let seg = t1 - t0;
  let sun = C.cloudSunDir.xyz;
  let mu = dot(dir, sun);
  let ph0 = mix(clHG(mu, 0.85), clHG(mu, -0.25), 0.28);
  let ph1 = mix(clHG(mu, 0.42), clHG(mu, -0.12), 0.3);
  let ph2 = mix(clHG(mu, 0.2), clHG(mu, -0.06), 0.3);
  let sigmaS = C.cloudA.y * 0.006;
  var L = vec3f(0.0);
  var T = 1.0;
  var tw = 0.0;
  var ww = 0.0;
  let lod = smoothstep(16000.0, 36000.0, t0);
  let lightStep = mix(55.0, 140.0, C.cloudB.x) * (1.0 + lod * 2.0);
  let flashDir = normalize(C.cloudFlash.xyz);
  for (var i = 0; i < 96; i++) {
    if (f32(i) >= steps) { break; }
    let u0 = (f32(i) + jit) / steps;
    let u1 = (f32(i) + 1.0 + jit) / steps;
    let t = t0 + seg * u0 * u0;
    let dt = seg * (u1 * u1 - u0 * u0);
    var p = dir * t;
    p.y = length(vec3f(p.x, p.y + CL_R, p.z)) - CL_R;
    let hf = clamp((p.y - yb) / max(yt - yb, 1.0), 0.0, 1.0);
    let dc = clDensityC(p, hf, lod);
    let d = dc.d;
    if (d > 0.003) {
      let sig = d * sigmaS;
      // Full-detail first light tap when near gives crisp sunlit cumulus billows instead of soft mush
      var od = clDensity(p + sun * lightStep, lod * 0.5) * lightStep;
      od += clDensity(p + sun * (lightStep * 3.5), 1.0) * lightStep * 3.0;
      if (od * sigmaS < 5.0) {
        od += clDensity(p + sun * (lightStep * 9.0), 1.0) * lightStep * 7.0;
        if (od * sigmaS < 5.5) {
          od += clDensity(p + sun * (lightStep * 21.0), 1.0) * lightStep * 13.0;
        }
      }
      let tau = od * sigmaS;
      var beer = exp(-tau) * ph0 + 0.5 * exp(-tau * 0.5) * ph1 + 0.25 * exp(-tau * 0.25) * ph2;
      let powder = 1.0 - exp(-d * 6.0);
      beer *= mix(1.0, powder, 0.7 * (1.0 - clamp(mu * 0.6 + 0.4, 0.0, 1.0)));
      let colOD = sigmaS * dc.colH * (yt - yb) * 0.55;
      let T2 = 1.0 / (1.0 + (0.1 + 0.35 * C.cloudB.w) * colOD);
      var amb = (C.cloudAmb.rgb * T2 + C.cloudAmbLow.rgb * mix(0.55, 0.25, C.cloudB.w) * (1.0 - T2 * 0.5)) * C.cloudB.z;
      amb += C.cloudSun.rgb * max(sun.y, 0.0) * T2 * 0.12;
      var S = C.cloudSun.rgb * beer * 4.0 * 3.14159265 * 0.5 + amb;
      S += C.cloudFlash.w * vec3f(0.7, 0.75, 1.0) * 6.0 * pow(max(dot(dir, flashDir), 0.0), 40.0);
      let Ts = exp(-sig * dt);
      L += T * S * (1.0 - Ts);
      tw += t * T * (1.0 - Ts);
      ww += T * (1.0 - Ts);
      T *= Ts;
      if (T < 0.01) { break; }
    }
  }
  let tm = select(t0, tw / ww, ww > 1e-4);
  let fade = exp(-tm / C.cloudSun.w) * smoothstep(-0.002, 0.03, dir.y);
  let hz = clSkyHorizon(dir);
  L = mix(hz * (1.0 - T), L, fade);
  let a = 1.0 - T;
  let cv = clCirrus(dir);
  let phase = mix(clHG(mu, 0.7), clHG(mu, -0.2), 0.4) * 4.0 * 3.14159265;
  let cirRgb = (C.cloudSun.rgb * (0.08 * phase + 0.05) + C.cloudAmb.rgb * 0.9) * cv * 0.35;
  return vec4f(L + cirRgb * (1.0 - a), (1.0 - a) * (1.0 - cv * 0.35));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = vec2u(M.info.xy);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  let vp = M.projInv * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
  let vd = normalize(vp.xyz / vp.w);
  let dir = normalize((M.camRot * vec4f(vd, 0.0)).xyz);
  let frameNo = u32(M.info.z);
  // history: the same direction in the previous frame's buffer
  var hist = vec4f(0.0, 0.0, 0.0, 1.0);
  var hOk = false;
  if (M.info2.y > 0.5) {
    let c = M.prevVP * vec4f(dir, 0.0);
    if (c.w > 1e-5) {
      let n = c.xy / c.w;
      let huv = vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5);
      if (all(huv > vec2f(0.0)) && all(huv < vec2f(1.0))) {
        hist = textureSampleLevel(tHist, sClamp, huv, 0.0);
        hOk = true;
      }
    }
  }
  // checkerboard: one pixel of each 2×2 block per frame (order 0, 3, 1, 2)
  var order = array<u32, 4>(0u, 3u, 1u, 2u);
  let cell = (id.x & 1u) + 2u * (id.y & 1u);
  let mine = cell == order[frameNo & 3u];
  if (!hOk || M.info2.x > 0.5 || mine) {
    let fp = vec2f(id.xy) + 5.588238 * f32(frameNo % 64u);
    let jit = fract(52.9829189 * fract(dot(fp, vec2f(0.06711056, 0.00583715))));
    let cur = march(dir, jit);
    var o = cur;
    if (hOk) { o = mix(cur, hist, M.info2.z); }
    textureStore(dst, id.xy, o);
  } else {
    textureStore(dst, id.xy, hist);
  }
}`;
}

function shadowParams() {
  return {
    /** world rect x0, z0, width, depth (units) */
    rect: { value: new Vector4(-1200, -1700, 2400, 2400) },
  };
}

function shadowWGSL(C: Params<CloudUniforms>, S: Params<ReturnType<typeof shadowParams>>): string {
  return /* wgsl */ `
${C.decl(0, 0, 'C')}
${S.decl(0, 1, 'S')}
@group(0) @binding(2) var tWeather: texture_2d<f32>;
@group(0) @binding(3) var tWeather_s: sampler;
@group(0) @binding(4) var tNoise: texture_3d<f32>;
@group(0) @binding(5) var sRep: sampler;
@group(0) @binding(6) var dst: texture_storage_2d<rgba8unorm, write>;
${cloudWGSL('C')}
${densityWGSL('C')}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = textureDimensions(dst);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  // world units → cloud-space metres (1 unit = 10 m)
  let g = vec3f(S.rect.x + uv.x * S.rect.z, 0.0, S.rect.y + uv.y * S.rect.w) * 10.0;
  let sun = C.cloudSunDir.xyz;
  let sy = max(sun.y, 0.06);
  let yb = C.cloudA.z;
  let th = C.cloudA.w;
  var od = 0.0;
  let N = 8;
  let dl = th / sy / f32(N);
  for (var i = 0; i < N; i++) {
    let y = yb + th * (f32(i) + 0.5) / f32(N);
    let p = g + sun * (y / sy);
    od += clDensity(vec3f(p.x, y, p.z), 1.0) * dl;
  }
  let T = exp(-od * C.cloudA.y * 0.006 * 0.6);
  textureStore(dst, id.xy, vec4f(T, T, T, 1.0));
}`;
}

const _rot = new Matrix4();
const _prevVP = new Matrix4();
const _inv = new Matrix4();

export interface CloudConfig {
  scale: number;
  steps: number;
  /** march one pixel of each 2×2 block per frame */
  quarter: boolean;
  maxWidth: number;
}

export class CloudPass {
  /** Current cloud buffer (rgb premultiplied radiance, a transmittance) — what the sky & ocean sample. */
  current: RenderTarget;
  private readonly targets: [RenderTarget, RenderTarget];
  private ping = 0;
  readonly shadow: RenderTarget;
  private readonly C: Params<CloudUniforms>;
  private readonly M: Params<ReturnType<typeof marchParams>>;
  private readonly S: Params<ReturnType<typeof shadowParams>>;
  private readonly kMarch: ComputeKernel;
  private readonly kShadow: ComputeKernel;
  private bgMarch: [GPUBindGroup, GPUBindGroup] | null = null;
  private bgShadow: GPUBindGroup | null = null;
  private cfg: CloudConfig = { scale: 0.5, steps: 44, quarter: true, maxWidth: 960 };
  private readonly lastProj = new Matrix4();
  private readonly lastRot = new Matrix4();
  private lastTime = -1e9;
  private dirty = true;
  private frameNo = 0;

  constructor(
    private readonly renderer: Renderer,
    cloud: CloudUniforms,
    private readonly weather: Texture,
    private readonly noise: Texture,
    private readonly sky: RenderTarget,
  ) {
    const dev = renderer.device;
    this.C = new Params(dev, 'CloudU', cloud);
    this.M = new Params(dev, 'CM', marchParams());
    this.S = new Params(dev, 'CS', shadowParams());
    // Mip-mapped ping-pong buffers: zero per-frame copyTextureToTexture + smooth filtered cloud reflections on rough waves
    const t0 = storageTarget(16, 16, 'rgba16float', { mips: true, label: 'env.cloudsA' });
    const t1 = storageTarget(16, 16, 'rgba16float', { mips: true, label: 'env.cloudsB' });
    this.targets = [t0, t1];
    this.current = t0;
    this.shadow = storageTarget(256, 256, 'rgba8unorm', { label: 'env.cloudShadow' });
    this.kMarch = kernel(renderer, marchWGSL(this.C, this.M), 'main', 'env.cloudMarch');
    this.kShadow = kernel(renderer, shadowWGSL(this.C, this.S), 'main', 'env.cloudShadow');
  }

  configure(cfg: CloudConfig): void {
    this.cfg = cfg;
    this.M.u.info.value.w = cfg.steps;
    this.dirty = true;
  }

  invalidate(): void {
    this.dirty = true;
  }

  get shadowRect(): Vector4 {
    return this.S.u.rect.value;
  }

  private weatherView(): GPUTextureView {
    return this.renderer.resources.bindTexture(this.weather)!.view;
  }

  private resize(w: number, h: number): void {
    const dev = this.renderer.device;
    const [t0, t1] = this.targets;
    t0.setSize(w, h);
    t1.setSize(w, h);
    t0.ensure(dev);
    t1.ensure(dev);
    const makeBG = (hist: RenderTarget, dst: RenderTarget) =>
      this.kMarch.bindGroup([
        { binding: 0, resource: { buffer: this.C.buffer } },
        { binding: 1, resource: { buffer: this.M.buffer } },
        { binding: 2, resource: this.weatherView() },
        { binding: 3, resource: linearSampler(this.renderer, true, true) },
        { binding: 4, resource: this.renderer.resources.bindTexture(this.noise)!.view },
        { binding: 5, resource: linearSampler(this.renderer, true, false) },
        { binding: 6, resource: sampleView(hist, dev) },
        { binding: 7, resource: linearSampler(this.renderer, false, false) },
        { binding: 8, resource: sampleView(this.sky, dev) },
        { binding: 9, resource: storageView(dst, dev) },
      ]);
    this.bgMarch = [makeBG(t1, t0), makeBG(t0, t1)];
    this.dirty = true;
  }

  /** Record the cloud march (+ shadow map) for the camera. */
  render(enc: GPUCommandEncoder, camera: PerspectiveCamera, drawW: number, drawH: number, time: number, haze: Vector4, hazeTint: Vector4): void {
    const dev = this.renderer.device;
    let w = Math.max(16, Math.round(drawW * this.cfg.scale));
    let h = Math.max(16, Math.round(drawH * this.cfg.scale));
    if (w > this.cfg.maxWidth) {
      h = Math.max(16, Math.round((h * this.cfg.maxWidth) / w));
      w = this.cfg.maxWidth;
    }
    if (this.targets[0].width !== w || this.targets[0].height !== h || !this.bgMarch) this.resize(w, h);
    _rot.extractRotation(camera.matrixWorld);
    const P = camera.projectionMatrix.elements;
    const texelAngle = (2 * Math.atan(1 / Math.max(P[5], 1e-6))) / h;
    const projChanged = !eqM(this.lastProj, camera.projectionMatrix);
    const jump = Math.abs(time - this.lastTime) > 0.5;
    const rotAngle = angleM(this.lastRot, _rot);
    const turned = rotAngle > texelAngle * 40;
    // During strong explosion camera shake (> 6 texels/frame), damp history weight to prevent checkerboard trails
    const shakeFactor = Math.min(1, rotAngle / Math.max(texelAngle * 14, 1e-6));
    const valid = !this.dirty && !projChanged && !jump && !turned;
    // previous rotation-only view-projection (history lookup)
    _inv.copy(this.lastRot).invert();
    _prevVP.multiplyMatrices(this.lastProj, _inv);
    this.lastProj.copy(camera.projectionMatrix);
    this.lastRot.copy(_rot);
    this.lastTime = time;
    this.dirty = false;
    this.frameNo++;
    this.ping = 1 - this.ping;
    this.current = this.targets[this.ping];
    const baseHist = this.cfg.quarter ? 0.5 : 0.75;
    const histWeight = baseHist * (1 - shakeFactor * 0.55);
    const m = this.M.u;
    m.projInv.value.copy(camera.projectionMatrixInverse);
    m.camRot.value.copy(_rot);
    m.prevVP.value.copy(_prevVP);
    m.info.value.set(w, h, this.frameNo, this.cfg.steps);
    m.info2.value.set(this.cfg.quarter && shakeFactor < 0.7 ? 0 : 1, valid ? 1 : 0, histWeight, 0);
    m.haze.value.set(hazeTint.x, hazeTint.y, hazeTint.z, haze.z);
    this.C.upload();
    this.M.upload();
    // Ping-pong directly from previous frame's target into this frame's target (zero copyTextureToTexture)
    this.kMarch.dispatch(enc, [this.bgMarch![this.ping]], [Math.ceil(w / 8), Math.ceil(h / 8)]);
    // Generate 5 mip levels so rough-sea cloud reflections filter smoothly without aliasing
    this.renderer.generateMipmaps(this.current, { maxLevels: 5 });
    // cloud shadows (every other frame; they drift slowly)
    if (this.frameNo % 2 === 1 || !valid) {
      this.S.upload();
      if (!this.bgShadow) {
        this.bgShadow = this.kShadow.bindGroup([
          { binding: 0, resource: { buffer: this.C.buffer } },
          { binding: 1, resource: { buffer: this.S.buffer } },
          { binding: 2, resource: this.weatherView() },
          { binding: 3, resource: linearSampler(this.renderer, true, true) },
          { binding: 4, resource: this.renderer.resources.bindTexture(this.noise)!.view },
          { binding: 5, resource: linearSampler(this.renderer, true, false) },
          { binding: 6, resource: storageView(this.shadow, dev) },
        ]);
      }
      this.kShadow.dispatch(enc, [this.bgShadow], [256 / 8, 256 / 8]);
    }
  }

  dispose(): void {
    this.targets[0].dispose();
    this.targets[1].dispose();
    this.shadow.dispose();
    this.C.destroy();
    this.M.destroy();
    this.S.destroy();
  }
}

/** Layer 1 of the sky LUT array: clear sky × horizon tint with the 2D cloud deck (IBL source). */
export class SkyEnvPass {
  private readonly pass: FullscreenPass;
  private readonly layer0: ExternalTexture;
  readonly uniforms: Record<string, { value: unknown }>;

  constructor(
    private readonly renderer: Renderer,
    cloud: CloudUniforms,
    weather: Texture,
    private readonly sky: RenderTarget,
  ) {
    sky.ensure(renderer.device);
    const tex = sky.gpuColor[0];
    this.layer0 = new ExternalTexture({
      texture: tex,
      view: tex.createView({ dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }),
      viewDimension: '2d',
      format: 'rgba16float',
    });
    this.uniforms = {
      ...cloud,
      haze: { value: new Vector4(1, 1, 1, 0) },
      tWeather: { value: weather },
      tSky0: { value: this.layer0 },
    };
    this.pass = new FullscreenPass(renderer.device, renderer.resources, {
      name: 'env.skyEnv',
      uniforms: this.uniforms as never,
      fragment: /* wgsl */ `
${cloudWGSL('u')}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let az = (in.uv.x - 0.5) * 2.0 * 3.14159265;
  let v = in.uv.y;
  let el = v * v * 0.5 * 3.14159265;
  let dir = vec3f(sin(az) * cos(el), sin(el), -cos(az) * cos(el));
  let sky = textureSampleLevel(tSky0, tSky0_s, in.uv, 0.0).rgb;
  let k = u.haze.w * exp(-max(dir.y, 0.0) * 9.0);
  let s = sky * mix(vec3f(1.0), u.haze.rgb, k);
  let cl = cloud2D(dir, 0.015);
  return vec4f(s * cl.a + cl.rgb, 1.0);
}`,
    });
  }

  render(enc: GPUCommandEncoder, haze: Vector4, hazeTint: Vector4): void {
    (this.uniforms.haze.value as Vector4).set(hazeTint.x, hazeTint.y, hazeTint.z, haze.z);
    this.pass.render(this.sky, { encoder: enc, layer: 1 });
  }

  dispose(): void {
    this.pass.dispose();
  }
}

function angleM(a: Matrix4, b: Matrix4): number {
  const x = a.elements;
  const y = b.elements;
  let c = 1;
  for (let k = 0; k < 3; k++) {
    const o = k * 4;
    c = Math.min(c, x[o] * y[o] + x[o + 1] * y[o + 1] + x[o + 2] * y[o + 2]);
  }
  return Math.acos(Math.min(1, Math.max(-1, c)));
}
function eqM(a: Matrix4, b: Matrix4): boolean {
  const x = a.elements;
  const y = b.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6) return false;
  return true;
}
