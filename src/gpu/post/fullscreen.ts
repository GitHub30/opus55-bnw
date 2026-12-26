/**
 * FullscreenPass — draw one full-screen triangle with a WGSL fragment shader into a render target (texture
 * generation, post-processing). Declared uniforms become `u.<name>`; textures `<name>` + sampler `<name>_s`.
 * The fragment entry receives `in: FSIn` with `in.uv` ((0,0) = top-left texel row 0, the same convention
 * texture sampling uses) and `in.pos` (@builtin(position)).
 *
 *   const pass = new FullscreenPass(device, {
 *     uniforms: { uTime: { value: 0 }, tSrc: { value: someTexture } },
 *     fragment: `@fragment fn fs(in: FSIn) -> @location(0) vec4f { return textureSample(tSrc, tSrc_s, in.uv) * u.uTime; }`,
 *   });
 *   pass.render(renderTarget);                // or pass.render(rt, { encoder, mip: 2, layer: 1 })
 *
 * ComputeKernel — thin wrapper over a compute pipeline with an 'auto' layout:
 *   const k = new ComputeKernel(device, code, 'main');
 *   k.dispatch(encoder, [ { binding: 0, resource: view }, … ], [gx, gy, gz]);
 */
import { BufferUsage } from '../core/flags';
import { UniformBuffer, UniformLayout, inferUniformType } from '../core/uniforms';
import { preprocess, type Defines } from '../core/preprocess';
import { splitUniforms, bindingToDimension, type UniformValue } from '../materials/program';
import type { Resources } from '../renderer/resources';
import type { RenderTarget } from '../textures/RenderTarget';
import { wgslTextureType } from '../renderer/Renderer';

export const FULLSCREEN_VS_WGSL = /* wgsl */ `
struct FSIn { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn fsVert(@builtin(vertex_index) i: u32) -> FSIn {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: FSIn;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}
`;

export interface FullscreenPassOptions {
  name?: string;
  uniforms?: Record<string, UniformValue>;
  /** WGSL with `@fragment fn <entry>(in: FSIn) -> @location(0) vec4f` (or a struct for multiple targets). */
  fragment: string;
  entry?: string;
  defines?: Defines;
  blend?: GPUBlendState;
}

interface Target {
  view: GPUTextureView;
  format: GPUTextureFormat;
  width: number;
  height: number;
  depthSlice?: number;
}

export class FullscreenPass {
  readonly uniforms: Record<string, UniformValue>;
  private module: GPUShaderModule;
  private layout: GPUBindGroupLayout;
  private pipelineLayout: GPUPipelineLayout;
  private pipelines = new Map<string, GPURenderPipeline>();
  private ubo: UniformBuffer;
  private textures: ReturnType<typeof splitUniforms>['textures'];
  private cachedBG: GPUBindGroup | null = null;
  private cachedBGKey = '';
  private boundScratch: (ReturnType<Resources['bindTexture']>)[] = [];

  constructor(
    readonly device: GPUDevice,
    readonly resources: Resources,
    private opts: FullscreenPassOptions,
  ) {
    this.uniforms = opts.uniforms ?? {};
    const { members, textures } = splitUniforms(this.uniforms, inferUniformType);
    this.textures = textures;
    const ul = new UniformLayout('Uniforms', members);
    this.ubo = new UniformBuffer(device, ul, `${opts.name ?? 'fullscreen'}.u`);
    let decl = ul.wgsl() + '\n@group(0) @binding(0) var<uniform> u: Uniforms;\n';
    const entries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: 2 | 4, buffer: { type: 'uniform' } }];
    textures.forEach((t, i) => {
      decl += `@group(0) @binding(${1 + i * 2}) var ${t.name}: ${wgslTextureType(t.type, t.filterable !== false)};\n@group(0) @binding(${2 + i * 2}) var ${t.name}_s: sampler;\n`;
      const depth = t.type === 'texture_depth_2d';
      const filt = t.filterable !== false && !depth;
      entries.push({ binding: 1 + i * 2, visibility: 2, texture: { sampleType: depth ? 'depth' : filt ? 'float' : 'unfilterable-float', viewDimension: bindingToDimension(t.type) } });
      entries.push({ binding: 2 + i * 2, visibility: 2, sampler: { type: filt ? 'filtering' : 'non-filtering' } });
    });
    const code = preprocess(`${FULLSCREEN_VS_WGSL}\n${decl}\n${opts.fragment}`, opts.defines ?? {});
    this.module = device.createShaderModule({ label: opts.name ?? 'fullscreen', code });
    if (import.meta.env?.DEV) {
      void this.module.getCompilationInfo().then((info) => {
        for (const m of info.messages) if (m.type === 'error') console.error(`[gpu] ${opts.name ?? 'fullscreen'} WGSL ${m.lineNum}:${m.linePos} ${m.message}\n> ${code.split('\n')[m.lineNum - 1] ?? ''}`);
      });
    }
    this.layout = device.createBindGroupLayout({ label: opts.name, entries });
    this.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
  }

  private pipeline(formats: GPUTextureFormat[]): GPURenderPipeline {
    const k = formats.length === 1 ? formats[0] : formats.join(',');
    let p = this.pipelines.get(k);
    if (!p) {
      p = this.device.createRenderPipeline({
        label: this.opts.name,
        layout: this.pipelineLayout,
        vertex: { module: this.module, entryPoint: 'fsVert' },
        fragment: { module: this.module, entryPoint: this.opts.entry ?? 'fs', targets: formats.map((format) => ({ format, blend: this.opts.blend })) },
        primitive: { topology: 'triangle-list' },
      });
      this.pipelines.set(k, p);
    }
    return p;
  }

  /** Render into a target (all color attachments of a RenderTarget, or an explicit view). */
  render(
    target: RenderTarget | Target,
    o: { encoder: GPUCommandEncoder; mip?: number; layer?: number; clear?: boolean; clearValue?: GPUColor; viewport?: [number, number, number, number] },
  ): void {
    const dev = this.device;
    let views: { view: GPUTextureView; format: GPUTextureFormat; depthSlice?: number }[];
    if ((target as RenderTarget).isRenderTarget) {
      const rt = target as RenderTarget;
      rt.ensure(dev);
      const mip = o.mip ?? 0;
      const layer = o.layer ?? 0;
      views = rt.formats.map((format, i) => {
        if (rt.dimension === '3d') return { view: rt.gpuColor[i].createView({ dimension: '3d', baseMipLevel: mip, mipLevelCount: 1 }), format, depthSlice: layer };
        return { view: rt.attachmentView(i, mip, layer), format };
      });
    } else {
      const t = target as Target;
      views = [{ view: t.view, format: t.format, depthSlice: t.depthSlice }];
    }
    this.ubo.setAll(this.uniforms as Record<string, { value: unknown }>);
    this.ubo.upload();
    const nTex = this.textures.length;
    let bg = this.cachedBG;
    if (nTex === 0) {
      if (!bg) {
        bg = dev.createBindGroup({ layout: this.layout, entries: [{ binding: 0, resource: { buffer: this.ubo.buffer } }] });
        this.cachedBG = bg;
        this.cachedBGKey = '0';
      }
    } else {
      const bound = this.boundScratch;
      bound.length = nTex;
      let key = '';
      for (let i = 0; i < nTex; i++) {
        const t = this.textures[i];
        const tex = t.get();
        const b = tex ? this.resources.bindTexture(tex) : null;
        bound[i] = b;
        const part = b ? b.key : `ph${t.type}`;
        key = i === 0 ? part : `${key},${part}`;
      }
      if (!bg || this.cachedBGKey !== key) {
        const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: this.ubo.buffer } }];
        for (let i = 0; i < nTex; i++) {
          const t = this.textures[i];
          const b = bound[i];
          const depth = t.type === 'texture_depth_2d';
          const filt = t.filterable !== false && !depth;
          entries.push({ binding: 1 + i * 2, resource: b ? b.view : this.resources.placeholder(bindingToDimension(t.type), depth ? 'depth' : filt ? 'float' : 'unfilterable') });
          entries.push({ binding: 2 + i * 2, resource: b && filt ? b.sampler : this.resources.sampler({ minFilter: 'nearest', magFilter: 'nearest' }) });
        }
        bg = dev.createBindGroup({ layout: this.layout, entries });
        this.cachedBG = bg;
        this.cachedBGKey = key;
      }
    }
    const pass = o.encoder.beginRenderPass({
      label: this.opts.name,
      colorAttachments: views.map((v) => ({
        view: v.view,
        depthSlice: v.depthSlice,
        loadOp: o.clear === false ? 'load' : 'clear',
        storeOp: 'store',
        clearValue: o.clearValue ?? [0, 0, 0, 0],
      })),
    });
    if (o.viewport) pass.setViewport(o.viewport[0], o.viewport[1], o.viewport[2], o.viewport[3], 0, 1);
    pass.setPipeline(this.pipeline(views.map((v) => v.format)));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  dispose(): void {
    this.cachedBG = null;
    this.cachedBGKey = '';
    this.ubo.destroy();
  }
}

export class ComputeKernel {
  readonly pipeline: GPUComputePipeline;
  constructor(
    readonly device: GPUDevice,
    code: string,
    entry = 'main',
    label = 'compute',
  ) {
    const module = device.createShaderModule({ label, code });
    if (import.meta.env?.DEV) {
      void module.getCompilationInfo().then((info) => {
        for (const m of info.messages) if (m.type === 'error') console.error(`[gpu] ${label} WGSL ${m.lineNum}:${m.linePos} ${m.message}`);
      });
    }
    this.pipeline = device.createComputePipeline({ label, layout: 'auto', compute: { module, entryPoint: entry } });
  }

  bindGroup(entries: GPUBindGroupEntry[], group = 0): GPUBindGroup {
    return this.device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(group), entries });
  }

  dispatch(encoder: GPUCommandEncoder, groups: GPUBindGroup[] | GPUBindGroupEntry[], workgroups: [number, number?, number?]): void {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    if (groups.length && (groups[0] as GPUBindGroupEntry).binding !== undefined) pass.setBindGroup(0, this.bindGroup(groups as GPUBindGroupEntry[]));
    else (groups as GPUBindGroup[]).forEach((g, i) => pass.setBindGroup(i, g));
    pass.dispatchWorkgroups(workgroups[0], workgroups[1] ?? 1, workgroups[2] ?? 1);
    pass.end();
  }
}

/** A uniform buffer filled from a Float32Array (compute parameters). */
export function makeUniformBuffer(device: GPUDevice, data: Float32Array, label = 'params'): GPUBuffer {
  const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
  device.queue.writeBuffer(b, 0, data);
  return b;
}
