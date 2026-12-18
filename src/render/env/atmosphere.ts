/**
 * Physically based atmosphere (Rayleigh + Mie + ozone absorption, spherical planet), baked with compute shaders
 * once per preset:
 *   1. transmittance LUT (256×64, Bruneton / Hillaire parametrisation)
 *   2. multiple-scattering LUT (32×32, Hillaire 2020: isotropic 2nd-order luminance / (1 − f_ms))
 *   3. sky-view LUT (256×128, u = azimuth from −Z toward +X, v = sqrt(elevation)) — single scattering with the
 *      transmittance LUT toward the sun + the MS LUT, then the presets' artistic terms (twilight glow, overcast
 *      luminance distribution, night Purkinje shift).
 * The sky-view LUT is layer 0 of a 2-layer array (layer 1 = sky with the 2D cloud deck, written by clouds.ts)
 * that the sky dome, the ocean reflections, the haze of every material (envFog) and the IBL capture sample, so
 * the horizon matches everywhere. A CPU twin computes the light colour (transmittance) for the sun / moon and
 * the ambient estimates.
 */
import { Vector3, Vector4, type Renderer, type RenderTarget, type ComputeKernel } from '../../gpu';
import type { EnvPresetParams } from './presets';
import { Params, kernel, linearSampler, sampleView, storageTarget, storageView } from './gpu';

export const SKY_W = 256;
export const SKY_H = 128;

const RG = 6360e3;
const RT = 6460e3;
const VIEW_H = 120;
const HR = 8000;
const HM = 1200;
const BETA_R = [5.802e-6, 13.558e-6, 33.1e-6];
const BETA_MS = 3.996e-6;
const BETA_ME = 4.44e-6;
const BETA_O = [0.65e-6, 1.881e-6, 0.085e-6];
/** Scale of the MS LUT term per unit of the presets' `multi` (tuned against the former proxy). */
const MS_PER_MULTI = 4.0;

export interface AtmosphereCoeffs {
  betaR: Vector3;
  betaMs: number;
  betaMe: number;
  betaO: Vector3;
  mieG: number;
}

export function coeffsFor(p: EnvPresetParams): AtmosphereCoeffs {
  return {
    betaR: new Vector3(BETA_R[0], BETA_R[1], BETA_R[2]).multiplyScalar(p.rayleigh),
    betaMs: BETA_MS * p.mie,
    betaMe: BETA_ME * p.mie,
    betaO: new Vector3(BETA_O[0], BETA_O[1], BETA_O[2]).multiplyScalar(p.ozone),
    mieG: p.mieG,
  };
}

function raySphere(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, r: number): number {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  return -b + Math.sqrt(disc);
}

function ozoneDensity(h: number): number {
  return Math.max(0, 1 - Math.abs(h - 25000) / 15000);
}

/** Transmittance from altitude `alt` (m) toward direction `dir` to space (CPU). */
export function transmittance(c: AtmosphereCoeffs, dir: Vector3, alt: number, out: Vector3): Vector3 {
  const oy = RG + alt;
  const b = oy * dir.y;
  const cc = oy * oy - RG * RG;
  if (b < 0 && b * b - cc > 0) return out.set(0, 0, 0);
  const tMax = raySphere(0, oy, 0, dir.x, dir.y, dir.z, RT);
  const n = 48;
  let odR = 0;
  let odM = 0;
  let odO = 0;
  for (let i = 0; i < n; i++) {
    const t0 = tMax * Math.pow(i / n, 2);
    const t1 = tMax * Math.pow((i + 1) / n, 2);
    const t = 0.5 * (t0 + t1);
    const dt = t1 - t0;
    const px = dir.x * t;
    const py = oy + dir.y * t;
    const pz = dir.z * t;
    const h = Math.sqrt(px * px + py * py + pz * pz) - RG;
    odR += Math.exp(-h / HR) * dt;
    odM += Math.exp(-h / HM) * dt;
    odO += ozoneDensity(h) * dt;
  }
  return out.set(
    Math.exp(-(c.betaR.x * odR + c.betaMe * odM + c.betaO.x * odO)),
    Math.exp(-(c.betaR.y * odR + c.betaMe * odM + c.betaO.y * odO)),
    Math.exp(-(c.betaR.z * odR + c.betaMe * odM + c.betaO.z * odO)),
  );
}

const _ts = new Vector3();
/**
 * CPU estimate of the clear-sky radiance in a direction (single scattering + the former cheap multiple-scattering
 * proxy) — used for the ambient / haze reference terms so they stay consistent with the baked LUT.
 */
export function skyRadianceCPU(c: AtmosphereCoeffs, dir: Vector3, sun: Vector3, sunE: Vector3, multi: number, out: Vector3): Vector3 {
  const oy = RG + VIEW_H;
  const tMax = raySphere(0, oy, 0, dir.x, dir.y, dir.z, RT);
  const n = 24;
  let odVR = 0;
  let odVM = 0;
  let odVO = 0;
  let sR0 = 0, sR1 = 0, sR2 = 0, sM0 = 0, sM1 = 0, sM2 = 0, ms0 = 0, ms1 = 0, ms2 = 0;
  const sunUp = Math.min(1, Math.max(0, sun.y * 4 + 0.35));
  for (let i = 0; i < n; i++) {
    const t0 = tMax * (i / n) ** 2;
    const t1 = tMax * ((i + 1) / n) ** 2;
    const dt = t1 - t0;
    const t = 0.5 * (t0 + t1);
    const px = dir.x * t;
    const py = oy + dir.y * t;
    const pz = dir.z * t;
    const h = Math.sqrt(px * px + py * py + pz * pz) - RG;
    const dR = Math.exp(-h / HR) * dt;
    const dM = Math.exp(-h / HM) * dt;
    const dO = ozoneDensity(h) * dt;
    odVR += dR * 0.5;
    odVM += dM * 0.5;
    odVO += dO * 0.5;
    const tv0 = Math.exp(-(c.betaR.x * odVR + c.betaMe * odVM + c.betaO.x * odVO));
    const tv1 = Math.exp(-(c.betaR.y * odVR + c.betaMe * odVM + c.betaO.y * odVO));
    const tv2 = Math.exp(-(c.betaR.z * odVR + c.betaMe * odVM + c.betaO.z * odVO));
    odVR += dR * 0.5;
    odVM += dM * 0.5;
    odVO += dO * 0.5;
    transmittance(c, sun, Math.max(0, h), _ts);
    sR0 += dR * tv0 * _ts.x;
    sR1 += dR * tv1 * _ts.y;
    sR2 += dR * tv2 * _ts.z;
    sM0 += dM * tv0 * _ts.x;
    sM1 += dM * tv1 * _ts.y;
    sM2 += dM * tv2 * _ts.z;
    ms0 += (c.betaR.x * dR + c.betaMs * dM) * tv0 * (0.1 + _ts.x * 0.6) * sunUp;
    ms1 += (c.betaR.y * dR + c.betaMs * dM) * tv1 * (0.1 + _ts.y * 0.6) * sunUp;
    ms2 += (c.betaR.z * dR + c.betaMs * dM) * tv2 * (0.1 + _ts.z * 0.6) * sunUp;
  }
  const mu = dir.dot(sun);
  const pr = (3 / (16 * Math.PI)) * (1 + mu * mu);
  const g = c.mieG;
  const pm = ((3 / (8 * Math.PI)) * ((1 - g * g) * (1 + mu * mu))) / ((2 + g * g) * Math.pow(Math.max(1 + g * g - 2 * g * mu, 1e-4), 1.5));
  const k4 = multi / (4 * Math.PI);
  return out.set(
    sunE.x * (sR0 * c.betaR.x * pr + sM0 * c.betaMs * pm + ms0 * k4),
    sunE.y * (sR1 * c.betaR.y * pr + sM1 * c.betaMs * pm + ms1 * k4),
    sunE.z * (sR2 * c.betaR.z * pr + sM2 * c.betaMs * pm + ms2 * k4),
  );
}

// ─────────────────────────────────────────────────────────────── GPU bake

function makeParams() {
  return {
    /** xyz: Rayleigh scattering, w: Mie scattering */
    betaR: { value: new Vector4() },
    /** xyz: ozone absorption, w: Mie extinction */
    betaO: { value: new Vector4() },
    /** xyz: sun direction, w: Mie g */
    sun: { value: new Vector4(0, 1, 0, 0.8) },
    /** rgb: sun irradiance scale (radiance units), w: multiple-scattering scale */
    sunE: { value: new Vector4(1, 1, 1, 1) },
    /** rgb: twilight glow, w: overcast mix */
    glow: { value: new Vector4() },
    /** rgb: overcast zenith luminance colour, w: night (Purkinje) mix */
    ovCol: { value: new Vector4() },
  };
}

const ATMO_COMMON = (P: Params<ReturnType<typeof makeParams>>) => /* wgsl */ `
${P.decl(0, 0, 'P')}
const RG: f32 = ${RG.toFixed(1)};
const RT: f32 = ${RT.toFixed(1)};
const HR: f32 = ${HR.toFixed(1)};
const HM: f32 = ${HM.toFixed(1)};
const PI: f32 = 3.14159265359;

fn raySphereFar(o: vec3f, d: vec3f, r: f32) -> f32 {
  let b = dot(o, d);
  let c = dot(o, o) - r * r;
  let disc = b * b - c;
  if (disc < 0.0) { return -1.0; }
  return -b + sqrt(disc);
}
/** Distance to the ground along d, or -1. */
fn rayGround(o: vec3f, d: vec3f) -> f32 {
  let b = dot(o, d);
  let c = dot(o, o) - RG * RG;
  let disc = b * b - c;
  if (b >= 0.0 || disc < 0.0) { return -1.0; }
  return -b - sqrt(disc);
}
fn densities(h: f32) -> vec3f {
  return vec3f(exp(-h / HR), exp(-h / HM), max(0.0, 1.0 - abs(h - 25000.0) / 15000.0));
}
fn extinction(d: vec3f) -> vec3f {
  return P.betaR.xyz * d.x + vec3f(P.betaO.w * d.y) + P.betaO.xyz * d.z;
}
`;

const TRANS_LOOKUP = /* wgsl */ `
fn transUV(r: f32, mu: f32) -> vec2f {
  let H = sqrt(RT * RT - RG * RG);
  let rho = sqrt(max(r * r - RG * RG, 0.0));
  let disc = r * r * (mu * mu - 1.0) + RT * RT;
  let d = max(0.0, -r * mu + sqrt(max(disc, 0.0)));
  let dmin = RT - r;
  let dmax = rho + H;
  return vec2f((d - dmin) / max(dmax - dmin, 1.0), rho / H);
}
/** Transmittance from p to space toward s (0 in the planet's shadow). */
fn transToSun(p: vec3f, s: vec3f) -> vec3f {
  let r = length(p);
  let mu = dot(p, s) / r;
  let b = r * mu;
  let c = r * r - RG * RG;
  if (b < 0.0 && b * b - c > 0.0) { return vec3f(0.0); }
  let uv = clamp(transUV(r, mu), vec2f(0.5 / 256.0, 0.5 / 64.0), vec2f(1.0 - 0.5 / 256.0, 1.0 - 0.5 / 64.0));
  return textureSampleLevel(tTrans, sLin, uv, 0.0).rgb;
}
`;

function transmittanceWGSL(P: Params<ReturnType<typeof makeParams>>): string {
  return /* wgsl */ `
${ATMO_COMMON(P)}
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = textureDimensions(dst);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  let H = sqrt(RT * RT - RG * RG);
  let rho = H * uv.y;
  let r = sqrt(rho * rho + RG * RG);
  let dmin = RT - r;
  let dmax = rho + H;
  let d = dmin + uv.x * (dmax - dmin);
  let mu = clamp(select((H * H - rho * rho - d * d) / (2.0 * r * d), 1.0, d < 1.0), -1.0, 1.0);
  let dir = vec3f(sqrt(max(1.0 - mu * mu, 0.0)), mu, 0.0);
  let o = vec3f(0.0, r, 0.0);
  var od = vec3f(0.0);
  let N = 40;
  for (var i = 0; i < N; i++) {
    let t0 = d * f32(i) / f32(N);
    let t1 = d * f32(i + 1) / f32(N);
    od += densities(length(o + dir * (0.5 * (t0 + t1))) - RG) * (t1 - t0);
  }
  textureStore(dst, id.xy, vec4f(exp(-extinction(od)), 1.0));
}`;
}

function multiScatterWGSL(P: Params<ReturnType<typeof makeParams>>): string {
  return /* wgsl */ `
${ATMO_COMMON(P)}
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var tTrans: texture_2d<f32>;
@group(0) @binding(3) var sLin: sampler;
${TRANS_LOOKUP}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = textureDimensions(dst);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  let mus = uv.x * 2.0 - 1.0;
  let h = max(uv.y * (RT - RG), 10.0);
  let o = vec3f(0.0, RG + h, 0.0);
  let sun = vec3f(sqrt(max(1.0 - mus * mus, 0.0)), mus, 0.0);
  var L2 = vec3f(0.0);
  var fms = vec3f(0.0);
  let SQ = 8;
  for (var j = 0; j < SQ; j++) {
    for (var i = 0; i < SQ; i++) {
      let ct = 1.0 - 2.0 * (f32(j) + 0.5) / f32(SQ);
      let st = sqrt(max(1.0 - ct * ct, 0.0));
      let ph = 2.0 * PI * (f32(i) + 0.5) / f32(SQ);
      let d = vec3f(cos(ph) * st, ct, sin(ph) * st);
      let tg = rayGround(o, d);
      let tMax = select(raySphereFar(o, d, RT), tg, tg > 0.0);
      var T = vec3f(1.0);
      var L = vec3f(0.0);
      var F = vec3f(0.0);
      let NS = 20;
      let dt = tMax / f32(NS);
      for (var k = 0; k < NS; k++) {
        let p = o + d * ((f32(k) + 0.5) * dt);
        let dn = densities(length(p) - RG);
        let ss = P.betaR.xyz * dn.x + vec3f(P.betaR.w * dn.y);
        let st2 = max(extinction(dn), vec3f(1e-12));
        let Ts = transToSun(p, sun);
        let Tk = exp(-st2 * dt);
        let integ = (vec3f(1.0) - Tk) / st2;
        L += T * ss * Ts * (1.0 / (4.0 * PI)) * integ;
        F += T * ss * integ;
        T *= Tk;
      }
      if (tg > 0.0) {
        // the sea below: dark, slightly diffuse (albedo ~0.06)
        let pg = o + d * tg;
        let n = normalize(pg);
        L += T * transToSun(pg, sun) * max(dot(n, sun), 0.0) * (0.06 / PI);
      }
      L2 += L / f32(SQ * SQ);
      fms += F / f32(SQ * SQ);
    }
  }
  let psi = L2 / max(vec3f(1.0) - fms, vec3f(1e-3));
  textureStore(dst, id.xy, vec4f(psi, 1.0));
}`;
}

function skyViewWGSL(P: Params<ReturnType<typeof makeParams>>): string {
  return /* wgsl */ `
${ATMO_COMMON(P)}
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var tTrans: texture_2d<f32>;
@group(0) @binding(3) var sLin: sampler;
@group(0) @binding(4) var tMS: texture_2d<f32>;
${TRANS_LOOKUP}
fn msAt(h: f32, mus: f32) -> vec3f {
  let uv = clamp(vec2f(mus * 0.5 + 0.5, h / (RT - RG)), vec2f(0.5 / 32.0), vec2f(1.0 - 0.5 / 32.0));
  return textureSampleLevel(tMS, sLin, uv, 0.0).rgb;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = textureDimensions(dst);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  let az = (uv.x - 0.5) * 2.0 * PI;
  let v = uv.y;
  let el = v * v * 0.5 * PI;
  let dir = vec3f(sin(az) * cos(el), sin(el), -cos(az) * cos(el));
  let o = vec3f(0.0, RG + ${VIEW_H.toFixed(1)}, 0.0);
  let sun = P.sun.xyz;
  let tMax = raySphereFar(o, dir, RT);
  let mu = dot(dir, sun);
  let pr = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  let g = P.sun.w;
  let pm = 3.0 / (8.0 * PI) * ((1.0 - g * g) * (1.0 + mu * mu)) / ((2.0 + g * g) * pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5));
  var T = vec3f(1.0);
  var L = vec3f(0.0);
  let N = 48;
  for (var i = 0; i < N; i++) {
    let u0 = f32(i) / f32(N);
    let u1 = f32(i + 1) / f32(N);
    let t0 = tMax * u0 * u0;
    let t1 = tMax * u1 * u1;
    let dt = t1 - t0;
    let p = o + dir * (0.5 * (t0 + t1));
    let r = length(p);
    let dn = densities(r - RG);
    let sR = P.betaR.xyz * dn.x;
    let sM = vec3f(P.betaR.w * dn.y);
    let st = max(extinction(dn), vec3f(1e-12));
    let Ts = transToSun(p, sun);
    let S = (sR * pr + sM * pm) * Ts + (sR + sM) * msAt(r - RG, dot(p, sun) / r) * P.sunE.w;
    let Tk = exp(-st * dt);
    L += T * S * (vec3f(1.0) - Tk) / st;
    T *= Tk;
  }
  L *= P.sunE.rgb;
  // twilight glow + airglow near the horizon (artistic, small)
  L += P.glow.rgb * (0.35 + 0.65 * exp(-el * 9.0));
  // overcast: the diffuse luminance distribution under a closed cloud deck
  let Lo = P.ovCol.rgb * (0.72 + 0.28 * sin(el));
  L = mix(L, Lo, P.glow.w);
  // night: scotopic (Purkinje) shift — moonlit skies read desaturated blue, not as a dim sunset
  let lumL = dot(L, vec3f(0.2126, 0.7152, 0.0722));
  L = mix(L, lumL * vec3f(0.6, 0.82, 1.2), P.ovCol.w);
  textureStore(dst, id.xy, vec4f(L, 1.0));
}`;
}

export class Atmosphere {
  /** 2-layer array: 0 = clear sky-view LUT, 1 = sky with the 2D cloud deck (IBL source). */
  readonly sky: RenderTarget;
  private readonly trans: RenderTarget;
  private readonly ms: RenderTarget;
  private readonly params: Params<ReturnType<typeof makeParams>>;
  private readonly kTrans: ComputeKernel;
  private readonly kMS: ComputeKernel;
  private readonly kSky: ComputeKernel;
  private readonly skyLayer0: GPUTextureView;

  constructor(private readonly renderer: Renderer) {
    const dev = renderer.device;
    this.sky = storageTarget(SKY_W, SKY_H, 'rgba16float', { label: 'env.skyLUT', layers: 2 });
    this.trans = storageTarget(256, 64, 'rgba16float', { label: 'env.transLUT' });
    this.ms = storageTarget(32, 32, 'rgba16float', { label: 'env.msLUT' });
    this.params = new Params(dev, 'AP', makeParams());
    this.kTrans = kernel(renderer, transmittanceWGSL(this.params), 'main', 'env.atmoTrans');
    this.kMS = kernel(renderer, multiScatterWGSL(this.params), 'main', 'env.atmoMS');
    this.kSky = kernel(renderer, skyViewWGSL(this.params), 'main', 'env.atmoSky');
    this.sky.ensure(dev);
    this.skyLayer0 = this.sky.gpuColor[0].createView({ dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1, baseMipLevel: 0, mipLevelCount: 1 });
  }

  /** Record the LUT bakes for a light direction and irradiance (our radiance units) into the encoder. */
  bake(
    enc: GPUCommandEncoder,
    c: AtmosphereCoeffs,
    sunDir: Vector3,
    sunE: Vector3,
    multi: number,
    glow: Vector3,
    overcast: number,
    overcastCol: Vector3,
    night: number,
  ): void {
    const dev = this.renderer.device;
    const u = this.params.u;
    u.betaR.value.set(c.betaR.x, c.betaR.y, c.betaR.z, c.betaMs);
    u.betaO.value.set(c.betaO.x, c.betaO.y, c.betaO.z, c.betaMe);
    u.sun.value.set(sunDir.x, sunDir.y, sunDir.z, c.mieG);
    u.sunE.value.set(sunE.x, sunE.y, sunE.z, multi * MS_PER_MULTI);
    u.glow.value.set(glow.x, glow.y, glow.z, overcast);
    u.ovCol.value.set(overcastCol.x, overcastCol.y, overcastCol.z, night);
    this.params.upload();
    const samp = linearSampler(this.renderer, false, false);
    this.kTrans.dispatch(enc, [
      { binding: 0, resource: { buffer: this.params.buffer } },
      { binding: 1, resource: storageView(this.trans, dev) },
    ], [256 / 8, 64 / 8]);
    this.kMS.dispatch(enc, [
      { binding: 0, resource: { buffer: this.params.buffer } },
      { binding: 1, resource: storageView(this.ms, dev) },
      { binding: 2, resource: sampleView(this.trans, dev) },
      { binding: 3, resource: samp },
    ], [32 / 8, 32 / 8]);
    this.kSky.dispatch(enc, [
      { binding: 0, resource: { buffer: this.params.buffer } },
      { binding: 1, resource: this.skyLayer0 },
      { binding: 2, resource: sampleView(this.trans, dev) },
      { binding: 3, resource: samp },
      { binding: 4, resource: sampleView(this.ms, dev) },
    ], [SKY_W / 8, SKY_H / 8]);
  }

  dispose(): void {
    this.sky.dispose();
    this.trans.dispose();
    this.ms.dispose();
    this.params.destroy();
  }
}
