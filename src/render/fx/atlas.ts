/**
 * Procedural sprite atlas, generated on the GPU at init (no image assets): two FullscreenPasses recorded
 * into the renderer's encoder (raw generation into rgba16float, then normal packing into rgba8unorm) and a
 * GPU mip chain.
 *
 * 8×8 cells. Final texture channels (linear data, RGBA8 + mipmaps + anisotropy):
 *   R,G  sprite-space normal xy (×0.5+0.5) — derived from a per-cell height field
 *   B    coverage / alpha
 *   A    aux: smoke = optical thickness, fire = temperature field, water = highlight / streak detail
 *
 * Cell (col, row) holds frame row·8 + col with row 0 at the TOP of the texture (render-target convention);
 * inside a cell the sprite's local +y points up (toward row 0). The particle / sprite shaders use the same
 * mapping, so frame indices are unchanged from the previous renderer.
 *
 * Volumetric sprites (smoke, fire puffs, dust, wisps) are ray-marched through a lumpy noise-displaced
 * density blob: alpha = 1 − exp(−τ), height = transmittance-weighted mean depth of the scattering events
 * (continuous, goes to 0 on the silhouette, so normals turn sideways at the limb like a real billow).
 * Every sprite falls to zero well inside its cell (no square borders, no mip bleeding at useful sizes).
 */
import {
  DataTexture,
  FullscreenPass,
  LinearFilter,
  RGBAFormat,
  RenderTarget,
  RepeatWrapping,
  UnsignedByteType,
} from '../../gpu';
import type { Renderer, Texture } from '../../gpu';
import { ATLAS_GRID } from './shaders';

export { ATLAS_GRID };

/** Frame indices (cell = row * 8 + col). */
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

const NOISE = /* wgsl */ `
// 3D value noise from a 2D random texture (two z-slices per fetch: G = slice k, R = slice k+1)
fn vnoise(x: vec3f) -> f32 {
  let p = floor(x);
  var f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  let uv = (p.xy + vec2f(37.0, 17.0) * p.z) + f.xy;
  let rg = textureSampleLevel(noiseTex, noiseTex_s, (uv + 0.5) / 256.0, 0.0).yx;
  return mix(rg.x, rg.y, f.z);
}
// rotation by 1.1 rad about (0.48, 0.6, 0.64): decorrelates octaves (no axis-aligned artefacts)
const OCT = mat3x3f(0.57949, 0.72773, -0.36687, -0.41301, 0.65030, 0.63759, 0.70257, -0.21797, 0.67741);
fn fbm3(p0: vec3f) -> f32 {
  var p = p0;
  var f = 0.5 * vnoise(p); p = OCT * p * 2.03;
  f += 0.25 * vnoise(p); p = OCT * p * 2.01;
  f += 0.125 * vnoise(p);
  return f / 0.875;
}
fn fbm4(p0: vec3f) -> f32 {
  var p = p0;
  var f = 0.5 * vnoise(p); p = OCT * p * 2.03;
  f += 0.25 * vnoise(p); p = OCT * p * 2.01;
  f += 0.125 * vnoise(p); p = OCT * p * 2.02;
  f += 0.0625 * vnoise(p);
  return f / 0.9375;
}
fn lowbias(x0: u32) -> u32 {
  var x = x0;
  x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; x ^= x >> 16u;
  return x;
}
fn hash12(c: vec2f, s: f32) -> f32 {
  let h = lowbias(u32(i32(c.x) + 4096) ^ lowbias(u32(i32(c.y) + 4096) ^ lowbias(u32(i32(s * 131.0) + 77))));
  return f32(h) * (1.0 / 4294967295.0);
}
fn hash22(c: vec2f, s: f32) -> vec2f {
  return vec2f(hash12(c, s), hash12(c, s + 17.31));
}
fn fmodf(x: f32, y: f32) -> f32 { return x - y * floor(x / y); }
fn sq(x: f32) -> f32 { return x * x; }
`;

const GEN = /* wgsl */ `
${NOISE}

// ── volumetric billow: x = height (relief), y = alpha, z = optical thickness
// A cauliflower puff = smooth union of 6 random spherical lobes around a big core lobe, its surface
// displaced by low-frequency fbm (+ a little fine detail), with a soft density shell. Ray-marched
// front to back: alpha = 1 − exp(−τ); relief = depth of the τ≈1 surface (smooth lobes → soft normals).
fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}
fn billow(p: vec2f, seed: f32, R0: f32, lumpy: f32, detail: f32, freq: f32, soft: f32, dens: f32) -> vec4f {
  let r2 = dot(p, p);
  let RB = 0.97;
  if (r2 > RB * RB) { return vec4f(0.0); }
  var lobes: array<vec4f, 7>;
  lobes[0] = vec4f(0.0, -0.06, 0.0, R0 * 0.9);
  for (var k = 1; k < 7; k++) {
    let fk = f32(k);
    let h1 = hash22(vec2f(fk, 11.0), seed);
    let h2 = hash22(vec2f(fk, 23.0), seed);
    let ang = (fk + h1.x * 0.8) * 1.0472;
    let rad = R0 * mix(0.55, 1.0, h1.y) * lumpy;
    // lobes ride the core's surface; upper lobes slightly larger (rising convection)
    let dir = normalize(vec3f(cos(ang), sin(ang) * 0.9 + 0.12, (h2.x - 0.5) * 1.3));
    let lr = R0 * mix(0.36, 0.66, h2.y * h2.y) * (1.0 + 0.15 * dir.y);
    lobes[k] = vec4f(dir * rad, lr);
  }
  let zmax = sqrt(RB * RB - r2);
  let N = 30;
  let dz = 2.0 * zmax / f32(N);
  let so = vec3f(seed * 7.31 + 3.0, seed * 3.17 + 11.0, seed * 5.53 + 5.0);
  var tau = 0.0;
  var zs = -1.0;
  var wsum = 0.0;
  var zsum = 0.0;
  for (var i = 0; i < N; i++) {
    let z = zmax - (f32(i) + 0.5) * dz;
    let P = vec3f(p, z);
    let d = length(P);
    if (d > RB) { continue; }
    var sd = length(P - lobes[0].xyz) - lobes[0].w;
    for (var k = 1; k < 7; k++) { sd = smin(sd, length(P - lobes[k].xyz) - lobes[k].w, 0.09); }
    // billowy surface: low-frequency fbm bulges + fine curls only at the fringe
    let n1 = fbm3(P * freq + so) - 0.5;
    let n2 = vnoise(P * freq * 3.3 + so.zxy) - 0.5;
    sd += n1 * detail + n2 * detail * 0.2;
    var rho = smoothstep(soft, -soft, sd);
    rho *= smoothstep(RB, RB - 0.12, d);
    let dtau = rho * dz * dens;
    let T = exp(-tau);
    let w = (1.0 - exp(-dtau)) * T;
    zsum += w * z;
    wsum += w;
    if (zs < -0.5 && tau + dtau > 1.0) { zs = z + 0.5 * dz - dz * clamp((1.0 - tau) / max(dtau, 1e-5), 0.0, 1.0); }
    tau += dtau;
    if (tau > 8.0) { break; }
  }
  let alpha = 1.0 - exp(-tau);
  var zm = 0.0;
  if (wsum > 1e-5) { zm = zsum / wsum; }
  if (zs < -0.5) { zs = zm; }
  // relief: τ≈1 surface depth (lobes) blended with the scattering-weighted depth; 0 on the silhouette
  let dome = 1.0 - exp(-tau * 0.5);
  let lobe = 0.6 * max(zs, 0.0) + 0.4 * max(zm, 0.0);
  let h = 0.45 * dome + 0.5 * lobe * smoothstep(0.45, 0.97, alpha);
  let thick = 1.0 - exp(-tau * 0.22);
  return vec4f(h, alpha, thick, 0.0);
}

// thin elongated wisp (2D): streaky fbm inside an elliptic envelope
fn wisp(p: vec2f, seed: f32) -> vec4f {
  let q = vec2f(p.x, p.y * 2.6);
  let r = length(q);
  let warp = fbm3(vec3f(p * 1.7, seed * 2.0)) - 0.5;
  let n = fbm4(vec3f(p.x * 1.6 + warp, p.y * 5.5 + warp * 2.0, seed * 3.3));
  let env = smoothstep(1.0, 0.25, r + warp * 0.35);
  let a = env * smoothstep(0.32, 0.78, n);
  let h = (n - 0.5) * 0.12 * env + env * 0.06;
  return vec4f(h, a * 0.9, a * 0.6, 0.0);
}

fn flame(p: vec2f, seed: f32) -> vec4f {
  let y = p.y * 0.5 + 0.5;
  let warp = fbm3(vec3f(p.x * 1.2, p.y * 0.9 - seed * 1.3, seed * 2.1)) - 0.5;
  let x = p.x - warp * 0.75 * y * y;
  // body: rounded bulb at the base, tapering to a tip
  let w = 0.36 * pow(max(1.0 - y, 0.0), 0.75) * sqrt(clamp((y - 0.02) / 0.16, 0.0, 1.0)) + 0.01;
  let body = smoothstep(w, w * 0.1, abs(x));
  // tongues: vertically stretched noise eats the body from the top
  let n = fbm4(vec3f(x * 3.4, p.y * 1.1 - seed * 2.7, seed * 1.7));
  let thr = 0.18 + 0.5 * y;
  var a = body * smoothstep(thr, thr + 0.22, n + 0.25 * (1.0 - y));
  a *= smoothstep(0.99, 0.84, y);
  let temp = pow(body, 1.4) * pow(max(1.0 - y, 0.0), 0.9) * (0.55 + 0.75 * n);
  return vec4f(0.0, a, clamp(temp, 0.0, 1.0), 0.0);
}

fn glow(p: vec2f) -> vec4f {
  let r2 = dot(p, p);
  var a = exp(-r2 * 7.0) * 0.82 + exp(-r2 * 2.4) * 0.18;
  a *= smoothstep(1.0, 0.78, sqrt(r2));
  return vec4f(0.0, a, exp(-r2 * 26.0), 0.0);
}

fn coreStar(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let th = atan2(p.y, p.x);
  let dir = vec2f(cos(th), sin(th));
  let lobes = fbm3(vec3f(dir * 1.6, seed * 3.0));
  let rn = 0.18 + 0.34 * lobes;
  let blob = smoothstep(rn, rn * 0.2, r);
  let streaks = pow(vnoise(vec3f(dir * 7.0, seed * 5.0)), 4.0) * exp(-r * 2.6) * 0.8;
  var a = max(blob, streaks) + exp(-r * r * 34.0);
  a = clamp(a, 0.0, 1.0) * smoothstep(1.0, 0.8, r);
  return vec4f(0.0, a, exp(-r * r * 16.0), 0.0);
}

fn spark(p: vec2f) -> vec4f {
  let across = exp(-sq(p.y / 0.16));
  let along = smoothstep(-1.0, 0.55, p.x) * smoothstep(1.0, 0.82, p.x);
  let a = across * along;
  let head = smoothstep(0.2, 0.85, p.x) * exp(-sq(p.y / 0.08));
  return vec4f(0.0, a, clamp(head, 0.0, 1.0), 0.0);
}

fn ringSprite(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let th = atan2(p.y, p.x);
  let n = vnoise(vec3f(cos(th) * 3.0, sin(th) * 3.0, seed));
  var a = exp(-sq((r - 0.8) / 0.07)) * (0.65 + 0.35 * n);
  a += 0.16 * exp(-sq((r - 0.55) / 0.24)) * (0.5 + 0.5 * n);
  a *= smoothstep(1.0, 0.92, r);
  return vec4f(0.0, a, n, 0.0);
}

fn muzzle(p: vec2f, seed: f32) -> vec4f {
  // origin at x = -0.85, pointing +X
  let q = p - vec2f(-0.85, 0.0);
  let u = q.x / 1.75;
  let n = fbm4(vec3f(p * vec2f(2.6, 3.4), seed * 3.0 + 1.0));
  var hw = (0.06 + 0.42 * pow(clamp(u, 0.0, 1.0), 0.7)) * (1.0 - smoothstep(0.55, 1.0, u)) + 0.05;
  hw *= 0.8 + 0.5 * n;
  let cone = smoothstep(hw, hw * 0.35, abs(q.y)) * smoothstep(-0.02, 0.04, u) * smoothstep(1.0, 0.7, u + (n - 0.5) * 0.3);
  // bulbous forward fireball
  let b = (q - vec2f(0.75 + seed * 0.2, 0.0)) / vec2f(0.5, 0.36);
  let bulb = smoothstep(1.0, 0.5, length(b) + (n - 0.5) * 0.6) * (0.6 + seed * 0.4);
  let core = exp(-dot(q, q) * 60.0);
  var a = clamp(max(max(cone, bulb), core), 0.0, 1.0);
  a *= smoothstep(1.0, 0.9, abs(p.y)) * smoothstep(1.0, 0.9, p.x);
  let temp = max(core, max(cone, bulb * 0.8) * (1.0 - 0.7 * clamp(u, 0.0, 1.0))) * (0.6 + 0.6 * n);
  return vec4f(0.0, a, clamp(temp, 0.0, 1.0), 0.0);
}

fn spray(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let env = smoothstep(0.92, 0.05, r + 0.3 * (fbm3(vec3f(p * 2.2, seed)) - 0.5));
  var h = 0.0;
  var a = 0.0;
  var hl = 0.0;
  for (var L = 0; L < 2; L++) {
    let sc = select(19.0, 9.0, L == 0);
    let g = p * sc;
    let c0 = floor(g);
    for (var j = -1; j <= 1; j++) {
      for (var i = -1; i <= 1; i++) {
        let c = c0 + vec2f(f32(i), f32(j));
        let sl = seed * 13.0 + f32(L) * 7.0;
        let rnd = hash22(c, sl);
        let ctr = c + 0.2 + 0.6 * rnd;
        let cl = ctr / sc;
        let envc = smoothstep(0.92, 0.1, length(cl) + 0.3 * (fbm3(vec3f(cl * 2.2, seed)) - 0.5));
        let keep = step(hash12(c, sl + 3.0), envc * select(0.95, 0.75, L == 0));
        let rad = mix(0.1, 0.4, hash12(c, sl + 5.0)) * keep;
        let d = length(g - ctr);
        let cap = sqrt(max(rad * rad - d * d, 0.0));
        let ad = smoothstep(rad, rad * 0.55, d) * keep;
        if (ad > a) {
          a = ad;
          h = cap / sc;
          let o = g - ctr + rad * vec2f(0.35, -0.35);
          hl = exp(-dot(o, o) / max(rad * rad * 0.09, 1e-4)) * keep;
        }
      }
    }
  }
  let mist = env * smoothstep(0.25, 0.75, fbm4(vec3f(p * 3.0, seed * 5.0))) * 0.42;
  let alpha = max(a * 0.95, mist);
  let height = max(h, mist * 0.05);
  return vec4f(height * 1.6, alpha * smoothstep(1.0, 0.85, r), hl, 0.0);
}

fn mistSprite(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let n = fbm4(vec3f(p * 2.3, seed * 3.7));
  let n2 = fbm3(vec3f(p * 6.0, seed * 1.3));
  let env = smoothstep(0.95, 0.15, r + (n - 0.5) * 0.4);
  let a = env * smoothstep(0.2, 0.7, n * 0.75 + n2 * 0.4);
  return vec4f((n - 0.5) * 0.12 + env * 0.15, a * 0.85, n2, 0.0);
}

fn column(p: vec2f, seed: f32) -> vec4f {
  let y = p.y * 0.5 + 0.5;
  let w = mix(0.24, 0.66, pow(y, 1.25));
  let en = fbm4(vec3f(p.x * 2.3, p.y * 2.6, seed * 4.1)) - 0.5;
  let body = smoothstep(w, w * 0.5, abs(p.x) + en * 0.42);
  let streak = fbm4(vec3f(p.x * 8.5, p.y * 1.2 + seed, seed * 3.1));
  var a = body * smoothstep(0.18, 0.6, streak + 0.28);
  a *= smoothstep(1.0, 0.7, y + 0.25 * en) * smoothstep(0.0, 0.06, y);
  let h = sqrt(max(w * w - p.x * p.x, 0.0)) * 0.55 + streak * 0.06;
  return vec4f(h, clamp(a, 0.0, 1.0), streak, 0.0);
}

fn worley(g: vec2f, seed: f32) -> vec2f {
  let c0 = floor(g);
  var f1 = 9.0;
  var f2 = 9.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let c = c0 + vec2f(f32(i), f32(j));
      let o = c + hash22(c, seed);
      let d = length(g - o);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  }
  return vec2f(f1, f2);
}

fn foam(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let w1 = worley(p * 5.5, seed);
  let w2 = worley(p * 13.0, seed + 9.0);
  let lines = smoothstep(0.16, 0.0, w1.y - w1.x) * 0.75 + smoothstep(0.12, 0.0, w2.y - w2.x) * 0.5;
  let n = fbm4(vec3f(p * 3.5, seed));
  let env = smoothstep(0.95, 0.25, r + (n - 0.5) * 0.5);
  let a = clamp(lines + smoothstep(0.55, 0.9, n) * 0.6, 0.0, 1.0) * env;
  return vec4f(a * 0.03, a, n, 0.0);
}

fn bubble(p: vec2f, c: vec2f, rad: f32) -> vec4f {
  let d = p - c;
  let r = length(d) / rad;
  if (r > 1.0) { return vec4f(0.0); }
  let rim = smoothstep(1.0, 0.93, r) * (0.18 + 0.82 * pow(r, 5.0));
  let o1 = d / rad - vec2f(-0.35, 0.38);
  let o2 = d / rad - vec2f(0.42, -0.45);
  var hl = exp(-dot(o1, o1) * 40.0);
  hl += 0.5 * exp(-dot(o2, o2) * 70.0);
  let h = sqrt(max(1.0 - r * r, 0.0)) * rad;
  return vec4f(h, max(rim, hl * 0.8), clamp(hl, 0.0, 1.0), 0.0);
}

fn bubbles(p: vec2f, seed: f32) -> vec4f {
  var best = vec4f(0.0);
  for (var i = 0; i < 9; i++) {
    let fi = f32(i);
    let c = (hash22(vec2f(fi, 3.0), seed) * 2.0 - 1.0) * 0.55;
    let rad = mix(0.08, 0.3, hash12(vec2f(fi, 5.0), seed)) * select(1.0, 1.3, i == 0);
    let b = bubble(p, c, rad);
    if (b.y > best.y) { best = b; }
  }
  return best;
}

fn debris(p: vec2f, seed: f32) -> vec4f {
  // random convex polygon (6 vertices at jittered angles / radii)
  var dmin = 9.0;
  let K = 6;
  let a0 = hash12(vec2f(seed, 1.0), 4.0) * 6.2831853;
  let sx = mix(0.75, 1.25, hash12(vec2f(seed, 2.0), 4.0));
  let ps = vec2f(p.x / sx, p.y * sx);
  for (var i = 0; i < K; i++) {
    let fi = f32(i);
    let fn1 = fmodf(fi + 1.0, f32(K));
    let ang0 = a0 + (fi + 0.35 * (hash12(vec2f(fi, seed), 6.0) - 0.5)) * 6.2831853 / f32(K);
    let ang1 = a0 + (fi + 1.0 + 0.35 * (hash12(vec2f(fn1, seed), 6.0) - 0.5)) * 6.2831853 / f32(K);
    let r0 = mix(0.38, 0.62, hash12(vec2f(fi, seed), 9.0));
    let r1 = mix(0.38, 0.62, hash12(vec2f(fn1, seed), 9.0));
    let v0 = r0 * vec2f(cos(ang0), sin(ang0));
    let v1 = r1 * vec2f(cos(ang1), sin(ang1));
    let e = normalize(v1 - v0);
    let nrm = vec2f(e.y, -e.x);
    let sd = dot(v0 - ps, nrm);
    dmin = min(dmin, sd);
  }
  dmin += (vnoise(vec3f(p * 14.0, seed)) - 0.5) * 0.025;
  let a = smoothstep(-0.008, 0.008, dmin);
  let slope = (hash22(vec2f(seed, 5.0), 3.0) - 0.5) * 0.6;
  let bevel = clamp(dmin * 4.0, 0.0, 1.0);
  let h = bevel * 0.12 + dot(p, slope) * 0.2 * bevel + (vnoise(vec3f(p * 20.0, seed)) - 0.5) * 0.01;
  let detail = vnoise(vec3f(p * 7.0, seed * 3.0)) * 0.7 + 0.3 * vnoise(vec3f(p * 23.0, seed));
  return vec4f(h * a, a, detail, 0.0);
}

fn droplet(p: vec2f) -> vec4f {
  let x = p.x * 0.5 + 0.5;
  let wid = mix(0.02, 0.26, pow(x, 2.2));
  let a = exp(-sq(p.y / wid)) * smoothstep(0.0, 0.25, x) * smoothstep(1.0, 0.78, x);
  let h = sqrt(max(wid * wid - p.y * p.y, 0.0));
  return vec4f(h, a, smoothstep(0.6, 0.85, x), 0.0);
}

fn disc(p: vec2f) -> vec4f {
  let r = length(p);
  let a = smoothstep(0.92, 0.55, r);
  return vec4f(sqrt(max(0.8 - r * r, 0.0)) * 0.3, a, 1.0 - r, 0.0);
}

fn shock(p: vec2f, seed: f32) -> vec4f {
  let r = length(p);
  let th = atan2(p.y, p.x);
  let n = vnoise(vec3f(cos(th) * 4.0, sin(th) * 4.0, seed));
  let a = smoothstep(1.0, 0.86, r) * (0.18 + 0.82 * smoothstep(0.55, 0.9, r)) * (0.75 + 0.25 * n);
  return vec4f(0.0, a, n, 0.0);
}

@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let G = ${ATLAS_GRID}.0;
  let g = in.uv * G;
  let cell = floor(g);
  // local coordinates: x right, y UP inside the cell (cell row 0 = top of the texture)
  let p = vec2f((g.x - cell.x) * 2.0 - 1.0, 1.0 - (g.y - cell.y) * 2.0);
  let f = cell.y * G + cell.x;
  var o = vec4f(0.0);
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
    let t = fbm4(vec3f(p * 4.2, o.x * 4.0 + f * 1.7));
    o.z = clamp(pow(o.z, 0.75) * (0.35 + 1.0 * t), 0.0, 1.0);
  } else if (f < 29.0) {
    o = glow(p);
  } else if (f < 30.0) {
    o = coreStar(p, f);
  } else if (f < 31.0) {
    o = spark(p);
  } else if (f < 32.0) {
    o = ringSprite(p, f);
  } else if (f < 34.0) {
    o = muzzle(p, f - 32.0);
  } else if (f < 38.0) {
    o = spray(p, f);
  } else if (f < 40.0) {
    o = mistSprite(p, f);
  } else if (f < 42.0) {
    o = column(p, f);
  } else if (f < 44.0) {
    o = foam(p, f);
  } else if (f < 45.0) {
    o = bubble(p, vec2f(0.0), 0.82);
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
    o = vec4f(0.0);
  } else if (f < 56.0) {
    o = shock(p, f);
  } else if (f < 60.0) {
    o = billow(p, f + 40.0, 0.52, 1.1, 0.24, 2.4, 0.11, 6.5);
  }
  return o;
}
`;

const PACK = /* wgsl */ `
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let c = textureSampleLevel(raw, raw_s, in.uv, 0.0);
  // gradient at two scales (fine + ~2.5% of the cell) for smooth yet detailed relief.
  // Local +y is up = toward smaller v.
  let tx = u.texel;
  let lpt = u.localPerTexel;
  let d = 1.5;
  let D = max(1.5, 0.025 / lpt);
  let hl = textureSampleLevel(raw, raw_s, in.uv - vec2f(tx * d, 0.0), 0.0).r;
  let hr = textureSampleLevel(raw, raw_s, in.uv + vec2f(tx * d, 0.0), 0.0).r;
  let hd = textureSampleLevel(raw, raw_s, in.uv + vec2f(0.0, tx * d), 0.0).r;
  let hu = textureSampleLevel(raw, raw_s, in.uv - vec2f(0.0, tx * d), 0.0).r;
  let Hl = textureSampleLevel(raw, raw_s, in.uv - vec2f(tx * D, 0.0), 0.0).r;
  let Hr = textureSampleLevel(raw, raw_s, in.uv + vec2f(tx * D, 0.0), 0.0).r;
  let Hd = textureSampleLevel(raw, raw_s, in.uv + vec2f(0.0, tx * D), 0.0).r;
  let Hu = textureSampleLevel(raw, raw_s, in.uv - vec2f(0.0, tx * D), 0.0).r;
  let grad = 0.35 * vec2f(hr - hl, hu - hd) / (2.0 * d * lpt) + 0.65 * vec2f(Hr - Hl, Hu - Hd) / (2.0 * D * lpt);
  let n = normalize(vec3f(-grad, 1.0));
  return vec4f(n.xy * 0.5 + 0.5, clamp(c.g, 0.0, 1.0), clamp(c.b, 0.0, 1.0));
}
`;

/** 256² random table for the texture-based value noise (G = H(t), R = H(t + (37,17))). */
export function createNoiseTexture(seed = 1337): DataTexture {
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
  const tex = new DataTexture(data, N, N, RGBAFormat, UnsignedByteType);
  tex.name = 'fx.noise';
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export interface SpriteAtlas {
  texture: Texture;
  size: number;
  /** Free the generation scratch (call once the generating frame has been submitted). */
  releaseScratch(): void;
  dispose(): void;
}

/**
 * Record the atlas generation into the renderer's encoder (two fullscreen passes + mip chain). When called
 * outside a frame the renderer opens one implicitly and it is submitted right away (renderer.flush()).
 */
export function createSpriteAtlas(renderer: Renderer, size: number): SpriteAtlas {
  const device = renderer.device;
  const noise = createNoiseTexture();
  const raw = new RenderTarget(size, size, { formats: ['rgba16float'], label: 'fx.atlasRaw' });
  const packed = new RenderTarget(size, size, { formats: ['rgba8unorm'], mipmaps: true, label: 'fx.atlas' });
  packed.texture.name = 'fx.atlas';
  packed.texture.anisotropy = 4;
  const gen = new FullscreenPass(device, renderer.resources, {
    name: 'fx.atlasGen',
    uniforms: { noiseTex: { value: noise } },
    fragment: GEN,
  });
  const pack = new FullscreenPass(device, renderer.resources, {
    name: 'fx.atlasPack',
    uniforms: {
      raw: { value: raw.texture },
      texel: { value: 1 / size },
      localPerTexel: { value: (2 * ATLAS_GRID) / size },
    },
    fragment: PACK,
  });
  const encoder = renderer.encoder;
  gen.render(raw, { encoder });
  pack.render(packed, { encoder });
  renderer.generateMipmaps(packed);
  renderer.flush();

  let scratch = true;
  const releaseScratch = () => {
    if (!scratch) return;
    scratch = false;
    gen.dispose();
    pack.dispose();
    raw.dispose();
    noise.dispose();
  };
  return {
    texture: packed.texture,
    size,
    releaseScratch,
    dispose() {
      releaseScratch();
      packed.dispose();
    },
  };
}
