/**
 * Procedural textures generated on the GPU once at start-up (no external assets):
 *  - water detail normal map (tiling broadband ripple spectrum, mip-mapped)
 *  - foam lace (tiling bubble cells + streaks)
 *  - caustics (photons refracted through a tiling wave field and splatted with additive points)
 *  - cloud weather map (tiling Perlin / Worley FBM layers)
 *  - sand albedo + sand-ripple normal map for the seabed
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { rng } from './waves';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

/** Periodic noise helpers (integer period in cells). */
export const PNOISE_GLSL = /* glsl */ `
vec2 phash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
float phash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 pgrad(vec2 c, float per) {
  vec2 h = phash22(mod(c, per)) * 2.0 - 1.0;
  return normalize(h + 1e-4);
}
// periodic gradient noise, ~[-1,1]
float pnoise(vec2 p, float per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(pgrad(i, per), f);
  float b = dot(pgrad(i + vec2(1.0, 0.0), per), f - vec2(1.0, 0.0));
  float c = dot(pgrad(i + vec2(0.0, 1.0), per), f - vec2(0.0, 1.0));
  float d = dot(pgrad(i + vec2(1.0, 1.0), per), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.414;
}
float pfbm(vec2 p, float per, int oct, float gain) {
  float s = 0.0;
  float a = 0.5;
  float n = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    s += a * pnoise(p, per);
    n += a;
    p *= 2.0;
    per *= 2.0;
    a *= gain;
  }
  return s / n;
}
// periodic Worley: x = F1, y = F2
vec2 pworley(vec2 p, float per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0;
  float f2 = 8.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      vec2 o = vec2(float(x), float(y));
      vec2 h = phash22(mod(i + o, per));
      vec2 r = o + h - f;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  return sqrt(vec2(f1, f2));
}
`;

function makeTarget(size: number, opts: { type?: THREE.TextureDataType; mips?: boolean; name: string }): THREE.WebGLRenderTarget {
  const mips = opts.mips ?? true;
  const rt = new THREE.WebGLRenderTarget(size, size, {
    type: opts.type ?? THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: mips,
    minFilter: mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    anisotropy: 4,
  });
  rt.texture.name = opts.name;
  return rt;
}

function runPass(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget, frag: string, uniforms: Record<string, THREE.IUniform> = {}): void {
  const mat = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false });
  const quad = new FullScreenQuad(mat);
  renderer.setRenderTarget(target);
  quad.render(renderer);
  quad.dispose();
  mat.dispose();
}

// ─────────────────────────────────────────────────────────────── water detail normals

function waterNormalFrag(seed: number): string {
  // sum of sinusoids with integer wave vectors on the unit torus (perfectly tiling)
  const r = rng(seed);
  const waves: string[] = [];
  const count = 56;
  for (let i = 0; i < count; i++) {
    const kmag = 3 + Math.pow(r(), 1.35) * 44;
    const ang = (r() - 0.5) * Math.PI * 1.5 + (r() < 0.25 ? Math.PI : 0);
    const kx = Math.round(Math.cos(ang) * kmag);
    const ky = Math.round(Math.sin(ang) * kmag);
    if (kx === 0 && ky === 0) continue;
    const k = Math.hypot(kx, ky);
    const amp = 0.55 / Math.pow(k, 1.55);
    waves.push(`acc(vec2(${kx}.0, ${ky}.0), ${amp.toFixed(6)}, ${(r() * 6.2831).toFixed(4)}, p, h, g);`);
  }
  return /* glsl */ `
  varying vec2 vUv;
  void acc(vec2 k, float a, float ph, vec2 p, inout float h, inout vec2 g) {
    float th = 6.2831853 * dot(k, p) + ph;
    h += a * sin(th);
    g += a * cos(th) * 6.2831853 * k;
  }
  void main() {
    vec2 p = vUv;
    float h = 0.0;
    vec2 g = vec2(0.0);
    ${waves.join('\n    ')}
    // g = dh/duv; store slopes in texture-space units (scaled), height in w
    vec2 s = g * 0.012;
    vec3 n = normalize(vec3(-s.x, 1.0, -s.y));
    gl_FragColor = vec4(n.x * 0.5 + 0.5, n.z * 0.5 + 0.5, n.y * 0.5 + 0.5, h * 2.0 + 0.5);
  }`;
}

// ─────────────────────────────────────────────────────────────── foam

const FOAM_FRAG = /* glsl */ `
varying vec2 vUv;
${PNOISE_GLSL}
void main() {
  vec2 p = vUv;
  // bubble lace: cell borders of two Worley scales, broken up by FBM
  vec2 w1 = pworley(p * 14.0, 14.0);
  vec2 w2 = pworley(p * 31.0 + 7.3, 31.0);
  vec2 w3 = pworley(p * 63.0 + 3.1, 63.0);
  float lace1 = 1.0 - smoothstep(0.0, 0.16, w1.y - w1.x);
  float lace2 = 1.0 - smoothstep(0.0, 0.12, w2.y - w2.x);
  float bub = smoothstep(0.35, 0.1, w3.x);
  float n = pfbm(p * 6.0, 6.0, 5, 0.55) * 0.5 + 0.5;
  float n2 = pfbm(p * 22.0 + 4.0, 22.0, 4, 0.5) * 0.5 + 0.5;
  float f = max(lace1 * 0.85, lace2 * 0.7) * smoothstep(0.25, 0.75, n) + bub * 0.25 * n2;
  f = clamp(f * 0.9 + n * 0.35 - 0.1, 0.0, 1.0);
  // R: lace density, G: coverage noise used to threshold foam as it ages
  gl_FragColor = vec4(f, n, n2, 1.0);
}
`;

// ─────────────────────────────────────────────────────────────── cloud weather

const WEATHER_FRAG = /* glsl */ `
varying vec2 vUv;
${PNOISE_GLSL}
void main() {
  vec2 p = vUv;
  // R: large-scale coverage (Perlin FBM), G: cumulus cells (inverted Worley FBM),
  // B: fine billows, A: cirrus streaks (stretched FBM)
  float cov = pfbm(p * 4.0, 4.0, 6, 0.55) * 0.5 + 0.5;
  vec2 wa = pworley(p * 8.0, 8.0);
  vec2 wb = pworley(p * 16.0 + 2.3, 16.0);
  vec2 wc = pworley(p * 32.0 + 5.1, 32.0);
  float cells = 1.0 - (wa.x * 0.55 + wb.x * 0.3 + wc.x * 0.15);
  float fine = pfbm(p * 24.0 + 9.0, 24.0, 4, 0.5) * 0.5 + 0.5;
  vec2 q = vec2(p.x * 3.0, p.y * 24.0);
  float cir = pfbm(q + vec2(pfbm(p * 6.0, 6.0, 3, 0.5) * 1.5, 0.0), 3.0, 5, 0.6);
  // pfbm with anisotropic scaling needs matching periods: x period 3, y period 24
  float cir2 = pfbm(vec2(p.x * 2.0, p.y * 16.0) + 13.0, 2.0, 4, 0.6);
  gl_FragColor = vec4(cov, clamp(cells, 0.0, 1.0), fine, clamp(0.5 + 0.5 * (cir * 0.6 + cir2 * 0.4), 0.0, 1.0));
}
`;

// ─────────────────────────────────────────────────────────────── seabed sand

const SAND_FRAG = /* glsl */ `
varying vec2 vUv;
uniform float uMode;
${PNOISE_GLSL}
float ripples(vec2 p) {
  // wind/current ripples: warped parallel crests with asymmetric profile
  vec2 w = vec2(pfbm(p * 3.0, 3.0, 4, 0.5), pfbm(p * 3.0 + 5.2, 3.0, 4, 0.5));
  float ph = (p.x * 18.0 + p.y * 5.0) + w.x * 2.2 + w.y * 1.1;
  float s = fract(ph);
  float prof = smoothstep(0.0, 0.7, s) * (1.0 - smoothstep(0.7, 1.0, s));
  float brk = smoothstep(0.25, 0.65, pfbm(p * 5.0 + 1.7, 5.0, 3, 0.5) * 0.5 + 0.5);
  return prof * mix(0.35, 1.0, brk);
}
void main() {
  vec2 p = vUv;
  if (uMode < 0.5) {
    // albedo: pale sand with darker silt patches, pebbles and organic debris
    float n = pfbm(p * 4.0, 4.0, 6, 0.55) * 0.5 + 0.5;
    float g = pfbm(p * 64.0, 64.0, 3, 0.6) * 0.5 + 0.5;
    vec2 wv = pworley(p * 40.0, 40.0);
    float peb = smoothstep(0.22, 0.12, wv.x) * step(0.72, phash12(floor(p * 40.0)));
    vec3 sand = mix(vec3(0.58, 0.52, 0.41), vec3(0.74, 0.69, 0.57), n);
    sand = mix(sand, vec3(0.36, 0.33, 0.28), smoothstep(0.55, 0.85, 1.0 - n) * 0.6);
    sand *= 0.86 + 0.28 * g;
    sand = mix(sand, vec3(0.3, 0.29, 0.27), peb * 0.7);
    float r = ripples(p);
    sand *= 0.9 + 0.16 * r;
    gl_FragColor = vec4(sand, 1.0);
  } else {
    float e = 1.0 / 512.0;
    float h0 = ripples(p) * 0.6 + (pfbm(p * 64.0, 64.0, 3, 0.6)) * 0.08;
    float hx = ripples(p + vec2(e, 0.0)) * 0.6 + (pfbm((p + vec2(e, 0.0)) * 64.0, 64.0, 3, 0.6)) * 0.08;
    float hy = ripples(p + vec2(0.0, e)) * 0.6 + (pfbm((p + vec2(0.0, e)) * 64.0, 64.0, 3, 0.6)) * 0.08;
    vec3 n = normalize(vec3(-(hx - h0) / e * 0.004, -(hy - h0) / e * 0.004, 1.0));
    gl_FragColor = vec4(n * 0.5 + 0.5, 1.0);
  }
}
`;

// ─────────────────────────────────────────────────────────────── caustics (photon splatting)

const CAUSTIC_VERT = /* glsl */ `
uniform float uN;
uniform float uDepth;
varying float vW;
${PNOISE_GLSL}
float hfield(vec2 p) {
  return pfbm(p * 3.0, 3.0, 4, 0.55) * 0.6 + pfbm(p * 7.0 + 3.1, 7.0, 3, 0.5) * 0.25;
}
void main() {
  float id = float(gl_VertexID);
  vec2 cell = vec2(mod(id, uN), floor(id / uN));
  vec2 p = (cell + 0.5) / uN;
  float e = 0.5 / uN;
  float hx = hfield(p + vec2(e, 0.0)) - hfield(p - vec2(e, 0.0));
  float hy = hfield(p + vec2(0.0, e)) - hfield(p - vec2(0.0, e));
  vec2 slope = vec2(hx, hy) / (2.0 * e) * 0.012;
  // refraction through the surface normal (small-slope Snell): displacement ∝ slope * depth
  vec2 q = p + slope * uDepth;
  q = fract(q);
  vW = 1.0;
  gl_PointSize = 1.0;
  gl_Position = vec4(q * 2.0 - 1.0, 0.0, 1.0);
}
`;
const CAUSTIC_FRAG = /* glsl */ `
varying float vW;
void main() { gl_FragColor = vec4(vW, vW, vW, 1.0); }
`;
const CAUSTIC_FINISH = /* glsl */ `
varying vec2 vUv;
uniform sampler2D uSrc;
uniform float uMean;
uniform vec2 uTexel;
void main() {
  // light blur (3x3 tent) with wrap, then normalise to mean 1 and compress highlights
  vec3 s = vec3(0.0);
  float w = 0.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      float k = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0);
      s += texture2D(uSrc, fract(vUv + vec2(float(x), float(y)) * uTexel)).rgb * k;
      w += k;
    }
  float c = s.r / w / uMean;
  c = c / (1.0 + c * 0.18);
  gl_FragColor = vec4(c * 1.18, c * 1.18, c * 1.18, 1.0);
}
`;

export interface EnvTextures {
  waterNormal: THREE.Texture;
  foam: THREE.Texture;
  caustics: THREE.Texture;
  weather: THREE.Texture;
  sand: THREE.Texture;
  sandNormal: THREE.Texture;
  dispose(): void;
}

export function createEnvTextures(renderer: THREE.WebGLRenderer, lowSpec: boolean): EnvTextures {
  const prev = renderer.getRenderTarget();
  const targets: THREE.WebGLRenderTarget[] = [];

  const water = makeTarget(lowSpec ? 256 : 512, { name: 'env.waterNormal' });
  runPass(renderer, water, waterNormalFrag(91));
  targets.push(water);

  const foam = makeTarget(lowSpec ? 256 : 512, { name: 'env.foam' });
  runPass(renderer, foam, FOAM_FRAG);
  targets.push(foam);

  const weather = makeTarget(lowSpec ? 256 : 512, { name: 'env.weather' });
  runPass(renderer, weather, WEATHER_FRAG);
  targets.push(weather);

  const sand = makeTarget(512, { name: 'env.sand' });
  sand.texture.colorSpace = THREE.LinearSRGBColorSpace;
  runPass(renderer, sand, SAND_FRAG, { uMode: { value: 0 } });
  targets.push(sand);
  const sandN = makeTarget(512, { name: 'env.sandNormal' });
  runPass(renderer, sandN, SAND_FRAG, { uMode: { value: 1 } });
  targets.push(sandN);

  // caustics: splat N² photons into a float accumulation target, then normalise into a mip-mapped target
  const csize = 256;
  const acc = new THREE.WebGLRenderTarget(csize, csize, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
  });
  const n = lowSpec ? 384 : 640;
  const pts = new THREE.BufferGeometry();
  pts.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * n * 3), 3));
  pts.setDrawRange(0, n * n);
  const pmat = new THREE.ShaderMaterial({
    vertexShader: CAUSTIC_VERT,
    fragmentShader: CAUSTIC_FRAG,
    uniforms: { uN: { value: n }, uDepth: { value: 1.0 } },
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  });
  const points = new THREE.Points(pts, pmat);
  points.frustumCulled = false;
  const cam = new THREE.Camera();
  const oldClear = renderer.getClearColor(new THREE.Color());
  const oldAlpha = renderer.getClearAlpha();
  renderer.setRenderTarget(acc);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, false, false);
  renderer.render(points, cam);
  renderer.setClearColor(oldClear, oldAlpha);
  const caustics = makeTarget(csize, { name: 'env.caustics' });
  const mean = (n * n) / (csize * csize);
  runPass(renderer, caustics, CAUSTIC_FINISH, {
    uSrc: { value: acc.texture },
    uMean: { value: mean },
    uTexel: { value: new THREE.Vector2(1 / csize, 1 / csize) },
  });
  targets.push(caustics);
  acc.dispose();
  pts.dispose();
  pmat.dispose();

  renderer.setRenderTarget(prev);
  return {
    waterNormal: water.texture,
    foam: foam.texture,
    caustics: caustics.texture,
    weather: weather.texture,
    sand: sand.texture,
    sandNormal: sandN.texture,
    dispose() {
      for (const t of targets) t.dispose();
    },
  };
}
