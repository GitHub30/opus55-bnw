/**
 * Physically based atmosphere (single scattering, Rayleigh + Mie + ozone absorption, spherical planet)
 * with a cheap multiple-scattering term. Baked once per preset into a sky-view LUT
 * (u = azimuth around the view axis, v = sqrt(elevation)) that the sky dome, the ocean reflections,
 * the haze of every patched material and the PMREM all sample, so the horizon matches everywhere.
 * A CPU twin computes the light colour (transmittance) for the sun / moon and the hemisphere fill.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import type { EnvPresetParams } from './presets';

export const LUT_W = 256;
export const LUT_H = 96;

const RG = 6360e3;
const RT = 6460e3;
const VIEW_H = 120;
const HR = 8000;
const HM = 1200;
const BETA_R = [5.802e-6, 13.558e-6, 33.1e-6];
const BETA_MS = 3.996e-6;
const BETA_ME = 4.44e-6;
const BETA_O = [0.65e-6, 1.881e-6, 0.085e-6];

export interface AtmosphereCoeffs {
  betaR: THREE.Vector3;
  betaMs: number;
  betaMe: number;
  betaO: THREE.Vector3;
  mieG: number;
}

export function coeffsFor(p: EnvPresetParams): AtmosphereCoeffs {
  return {
    betaR: new THREE.Vector3(BETA_R[0], BETA_R[1], BETA_R[2]).multiplyScalar(p.rayleigh),
    betaMs: BETA_MS * p.mie,
    betaMe: BETA_ME * p.mie,
    betaO: new THREE.Vector3(BETA_O[0], BETA_O[1], BETA_O[2]).multiplyScalar(p.ozone),
    mieG: p.mieG,
  };
}

function raySphere(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, r: number): number {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const s = Math.sqrt(disc);
  const t1 = -b + s;
  return t1;
}

function ozoneDensity(h: number): number {
  return Math.max(0, 1 - Math.abs(h - 25000) / 15000);
}

/** Transmittance from altitude `alt` (m) toward direction `dir` to space (CPU). */
export function transmittance(c: AtmosphereCoeffs, dir: THREE.Vector3, alt: number, out: THREE.Vector3): THREE.Vector3 {
  const oy = RG + alt;
  // ground shadow
  const b = oy * dir.y;
  const cc = oy * oy - RG * RG;
  if (b < 0 && b * b - cc > 0) {
    return out.set(0, 0, 0);
  }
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

const LUT_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uSun;
uniform vec3 uBetaR;
uniform float uBetaMs;
uniform float uBetaMe;
uniform vec3 uBetaO;
uniform float uMieG;
uniform vec3 uSunE;
uniform float uMulti;
uniform vec3 uGlow;
uniform float uOvercast;
uniform vec3 uOvercastCol;
uniform float uNight;
varying vec2 vUv;

const float RG = ${RG.toFixed(1)};
const float RT = ${RT.toFixed(1)};
const float HR = ${HR.toFixed(1)};
const float HM = ${HM.toFixed(1)};
const float PI = 3.14159265359;

float raySphereFar(vec3 o, vec3 d, float r) {
  float b = dot(o, d);
  float c = dot(o, o) - r * r;
  float disc = b * b - c;
  if (disc < 0.0) return -1.0;
  return -b + sqrt(disc);
}
float ozone(float h) { return max(0.0, 1.0 - abs(h - 25000.0) / 15000.0); }
vec3 densities(vec3 p) {
  float h = length(p) - RG;
  return vec3(exp(-h / HR), exp(-h / HM), ozone(h));
}
vec3 opticalToSun(vec3 p, vec3 s) {
  // ground shadow test
  float b = dot(p, s);
  float c = dot(p, p) - RG * RG;
  if (b < 0.0 && b * b - c > 0.0) return vec3(1e9);
  float tMax = raySphereFar(p, s, RT);
  vec3 od = vec3(0.0);
  const int M = 10;
  for (int j = 0; j < M; j++) {
    float u0 = float(j) / float(M);
    float u1 = float(j + 1) / float(M);
    float t0 = tMax * u0 * u0;
    float t1 = tMax * u1 * u1;
    od += densities(p + s * (0.5 * (t0 + t1))) * (t1 - t0);
  }
  return od;
}
vec3 extinction(vec3 od) {
  return uBetaR * od.x + vec3(uBetaMe * od.y) + uBetaO * od.z;
}

void main() {
  float az = (vUv.x - 0.5) * 2.0 * PI;
  float v = vUv.y;
  float el = v * v * 0.5 * PI;
  vec3 dir = vec3(sin(az) * cos(el), sin(el), -cos(az) * cos(el));
  vec3 o = vec3(0.0, RG + ${VIEW_H.toFixed(1)}, 0.0);
  float tMax = raySphereFar(o, dir, RT);
  const int N = 40;
  vec3 odV = vec3(0.0);
  vec3 sumR = vec3(0.0);
  vec3 sumM = vec3(0.0);
  vec3 sumMS = vec3(0.0);
  for (int i = 0; i < N; i++) {
    float u0 = float(i) / float(N);
    float u1 = float(i + 1) / float(N);
    float t0 = tMax * u0 * u0;
    float t1 = tMax * u1 * u1;
    float dt = t1 - t0;
    vec3 p = o + dir * (0.5 * (t0 + t1));
    vec3 dens = densities(p) * dt;
    odV += dens * 0.5;
    vec3 Tv = exp(-extinction(odV));
    odV += dens * 0.5;
    vec3 odS = opticalToSun(p, uSun);
    vec3 Ts = exp(-extinction(odS));
    sumR += dens.x * Tv * Ts;
    sumM += dens.y * Tv * Ts;
    // multiple scattering: light that has been scattered at least once is spread nearly isotropically;
    // approximate its source with the sky-irradiance proxy Ts·(1 - T_zenith) at the sample
    float sunUp = clamp(uSun.y * 4.0 + 0.35, 0.0, 1.0);
    sumMS += (uBetaR * dens.x + vec3(uBetaMs * dens.y)) * Tv * mix(vec3(0.25), Ts, 0.6) * sunUp;
  }
  float mu = dot(dir, uSun);
  float pr = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  float g = uMieG;
  float pm = 3.0 / (8.0 * PI) * ((1.0 - g * g) * (1.0 + mu * mu)) / ((2.0 + g * g) * pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5));
  vec3 L = uSunE * (sumR * uBetaR * pr + sumM * uBetaMs * pm + sumMS * uMulti * (1.0 / (4.0 * PI)));
  // twilight glow + airglow near the horizon (artistic, small)
  L += uGlow * (0.35 + 0.65 * exp(-el * 9.0));
  // overcast: the diffuse luminance distribution under a closed cloud deck (zenith ≈ 3× horizon)
  // under a closed deck the low sky is the haze lit by the deck: only mildly darker than the zenith
  vec3 Lo = uOvercastCol * (0.72 + 0.28 * sin(el));
  L = mix(L, Lo, uOvercast);
  // night: scotopic (Purkinje) shift — moonlit skies read desaturated blue, not as a dim sunset
  float lumL = dot(L, vec3(0.2126, 0.7152, 0.0722));
  L = mix(L, lumL * vec3(0.6, 0.82, 1.2), uNight);
  gl_FragColor = vec4(L, 1.0);
}
`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export class Atmosphere {
  readonly target: THREE.WebGLRenderTarget;
  private readonly quad: FullScreenQuad;
  private readonly material: THREE.ShaderMaterial;

  constructor() {
    this.target = new THREE.WebGLRenderTarget(LUT_W, LUT_H, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    this.target.texture.name = 'env.skyLUT';
    this.material = new THREE.ShaderMaterial({
      name: 'env.skyLUT',
      vertexShader: VERT,
      fragmentShader: LUT_FRAG,
      uniforms: {
        uSun: { value: new THREE.Vector3(0, 1, 0) },
        uBetaR: { value: new THREE.Vector3() },
        uBetaMs: { value: 0 },
        uBetaMe: { value: 0 },
        uBetaO: { value: new THREE.Vector3() },
        uMieG: { value: 0.8 },
        uSunE: { value: new THREE.Vector3(1, 1, 1) },
        uMulti: { value: 0.3 },
        uGlow: { value: new THREE.Vector3() },
        uOvercast: { value: 0 },
        uOvercastCol: { value: new THREE.Vector3() },
        uNight: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  /** Bake the LUT for a light direction and irradiance (our radiance units). */
  bake(
    renderer: THREE.WebGLRenderer,
    c: AtmosphereCoeffs,
    sunDir: THREE.Vector3,
    sunE: THREE.Vector3,
    multi: number,
    glow: THREE.Vector3,
    overcast = 0,
    overcastCol: THREE.Vector3 = new THREE.Vector3(),
    night = 0,
  ): void {
    const u = this.material.uniforms;
    u.uNight.value = night;
    u.uOvercast.value = overcast;
    u.uOvercastCol.value.copy(overcastCol);
    u.uSun.value.copy(sunDir);
    u.uBetaR.value.copy(c.betaR);
    u.uBetaMs.value = c.betaMs;
    u.uBetaMe.value = c.betaMe;
    u.uBetaO.value.copy(c.betaO);
    u.uMieG.value = c.mieG;
    u.uSunE.value.copy(sunE);
    u.uMulti.value = multi;
    u.uGlow.value.copy(glow);
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    renderer.setRenderTarget(prev);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

/**
 * CPU estimate of the sky radiance in a direction (single scattering, coarse) — used to derive the
 * hemisphere fill colours so they stay consistent with the baked LUT.
 */
export function skyRadianceCPU(
  c: AtmosphereCoeffs,
  dir: THREE.Vector3,
  sun: THREE.Vector3,
  sunE: THREE.Vector3,
  multi: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const oy = RG + VIEW_H;
  const tMax = raySphere(0, oy, 0, dir.x, dir.y, dir.z, RT);
  const n = 24;
  let odVR = 0;
  let odVM = 0;
  let odVO = 0;
  const sR = [0, 0, 0];
  let sM0 = 0;
  let sM1 = 0;
  let sM2 = 0;
  const ms = [0, 0, 0];
  const ts = new THREE.Vector3();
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
    const tv = [
      Math.exp(-(c.betaR.x * odVR + c.betaMe * odVM + c.betaO.x * odVO)),
      Math.exp(-(c.betaR.y * odVR + c.betaMe * odVM + c.betaO.y * odVO)),
      Math.exp(-(c.betaR.z * odVR + c.betaMe * odVM + c.betaO.z * odVO)),
    ];
    odVR += dR * 0.5;
    odVM += dM * 0.5;
    odVO += dO * 0.5;
    transmittance(c, sun, Math.max(0, h), ts);
    const tsa = [ts.x, ts.y, ts.z];
    const br = [c.betaR.x, c.betaR.y, c.betaR.z];
    for (let k = 0; k < 3; k++) {
      sR[k] += dR * tv[k] * tsa[k];
      ms[k] += (br[k] * dR + c.betaMs * dM) * tv[k] * (0.25 * 0.4 + tsa[k] * 0.6) * sunUp;
    }
    sM0 += dM * tv[0] * tsa[0];
    sM1 += dM * tv[1] * tsa[1];
    sM2 += dM * tv[2] * tsa[2];
  }
  const mu = dir.dot(sun);
  const pr = (3 / (16 * Math.PI)) * (1 + mu * mu);
  const g = c.mieG;
  const pm =
    ((3 / (8 * Math.PI)) * ((1 - g * g) * (1 + mu * mu))) / ((2 + g * g) * Math.pow(Math.max(1 + g * g - 2 * g * mu, 1e-4), 1.5));
  const k4 = multi / (4 * Math.PI);
  return out.set(
    sunE.x * (sR[0] * c.betaR.x * pr + sM0 * c.betaMs * pm + ms[0] * k4),
    sunE.y * (sR[1] * c.betaR.y * pr + sM1 * c.betaMs * pm + ms[1] * k4),
    sunE.z * (sR[2] * c.betaR.z * pr + sM2 * c.betaMs * pm + ms[2] * k4),
  );
}
