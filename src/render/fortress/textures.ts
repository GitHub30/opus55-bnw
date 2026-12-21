/**
 * Procedural, tileable surface textures for the fortresses, generated on the GPU once per renderer and size
 * (two full-screen WGSL passes per surface: albedo+height, then normal+roughness+cavity derived from the
 * height), each into an RGBA8 render target with a full mip chain, repeat wrapping and 16× anisotropy.
 *
 *   A texture (RGBA8, linear): rgb = albedo multiplier (0.5 ≙ ×1.0), a = height 0..1
 *   B texture (RGBA8, linear): rg = tangent-space normal xy (0.5 ≙ 0), b = roughness multiplier (0.5 ≙ ×1.0),
 *                              a = cavity / micro occlusion (1 = open); metal: rust / chip mask instead
 *
 * Surfaces: rock (sedimentary, fractured, lichen), concrete (board-formed, tie holes, streaks),
 * metal (painted plates, welds, rust streaks / chips in B.a), ground (grass, dry tufts, soil).
 * Shared by both fortresses and the scenery (reference counted). The passes are recorded into the
 * renderer's frame encoder (flushed right away when called outside a frame).
 */
import { FullscreenPass, RenderTarget, RepeatWrapping, type Renderer, type Texture } from '../../gpu';

export type SurfaceName = 'rock' | 'concrete' | 'metal' | 'ground';
export interface SurfaceTex {
  a: Texture;
  b: Texture;
}
export type FortressTextures = Record<SurfaceName, SurfaceTex>;

const COMMON = /* wgsl */ `
fn ihash(x0: u32) -> u32 {
  var x = x0;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}
fn hash3(x: i32, y: i32, s: i32) -> u32 {
  return ihash((u32(x) * 1597334677u) ^ ihash((u32(y) * 3812015801u) ^ (u32(s) * 2654435769u)));
}
fn rnd(x: i32, y: i32, s: i32) -> f32 { return f32(hash3(x, y, s) & 0xffffffu) / 16777216.0; }
fn wrapCell(c: vec2i, P: i32) -> vec2i { return ((c % vec2i(P)) + vec2i(P)) % vec2i(P); }
fn grad(c0: vec2i, P: i32, s: i32) -> vec2f {
  let c = wrapCell(c0, P);
  let a = rnd(c.x, c.y, s) * 6.2831853;
  return vec2f(cos(a), sin(a));
}
// periodic gradient noise, p in lattice units, period P cells, output ~[-1,1]
fn gnoise(p: vec2f, P: i32, s: i32) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let a = dot(grad(i, P, s), f);
  let b = dot(grad(i + vec2i(1, 0), P, s), f - vec2f(1.0, 0.0));
  let c = dot(grad(i + vec2i(0, 1), P, s), f - vec2f(0.0, 1.0));
  let d = dot(grad(i + vec2i(1, 1), P, s), f - vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.414;
}
// tile-space fbm (uv in [0,1)), base period P0 cells
fn fbm(uv: vec2f, P0: i32, oct: i32, gain: f32, s: i32) -> f32 {
  var sum = 0.0;
  var amp = 1.0;
  var norm = 0.0;
  var P = P0;
  for (var o = 0; o < 9; o++) {
    if (o >= oct) { break; }
    sum += amp * gnoise(uv * f32(P), P, s + o * 131);
    norm += amp;
    amp *= gain;
    P *= 2;
  }
  return sum / norm;
}
fn ridged(uv: vec2f, P0: i32, oct: i32, gain: f32, s: i32) -> f32 {
  var sum = 0.0;
  var amp = 1.0;
  var norm = 0.0;
  var P = P0;
  for (var o = 0; o < 8; o++) {
    if (o >= oct) { break; }
    let r = 1.0 - abs(gnoise(uv * f32(P), P, s + o * 71));
    sum += amp * r * r;
    norm += amp;
    amp *= gain;
    P *= 2;
  }
  return sum / norm;
}
// periodic worley: returns (F1, F2, cell hash 0..1)
fn worley(uv: vec2f, N: i32, s: i32) -> vec3f {
  let p = uv * f32(N);
  let i = vec2i(floor(p));
  var f1 = 9.0;
  var f2 = 9.0;
  var id = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let c = i + vec2i(dx, dy);
      let w = wrapCell(c, N);
      let o = vec2f(rnd(w.x, w.y, s), rnd(w.x, w.y, s + 7));
      let d = length(vec2f(c) + o - p);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = rnd(w.x, w.y, s + 13);
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return vec3f(f1, f2, id);
}
fn sat(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }
`;

// ─────────────────────────────────────────────────────────────── pass A shaders (albedo + height)

const ROCK_A = /* wgsl */ `
@fragment fn fs(input: FSIn) -> @location(0) vec4f {
  let uv = input.uv;
  let w = vec2f(fbm(uv, 3, 4, 0.5, 11), fbm(uv + 0.37, 3, 4, 0.5, 12));
  let q = uv + w * 0.06;
  // tafoni / solution hollows (smooth Worley depressions at two scales, only some cells)
  let t1 = worley(q, 6, 21);
  let hollow = smoothstep(0.6, 0.0, t1.x) * smoothstep(0.55, 0.75, t1.z);
  let t2 = worley(q + 0.21, 17, 23);
  let pits = smoothstep(0.42, 0.0, t2.x) * smoothstep(0.5, 0.7, t2.z);
  // fractures: thin curvy lines along zero crossings of warped noise, discontinuous
  let fr1 = 1.0 - abs(gnoise(q * 5.0, 5, 31));
  let fr2 = 1.0 - abs(gnoise((q + w * 0.05) * 11.0, 11, 37));
  let frMask = smoothstep(0.08, 0.4, fbm(uv, 3, 2, 0.5, 33));
  let frac = max(smoothstep(0.975, 0.997, fr1) * frMask, smoothstep(0.982, 0.998, fr2) * frMask * 0.5);
  // bedding: subtle, wavy, discontinuous, irregular spacing
  let lv = q.y * 9.0 + fbm(vec2f(uv.x, uv.y * 0.3), 4, 3, 0.5, 41) * 1.4;
  let bedN = sin(lv * 6.2831853) * 0.5 + 0.5;
  let bed = smoothstep(0.88, 0.99, bedN) * smoothstep(-0.2, 0.35, gnoise(uv * 6.0, 6, 43));
  let lumps = fbm(uv, 4, 6, 0.52, 51);
  let grain = fbm(uv, 64, 3, 0.55, 63);
  let h = 0.5 + lumps * 0.32 + grain * 0.07 - hollow * 0.22 - pits * 0.09 - frac * 0.1 - bed * 0.05 + bedN * 0.02;
  let tone = 1.0 + fbm(uv, 5, 4, 0.5, 71) * 0.18 + lumps * 0.1 - hollow * 0.1;
  var col = vec3f(tone);
  let warm = fbm(uv, 3, 3, 0.5, 81);
  col *= mix(vec3f(0.93, 0.97, 1.04), vec3f(1.08, 1.0, 0.88), sat(warm * 1.3 + 0.5));
  col *= 1.0 + grain * 0.1 + fbm(uv, 128, 2, 0.5, 91) * 0.06 + (bedN - 0.5) * 0.04;
  // lichen: pale grey-green crusts and a few orange rosettes, off the cracks and hollows
  let lich = smoothstep(0.22, 0.45, fbm(uv, 9, 5, 0.55, 101)) * (1.0 - frac) * (1.0 - hollow);
  let lichSpots = smoothstep(0.55, 0.75, fbm(uv, 24, 3, 0.6, 111)) * lich;
  col = mix(col, col * vec3f(1.14, 1.17, 1.06) + 0.035, lich * 0.5);
  let orange = smoothstep(0.64, 0.82, fbm(uv, 17, 3, 0.55, 121)) * lich;
  col = mix(col, vec3f(1.3, 1.03, 0.55), orange * 0.4);
  col = mix(col, col * 0.66, lichSpots * 0.3);
  col *= 1.0 - frac * 0.16 - pits * 0.22 - bed * 0.1 - hollow * 0.12;
  col *= 0.88 + 0.24 * sat(h);
  return vec4f(col * 0.5, sat(h));
}
`;

const CONCRETE_A = /* wgsl */ `
@fragment fn fs(input: FSIn) -> @location(0) vec4f {
  let uv = input.uv;
  // board formwork: 12 boards per tile vertically, boards staggered in length
  let bv = uv.y * 12.0;
  let bi = floor(bv);
  let bf = fract(bv);
  let seam = 1.0 - smoothstep(0.0, 0.045, min(bf, 1.0 - bf));
  let boardLen = 3.0;
  let bu = uv.x * boardLen + rnd(i32(bi), 3, 7);
  let buf = fract(bu);
  let buttSeam = 1.0 - smoothstep(0.0, 0.012, min(buf, 1.0 - buf));
  let boardTone = (rnd(i32(bi), i32(floor(bu)), 9) - 0.5) * 0.07;
  // wood grain imprint along the boards
  let grain = gnoise(vec2f(uv.x * 6.0, uv.y * 12.0 * 9.0 + fbm(uv, 4, 2, 0.5, 5) * 3.0), 6, 17) * 0.5
            + gnoise(vec2f(uv.x * 12.0, uv.y * 12.0 * 21.0), 12, 19) * 0.25;
  // tie holes: 4 x 4 grid, offset
  let tg = uv * vec2f(4.0, 4.0) + vec2f(0.5, 0.5 / 12.0 * 6.0);
  let tf = fract(tg) - 0.5;
  let tie = 1.0 - smoothstep(0.012, 0.022, length(tf));
  // aggregate & pores
  let agg = fbm(uv, 96, 3, 0.6, 23);
  let pores = smoothstep(0.55, 0.7, fbm(uv, 160, 2, 0.5, 29));
  // spalls / chips
  let sp = worley(uv, 7, 31);
  let spall = smoothstep(0.16, 0.08, sp.x) * step(0.82, sp.z);
  // staining blotches + vertical run-off streaks (v = up)
  let blot = fbm(uv, 3, 5, 0.55, 37);
  let streakN = fbm(vec2f(uv.x, uv.y * 0.12), 26, 3, 0.5, 43);
  let streak = smoothstep(0.1, 0.55, streakN) * (0.4 + 0.6 * sat(fbm(uv, 2, 2, 0.5, 47) + 0.5));
  let h = 0.62 + grain * 0.025 + agg * 0.04 - seam * 0.07 - buttSeam * 0.025 - tie * 0.4 - pores * 0.06 - spall * 0.28 + blot * 0.03;
  let tone = 1.0 + blot * 0.24 + boardTone * 0.6 + agg * 0.05 + fbm(uv, 9, 3, 0.5, 39) * 0.08;
  var col = vec3f(tone) * vec3f(1.0, 0.99, 0.965);
  col *= 1.0 - streak * 0.32;
  col *= 1.0 - seam * 0.07 - tie * 0.55 - pores * 0.1;
  col = mix(col, col * vec3f(1.05, 1.0, 0.92) * 1.08, spall);
  return vec4f(col * 0.5, sat(h));
}
`;

const METAL_A = /* wgsl */ `
@fragment fn fs(input: FSIn) -> @location(0) vec4f {
  let uv = input.uv;
  // plates: 3 x 6 per tile with staggered rows
  var pg = uv * vec2f(3.0, 6.0);
  let row = floor(pg.y);
  pg.x += (row - 2.0 * floor(row * 0.5)) * 0.5;
  let pf = fract(pg);
  let edge = min(min(pf.x, 1.0 - pf.x) / 3.0, min(pf.y, 1.0 - pf.y) / 6.0);
  let weld = 1.0 - smoothstep(0.0, 0.0035, edge);
  let plateTone = (rnd(i32(floor(pg.x)), i32(row), 3) - 0.5) * 0.05;
  // rivets / bolts along plate edges
  let rv = fract(uv * vec2f(3.0 * 8.0, 6.0)) - vec2f(0.5, 0.06);
  let rivet = 1.0 - smoothstep(0.08, 0.14, length(rv * vec2f(1.0, 4.0)));
  let mottling = fbm(uv, 4, 5, 0.55, 13);
  let fine = fbm(uv, 64, 3, 0.55, 17);
  let chips = smoothstep(0.42, 0.62, fbm(uv, 12, 4, 0.6, 23));
  let h = 0.55 + weld * 0.25 + rivet * 0.35 + fine * 0.02 + mottling * 0.03 - chips * 0.05;
  var col = vec3f(1.0 + mottling * 0.07 + plateTone + fine * 0.03);
  col *= 1.0 - weld * 0.12;
  return vec4f(col * 0.5, sat(h));
}
`;

const GROUND_A = /* wgsl */ `
@fragment fn fs(input: FSIn) -> @location(0) vec4f {
  let uv = input.uv;
  let tufts = fbm(uv, 48, 4, 0.55, 11);
  let blades = gnoise(uv * vec2f(220.0, 90.0), 220, 13) * 0.5 + gnoise(uv * vec2f(400.0, 160.0), 400, 15) * 0.3;
  let patchN = fbm(uv, 4, 5, 0.55, 17);
  let dry = smoothstep(0.05, 0.4, fbm(uv, 6, 4, 0.55, 19));
  let soil = smoothstep(0.42, 0.6, fbm(uv, 8, 4, 0.55, 23));
  let c2 = worley(uv, 18, 29);
  let stones = smoothstep(0.22, 0.12, c2.x) * step(0.88, c2.z);
  let green = vec3f(0.86, 1.08, 0.62);
  let straw = vec3f(1.22, 1.08, 0.72);
  let dirt = vec3f(0.86, 0.72, 0.58);
  var col = mix(green, straw, dry * 0.75);
  col *= 0.86 + tufts * 0.3 + blades * 0.16 + patchN * 0.1;
  col = mix(col, dirt * (0.9 + tufts * 0.2), soil * 0.75);
  col = mix(col, vec3f(1.05, 1.03, 1.0), stones);
  let h = 0.5 + tufts * 0.28 + blades * 0.1 - soil * 0.16 + stones * 0.2;
  return vec4f(col * 0.5, sat(h));
}
`;

// ─────────────────────────────────────────────────────────────── pass B (normal from height)

const PASS_B = /* wgsl */ `
fn H(p: vec2f) -> f32 { return textureSampleLevel(tA, tA_s, fract(p), 0.0).a; }
// metal: rust chips + run-off streaks below seams / bolts (stored in B.a for the metal surface)
fn metalRust(uv: vec2f) -> f32 {
  let rv = fract(uv * vec2f(24.0, 6.0)) - vec2f(0.5, 0.06);
  let rivet = 1.0 - smoothstep(0.08, 0.14, length(rv * vec2f(1.0, 4.0)));
  let chips = smoothstep(0.42, 0.62, fbm(uv, 12, 4, 0.6, 23));
  let streakN = fbm(vec2f(uv.x, uv.y * 0.15), 30, 3, 0.5, 29);
  let streak = smoothstep(0.25, 0.7, streakN) * smoothstep(-0.2, 0.5, fbm(uv, 3, 2, 0.5, 31));
  return sat(chips * 0.8 + streak * 0.6 + rivet * 0.3);
}
@fragment fn fs(input: FSIn) -> @location(0) vec4f {
  let uv = input.uv;
  let t = u.texel;
  let hl = H(uv - vec2f(t, 0.0));
  let hr = H(uv + vec2f(t, 0.0));
  let hd = H(uv - vec2f(0.0, t));
  let hu = H(uv + vec2f(0.0, t));
  let hl2 = H(uv - vec2f(2.0 * t, 0.0));
  let hr2 = H(uv + vec2f(2.0 * t, 0.0));
  let hd2 = H(uv - vec2f(0.0, 2.0 * t));
  let hu2 = H(uv + vec2f(0.0, 2.0 * t));
  let dx = (hr - hl) * 0.66 + (hr2 - hl2) * 0.17;
  let dy = (hu - hd) * 0.66 + (hu2 - hd2) * 0.17;
  let n = normalize(vec3f(-dx * u.strength, -dy * u.strength, 1.0));
  let a = textureSampleLevel(tA, tA_s, uv, 0.0);
  let h = a.a;
  // cavity: height relative to a wide neighbourhood average (two rings)
  var avg = 0.0;
  for (var i = 0; i < 8; i++) {
    let ang = f32(i) * 0.7853982;
    avg += H(uv + vec2f(cos(ang), sin(ang)) * t * 6.0) * 0.6;
    avg += H(uv + vec2f(cos(ang + 0.3927), sin(ang + 0.3927)) * t * 14.0) * 0.4;
  }
  avg /= 8.0;
  var cav = clamp(0.75 + (h - avg) * 3.0, 0.0, 1.0);
  let lum = dot(a.rgb, vec3f(0.333)) * 2.0;
  var rough = u.roughBase + (1.0 - h) * u.roughVar;
  if (u.mode < 0.5) { rough += (1.0 - lum) * 0.1; }
  if (u.mode > 1.5 && u.mode < 2.5) {
    let r = metalRust(uv);
    rough = u.roughBase + r * 0.35 + (1.0 - h) * 0.05;
    cav = r;
  }
  return vec4f(n.xy * 0.5 + 0.5, clamp(rough * 0.5, 0.0, 1.0), cav);
}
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
  targets: RenderTarget[];
  passes: FullscreenPass[];
}
const cache = new WeakMap<Renderer, Map<string, CacheEntry>>();

function makeTarget(size: number, label: string): RenderTarget {
  const rt = new RenderTarget(size, size, { formats: ['rgba8unorm'], mipmaps: true, label });
  const t = rt.texture;
  t.name = label;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.anisotropy = 16;
  return rt;
}

/** Texture size per surface: `base` for metal / ground, `hero` for the big rock and concrete surfaces. */
export interface TextureSizes {
  base: number;
  hero: number;
}

const key = (s: TextureSizes) => `${s.base}/${s.hero}`;

/** Generate (or reuse) the fortress surface textures. */
export function acquireTextures(renderer: Renderer, sizes: TextureSizes): FortressTextures {
  let perR = cache.get(renderer);
  if (!perR) {
    perR = new Map();
    cache.set(renderer, perR);
  }
  const hit = perR.get(key(sizes));
  if (hit) {
    hit.refs++;
    return hit.tex;
  }
  const dev = renderer.device;
  const targets: RenderTarget[] = [];
  const passes: FullscreenPass[] = [];
  const out = {} as FortressTextures;
  for (const name of Object.keys(SPECS) as SurfaceName[]) {
    const spec = SPECS[name];
    const size = name === 'rock' || name === 'concrete' ? sizes.hero : sizes.base;
    const rtA = makeTarget(size, `fortress.${name}.A`);
    const rtB = makeTarget(size, `fortress.${name}.B`);
    // one pass object (= one uniform buffer) per recorded pass: uniform writes land before the submit
    const passA = new FullscreenPass(dev, renderer.resources, { name: `fortress.${name}A`, fragment: COMMON + spec.frag });
    const passB = new FullscreenPass(dev, renderer.resources, {
      name: `fortress.${name}B`,
      uniforms: {
        tA: { value: rtA.texture },
        texel: { value: 1 / size },
        strength: { value: spec.strength * (size / 512) },
        roughBase: { value: spec.roughBase },
        roughVar: { value: spec.roughVar },
        mode: { value: spec.mode },
      },
      fragment: COMMON + PASS_B,
    });
    // Flush each heavy procedural surface separately outside a frame so 2048² noise passes never exceed GPU TDR.
    passA.render(rtA, { encoder: renderer.encoder });
    renderer.flush();
    passB.render(rtB, { encoder: renderer.encoder });
    renderer.generateMipmaps(rtA);
    renderer.generateMipmaps(rtB);
    renderer.flush();
    out[name] = { a: rtA.texture, b: rtB.texture };
    targets.push(rtA, rtB);
    passes.push(passA, passB);
  }
  perR.set(key(sizes), { tex: out, refs: 1, targets, passes });
  return out;
}

export function releaseTextures(renderer: Renderer, sizes: TextureSizes): void {
  const perR = cache.get(renderer);
  const e = perR?.get(key(sizes));
  if (!perR || !e) return;
  e.refs--;
  if (e.refs <= 0) {
    for (const t of e.targets) t.dispose();
    for (const p of e.passes) p.dispose();
    perR.delete(key(sizes));
  }
}

/** Texture sizes for a model LOD / quality level (ultra: 2048 on the hero surfaces). */
export function textureSizeFor(lod: 0 | 1 | 2, level?: string): TextureSizes {
  const base = lod === 0 ? 1024 : lod === 1 ? 512 : 256;
  return { base, hero: level === 'ultra' && lod === 0 ? 2048 : base };
}
