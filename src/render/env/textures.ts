/**
 * Procedural textures generated on the GPU once at start-up (no external assets):
 *  - water detail normal map (tiling broadband ripple spectrum, mip-mapped) — ocean detail on low quality / far field
 *  - foam lace (tiling bubble cells + streaks)
 *  - caustics: photons refracted through a tiling wave field, splatted with atomics in a compute pass, then
 *    blurred and normalised (mip-mapped)
 *  - cloud weather map (tiling Perlin / Worley FBM layers)
 *  - sand albedo + sand-ripple normal map for the seabed
 *  - 3D Perlin–Worley cloud noise (compute)
 * Generation passes are recorded into the renderer's encoder; the caller flushes.
 */
import { FullscreenPass, BufferUsage, type Renderer, type RenderTarget, type Texture, type ComputeKernel } from '../../gpu';
import { rng } from './waves';
import { NOISE_WGSL, Params, kernel, storage3D, storageTarget, storageView } from './gpu';

// ─────────────────────────────────────────────────────────────── water detail normals

function waterNormalWGSL(seed: number): string {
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
    waves.push(`acc(vec2f(${kx}.0, ${ky}.0), ${amp.toFixed(6)}, ${(r() * 6.2831).toFixed(4)}, p, &h, &g);`);
  }
  return /* wgsl */ `
fn acc(k: vec2f, a: f32, ph: f32, p: vec2f, h: ptr<function, f32>, g: ptr<function, vec2f>) {
  let th = 6.2831853 * dot(k, p) + ph;
  *h += a * sin(th);
  *g += a * cos(th) * 6.2831853 * k;
}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let p = in.uv;
  var h = 0.0;
  var g = vec2f(0.0);
  ${waves.join('\n  ')}
  let s = g * 0.012;
  let n = normalize(vec3f(-s.x, 1.0, -s.y));
  return vec4f(n.x * 0.5 + 0.5, n.z * 0.5 + 0.5, n.y * 0.5 + 0.5, h * 2.0 + 0.5);
}`;
}

// ─────────────────────────────────────────────────────────────── foam lace

const FOAM_WGSL = /* wgsl */ `
${NOISE_WGSL}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let p = in.uv;
  // bubble lace: cell borders of two Worley scales, broken up by FBM
  let w1 = pworley(p * 14.0, 14.0);
  let w2 = pworley(p * 31.0 + 7.3, 31.0);
  let w3 = pworley(p * 63.0 + 3.1, 63.0);
  let lace1 = 1.0 - smoothstep(0.0, 0.16, w1.y - w1.x);
  let lace2 = 1.0 - smoothstep(0.0, 0.12, w2.y - w2.x);
  let bub = smoothstep(0.35, 0.1, w3.x);
  let n = pfbm(p * 6.0, 6.0, 5, 0.55) * 0.5 + 0.5;
  let n2 = pfbm(p * 22.0 + 4.0, 22.0, 4, 0.5) * 0.5 + 0.5;
  var f = max(lace1 * 0.85, lace2 * 0.7) * smoothstep(0.25, 0.75, n) + bub * 0.25 * n2;
  f = clamp(f * 0.9 + n * 0.35 - 0.1, 0.0, 1.0);
  // R: lace density, G/B: coverage noise used to threshold foam as it ages / breaking patches
  return vec4f(f, n, n2, 1.0);
}`;

// ─────────────────────────────────────────────────────────────── cloud weather

const WEATHER_WGSL = /* wgsl */ `
${NOISE_WGSL}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let p = in.uv;
  // R: large-scale coverage (Perlin FBM), G: cumulus cells (inverted Worley FBM), B: fine billows, A: cirrus streaks
  let cov = pfbm(p * 4.0, 4.0, 6, 0.55) * 0.5 + 0.5;
  let wa = pworley(p * 8.0, 8.0);
  let wb = pworley(p * 16.0 + 2.3, 16.0);
  let wc = pworley(p * 32.0 + 5.1, 32.0);
  let cells = 1.0 - (wa.x * 0.55 + wb.x * 0.3 + wc.x * 0.15);
  let fine = pfbm(p * 24.0 + 9.0, 24.0, 4, 0.5) * 0.5 + 0.5;
  let q = vec2f(p.x * 3.0, p.y * 24.0);
  let cir = pfbm(q + vec2f(pfbm(p * 6.0, 6.0, 3, 0.5) * 1.5, 0.0), 3.0, 5, 0.6);
  let cir2 = pfbm(vec2f(p.x * 2.0, p.y * 16.0) + 13.0, 2.0, 4, 0.6);
  return vec4f(cov, clamp(cells, 0.0, 1.0), fine, clamp(0.5 + 0.5 * (cir * 0.6 + cir2 * 0.4), 0.0, 1.0));
}`;

// ─────────────────────────────────────────────────────────────── seabed sand

const SAND_WGSL = /* wgsl */ `
${NOISE_WGSL}
fn ripples(p: vec2f) -> f32 {
  // wind/current ripples: warped parallel crests with asymmetric profile
  let w = vec2f(pfbm(p * 3.0, 3.0, 4, 0.5), pfbm(p * 3.0 + 5.2, 3.0, 4, 0.5));
  let ph = (p.x * 18.0 + p.y * 5.0) + w.x * 2.2 + w.y * 1.1;
  let s = fract(ph);
  let prof = smoothstep(0.0, 0.7, s) * (1.0 - smoothstep(0.7, 1.0, s));
  let brk = smoothstep(0.25, 0.65, pfbm(p * 5.0 + 1.7, 5.0, 3, 0.5) * 0.5 + 0.5);
  return prof * mix(0.35, 1.0, brk);
}
fn sandH(p: vec2f) -> f32 { return ripples(p) * 0.6 + pfbm(p * 64.0, 64.0, 3, 0.6) * 0.08; }
@fragment fn albedo(in: FSIn) -> @location(0) vec4f {
  let p = in.uv;
  // pale sand with darker silt patches, pebbles and organic debris
  let n = pfbm(p * 4.0, 4.0, 6, 0.55) * 0.5 + 0.5;
  let g = pfbm(p * 64.0, 64.0, 3, 0.6) * 0.5 + 0.5;
  let wv = pworley(p * 40.0, 40.0);
  let peb = smoothstep(0.22, 0.12, wv.x) * step(0.72, phash12(floor(p * 40.0)));
  var sand = mix(vec3f(0.58, 0.52, 0.41), vec3f(0.74, 0.69, 0.57), n);
  sand = mix(sand, vec3f(0.36, 0.33, 0.28), smoothstep(0.55, 0.85, 1.0 - n) * 0.6);
  sand *= 0.86 + 0.28 * g;
  sand = mix(sand, vec3f(0.3, 0.29, 0.27), peb * 0.7);
  sand *= 0.9 + 0.16 * ripples(p);
  return vec4f(sand, 1.0);
}
@fragment fn normal(in: FSIn) -> @location(0) vec4f {
  let p = in.uv;
  let e = 1.0 / 512.0;
  let h0 = sandH(p);
  let hx = sandH(p + vec2f(e, 0.0));
  let hy = sandH(p + vec2f(0.0, e));
  let n = normalize(vec3f(-(hx - h0) / e * 0.004, -(hy - h0) / e * 0.004, 1.0));
  return vec4f(n * 0.5 + 0.5, 1.0);
}`;

// ─────────────────────────────────────────────────────────────── caustics (photon splatting, compute)

const CAUSTIC_SPLAT_WGSL = /* wgsl */ `
${NOISE_WGSL}
struct CP { n: f32, depth: f32, size: f32, pad: f32 }
@group(0) @binding(0) var<storage, read_write> accum: array<atomic<u32>>;
@group(0) @binding(1) var<uniform> P: CP;
fn hfield(p: vec2f) -> f32 {
  return pfbm(p * 3.0, 3.0, 4, 0.55) * 0.6 + pfbm(p * 7.0 + 3.1, 7.0, 3, 0.5) * 0.25;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = u32(P.n);
  if (id.x >= n || id.y >= n) { return; }
  let p = (vec2f(id.xy) + 0.5) / P.n;
  let e = 0.5 / P.n;
  let hx = hfield(p + vec2f(e, 0.0)) - hfield(p - vec2f(e, 0.0));
  let hy = hfield(p + vec2f(0.0, e)) - hfield(p - vec2f(0.0, e));
  let slope = vec2f(hx, hy) / (2.0 * e) * 0.012;
  // refraction through the surface normal (small-slope Snell): displacement ∝ slope · depth
  let q = fract(p + slope * P.depth);
  // bilinear splat (8-bit fixed-point weights)
  let s = u32(P.size);
  let x = q * P.size - 0.5;
  let i0 = floor(x);
  let f = x - i0;
  var w = array<f32, 4>((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
  for (var k = 0u; k < 4u; k++) {
    let o = vec2f(f32(k & 1u), f32(k >> 1u));
    let c = vec2u(nzMod2(i0 + o, P.size));
    atomicAdd(&accum[c.y * s + c.x], u32(w[k] * 256.0 + 0.5));
  }
}`;

const CAUSTIC_FINISH_WGSL = /* wgsl */ `
struct CP { n: f32, depth: f32, size: f32, pad: f32 }
@group(0) @binding(0) var<storage, read> accum: array<u32>;
@group(0) @binding(1) var<uniform> P: CP;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let s = i32(P.size);
  if (i32(id.x) >= s || i32(id.y) >= s) { return; }
  // light blur (3x3 tent) with wrap, then normalise to mean 1 and compress highlights
  var acc = 0.0;
  var wsum = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let k = select(1.0, 2.0, x == 0) * select(1.0, 2.0, y == 0);
      let c = (vec2i(id.xy) + vec2i(x, y) + vec2i(s)) % vec2i(s);
      acc += f32(accum[c.y * s + c.x]) / 256.0 * k;
      wsum += k;
    }
  }
  let mean = P.n * P.n / (P.size * P.size);
  var c = acc / wsum / mean;
  c = c / (1.0 + c * 0.18);
  textureStore(dst, id.xy, vec4f(vec3f(c * 1.18), 1.0));
}`;

// ─────────────────────────────────────────────────────────────── 3D cloud noise (compute)

const NOISE3D_WGSL = /* wgsl */ `
${NOISE_WGSL}
struct NP { zOffset: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var dst: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(1) var<uniform> NPu: NP;
fn pworley3(p: vec3f, per: f32) -> f32 {
  let i = floor(p);
  let f = fract(p);
  var d = 9.0;
  for (var z = -1; z <= 1; z++) {
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let o = vec3f(f32(x), f32(y), f32(z));
        let r = o + phash33(nzMod3(i + o, per)) - f;
        d = min(d, dot(r, r));
      }
    }
  }
  return 1.0 - sqrt(d);
}
fn pgrad3(c: vec3f, per: f32) -> vec3f { return normalize(phash33(nzMod3(c, per)) * 2.0 - 1.0 + 1e-4); }
fn pperlin3(p: vec3f, per: f32) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let n000 = dot(pgrad3(i, per), f);
  let n100 = dot(pgrad3(i + vec3f(1.0, 0.0, 0.0), per), f - vec3f(1.0, 0.0, 0.0));
  let n010 = dot(pgrad3(i + vec3f(0.0, 1.0, 0.0), per), f - vec3f(0.0, 1.0, 0.0));
  let n110 = dot(pgrad3(i + vec3f(1.0, 1.0, 0.0), per), f - vec3f(1.0, 1.0, 0.0));
  let n001 = dot(pgrad3(i + vec3f(0.0, 0.0, 1.0), per), f - vec3f(0.0, 0.0, 1.0));
  let n101 = dot(pgrad3(i + vec3f(1.0, 0.0, 1.0), per), f - vec3f(1.0, 0.0, 1.0));
  let n011 = dot(pgrad3(i + vec3f(0.0, 1.0, 1.0), per), f - vec3f(0.0, 1.0, 1.0));
  let n111 = dot(pgrad3(i + vec3f(1.0, 1.0, 1.0), per), f - vec3f(1.0, 1.0, 1.0));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(dst);
  let id = vec3u(gid.x, gid.y, gid.z + NPu.zOffset);
  if (any(id >= size)) { return; }
  let p = (vec3f(id) + 0.5) / vec3f(size);
  var pf = 0.0;
  var amp = 0.5;
  var per = 4.0;
  var norm = 0.0;
  for (var i = 0; i < 4; i++) {
    pf += amp * pperlin3(p * per, per);
    norm += amp;
    amp *= 0.5;
    per *= 2.0;
  }
  pf = pf / norm * 0.5 + 0.5;
  let w1 = pworley3(p * 4.0, 4.0);
  let w2 = pworley3(p * 8.0, 8.0);
  let w3 = pworley3(p * 16.0, 16.0);
  let w4 = pworley3(p * 32.0, 32.0);
  let wf = w1 * 0.625 + w2 * 0.25 + w3 * 0.125;
  // Perlin–Worley: Perlin remapped by the Worley FBM (billowy, connected)
  var pw = clamp((pf - (wf - 1.0)) / (1.0 - (wf - 1.0)), 0.0, 1.0);
  pw = clamp((pw - 0.35) / 0.65, 0.0, 1.0);
  textureStore(dst, id, vec4f(pw, w2 * 0.625 + w3 * 0.25 + w4 * 0.125, w3, w4));
}`;

const NOISE3D_SLICE_DEPTH = 16;

export interface EnvTextures {
  /** 2D array: layer 0 = water detail normals (rg = n.xz·0.5+0.5, b = n.y, a = height), layer 1 = foam (r lace, g/b noise). */
  detail: Texture;
  caustics: Texture;
  weather: Texture;
  sand: Texture;
  sandNormal: Texture;
  /** 3D cloud noise (created on demand by ensureNoise3D). */
  noise3D: Texture | null;
  ensureNoise3D(size: number): Texture;
  dispose(): void;
}

/** Generate the textures (flushed in small batches outside a frame to avoid GPU TDR). */
export function createEnvTextures(renderer: Renderer, lowSpec: boolean): EnvTextures {
  const dev = renderer.device;
  const passes: FullscreenPass[] = [];
  const targets: RenderTarget[] = [];
  const buffers: GPUBuffer[] = [];
  const params: Params<Record<string, { value: number }>>[] = [];

  function gen(size: number, code: string, entry: string, name: string): Texture {
    const rt = storageTarget(size, size, 'rgba8unorm', { mips: true, repeat: true, label: name });
    const pass = new FullscreenPass(dev, renderer.resources, { name, fragment: code, entry });
    pass.render(rt, { encoder: renderer.encoder });
    renderer.generateMipmaps(rt);
    renderer.flush();
    passes.push(pass);
    targets.push(rt);
    return rt.texture;
  }

  const ts = lowSpec ? 256 : 512;
  const detailRT = storageTarget(ts, ts, 'rgba8unorm', { mips: true, repeat: true, label: 'env.detail', layers: 2 });
  targets.push(detailRT);
  for (const [i, code] of [waterNormalWGSL(91), FOAM_WGSL].entries()) {
    const pass = new FullscreenPass(dev, renderer.resources, { name: `env.detail${i}`, fragment: code, entry: 'fs' });
    pass.render(detailRT, { encoder: renderer.encoder, layer: i });
    passes.push(pass);
  }
  renderer.generateMipmaps(detailRT);
  renderer.flush();
  const weather = gen(ts, WEATHER_WGSL, 'fs', 'env.weather');
  const sand = gen(512, SAND_WGSL, 'albedo', 'env.sand');
  const sandNormal = gen(512, SAND_WGSL, 'normal', 'env.sandNormal');

  // caustics: splat N² photons into an atomic accumulation buffer, then blur + normalise into a mip-mapped texture
  const csize = 256;
  const n = lowSpec ? 384 : 640;
  const accum = dev.createBuffer({ label: 'env.causticAccum', size: csize * csize * 4, usage: BufferUsage.STORAGE | BufferUsage.COPY_DST });
  buffers.push(accum);
  const causticEnc = renderer.encoder;
  causticEnc.clearBuffer(accum);
  const cp = new Params(dev, 'CP', { n: { value: n }, depth: { value: 1 }, size: { value: csize }, pad: { value: 0 } });
  cp.upload();
  params.push(cp);
  const splat: ComputeKernel = kernel(renderer, CAUSTIC_SPLAT_WGSL, 'main', 'env.causticSplat');
  splat.dispatch(causticEnc, [
    { binding: 0, resource: { buffer: accum } },
    { binding: 1, resource: { buffer: cp.buffer } },
  ], [Math.ceil(n / 8), Math.ceil(n / 8)]);
  const caustRT = storageTarget(csize, csize, 'rgba8unorm', { mips: true, repeat: true, label: 'env.caustics' });
  targets.push(caustRT);
  const finish = kernel(renderer, CAUSTIC_FINISH_WGSL, 'main', 'env.causticFinish');
  finish.dispatch(causticEnc, [
    { binding: 0, resource: { buffer: accum } },
    { binding: 1, resource: { buffer: cp.buffer } },
    { binding: 2, resource: storageView(caustRT, dev) },
  ], [csize / 8, csize / 8]);
  renderer.generateMipmaps(caustRT);
  renderer.flush();

  let noise: { texture: GPUTexture; tex: Texture } | null = null;
  let noiseKernel: ComputeKernel | null = null;
  const out: EnvTextures = {
    detail: detailRT.texture,
    caustics: caustRT.texture,
    weather,
    sand,
    sandNormal,
    noise3D: null,
    ensureNoise3D(size: number): Texture {
      if (noise && noise.texture.width === size) return noise.tex;
      noise?.texture.destroy();
      noise = storage3D(dev, size, 'rgba8unorm', 'env.cloudNoise3D');
      noiseKernel ??= kernel(renderer, NOISE3D_WGSL, 'main', 'env.noise3D');
      const view = noise.texture.createView({ dimension: '3d' });
      const wgXY = Math.ceil(size / 4);
      // Dispatch Z-slices in small batches (flushed separately outside a frame) so a 128³ bake never
      // exceeds the 2 s Windows D3D12 TDR timeout on integrated GPUs.
      for (let z = 0; z < size; z += NOISE3D_SLICE_DEPTH) {
        const depth = Math.min(NOISE3D_SLICE_DEPTH, size - z);
        const ubo = dev.createBuffer({ label: `env.noise3D.z${z}`, size: 16, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
        dev.queue.writeBuffer(ubo, 0, new Uint32Array([z, 0, 0, 0]));
        buffers.push(ubo);
        noiseKernel.dispatch(
          renderer.encoder,
          [
            { binding: 0, resource: view },
            { binding: 1, resource: { buffer: ubo } },
          ],
          [wgXY, wgXY, Math.ceil(depth / 4)],
        );
        renderer.flush();
      }
      out.noise3D = noise.tex;
      return noise.tex;
    },
    dispose() {
      for (const p of passes) p.dispose();
      for (const t of targets) t.dispose();
      for (const b of buffers) b.destroy();
      for (const p of params) p.destroy();
      noise?.texture.destroy();
    },
  };
  return out;
}
