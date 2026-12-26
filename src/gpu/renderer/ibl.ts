/**
 * Image-based lighting from the environment's `envSkyRadiance(dir)`:
 *   1. capture: radiance cube (128², full mip chain) by evaluating the environment function per texel
 *   2. prefilter: GGX importance-sampled specular cube (128² … 4², roughness = mip / (levels-1)),
 *      sampling the capture with PDF-based LOD (filtered importance sampling)
 *   3. irradiance: L2 spherical harmonics (E/π, 9 × vec4) reduced on the GPU
 * plus the split-sum DFG lookup table (computed once).
 * Results are double-buffered so a frame never samples a cube that is being written.
 */
import { BufferUsage, ShaderStage, TextureUsage } from '../core/flags';

const CAPTURE_SIZE = 256;
const SPEC_SIZE = 256;
const SPEC_LEVELS = 7; // 256 … 4

export const DIR_FROM_FACE_WGSL = /* wgsl */ `
fn cubeDir(face: u32, uv: vec2f) -> vec3f {
  // uv in [0,1], WebGPU cube face orientation (same as D3D/Vulkan): +X, -X, +Y, -Y, +Z, -Z
  let a = uv * 2.0 - 1.0;
  switch face {
    case 0u: { return normalize(vec3f(1.0, -a.y, -a.x)); }
    case 1u: { return normalize(vec3f(-1.0, -a.y, a.x)); }
    case 2u: { return normalize(vec3f(a.x, 1.0, a.y)); }
    case 3u: { return normalize(vec3f(a.x, -1.0, -a.y)); }
    case 4u: { return normalize(vec3f(a.x, -a.y, 1.0)); }
    default: { return normalize(vec3f(-a.x, -a.y, -1.0)); }
  }
}
`;

const PREFILTER_WGSL = /* wgsl */ `
${DIR_FROM_FACE_WGSL}
struct P { roughness: f32, size: f32, srcSize: f32, srcLevels: f32 }
@group(0) @binding(0) var src: texture_cube<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dst: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var<uniform> p: P;

const PI = 3.141592653589793;
fn radicalInverse(b: u32) -> f32 {
  var bits = b;
  bits = (bits << 16u) | (bits >> 16u);
  bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
  bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
  bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
  bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
  return f32(bits) * 2.3283064365386963e-10;
}
fn importanceGGX(xi: vec2f, N: vec3f, a: f32) -> vec3f {
  let phi = 2.0 * PI * xi.x;
  let cosT = sqrt((1.0 - xi.y) / (1.0 + (a * a - 1.0) * xi.y));
  let sinT = sqrt(1.0 - cosT * cosT);
  let H = vec3f(cos(phi) * sinT, sin(phi) * sinT, cosT);
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(N.z) < 0.999);
  let T = normalize(cross(up, N));
  let B = cross(N, T);
  return normalize(T * H.x + B * H.y + N * H.z);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = u32(p.size);
  if (id.x >= size || id.y >= size) { return; }
  let N = cubeDir(id.z, (vec2f(id.xy) + 0.5) / p.size);
  if (p.roughness <= 0.0) {
    textureStore(dst, id.xy, id.z, vec4f(textureSampleLevel(src, samp, N, 0.0).rgb, 1.0));
    return;
  }
  let a = p.roughness * p.roughness;
  let V = N;
  var sum = vec3f(0.0);
  var w = 0.0;
  let SAMPLES = 96u;
  let texelSA = 4.0 * PI / (6.0 * p.srcSize * p.srcSize);
  for (var i = 0u; i < SAMPLES; i++) {
    let xi = vec2f(f32(i) / f32(SAMPLES), radicalInverse(i));
    let H = importanceGGX(xi, N, a);
    let L = normalize(2.0 * dot(V, H) * H - V);
    let NdotL = dot(N, L);
    if (NdotL > 0.0) {
      let NdotH = max(dot(N, H), 0.0);
      let a2 = a * a;
      let d = NdotH * NdotH * (a2 - 1.0) + 1.0;
      let D = a2 / (PI * d * d);
      let pdf = D * 0.25 + 1e-4;
      let sampleSA = 1.0 / (f32(SAMPLES) * pdf);
      let lod = clamp(0.5 * log2(sampleSA / texelSA) + 1.0, 0.0, p.srcLevels - 1.0);
      sum += textureSampleLevel(src, samp, L, lod).rgb * NdotL;
      w += NdotL;
    }
  }
  textureStore(dst, id.xy, id.z, vec4f(sum / max(w, 1e-4), 1.0));
}
`;

const SH_WGSL = /* wgsl */ `
${DIR_FROM_FACE_WGSL}
@group(0) @binding(0) var src: texture_cube<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<storage, read_write> outSH: array<vec4f, 9>;
const N = 16u; // face resolution sampled
var<workgroup> acc: array<vec4f, 256>;

fn basis(d: vec3f) -> array<f32, 9> {
  return array<f32, 9>(
    0.282095,
    0.488603 * d.y, 0.488603 * d.z, 0.488603 * d.x,
    1.092548 * d.x * d.y, 1.092548 * d.y * d.z, 0.315392 * (3.0 * d.z * d.z - 1.0),
    1.092548 * d.x * d.z, 0.546274 * (d.x * d.x - d.y * d.y)
  );
}

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) li: u32) {
  // each thread: 6 faces * 16 * 16 = 1536 texels → 6 per thread
  var c: array<vec3f, 9>;
  var wsum = 0.0;
  for (var k = 0u; k < 6u; k++) {
    let t = li * 6u + k;
    let face = t / (N * N);
    let r = t % (N * N);
    let uv = (vec2f(f32(r % N), f32(r / N)) + 0.5) / f32(N);
    let d = cubeDir(face, uv);
    let a = uv * 2.0 - 1.0;
    let tmp = 1.0 + a.x * a.x + a.y * a.y;
    let w = 4.0 / (sqrt(tmp) * tmp);
    let col = textureSampleLevel(src, samp, d, 4.0).rgb;
    let b = basis(d);
    for (var j = 0u; j < 9u; j++) { c[j] += col * b[j] * w; }
    wsum += w;
  }
  for (var j = 0u; j < 9u; j++) {
    acc[li] = vec4f(c[j], wsum);
    workgroupBarrier();
    var stride = 128u;
    loop {
      if (stride == 0u) { break; }
      if (li < stride) { acc[li] += acc[li + stride]; }
      workgroupBarrier();
      stride = stride >> 1u;
    }
    if (li == 0u) {
      let total = acc[0];
      // Gentle Hanning window suppresses L2 SH ringing under high-contrast sunset/storm skies
      let win = select(select(1.0, 0.97, j >= 1u), 0.88, j >= 4u);
      outSH[j] = vec4f(total.rgb * (win * 4.0 * 3.141592653589793 / total.w), 0.0);
    }
    workgroupBarrier();
  }
}
`;

const BRDF_WGSL = /* wgsl */ `
@group(0) @binding(0) var dst: texture_storage_2d<rgba16float, write>;
const PI = 3.141592653589793;
fn radicalInverse(b: u32) -> f32 {
  var bits = b;
  bits = (bits << 16u) | (bits >> 16u);
  bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
  bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
  bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
  bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
  return f32(bits) * 2.3283064365386963e-10;
}
fn V_SmithCorrelated(a: f32, NdotV: f32, NdotL: f32) -> f32 {
  let a2 = a * a;
  let gv = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
  let gl = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-6);
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = 128u;
  if (id.x >= size || id.y >= size) { return; }
  let NdotV = max((f32(id.x) + 0.5) / f32(size), 1e-3);
  let rough = max((f32(id.y) + 0.5) / f32(size), 0.02);
  let a = rough * rough;
  let V = vec3f(sqrt(1.0 - NdotV * NdotV), 0.0, NdotV);
  var A = 0.0;
  var B = 0.0;
  let S = 512u;
  for (var i = 0u; i < S; i++) {
    let xi = vec2f(f32(i) / f32(S), radicalInverse(i));
    let phi = 2.0 * PI * xi.x;
    let cosT = sqrt((1.0 - xi.y) / (1.0 + (a * a - 1.0) * xi.y));
    let sinT = sqrt(1.0 - cosT * cosT);
    let H = vec3f(cos(phi) * sinT, sin(phi) * sinT, cosT);
    let L = normalize(2.0 * dot(V, H) * H - V);
    let NdotL = max(L.z, 0.0);
    let NdotH = max(H.z, 0.0);
    let VdotH = max(dot(V, H), 0.0);
    if (NdotL > 0.0) {
      let Vis = V_SmithCorrelated(a, NdotV, NdotL) * 4.0 * NdotL * VdotH / max(NdotH, 1e-6);
      let Fc = pow(1.0 - VdotH, 5.0);
      A += (1.0 - Fc) * Vis;
      B += Fc * Vis;
    }
  }
  textureStore(dst, id.xy, vec4f(A / f32(S), B / f32(S), 0.0, 1.0));
}
`;

export interface IBLTargets {
  specular: GPUTexture;
  specularView: GPUTextureView;
  sh: GPUBuffer;
}

export class IBL {
  readonly brdfLUT: GPUTexture;
  readonly brdfView: GPUTextureView;
  private capture: GPUTexture;
  private captureCubeView: GPUTextureView;
  private sets: IBLTargets[];
  private current = 0;
  /** Bumped when `targets` changes (frame bind groups must be rebuilt). */
  generation = 0;
  private prefilterPipe: GPUComputePipeline;
  private shPipe: GPUComputePipeline;
  private sampler: GPUSampler;
  private prefilterUniforms: GPUBuffer[] = [];

  constructor(private device: GPUDevice) {
    const dev = device;
    this.sampler = dev.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' });
    // BRDF LUT (once, 128² for crisp grazing Fresnel response)
    this.brdfLUT = dev.createTexture({ label: 'brdfLUT', size: [128, 128], format: 'rgba16float', usage: TextureUsage.STORAGE_BINDING | TextureUsage.TEXTURE_BINDING });
    this.brdfView = this.brdfLUT.createView();
    const brdfPipe = dev.createComputePipeline({ label: 'brdf-lut', layout: 'auto', compute: { module: dev.createShaderModule({ code: BRDF_WGSL }), entryPoint: 'main' } });
    {
      const enc = dev.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(brdfPipe);
      pass.setBindGroup(0, dev.createBindGroup({ layout: brdfPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.brdfView }] }));
      pass.dispatchWorkgroups(16, 16);
      pass.end();
      dev.queue.submit([enc.finish()]);
    }
    const captureMips = Math.floor(Math.log2(CAPTURE_SIZE)) + 1;
    this.capture = dev.createTexture({
      label: 'ibl-capture',
      size: [CAPTURE_SIZE, CAPTURE_SIZE, 6],
      format: 'rgba16float',
      mipLevelCount: captureMips,
      usage: TextureUsage.STORAGE_BINDING | TextureUsage.TEXTURE_BINDING | TextureUsage.RENDER_ATTACHMENT,
    });
    this.captureCubeView = this.capture.createView({ dimension: 'cube' });
    this.sets = [0, 1].map((i) => {
      const specular = dev.createTexture({
        label: `ibl-specular-${i}`,
        size: [SPEC_SIZE, SPEC_SIZE, 6],
        format: 'rgba16float',
        mipLevelCount: SPEC_LEVELS,
        usage: TextureUsage.STORAGE_BINDING | TextureUsage.TEXTURE_BINDING,
      });
      const sh = dev.createBuffer({ label: `ibl-sh-${i}`, size: 9 * 16, usage: BufferUsage.STORAGE | BufferUsage.COPY_DST });
      // neutral grey until the first capture
      const init = new Float32Array(36);
      for (let k = 0; k < 3; k++) init[k] = 0.5 / 0.282095;
      dev.queue.writeBuffer(sh, 0, init);
      return { specular, specularView: specular.createView({ dimension: 'cube' }), sh };
    });
    this.prefilterPipe = dev.createComputePipeline({ label: 'ibl-prefilter', layout: 'auto', compute: { module: dev.createShaderModule({ code: PREFILTER_WGSL }), entryPoint: 'main' } });
    this.shPipe = dev.createComputePipeline({ label: 'ibl-sh', layout: 'auto', compute: { module: dev.createShaderModule({ code: SH_WGSL }), entryPoint: 'main' } });
    for (let m = 0; m < SPEC_LEVELS; m++) this.prefilterUniforms.push(dev.createBuffer({ size: 16, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST }));
  }

  get targets(): IBLTargets {
    return this.sets[this.current];
  }

  /** The capture cube texture (2d-array storage view per mip 0) that the caller fills with sky radiance. */
  get captureTexture(): GPUTexture {
    return this.capture;
  }
  get captureSize(): number {
    return CAPTURE_SIZE;
  }

  /**
   * After the caller wrote mip 0 of the capture cube (all 6 layers): build its mips, prefilter into the
   * idle specular set, compute SH, then swap.
   */
  process(encoder: GPUCommandEncoder, genMips: (tex: GPUTexture, layers: number, enc: GPUCommandEncoder) => void): void {
    const dev = this.device;
    genMips(this.capture, 6, encoder);
    const next = this.sets[1 - this.current];
    const pass = encoder.beginComputePass({ label: 'ibl' });
    pass.setPipeline(this.prefilterPipe);
    for (let m = 0; m < SPEC_LEVELS; m++) {
      const size = SPEC_SIZE >> m;
      const rough = m / (SPEC_LEVELS - 1);
      dev.queue.writeBuffer(this.prefilterUniforms[m], 0, new Float32Array([rough, size, CAPTURE_SIZE, this.capture.mipLevelCount]));
      const bg = dev.createBindGroup({
        layout: this.prefilterPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.captureCubeView },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: next.specular.createView({ dimension: '2d-array', baseMipLevel: m, mipLevelCount: 1 }) },
          { binding: 3, resource: { buffer: this.prefilterUniforms[m] } },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8), 6);
    }
    pass.setPipeline(this.shPipe);
    pass.setBindGroup(
      0,
      dev.createBindGroup({
        layout: this.shPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.captureCubeView },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: { buffer: next.sh } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    this.current = 1 - this.current;
    this.generation++;
  }

  destroy(): void {
    this.brdfLUT.destroy();
    this.capture.destroy();
    for (const s of this.sets) {
      s.specular.destroy();
      s.sh.destroy();
    }
  }
}

export const CAPTURE_WGSL = /* wgsl */ `
${DIR_FROM_FACE_WGSL}
@group(1) @binding(0) var captureDst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8, 1)
fn captureMain(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(captureDst).x;
  if (id.x >= size || id.y >= size) { return; }
  let d = cubeDir(id.z, (vec2f(id.xy) + 0.5) / f32(size));
  let c = envSkyRadiance(d);
  textureStore(captureDst, id.xy, id.z, vec4f(min(c, vec3f(60000.0)), 1.0));
}
`;

export { ShaderStage };
