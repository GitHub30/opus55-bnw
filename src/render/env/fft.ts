/**
 * GPU-only high-frequency ocean detail: Tessendorf FFT waves on top of the CPU-mirrored Gerstner swell.
 *
 * Per cascade (patch size L_c, N×N): a compute pass evaluates the time-evolved spectrum h(k,t) =
 * h0(k)e^{iωt} + conj(h0(−k))e^{−iωt} (h0 from a hash-seeded Gaussian, so no initial buffer; saturated
 * k⁻⁴ equilibrium spectrum with a wind-aligned cos² spread, restricted to the cascade's wavenumber band and to
 * wavelengths shorter than the swell's shortest Gerstner wave). Four complex fields are packed (Dx + iDz,
 * h + i∂Dx/∂x, ∂h/∂x + i∂h/∂z, ∂Dz/∂z + i∂Dx/∂z) and inverse-transformed with a workgroup-shared radix-2
 * FFT (one workgroup per row, then per column). A finalize pass writes a mip-mapped 2D array texture:
 * layer 2c = displacement (Dx, h, Dz), layer 2c+1 = slope (∂h/∂x, ∂h/∂z, J − 1) where J is the Jacobian of
 * the horizontal displacement (J < 1: compression → whitecaps).
 *
 * The amplitude is small (detail only): waterHeight/waterNormal remain the Gerstner swell exactly.
 */
import { BufferUsage, Vector4, type Renderer, type RenderTarget, type ComputeKernel } from '../../gpu';
import { G } from './waves';
import { Params, kernel, storageTarget, storageView } from './gpu';
import type { SeaState } from './presets';

export interface FFTConfig {
  /** 0 = off */
  cascades: number;
  size: number;
}

/** Patch sizes (world units) of the cascades. */
export const FFT_PATCH = [40, 9.7, 2.3];

function specParams() {
  return {
    /** N, L, time, cascade index */
    info: { value: new Vector4() },
    /** B (slope variance per e-fold), wind cos, wind sin, k low */
    spec: { value: new Vector4() },
    /** k high, choppiness, speed, seed */
    spec2: { value: new Vector4() },
  };
}

function initH0WGSL(P: Params<ReturnType<typeof specParams>>): string {
  return /* wgsl */ `
${P.decl(0, 0, 'P')}
@group(0) @binding(1) var<storage, read_write> h0Buf: array<vec4f>;
const TWO_PI: f32 = 6.283185307;
fn hashu(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn rnd(m: i32, n: i32, salt: u32) -> f32 {
  let s = u32(P.spec2.w) * 2654435761u + u32(P.info.w) * 97u + salt;
  let h = hashu(hashu(bitcast<u32>(m) + s) ^ (bitcast<u32>(n) * 1664525u));
  return (f32(h) + 0.5) / 4294967296.0;
}
fn gauss2(m: i32, n: i32) -> vec2f {
  let u1 = rnd(m, n, 11u);
  let u2 = rnd(m, n, 23u);
  let r = sqrt(-2.0 * log(u1));
  return vec2f(r * cos(TWO_PI * u2), r * sin(TWO_PI * u2));
}
fn h0(m: i32, n: i32) -> vec2f {
  let dk = TWO_PI / P.info.y;
  let k = vec2f(f32(m), f32(n)) * dk;
  let kl = length(k);
  if (kl < P.spec.w || kl > P.spec2.x || kl < 1e-6) { return vec2f(0.0); }
  let c = dot(k / kl, P.spec.yz);
  let D = 0.8 * select(0.0, 4.0 * c * c, c > 0.0) + 0.2;
  let edge = smoothstep(P.spec.w, P.spec.w * 1.25, kl) * (1.0 - smoothstep(P.spec2.x * 0.8, P.spec2.x, kl));
  let F = P.spec.x / TWO_PI * D / (kl * kl * kl * kl) * edge;
  return gauss2(m, n) * sqrt(F * 0.5) * dk;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let N = u32(P.info.x);
  if (id.x >= N || id.y >= N) { return; }
  let m = i32(id.x) - i32(N / 2u);
  let n = i32(id.y) - i32(N / 2u);
  let a = h0(m, n);
  let b = h0(-m, -n);
  h0Buf[id.y * N + id.x] = vec4f(a.x, a.y, b.x, -b.y);
}`;
}

function spectrumWGSL(P: Params<ReturnType<typeof specParams>>): string {
  return /* wgsl */ `
${P.decl(0, 0, 'P')}
@group(0) @binding(1) var<storage, read_write> buf: array<vec4f>;
@group(0) @binding(2) var<storage, read> h0Buf: array<vec4f>;
const TWO_PI: f32 = 6.283185307;
fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn ci(a: vec2f) -> vec2f { return vec2f(-a.y, a.x); }
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let N = u32(P.info.x);
  if (id.x >= N || id.y >= N) { return; }
  let idx = id.y * N + id.x;
  let ab = h0Buf[idx];
  let m = i32(id.x) - i32(N / 2u);
  let n = i32(id.y) - i32(N / 2u);
  let dk = TWO_PI / P.info.y;
  let k = vec2f(f32(m), f32(n)) * dk;
  let kl = max(length(k), 1e-6);
  let w = sqrt(${G} * kl) * P.spec2.z * P.info.z;
  let e = vec2f(cos(w), sin(w));
  let ht = cmul(ab.xy, e) + cmul(ab.zw, vec2f(e.x, -e.y));
  let kx = k.x / kl;
  let kz = k.y / kl;
  // D = -i k̂ h
  let dx = -ci(ht) * kx;
  let dz = -ci(ht) * kz;
  let hx = ci(ht) * k.x;
  let hz = ci(ht) * k.y;
  let dxx = ht * (k.x * kx);
  let dzz = ht * (k.y * kz);
  let dxz = ht * (k.x * kz);
  // packed: F0 = Dx + iDz, F1 = h + iDxx, F2 = hx + ihz, F3 = Dzz + iDxz
  let f0 = dx + ci(dz);
  let f1 = ht + ci(dxx);
  let f2 = hx + ci(hz);
  let f3 = dzz + ci(dxz);
  let i = idx * 2u;
  buf[i] = vec4f(f0, f1);
  buf[i + 1u] = vec4f(f2, f3);
}`;
}

function fftWGSL(N: number): string {
  const H = N / 2;
  const LOG = Math.round(Math.log2(N));
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
var<workgroup> sh: array<vec4f, ${N * 2}>;
fn cmul2(a: vec4f, w: vec2f) -> vec4f {
  return vec4f(a.x * w.x - a.y * w.y, a.x * w.y + a.y * w.x, a.z * w.x - a.w * w.y, a.z * w.y + a.w * w.x);
}
fn run(t: u32, base: u32, stride: u32) {
  // bit-reversed load (each thread loads two elements)
  for (var r = 0u; r < 2u; r++) {
    let j = t + r * ${H}u;
    let src = (base + (reverseBits(j) >> ${32 - LOG}u) * stride) * 2u;
    sh[j * 2u] = buf[src];
    sh[j * 2u + 1u] = buf[src + 1u];
  }
  workgroupBarrier();
  var m = 2u;
  for (var s = 0u; s < ${LOG}u; s++) {
    let hm = m / 2u;
    let g = t / hm;
    let k = t % hm;
    let i0 = g * m + k;
    let i1 = i0 + hm;
    let ang = 6.283185307 * f32(k) / f32(m);
    let w = vec2f(cos(ang), sin(ang));
    let a0 = sh[i0 * 2u];
    let a1 = sh[i0 * 2u + 1u];
    let b0 = cmul2(sh[i1 * 2u], w);
    let b1 = cmul2(sh[i1 * 2u + 1u], w);
    workgroupBarrier();
    sh[i0 * 2u] = a0 + b0;
    sh[i0 * 2u + 1u] = a1 + b1;
    sh[i1 * 2u] = a0 - b0;
    sh[i1 * 2u + 1u] = a1 - b1;
    workgroupBarrier();
    m = m * 2u;
  }
  for (var r = 0u; r < 2u; r++) {
    let j = t + r * ${H}u;
    let dst = (base + j * stride) * 2u;
    buf[dst] = sh[j * 2u];
    buf[dst + 1u] = sh[j * 2u + 1u];
  }
}
@compute @workgroup_size(${H})
fn rows(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  run(lid.x, wid.x * ${N}u, 1u);
}
@compute @workgroup_size(${H})
fn cols(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  run(lid.x, wid.x, ${N}u);
}`;
}

function finalizeWGSL(P: Params<ReturnType<typeof specParams>>): string {
  return /* wgsl */ `
${P.decl(0, 0, 'P')}
@group(0) @binding(1) var<storage, read_write> buf: array<vec4f>;
@group(0) @binding(2) var dst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let N = u32(P.info.x);
  if (id.x >= N || id.y >= N) { return; }
  let sgn = select(-1.0, 1.0, ((id.x + id.y) & 1u) == 0u);
  let i = (id.y * N + id.x) * 2u;
  let a = buf[i] * sgn;
  let b = buf[i + 1u] * sgn;
  let lam = P.spec2.y;
  let Dx = a.x * lam;
  let Dz = a.y * lam;
  let h = a.z;
  let dxx = a.w * lam;
  let hx = b.x;
  let hz = b.y;
  let dzz = b.z * lam;
  let dxz = b.w * lam;
  let J = (1.0 + dxx) * (1.0 + dzz) - dxz * dxz;
  let c = i32(P.info.w);
  textureStore(dst, id.xy, c * 2, vec4f(Dx, h, Dz, 0.0));
  textureStore(dst, id.xy, c * 2 + 1, vec4f(hx, hz, J - 1.0, 0.0));
}`;
}

export class OceanFFT {
  readonly target: RenderTarget;
  readonly cascades: number;
  readonly size: number;
  private readonly params: Params<ReturnType<typeof specParams>>[] = [];
  private readonly buffers: GPUBuffer[] = [];
  private readonly h0Buffers: GPUBuffer[] = [];
  private readonly kInit: ComputeKernel;
  private readonly kSpec: ComputeKernel;
  private readonly kRows: ComputeKernel;
  private readonly kCols: ComputeKernel;
  private readonly kFin: ComputeKernel;
  private readonly bgs: { init: GPUBindGroup; spec: GPUBindGroup; rows: GPUBindGroup; cols: GPUBindGroup; fin: GPUBindGroup }[] = [];
  private h0Dirty = true;
  /** xyzw: 1/L of cascades 0..2, cascade count */
  readonly scales = new Vector4();
  /** slope variance carried by each cascade (B·ln(kHigh/kLow) for the k⁻⁴ saturation spectrum) */
  readonly variance = new Vector4();

  constructor(
    private readonly renderer: Renderer,
    cfg: FFTConfig,
  ) {
    const dev = renderer.device;
    this.cascades = Math.max(1, Math.min(3, cfg.cascades));
    this.size = cfg.size;
    const N = this.size;
    this.target = storageTarget(N, N, 'rgba16float', { mips: true, repeat: true, label: 'env.fft', layers: this.cascades * 2 });
    for (let c = 0; c < this.cascades; c++) {
      this.params.push(new Params(dev, 'FP', specParams()));
      this.buffers.push(dev.createBuffer({ label: `env.fft${c}`, size: N * N * 32, usage: BufferUsage.STORAGE }));
      this.h0Buffers.push(dev.createBuffer({ label: `env.fftH0_${c}`, size: N * N * 16, usage: BufferUsage.STORAGE }));
    }
    this.kInit = kernel(renderer, initH0WGSL(this.params[0]), 'main', 'env.fftInitH0');
    this.kSpec = kernel(renderer, spectrumWGSL(this.params[0]), 'main', 'env.fftSpectrum');
    const fft = fftWGSL(N);
    this.kRows = kernel(renderer, fft, 'rows', 'env.fftRows');
    this.kCols = kernel(renderer, fft, 'cols', 'env.fftCols');
    this.kFin = kernel(renderer, finalizeWGSL(this.params[0]), 'main', 'env.fftFinalize');
    const arr = storageView(this.target, dev);
    for (let c = 0; c < this.cascades; c++) {
      const pb = { binding: 0, resource: { buffer: this.params[c].buffer } };
      const bb = { binding: 1, resource: { buffer: this.buffers[c] } };
      const h0b1 = { binding: 1, resource: { buffer: this.h0Buffers[c] } };
      const h0b2 = { binding: 2, resource: { buffer: this.h0Buffers[c] } };
      this.bgs.push({
        init: this.kInit.bindGroup([pb, h0b1]),
        spec: this.kSpec.bindGroup([pb, bb, h0b2]),
        rows: this.kRows.bindGroup([{ binding: 0, resource: { buffer: this.buffers[c] } }]),
        cols: this.kCols.bindGroup([{ binding: 0, resource: { buffer: this.buffers[c] } }]),
        fin: this.kFin.bindGroup([pb, bb, { binding: 2, resource: arr }]),
      });
    }
    this.scales.set(1 / FFT_PATCH[0], 1 / FFT_PATCH[1], 1 / FFT_PATCH[2], this.cascades);
  }

  /** Spectrum parameters for a sea state (detail scales the slope variance; storms are rougher). */
  setSea(sea: SeaState): void {
    const N = this.size;
    const wind = (sea.windDir * Math.PI) / 180;
    const B = 0.006 * sea.detail * sea.detail;
    for (let c = 0; c < this.cascades; c++) {
      const L = FFT_PATCH[c];
      const kLow = c === 0 ? (2 * Math.PI) / (sea.lambdaMin * 0.95) : ((2 * Math.PI) / FFT_PATCH[c]) * 8;
      const kHigh = c + 1 < this.cascades ? ((2 * Math.PI) / FFT_PATCH[c + 1]) * 8 * 1.25 : (Math.PI * N) / L;
      const u = this.params[c].u;
      u.info.value.set(N, L, 0, c);
      u.spec.value.set(B, Math.cos(wind), Math.sin(wind), kLow);
      u.spec2.value.set(kHigh, 0.85 * sea.choppy, sea.speed, sea.seed);
      this.variance.setComponent(c, B * Math.log(Math.max(kHigh / kLow, 1)));
    }
    this.h0Dirty = true;
  }

  /** Record spectrum → FFT → finalize → mips for time t. */
  render(enc: GPUCommandEncoder, t: number): void {
    const N = this.size;
    const init = this.h0Dirty;
    this.h0Dirty = false;
    for (let c = 0; c < this.cascades; c++) {
      this.params[c].u.info.value.z = t;
      this.params[c].upload();
      const b = this.bgs[c];
      if (init) this.kInit.dispatch(enc, [b.init], [N / 8, N / 8]);
      this.kSpec.dispatch(enc, [b.spec], [N / 8, N / 8]);
      this.kRows.dispatch(enc, [b.rows], [N]);
      this.kCols.dispatch(enc, [b.cols], [N]);
      this.kFin.dispatch(enc, [b.fin], [N / 8, N / 8]);
    }
    this.renderer.generateMipmaps(this.target);
  }

  dispose(): void {
    this.target.dispose();
    for (const p of this.params) p.destroy();
    for (const b of this.buffers) b.destroy();
    for (const b of this.h0Buffers) b.destroy();
  }
}
