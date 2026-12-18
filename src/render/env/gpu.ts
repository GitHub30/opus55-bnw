/**
 * Small helpers for the environment's own GPU passes (compute kernels, storage textures, parameter blocks).
 */
import {
  ComputeKernel,
  ExternalTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  RenderTarget,
  TextureUsage,
  UniformBuffer,
  UniformLayout,
  inferUniformType,
  type Renderer,
  type Texture,
  type UniformType,
} from '../../gpu';

/** A uniform block for a compute / fullscreen pass, declared from `{ value }` records (same inference as materials). */
export class Params<T extends Record<string, { value: unknown; type?: UniformType }>> {
  readonly layout: UniformLayout;
  readonly ubo: UniformBuffer;
  constructor(
    device: GPUDevice,
    readonly structName: string,
    readonly u: T,
  ) {
    const members = Object.entries(u).map(([name, v]) => {
      const t = v.type ?? inferUniformType(v.value);
      if (!t || t === 'texture') throw new Error(`Params ${structName}.${name}: unsupported value`);
      return { name, type: t as UniformType };
    });
    this.layout = new UniformLayout(structName, members);
    this.ubo = new UniformBuffer(device, this.layout, structName);
  }
  /** WGSL struct + binding declaration. */
  decl(group: number, binding: number, varName: string): string {
    return `${this.layout.wgsl()}\n@group(${group}) @binding(${binding}) var<uniform> ${varName}: ${this.structName};\n`;
  }
  upload(): void {
    this.ubo.setAll(this.u as Record<string, { value: unknown }>);
    this.ubo.upload();
  }
  get buffer(): GPUBuffer {
    return this.ubo.buffer;
  }
  destroy(): void {
    this.ubo.destroy();
  }
}

/** Storage-writable 2D render target (compute output that materials can sample, optionally mip-mapped). */
export function storageTarget(w: number, h: number, format: GPUTextureFormat, opts: { mips?: boolean; repeat?: boolean; label: string; layers?: number }): RenderTarget {
  const rt = new RenderTarget(w, h, {
    formats: [format],
    usage: TextureUsage.STORAGE_BINDING,
    mipmaps: !!opts.mips,
    label: opts.label,
    dimension: opts.layers ? '2d-array' : '2d',
    depthOrLayers: opts.layers ?? 1,
  });
  const t = rt.texture;
  t.name = opts.label;
  if (opts.repeat) t.wrapS = t.wrapT = RepeatWrapping;
  t.minFilter = opts.mips ? LinearMipmapLinearFilter : LinearFilter;
  t.anisotropy = opts.mips && opts.repeat ? 8 : 1;
  return rt;
}

/** View of mip 0 of a storage target for a compute binding. */
export function storageView(rt: RenderTarget, device: GPUDevice): GPUTextureView {
  rt.ensure(device);
  return rt.gpuColor[0].createView({ dimension: rt.dimension === '2d-array' ? '2d-array' : '2d', baseMipLevel: 0, mipLevelCount: 1 });
}

/** Sampleable view of a render target texture. */
export function sampleView(rt: RenderTarget, device: GPUDevice): GPUTextureView {
  rt.ensure(device);
  return rt.texture.gpu!.view;
}

/** A tiling 3D texture written by compute (cloud noise). */
export function storage3D(device: GPUDevice, size: number, format: GPUTextureFormat, label: string): { texture: GPUTexture; tex: Texture } {
  const texture = device.createTexture({
    label,
    size: { width: size, height: size, depthOrArrayLayers: size },
    dimension: '3d',
    format,
    usage: TextureUsage.STORAGE_BINDING | TextureUsage.TEXTURE_BINDING,
  });
  const tex = new ExternalTexture({ texture, view: texture.createView({ dimension: '3d' }), viewDimension: '3d', format });
  tex.wrapS = tex.wrapT = tex.wrapR = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.name = label;
  return { texture, tex };
}

export function kernel(renderer: Renderer, code: string, entry: string, label: string): ComputeKernel {
  return new ComputeKernel(renderer.device, code, entry, label);
}

export function linearSampler(renderer: Renderer, repeat: boolean, mips = true): GPUSampler {
  const a: GPUAddressMode = repeat ? 'repeat' : 'clamp-to-edge';
  return renderer.resources.sampler({ addressModeU: a, addressModeV: a, addressModeW: a, magFilter: 'linear', minFilter: 'linear', mipmapFilter: mips ? 'linear' : 'nearest', lodMaxClamp: mips ? 32 : 0 });
}

/** Common WGSL hash / periodic noise helpers (tiling textures, clouds). */
export const NOISE_WGSL = /* wgsl */ `
fn nzMod2(x: vec2f, y: f32) -> vec2f { return x - y * floor(x / y); }
fn nzMod3(x: vec3f, y: f32) -> vec3f { return x - y * floor(x / y); }
fn phash22(p: vec2f) -> vec2f {
  var p3 = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
fn phash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn phash33(q: vec3f) -> vec3f {
  var p = fract(q * vec3f(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
fn pgrad(c: vec2f, per: f32) -> vec2f {
  let h = phash22(nzMod2(c, per)) * 2.0 - 1.0;
  return normalize(h + 1e-4);
}
// periodic gradient noise, ~[-1, 1]
fn pnoise(p: vec2f, per: f32) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let a = dot(pgrad(i, per), f);
  let b = dot(pgrad(i + vec2f(1.0, 0.0), per), f - vec2f(1.0, 0.0));
  let c = dot(pgrad(i + vec2f(0.0, 1.0), per), f - vec2f(0.0, 1.0));
  let d = dot(pgrad(i + vec2f(1.0, 1.0), per), f - vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.414;
}
fn pfbm(q: vec2f, per0: f32, oct: i32, gain: f32) -> f32 {
  var s = 0.0;
  var a = 0.5;
  var n = 0.0;
  var p = q;
  var per = per0;
  for (var i = 0; i < 8; i++) {
    if (i >= oct) { break; }
    s += a * pnoise(p, per);
    n += a;
    p *= 2.0;
    per *= 2.0;
    a *= gain;
  }
  return s / n;
}
// periodic Worley: x = F1, y = F2
fn pworley(p: vec2f, per: f32) -> vec2f {
  let i = floor(p);
  let f = fract(p);
  var f1 = 8.0;
  var f2 = 8.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let o = vec2f(f32(x), f32(y));
      let h = phash22(nzMod2(i + o, per));
      let r = o + h - f;
      let d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  }
  return sqrt(vec2f(f1, f2));
}
`;
