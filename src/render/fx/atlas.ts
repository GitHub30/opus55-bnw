/**
 * Procedural sprite atlas, generated on the GPU at init (no image assets).
 *
 * 8×8 cells. Final texture channels (linear data, RGBA8 + mipmaps):
 *   R,G  sprite-space normal xy (×0.5+0.5) — derived from a per-cell height field
 *   B    coverage / alpha
 *   A    aux: smoke = optical thickness, fire = temperature field, water = highlight / streak detail
 *
 * Volumetric sprites (smoke, fire puffs, dust, wisps) are ray-marched through a lumpy noise-displaced
 * density blob: alpha = 1 − exp(−τ), height = transmittance-weighted mean depth of the scattering events
 * (continuous, goes to 0 on the silhouette, so normals turn sideways at the limb like a real billow).
 * Every sprite falls to zero well inside its cell (no square borders, no mip bleeding at useful sizes).
 */
import * as THREE from 'three';

export const ATLAS_GRID = 8;

/** Frame indices (cell = row * 8 + col, row 0 at the bottom of the texture). */
export const FRAME = {
  /** 12 dense billowy smoke puffs (+4 more at smokeExtra). */
  smoke: 0,
  smokeCount: 12,
  /** 4 softer, rounder puffs (steam, haze, exhaust). */
  smokeSoft: 12,
  smokeSoftCount: 4,
  /** 4 elongated wisps (trails, dissipating smoke). */
  wisp: 16,
  wispCount: 4,
  /** 4 flame tongues (base at the bottom, rising). */
  flame: 20,
  flameCount: 4,
  /** 4 volumetric fire puffs (A = temperature field). */
  fireball: 24,
  fireballCount: 4,
  glow: 28,
  /** Front-view muzzle / flash core star. */
  core: 29,
  /** Streak along +X (head at +X) for velocity-stretched sparks / tracers. */
  spark: 30,
  ring: 31,
  /** 2 side-view muzzle flash cones pointing +X from the left edge. */
  muzzle: 32,
  muzzleCount: 2,
  /** 4 water droplet clusters. */
  spray: 34,
  sprayCount: 4,
  mist: 38,
  mistCount: 2,
  /** 2 vertical streaky water column sheets (base at the bottom). */
  column: 40,
  columnCount: 2,
  foam: 42,
  foamCount: 2,
  bubble: 44,
  bubbles: 45,
  debris: 46,
  debrisCount: 4,
  /** Tear-drop streak along +X (falling droplets). */
  droplet: 50,
  dust: 51,
  dustCount: 2,
  disc: 53,
  /** Soft filled disc with a brighter rim (pressure wave on water). */
  shock: 55,
  smokeExtra: 56,
  smokeExtraCount: 4,
} as const;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const NOISE = /* glsl */ `
uniform sampler2D uNoise;
// 3D value noise from a 2D random texture (two z-slices per fetch: G = slice k, R = slice k+1)
float vnoise(vec3 x) {
  vec3 p = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = (p.xy + vec2(37.0, 17.0) * p.z) + f.xy;
  vec2 rg = textureLod(uNoise, (uv + 0.5) / 256.0, 0.0).yx;
  return mix(rg.x, rg.y, f.z);
}
// rotation by 1.1 rad about (0.48, 0.6, 0.64): decorrelates octaves (no axis-aligned artefacts)
const mat3 OCT = mat3(0.57949, 0.72773, -0.36687, -0.41301, 0.65030, 0.63759, 0.70257, -0.21797, 0.67741);
float fbm3(vec3 p) {
  float f = 0.5 * vnoise(p); p = OCT * p * 2.03;
  f += 0.25 * vnoise(p); p = OCT * p * 2.01;
  f += 0.125 * vnoise(p);
  return f / 0.875;
}
float fbm4(vec3 p) {
  float f = 0.5 * vnoise(p); p = OCT * p * 2.03;
  f += 0.25 * vnoise(p); p = OCT * p * 2.01;
  f += 0.125 * vnoise(p); p = OCT * p * 2.02;
  f += 0.0625 * vnoise(p);
  return f / 0.9375;
}
// billowy turbulence (sum of |noise|), ~0..1
float turb3(vec3 p) {
  float f = 0.5 * abs(vnoise(p) * 2.0 - 1.0); p = OCT * p * 2.03;
  f += 0.25 * abs(vnoise(p) * 2.0 - 1.0); p = OCT * p * 2.01;
  f += 0.125 * abs(vnoise(p) * 2.0 - 1.0);
  return f / 0.875;
}
uint lowbias(uint x) {
  x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; x ^= x >> 16u;
  return x;
}
float hash12(vec2 c, float s) {
  uint h = lowbias(uint(int(c.x) + 4096) ^ lowbias(uint(int(c.y) + 4096) ^ lowbias(uint(int(s * 131.0) + 77))));
  return float(h) * (1.0 / 4294967295.0);
}
vec2 hash22(vec2 c, float s) {
  return vec2(hash12(c, s), hash12(c, s + 17.31));
}
`;

const GEN = /* glsl */ `
uniform float uGrid;
varying vec2 vUv;
${NOISE}

// ── volumetric billow: x = height (relief), y = alpha, z = optical thickness
// A cauliflower puff = smooth union of 6 random spherical lobes around a big core lobe, its surface
// displaced by low-frequency fbm (+ a little fine detail), with a soft density shell. Ray-marched
// front to back: alpha = 1 − exp(−τ); relief = depth of the τ≈1 surface (smooth lobes → soft normals).
float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}
vec4 billow(vec2 p, float seed, float R0, float lumpy, float detail, float freq, float soft, float dens) {
  float r2 = dot(p, p);
  const float RB = 0.97;
  if (r2 > RB * RB) return vec4(0.0);
  vec4 lobes[7];
  lobes[0] = vec4(0.0, -0.06, 0.0, R0 * 0.9);
  for (int k = 1; k < 7; k++) {
    float fk = float(k);
    vec2 h1 = hash22(vec2(fk, 11.0), seed);
    vec2 h2 = hash22(vec2(fk, 23.0), seed);
    float ang = (fk + h1.x * 0.8) * 1.0472;
    float rad = R0 * mix(0.55, 1.0, h1.y) * lumpy;
    // lobes ride the core's surface; upper lobes slightly larger (rising convection)
    vec3 dir = normalize(vec3(cos(ang), sin(ang) * 0.9 + 0.12, (h2.x - 0.5) * 1.3));
    float lr = R0 * mix(0.36, 0.66, h2.y * h2.y) * (1.0 + 0.15 * dir.y);
    lobes[k] = vec4(dir * rad, lr);
  }
  float zmax = sqrt(RB * RB - r2);
  const int N = 30;
  float dz = 2.0 * zmax / float(N);
  vec3 so = vec3(seed * 7.31 + 3.0, seed * 3.17 + 11.0, seed * 5.53 + 5.0);
  float tau = 0.0;
  float zs = -1.0;
  float wsum = 0.0;
  float zsum = 0.0;
  for (int i = 0; i < N; i++) {
    float z = zmax - (float(i) + 0.5) * dz;
    vec3 P = vec3(p, z);
    float d = length(P);
    if (d > RB) continue;
    float sd = length(P - lobes[0].xyz) - lobes[0].w;
    for (int k = 1; k < 7; k++) sd = smin(sd, length(P - lobes[k].xyz) - lobes[k].w, 0.09);
    // billowy surface: low-frequency fbm bulges + fine curls only at the fringe
    float n1 = fbm3(P * freq + so) - 0.5;
    float n2 = vnoise(P * freq * 3.3 + so.zxy) - 0.5;
    sd += n1 * detail + n2 * detail * 0.2;
    float rho = smoothstep(soft, -soft, sd);
    rho *= smoothstep(RB, RB - 0.12, d);
    float dtau = rho * dz * dens;
    float T = exp(-tau);
    float w = (1.0 - exp(-dtau)) * T;
    zsum += w * z;
    wsum += w;
    if (zs < -0.5 && tau + dtau > 1.0) zs = z + 0.5 * dz - dz * clamp((1.0 - tau) / max(dtau, 1e-5), 0.0, 1.0);
    tau += dtau;
    if (tau > 8.0) break;
  }
  float alpha = 1.0 - exp(-tau);
  float zm = wsum > 1e-5 ? zsum / wsum : 0.0;
  if (zs < -0.5) zs = zm;
  // relief: τ≈1 surface depth (lobes) blended with the scattering-weighted depth; 0 on the silhouette
  float dome = 1.0 - exp(-tau * 0.5);
  float lobe = 0.6 * max(zs, 0.0) + 0.4 * max(zm, 0.0);
  float h = 0.45 * dome + 0.5 * lobe * smoothstep(0.45, 0.97, alpha);
  float thick = 1.0 - exp(-tau * 0.22);
  return vec4(h, alpha, thick, 0.0);
}

// thin elongated wisp (2D): streaky fbm inside an elliptic envelope
vec4 wisp(vec2 p, float seed) {
  vec2 q = vec2(p.x, p.y * 2.6);
  float r = length(q);
  float warp = fbm3(vec3(p * 1.7, seed * 2.0)) - 0.5;
  float n = fbm4(vec3(p.x * 1.6 + warp, p.y * 5.5 + warp * 2.0, seed * 3.3));
  float env = smoothstep(1.0, 0.25, r + warp * 0.35);
  float a = env * smoothstep(0.32, 0.78, n);
  float h = (n - 0.5) * 0.12 * env + env * 0.06;
  return vec4(h, a * 0.9, a * 0.6, 0.0);
}

vec4 flame(vec2 p, float seed) {
  float y = p.y * 0.5 + 0.5;
  float warp = (fbm3(vec3(p.x * 1.2, p.y * 0.9 - seed * 1.3, seed * 2.1)) - 0.5);
  float x = p.x - warp * 0.75 * y * y;
  // body: rounded bulb at the base, tapering to a tip
  float w = 0.36 * pow(max(1.0 - y, 0.0), 0.75) * sqrt(clamp((y - 0.02) / 0.16, 0.0, 1.0)) + 0.01;
  float body = smoothstep(w, w * 0.1, abs(x));
  // tongues: vertically stretched noise eats the body from the top
  float n = fbm4(vec3(x * 3.4, p.y * 1.1 - seed * 2.7, seed * 1.7));
  float thr = 0.18 + 0.5 * y;
  float a = body * smoothstep(thr, thr + 0.22, n + 0.25 * (1.0 - y));
  a *= smoothstep(0.99, 0.84, y);
  float temp = pow(body, 1.4) * pow(max(1.0 - y, 0.0), 0.9) * (0.55 + 0.75 * n);
  return vec4(0.0, a, clamp(temp, 0.0, 1.0), 0.0);
}

vec4 glow(vec2 p) {
  float r2 = dot(p, p);
  float a = exp(-r2 * 7.0) * 0.82 + exp(-r2 * 2.4) * 0.18;
  a *= smoothstep(1.0, 0.78, sqrt(r2));
  return vec4(0.0, a, exp(-r2 * 26.0), 0.0);
}

vec4 coreStar(vec2 p, float seed) {
  float r = length(p);
  float th = atan(p.y, p.x);
  vec2 dir = vec2(cos(th), sin(th));
  float lobes = fbm3(vec3(dir * 1.6, seed * 3.0));
  float rn = 0.18 + 0.34 * lobes;
  float blob = smoothstep(rn, rn * 0.2, r);
  float streaks = pow(vnoise(vec3(dir * 7.0, seed * 5.0)), 4.0) * exp(-r * 2.6) * 0.8;
  float a = max(blob, streaks) + exp(-r * r * 34.0);
  a = clamp(a, 0.0, 1.0) * smoothstep(1.0, 0.8, r);
  return vec4(0.0, a, exp(-r * r * 16.0), 0.0);
}

vec4 spark(vec2 p) {
  float across = exp(-pow(p.y / 0.16, 2.0));
  float along = smoothstep(-1.0, 0.55, p.x) * smoothstep(1.0, 0.82, p.x);
  float a = across * along;
  float head = smoothstep(0.2, 0.85, p.x) * exp(-pow(p.y / 0.08, 2.0));
  return vec4(0.0, a, clamp(head, 0.0, 1.0), 0.0);
}

vec4 ring(vec2 p, float seed) {
  float r = length(p);
  float th = atan(p.y, p.x);
  float n = vnoise(vec3(cos(th) * 3.0, sin(th) * 3.0, seed));
  float a = exp(-pow((r - 0.8) / 0.07, 2.0)) * (0.65 + 0.35 * n);
  a += 0.16 * exp(-pow((r - 0.55) / 0.24, 2.0)) * (0.5 + 0.5 * n);
  a *= smoothstep(1.0, 0.92, r);
  return vec4(0.0, a, n, 0.0);
}

vec4 muzzle(vec2 p, float seed) {
  // origin at x = -0.85, pointing +X
  vec2 q = p - vec2(-0.85, 0.0);
  float u = q.x / 1.75;
  float n = fbm4(vec3(p * vec2(2.6, 3.4), seed * 3.0 + 1.0));
  float half_ = (0.06 + 0.42 * pow(clamp(u, 0.0, 1.0), 0.7)) * (1.0 - smoothstep(0.55, 1.0, u)) + 0.05;
  half_ *= 0.8 + 0.5 * n;
  float cone = smoothstep(half_, half_ * 0.35, abs(q.y)) * smoothstep(-0.02, 0.04, u) * smoothstep(1.0, 0.7, u + (n - 0.5) * 0.3);
  // bulbous forward fireball
  vec2 b = (q - vec2(0.75 + seed * 0.2, 0.0)) / vec2(0.5, 0.36);
  float bulb = smoothstep(1.0, 0.5, length(b) + (n - 0.5) * 0.6) * (0.6 + seed * 0.4);
  float core = exp(-dot(q, q) * 60.0);
  float a = clamp(max(max(cone, bulb), core), 0.0, 1.0);
  a *= smoothstep(1.0, 0.9, abs(p.y)) * smoothstep(1.0, 0.9, p.x);
  float temp = max(core, max(cone, bulb * 0.8) * (1.0 - 0.7 * clamp(u, 0.0, 1.0))) * (0.6 + 0.6 * n);
  return vec4(0.0, a, clamp(temp, 0.0, 1.0), 0.0);
}

vec4 spray(vec2 p, float seed) {
  float r = length(p);
  float env = smoothstep(0.92, 0.05, r + 0.3 * (fbm3(vec3(p * 2.2, seed)) - 0.5));
  float h = 0.0;
  float a = 0.0;
  float hl = 0.0;
  for (int L = 0; L < 2; L++) {
    float sc = L == 0 ? 9.0 : 19.0;
    vec2 g = p * sc;
    vec2 c0 = floor(g);
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 c = c0 + vec2(float(i), float(j));
        float sl = seed * 13.0 + float(L) * 7.0;
        vec2 rnd = hash22(c, sl);
        vec2 ctr = c + 0.2 + 0.6 * rnd;
        vec2 cl = ctr / sc;
        float envc = smoothstep(0.92, 0.1, length(cl) + 0.3 * (fbm3(vec3(cl * 2.2, seed)) - 0.5));
        float keep = step(hash12(c, sl + 3.0), envc * (L == 0 ? 0.75 : 0.95));
        float rad = mix(0.1, 0.4, hash12(c, sl + 5.0)) * keep;
        float d = length(g - ctr);
        float cap = sqrt(max(rad * rad - d * d, 0.0));
        float ad = smoothstep(rad, rad * 0.55, d) * keep;
        if (ad > a) {
          a = ad;
          h = cap / sc;
          hl = exp(-dot(g - ctr + rad * vec2(0.35, -0.35), g - ctr + rad * vec2(0.35, -0.35)) / max(rad * rad * 0.09, 1e-4)) * keep;
        }
      }
    }
  }
  float mist = env * smoothstep(0.25, 0.75, fbm4(vec3(p * 3.0, seed * 5.0))) * 0.42;
  float alpha = max(a * 0.95, mist);
  float height = max(h, mist * 0.05);
  return vec4(height * 1.6, alpha * smoothstep(1.0, 0.85, r), hl, 0.0);
}

vec4 mist(vec2 p, float seed) {
  float r = length(p);
  float n = fbm4(vec3(p * 2.3, seed * 3.7));
  float n2 = fbm3(vec3(p * 6.0, seed * 1.3));
  float env = smoothstep(0.95, 0.15, r + (n - 0.5) * 0.4);
  float a = env * smoothstep(0.2, 0.7, n * 0.75 + n2 * 0.4);
  return vec4((n - 0.5) * 0.12 + env * 0.15, a * 0.85, n2, 0.0);
}

vec4 column(vec2 p, float seed) {
  float y = p.y * 0.5 + 0.5;
  float w = mix(0.24, 0.66, pow(y, 1.25));
  float en = fbm4(vec3(p.x * 2.3, p.y * 2.6, seed * 4.1)) - 0.5;
  float body = smoothstep(w, w * 0.5, abs(p.x) + en * 0.42);
  float streak = fbm4(vec3(p.x * 8.5, p.y * 1.2 + seed, seed * 3.1));
  float a = body * smoothstep(0.18, 0.6, streak + 0.28);
  a *= smoothstep(1.0, 0.7, y + 0.25 * en) * smoothstep(0.0, 0.06, y);
  float h = sqrt(max(w * w - p.x * p.x, 0.0)) * 0.55 + streak * 0.06;
  return vec4(h, clamp(a, 0.0, 1.0), streak, 0.0);
}

vec2 worley(vec2 g, float seed) {
  vec2 c0 = floor(g);
  float f1 = 9.0;
  float f2 = 9.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 c = c0 + vec2(float(i), float(j));
      vec2 o = c + hash22(c, seed);
      float d = length(g - o);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  }
  return vec2(f1, f2);
}

vec4 foam(vec2 p, float seed) {
  float r = length(p);
  vec2 w1 = worley(p * 5.5, seed);
  vec2 w2 = worley(p * 13.0, seed + 9.0);
  float lines = smoothstep(0.16, 0.0, w1.y - w1.x) * 0.75 + smoothstep(0.12, 0.0, w2.y - w2.x) * 0.5;
  float n = fbm4(vec3(p * 3.5, seed));
  float env = smoothstep(0.95, 0.25, r + (n - 0.5) * 0.5);
  float a = clamp(lines + smoothstep(0.55, 0.9, n) * 0.6, 0.0, 1.0) * env;
  return vec4(a * 0.03, a, n, 0.0);
}

vec4 bubble(vec2 p, vec2 c, float rad) {
  vec2 d = p - c;
  float r = length(d) / rad;
  if (r > 1.0) return vec4(0.0);
  float rim = smoothstep(1.0, 0.93, r) * (0.18 + 0.82 * pow(r, 5.0));
  float hl = exp(-dot(d / rad - vec2(-0.35, 0.38), d / rad - vec2(-0.35, 0.38)) * 40.0);
  hl += 0.5 * exp(-dot(d / rad - vec2(0.42, -0.45), d / rad - vec2(0.42, -0.45)) * 70.0);
  float h = sqrt(max(1.0 - r * r, 0.0)) * rad;
  return vec4(h, max(rim, hl * 0.8), clamp(hl, 0.0, 1.0), 0.0);
}

vec4 bubbles(vec2 p, float seed) {
  vec4 best = vec4(0.0);
  for (int i = 0; i < 9; i++) {
    float fi = float(i);
    vec2 c = (hash22(vec2(fi, 3.0), seed) * 2.0 - 1.0) * 0.55;
    float rad = mix(0.08, 0.3, hash12(vec2(fi, 5.0), seed)) * (i == 0 ? 1.3 : 1.0);
    vec4 b = bubble(p, c, rad);
    if (b.y > best.y) best = b;
  }
  return best;
}

vec4 debris(vec2 p, float seed) {
  // random convex polygon (6 vertices at jittered angles / radii)
  float dmin = 9.0;
  const int K = 6;
  float a0 = hash12(vec2(seed, 1.0), 4.0) * 6.2831853;
  float sx = mix(0.75, 1.25, hash12(vec2(seed, 2.0), 4.0));
  vec2 ps = vec2(p.x / sx, p.y * sx);
  for (int i = 0; i < K; i++) {
    float fi = float(i);
    float ang0 = a0 + (fi + 0.35 * (hash12(vec2(fi, seed), 6.0) - 0.5)) * 6.2831853 / float(K);
    float ang1 = a0 + (fi + 1.0 + 0.35 * (hash12(vec2(mod(fi + 1.0, float(K)), seed), 6.0) - 0.5)) * 6.2831853 / float(K);
    float r0 = mix(0.38, 0.62, hash12(vec2(fi, seed), 9.0));
    float r1 = mix(0.38, 0.62, hash12(vec2(mod(fi + 1.0, float(K)), seed), 9.0));
    vec2 v0 = r0 * vec2(cos(ang0), sin(ang0));
    vec2 v1 = r1 * vec2(cos(ang1), sin(ang1));
    vec2 e = normalize(v1 - v0);
    vec2 nrm = vec2(e.y, -e.x);
    float sd = dot(v0 - ps, nrm);
    dmin = min(dmin, sd);
  }
  dmin += (vnoise(vec3(p * 14.0, seed)) - 0.5) * 0.025;
  float a = smoothstep(-0.008, 0.008, dmin);
  vec2 slope = (hash22(vec2(seed, 5.0), 3.0) - 0.5) * 0.6;
  float bevel = clamp(dmin * 4.0, 0.0, 1.0);
  float h = bevel * 0.12 + dot(p, slope) * 0.2 * bevel + (vnoise(vec3(p * 20.0, seed)) - 0.5) * 0.01;
  float detail = vnoise(vec3(p * 7.0, seed * 3.0)) * 0.7 + 0.3 * vnoise(vec3(p * 23.0, seed));
  return vec4(h * a, a, detail, 0.0);
}

vec4 droplet(vec2 p) {
  float x = p.x * 0.5 + 0.5;
  float wid = mix(0.02, 0.26, pow(x, 2.2));
  float a = exp(-pow(p.y / wid, 2.0)) * smoothstep(0.0, 0.25, x) * smoothstep(1.0, 0.78, x);
  float h = sqrt(max(wid * wid - p.y * p.y, 0.0));
  return vec4(h, a, smoothstep(0.6, 0.85, x), 0.0);
}

vec4 disc(vec2 p) {
  float r = length(p);
  float a = smoothstep(0.92, 0.55, r);
  return vec4(sqrt(max(0.8 - r * r, 0.0)) * 0.3, a, 1.0 - r, 0.0);
}

vec4 shock(vec2 p, float seed) {
  float r = length(p);
  float th = atan(p.y, p.x);
  float n = vnoise(vec3(cos(th) * 4.0, sin(th) * 4.0, seed));
  float a = smoothstep(1.0, 0.86, r) * (0.18 + 0.82 * smoothstep(0.55, 0.9, r)) * (0.75 + 0.25 * n);
  return vec4(0.0, a, n, 0.0);
}

void main() {
  vec2 g = vUv * uGrid;
  vec2 cell = floor(g);
  vec2 p = (g - cell) * 2.0 - 1.0;
  float f = cell.y * uGrid + cell.x;
  vec4 o = vec4(0.0);
  if (f < 12.0) {
    o = billow(p, f, 0.54, 1.0, 0.24, 2.4, 0.11, 6.5);
  } else if (f < 16.0) {
    o = billow(p, f, 0.56, 0.75, 0.22, 1.8, 0.18, 3.6);
  } else if (f < 20.0) {
    o = wisp(p, f);
  } else if (f < 24.0) {
    o = flame(p, f);
  } else if (f < 28.0) {
    o = billow(p, f, 0.54, 1.0, 0.24, 2.6, 0.1, 7.0);
    float t = fbm4(vec3(p * 4.2, o.x * 4.0 + f * 1.7));
    o.z = clamp(pow(o.z, 0.75) * (0.35 + 1.0 * t), 0.0, 1.0);
  } else if (f < 29.0) {
    o = glow(p);
  } else if (f < 30.0) {
    o = coreStar(p, f);
  } else if (f < 31.0) {
    o = spark(p);
  } else if (f < 32.0) {
    o = ring(p, f);
  } else if (f < 34.0) {
    o = muzzle(p, f - 32.0);
  } else if (f < 38.0) {
    o = spray(p, f);
  } else if (f < 40.0) {
    o = mist(p, f);
  } else if (f < 42.0) {
    o = column(p, f);
  } else if (f < 44.0) {
    o = foam(p, f);
  } else if (f < 45.0) {
    o = bubble(p, vec2(0.0), 0.82);
  } else if (f < 46.0) {
    o = bubbles(p, f);
  } else if (f < 50.0) {
    o = debris(p, f);
  } else if (f < 51.0) {
    o = droplet(p);
  } else if (f < 53.0) {
    o = billow(p, f, 0.5, 0.9, 0.3, 3.2, 0.12, 4.5);
  } else if (f < 54.0) {
    o = disc(p);
  } else if (f < 55.0) {
    o = vec4(0.0);
  } else if (f < 56.0) {
    o = shock(p, f);
  } else if (f < 60.0) {
    o = billow(p, f + 40.0, 0.52, 1.1, 0.24, 2.4, 0.11, 6.5);
  }
  gl_FragColor = o;
}
`;

const PACK = /* glsl */ `
uniform sampler2D uRaw;
uniform vec2 uTexel;
uniform float uLocalPerTexel;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(uRaw, vUv);
  // gradient at two scales (fine + ~2.5% of the cell) for smooth yet detailed relief
  float d = 1.5;
  float D = max(1.5, 0.025 / uLocalPerTexel);
  float hl = texture2D(uRaw, vUv - vec2(uTexel.x * d, 0.0)).r;
  float hr = texture2D(uRaw, vUv + vec2(uTexel.x * d, 0.0)).r;
  float hd = texture2D(uRaw, vUv - vec2(0.0, uTexel.y * d)).r;
  float hu = texture2D(uRaw, vUv + vec2(0.0, uTexel.y * d)).r;
  float Hl = texture2D(uRaw, vUv - vec2(uTexel.x * D, 0.0)).r;
  float Hr = texture2D(uRaw, vUv + vec2(uTexel.x * D, 0.0)).r;
  float Hd = texture2D(uRaw, vUv - vec2(0.0, uTexel.y * D)).r;
  float Hu = texture2D(uRaw, vUv + vec2(0.0, uTexel.y * D)).r;
  vec2 grad = 0.35 * vec2(hr - hl, hu - hd) / (2.0 * d * uLocalPerTexel) + 0.65 * vec2(Hr - Hl, Hu - Hd) / (2.0 * D * uLocalPerTexel);
  vec3 n = normalize(vec3(-grad, 1.0));
  gl_FragColor = vec4(n.xy * 0.5 + 0.5, clamp(c.g, 0.0, 1.0), clamp(c.b, 0.0, 1.0));
}
`;

/** 256² random table for the texture-based value noise (G = H(t), R = H(t + (37,17))). */
export function createNoiseTexture(seed = 1337): THREE.DataTexture {
  const N = 256;
  const h = new Uint8Array(N * N);
  let s = seed >>> 0;
  for (let i = 0; i < h.length; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    h[i] = ((t ^ (t >>> 14)) >>> 0) & 255;
  }
  const data = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = (y * N + x) * 4;
      data[i] = h[((y + 17) & 255) * N + ((x + 37) & 255)];
      data[i + 1] = h[y * N + x];
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export interface SpriteAtlas {
  texture: THREE.Texture;
  size: number;
  dispose(): void;
}

/** Render the atlas (two passes) and return the packed, mip-mapped texture. */
export function createSpriteAtlas(renderer: THREE.WebGLRenderer, size: number): SpriteAtlas {
  const noise = createNoiseTexture();
  const raw = new THREE.WebGLRenderTarget(size, size, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  });
  raw.texture.colorSpace = THREE.NoColorSpace;
  const packed = new THREE.WebGLRenderTarget(size, size, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    depthBuffer: false,
    stencilBuffer: false,
    anisotropy: 4,
  });
  packed.texture.colorSpace = THREE.NoColorSpace;
  packed.texture.name = 'fx.atlas';

  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  tri.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
  const genMat = new THREE.ShaderMaterial({
    name: 'fx.atlasGen',
    vertexShader: VERT,
    fragmentShader: GEN,
    uniforms: { uNoise: { value: noise }, uGrid: { value: ATLAS_GRID } },
    depthTest: false,
    depthWrite: false,
  });
  const packMat = new THREE.ShaderMaterial({
    name: 'fx.atlasPack',
    vertexShader: VERT,
    fragmentShader: PACK,
    uniforms: {
      uRaw: { value: raw.texture },
      uTexel: { value: new THREE.Vector2(1 / size, 1 / size) },
      uLocalPerTexel: { value: (2 * ATLAS_GRID) / size },
    },
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(tri, genMat);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevXr = renderer.xr.enabled;
  renderer.xr.enabled = false;
  renderer.autoClear = true;
  renderer.setRenderTarget(raw);
  renderer.render(scene, cam);
  mesh.material = packMat;
  renderer.setRenderTarget(packed);
  renderer.render(scene, cam);
  renderer.setRenderTarget(prevTarget);
  renderer.autoClear = prevAutoClear;
  renderer.xr.enabled = prevXr;

  tri.dispose();
  genMat.dispose();
  packMat.dispose();
  raw.dispose();
  noise.dispose();

  return {
    texture: packed.texture,
    size,
    dispose() {
      packed.dispose();
    },
  };
}
