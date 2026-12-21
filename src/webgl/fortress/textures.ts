/**
 * Procedural, tileable surface textures for the fortresses, generated on the GPU once per renderer
 * (two full-screen passes per surface: albedo+height, then normal+roughness+cavity derived from height).
 *
 *   A texture (RGBA8, linear): rgb = albedo multiplier (0.5 ≙ ×1.0), a = height 0..1
 *   B texture (RGBA8, linear): rg = tangent-space normal xy (0.5 ≙ 0), b = roughness multiplier (0.5 ≙ ×1.0),
 *                              a = cavity / micro occlusion (1 = open)
 *
 * Surfaces: rock (sedimentary, fractured, lichen), concrete (board-formed, tie holes, streaks),
 * metal (painted plates, welds, rust streaks / chips in a), ground (grass, dry tufts, soil).
 * Shared by both fortresses and the scenery (reference counted).
 */
import * as THREE from 'three';

export type SurfaceName = 'rock' | 'concrete' | 'metal' | 'ground';
export interface SurfaceTex {
  a: THREE.Texture;
  b: THREE.Texture;
}
export type FortressTextures = Record<SurfaceName, SurfaceTex>;

const COMMON = /* glsl */ `
precision highp float;
precision highp int;
varying vec2 vUv;
uniform float uSeed;

uint ihash(uint x) {
  x ^= x >> 16; x *= 0x7feb352dU; x ^= x >> 15; x *= 0x846ca68bU; x ^= x >> 16;
  return x;
}
uint hash3(int x, int y, int s) {
  return ihash(uint(x) * 1597334677U ^ ihash(uint(y) * 3812015801U ^ uint(s) * 2654435769U));
}
float rnd(int x, int y, int s) { return float(hash3(x, y, s) & 0xffffffU) / 16777216.0; }
vec2 grad(ivec2 c, int P, int s) {
  c = ((c % P) + P) % P;
  float a = rnd(c.x, c.y, s) * 6.2831853;
  return vec2(cos(a), sin(a));
}
// periodic gradient noise, p in lattice units, period P cells, output ~[-1,1]
float gnoise(vec2 p, int P, int s) {
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(grad(i, P, s), f);
  float b = dot(grad(i + ivec2(1, 0), P, s), f - vec2(1.0, 0.0));
  float c = dot(grad(i + ivec2(0, 1), P, s), f - vec2(0.0, 1.0));
  float d = dot(grad(i + ivec2(1, 1), P, s), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.414;
}
// tile-space fbm (uv in [0,1)), base period P0 cells
float fbm(vec2 uv, int P0, int oct, float gain, int s) {
  float sum = 0.0, amp = 1.0, norm = 0.0;
  int P = P0;
  for (int o = 0; o < 9; o++) {
    if (o >= oct) break;
    sum += amp * gnoise(uv * float(P), P, s + o * 131);
    norm += amp;
    amp *= gain;
    P *= 2;
  }
  return sum / norm;
}
float ridged(vec2 uv, int P0, int oct, float gain, int s) {
  float sum = 0.0, amp = 1.0, norm = 0.0;
  int P = P0;
  for (int o = 0; o < 8; o++) {
    if (o >= oct) break;
    float r = 1.0 - abs(gnoise(uv * float(P), P, s + o * 71));
    sum += amp * r * r;
    norm += amp;
    amp *= gain;
    P *= 2;
  }
  return sum / norm;
}
// periodic worley: returns (F1, F2, cell hash 0..1)
vec3 worley(vec2 uv, int N, int s) {
  vec2 p = uv * float(N);
  ivec2 i = ivec2(floor(p));
  float f1 = 9.0, f2 = 9.0, id = 0.0;
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      ivec2 c = i + ivec2(dx, dy);
      ivec2 w = ((c % N) + N) % N;
      vec2 o = vec2(rnd(w.x, w.y, s), rnd(w.x, w.y, s + 7));
      float d = length(vec2(c) + o - p);
      if (d < f1) { f2 = f1; f1 = d; id = rnd(w.x, w.y, s + 13); }
      else if (d < f2) { f2 = d; }
    }
  }
  return vec3(f1, f2, id);
}
float sat(float x) { return clamp(x, 0.0, 1.0); }
`;

// ─────────────────────────────────────────────────────────────── pass A shaders (albedo + height)

const ROCK_A = /* glsl */ `
void main() {
  vec2 uv = vUv;
  vec2 w = vec2(fbm(uv, 3, 4, 0.5, 11), fbm(uv + 0.37, 3, 4, 0.5, 12));
  vec2 q = uv + w * 0.06;
  // tafoni / solution hollows (smooth Worley depressions at two scales, only some cells)
  vec3 t1 = worley(q, 6, 21);
  float hollow = smoothstep(0.6, 0.0, t1.x) * smoothstep(0.55, 0.75, t1.z);
  vec3 t2 = worley(q + 0.21, 17, 23);
  float pits = smoothstep(0.42, 0.0, t2.x) * smoothstep(0.5, 0.7, t2.z);
  // fractures: thin curvy lines along zero crossings of warped noise, discontinuous
  float fr1 = 1.0 - abs(gnoise(q * 5.0, 5, 31));
  float fr2 = 1.0 - abs(gnoise((q + w * 0.05) * 11.0, 11, 37));
  float frMask = smoothstep(0.08, 0.4, fbm(uv, 3, 2, 0.5, 33));
  float frac = max(smoothstep(0.975, 0.997, fr1) * frMask, smoothstep(0.982, 0.998, fr2) * frMask * 0.5);
  // bedding: subtle, wavy, discontinuous, irregular spacing
  float lv = q.y * 9.0 + fbm(vec2(uv.x, uv.y * 0.3), 4, 3, 0.5, 41) * 1.4;
  float bedN = sin(lv * 6.2831853) * 0.5 + 0.5;
  float bed = smoothstep(0.88, 0.99, bedN) * smoothstep(-0.2, 0.35, gnoise(uv * 6.0, 6, 43));
  float lumps = fbm(uv, 4, 6, 0.52, 51);
  float grain = fbm(uv, 64, 3, 0.55, 63);
  float h = 0.5 + lumps * 0.32 + grain * 0.07 - hollow * 0.22 - pits * 0.09 - frac * 0.1 - bed * 0.05 + bedN * 0.02;
  float tone = 1.0 + fbm(uv, 5, 4, 0.5, 71) * 0.18 + lumps * 0.1 - hollow * 0.1;
  vec3 col = vec3(tone);
  float warm = fbm(uv, 3, 3, 0.5, 81);
  col *= mix(vec3(0.93, 0.97, 1.04), vec3(1.08, 1.0, 0.88), sat(warm * 1.3 + 0.5));
  col *= 1.0 + grain * 0.1 + fbm(uv, 128, 2, 0.5, 91) * 0.06 + (bedN - 0.5) * 0.04;
  // lichen: pale grey-green crusts and a few orange rosettes, off the cracks and hollows
  float lich = smoothstep(0.22, 0.45, fbm(uv, 9, 5, 0.55, 101)) * (1.0 - frac) * (1.0 - hollow);
  float lichSpots = smoothstep(0.55, 0.75, fbm(uv, 24, 3, 0.6, 111)) * lich;
  col = mix(col, col * vec3(1.14, 1.17, 1.06) + 0.035, lich * 0.5);
  float orange = smoothstep(0.64, 0.82, fbm(uv, 17, 3, 0.55, 121)) * lich;
  col = mix(col, vec3(1.3, 1.03, 0.55), orange * 0.4);
  col = mix(col, col * 0.66, lichSpots * 0.3);
  col *= 1.0 - frac * 0.16 - pits * 0.22 - bed * 0.1 - hollow * 0.12;
  col *= 0.88 + 0.24 * sat(h);
  gl_FragColor = vec4(col * 0.5, sat(h));
}
`;

const CONCRETE_A = /* glsl */ `
void main() {
  vec2 uv = vUv;
  // board formwork: 12 boards per tile vertically, boards staggered in length
  float bv = uv.y * 12.0;
  float bi = floor(bv);
  float bf = fract(bv);
  float seam = 1.0 - smoothstep(0.0, 0.045, min(bf, 1.0 - bf));
  float boardLen = 3.0;
  float bu = uv.x * boardLen + rnd(int(bi), 3, 7) ;
  float buf = fract(bu);
  float buttSeam = 1.0 - smoothstep(0.0, 0.012, min(buf, 1.0 - buf));
  float boardTone = (rnd(int(bi), int(floor(bu)), 9) - 0.5) * 0.07;
  // wood grain imprint along the boards
  float grain = gnoise(vec2(uv.x * 6.0, uv.y * 12.0 * 9.0 + fbm(uv, 4, 2, 0.5, 5) * 3.0), 6, 17) * 0.5
              + gnoise(vec2(uv.x * 12.0, uv.y * 12.0 * 21.0), 12, 19) * 0.25;
  // tie holes: 4 x 4 grid, offset
  vec2 tg = uv * vec2(4.0, 4.0) + vec2(0.5, 0.5 / 12.0 * 6.0);
  vec2 tf = fract(tg) - 0.5;
  float tie = 1.0 - smoothstep(0.012, 0.022, length(tf * vec2(1.0, 1.0)));
  // aggregate & pores
  float agg = fbm(uv, 96, 3, 0.6, 23);
  float pores = smoothstep(0.55, 0.7, fbm(uv, 160, 2, 0.5, 29));
  // spalls / chips
  vec3 sp = worley(uv, 7, 31);
  float spall = smoothstep(0.16, 0.08, sp.x) * step(0.82, sp.z);
  // staining blotches + vertical run-off streaks (v = up)
  float blot = fbm(uv, 3, 5, 0.55, 37);
  float streakN = fbm(vec2(uv.x, uv.y * 0.12), 26, 3, 0.5, 43);
  float streak = smoothstep(0.1, 0.55, streakN) * (0.4 + 0.6 * sat(fbm(uv, 2, 2, 0.5, 47) + 0.5));
  float h = 0.62 + grain * 0.025 + agg * 0.04 - seam * 0.07 - buttSeam * 0.025 - tie * 0.4 - pores * 0.06 - spall * 0.28 + blot * 0.03;
  float tone = 1.0 + blot * 0.24 + boardTone * 0.6 + agg * 0.05 + fbm(uv, 9, 3, 0.5, 39) * 0.08;
  vec3 col = vec3(tone) * vec3(1.0, 0.99, 0.965);
  col *= 1.0 - streak * 0.32;
  col *= 1.0 - seam * 0.07 - tie * 0.55 - pores * 0.1;
  col = mix(col, col * vec3(1.05, 1.0, 0.92) * 1.08, spall);
  gl_FragColor = vec4(col * 0.5, sat(h));
}
`;

const METAL_A = /* glsl */ `
void main() {
  vec2 uv = vUv;
  // plates: 3 x 6 per tile with staggered rows
  vec2 pg = uv * vec2(3.0, 6.0);
  float row = floor(pg.y);
  pg.x += mod(row, 2.0) * 0.5;
  vec2 pf = fract(pg);
  float edge = min(min(pf.x, 1.0 - pf.x) / 3.0, min(pf.y, 1.0 - pf.y) / 6.0);
  float weld = 1.0 - smoothstep(0.0, 0.0035, edge);
  float plateTone = (rnd(int(floor(pg.x)), int(row), 3) - 0.5) * 0.05;
  // rivets / bolts along plate edges
  vec2 rv = fract(uv * vec2(3.0 * 8.0, 6.0)) - vec2(0.5, 0.06);
  float rivet = 1.0 - smoothstep(0.08, 0.14, length(rv * vec2(1.0, 4.0)));
  float mottling = fbm(uv, 4, 5, 0.55, 13);
  float fine = fbm(uv, 64, 3, 0.55, 17);
  float chips = smoothstep(0.42, 0.62, fbm(uv, 12, 4, 0.6, 23));
  float h = 0.55 + weld * 0.25 + rivet * 0.35 + fine * 0.02 + mottling * 0.03 - chips * 0.05;
  vec3 col = vec3(1.0 + mottling * 0.07 + plateTone + fine * 0.03);
  col *= 1.0 - weld * 0.12;
  gl_FragColor = vec4(col * 0.5, sat(h));
}
`;

const GROUND_A = /* glsl */ `
void main() {
  vec2 uv = vUv;
  float tufts = fbm(uv, 48, 4, 0.55, 11);
  float blades = gnoise(uv * vec2(220.0, 90.0), 220, 13) * 0.5 + gnoise(uv * vec2(400.0, 160.0), 400, 15) * 0.3;
  float patchN = fbm(uv, 4, 5, 0.55, 17);
  float dry = smoothstep(0.05, 0.4, fbm(uv, 6, 4, 0.55, 19));
  float soil = smoothstep(0.42, 0.6, fbm(uv, 8, 4, 0.55, 23));
  vec3 c2 = worley(uv, 18, 29);
  float stones = smoothstep(0.22, 0.12, c2.x) * step(0.88, c2.z);
  vec3 green = vec3(0.86, 1.08, 0.62);
  vec3 straw = vec3(1.22, 1.08, 0.72);
  vec3 dirt = vec3(0.86, 0.72, 0.58);
  vec3 col = mix(green, straw, dry * 0.75);
  col *= 0.86 + tufts * 0.3 + blades * 0.16 + patchN * 0.1;
  col = mix(col, dirt * (0.9 + tufts * 0.2), soil * 0.75);
  col = mix(col, vec3(1.05, 1.03, 1.0), stones);
  float h = 0.5 + tufts * 0.28 + blades * 0.1 - soil * 0.16 + stones * 0.2;
  gl_FragColor = vec4(col * 0.5, sat(h));
}
`;

// ─────────────────────────────────────────────────────────────── pass B (normal from height)

const PASS_B = /* glsl */ `
uniform sampler2D tA;
uniform float uTexel;
uniform float uStrength;
uniform float uRoughBase;
uniform float uRoughVar;
uniform int uMode; // 0 rock, 1 concrete, 2 metal, 3 ground
float H(vec2 p) { return texture2D(tA, fract(p)).a; }
// metal: rust chips + run-off streaks below seams / bolts (stored in B.a for the metal surface)
float metalRust(vec2 uv) {
  vec2 rv = fract(uv * vec2(24.0, 6.0)) - vec2(0.5, 0.06);
  float rivet = 1.0 - smoothstep(0.08, 0.14, length(rv * vec2(1.0, 4.0)));
  float chips = smoothstep(0.42, 0.62, fbm(uv, 12, 4, 0.6, 23));
  float streakN = fbm(vec2(uv.x, uv.y * 0.15), 30, 3, 0.5, 29);
  float streak = smoothstep(0.25, 0.7, streakN) * smoothstep(-0.2, 0.5, fbm(uv, 3, 2, 0.5, 31));
  return sat(chips * 0.8 + streak * 0.6 + rivet * 0.3);
}
void main() {
  vec2 uv = vUv;
  float t = uTexel;
  float hl = H(uv - vec2(t, 0.0)), hr = H(uv + vec2(t, 0.0));
  float hd = H(uv - vec2(0.0, t)), hu = H(uv + vec2(0.0, t));
  float hl2 = H(uv - vec2(2.0 * t, 0.0)), hr2 = H(uv + vec2(2.0 * t, 0.0));
  float hd2 = H(uv - vec2(0.0, 2.0 * t)), hu2 = H(uv + vec2(0.0, 2.0 * t));
  float dx = (hr - hl) * 0.66 + (hr2 - hl2) * 0.17;
  float dy = (hu - hd) * 0.66 + (hu2 - hd2) * 0.17;
  vec3 n = normalize(vec3(-dx * uStrength, -dy * uStrength, 1.0));
  vec4 a = texture2D(tA, uv);
  float h = a.a;
  // cavity: height relative to a wide neighbourhood average
  float avg = 0.0;
  for (int i = 0; i < 8; i++) {
    float ang = float(i) * 0.7853982;
    avg += H(uv + vec2(cos(ang), sin(ang)) * t * 6.0);
  }
  avg /= 8.0;
  float cav = clamp(0.75 + (h - avg) * 3.0, 0.0, 1.0);
  float lum = dot(a.rgb, vec3(0.333)) * 2.0;
  float rough = uRoughBase + (1.0 - h) * uRoughVar;
  if (uMode == 0) rough += (1.0 - lum) * 0.1;
  if (uMode == 2) { float r = metalRust(uv); rough = uRoughBase + r * 0.35 + (1.0 - h) * 0.05; cav = r; }
  gl_FragColor = vec4(n.xy * 0.5 + 0.5, clamp(rough * 0.5, 0.0, 1.0), cav);
}
`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

interface Spec {
  frag: string;
  mode: number;
  strength: number;
  roughBase: number;
  roughVar: number;
}
const SPECS: Record<SurfaceName, Spec> = {
  rock: { frag: ROCK_A, mode: 0, strength: 7.0, roughBase: 0.86, roughVar: 0.18 },
  concrete: { frag: CONCRETE_A, mode: 1, strength: 5.0, roughBase: 0.9, roughVar: 0.15 },
  metal: { frag: METAL_A, mode: 2, strength: 2.2, roughBase: 0.55, roughVar: 0.2 },
  ground: { frag: GROUND_A, mode: 3, strength: 5.0, roughBase: 0.95, roughVar: 0.06 },
};

interface CacheEntry {
  tex: FortressTextures;
  refs: number;
  targets: THREE.WebGLRenderTarget[];
}
const cache = new WeakMap<THREE.WebGLRenderer, Map<number, CacheEntry>>();

function makeTarget(size: number, renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(size, size, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()),
    colorSpace: THREE.NoColorSpace,
  });
  return rt;
}

/** Generate (or reuse) the fortress surface textures. size: 1024 / 512 / 256. */
export function acquireTextures(renderer: THREE.WebGLRenderer, size: number): FortressTextures {
  let perR = cache.get(renderer);
  if (!perR) {
    perR = new Map();
    cache.set(renderer, perR);
  }
  const hit = perR.get(size);
  if (hit) {
    hit.refs++;
    return hit.tex;
  }
  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  scene.add(quad);
  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevXr = renderer.xr.enabled;
  renderer.xr.enabled = false;
  renderer.autoClear = true;
  const targets: THREE.WebGLRenderTarget[] = [];
  const out = {} as FortressTextures;
  const passB = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: COMMON + PASS_B,
    uniforms: {
      tA: { value: null },
      uTexel: { value: 1 / size },
      uStrength: { value: 1 },
      uRoughBase: { value: 0.8 },
      uRoughVar: { value: 0.1 },
      uMode: { value: 0 },
      uSeed: { value: 0 },
    },
    depthTest: false,
    depthWrite: false,
  });
  for (const name of Object.keys(SPECS) as SurfaceName[]) {
    const spec = SPECS[name];
    const matA = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: COMMON + spec.frag,
      uniforms: { uSeed: { value: 1 } },
      depthTest: false,
      depthWrite: false,
    });
    const rtA = makeTarget(size, renderer);
    const rtB = makeTarget(size, renderer);
    quad.material = matA;
    renderer.setRenderTarget(rtA);
    renderer.render(scene, cam);
    passB.uniforms.tA.value = rtA.texture;
    passB.uniforms.uStrength.value = spec.strength * (size / 512);
    passB.uniforms.uRoughBase.value = spec.roughBase;
    passB.uniforms.uRoughVar.value = spec.roughVar;
    passB.uniforms.uMode.value = spec.mode;
    quad.material = passB;
    renderer.setRenderTarget(rtB);
    renderer.render(scene, cam);
    matA.dispose();
    rtA.texture.name = `fortress.${name}.A`;
    rtB.texture.name = `fortress.${name}.B`;
    out[name] = { a: rtA.texture, b: rtB.texture };
    targets.push(rtA, rtB);
  }
  passB.dispose();
  quad.geometry.dispose();
  renderer.setRenderTarget(prevTarget);
  renderer.autoClear = prevAutoClear;
  renderer.xr.enabled = prevXr;
  perR.set(size, { tex: out, refs: 1, targets });
  return out;
}

export function releaseTextures(renderer: THREE.WebGLRenderer, size: number): void {
  const perR = cache.get(renderer);
  const e = perR?.get(size);
  if (!perR || !e) return;
  e.refs--;
  if (e.refs <= 0) {
    for (const t of e.targets) t.dispose();
    perR.delete(size);
  }
}

export function textureSizeFor(lod: 0 | 1 | 2): number {
  return lod === 0 ? 1024 : lod === 1 ? 512 : 256;
}
