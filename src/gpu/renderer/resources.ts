/**
 * GPU resource caches: vertex/index buffers (re-uploaded when an attribute's version changes, partial updates
 * via updateRanges), textures (uploaded from data / images / canvases, mip chains generated on the GPU),
 * samplers and 1x1 placeholder textures.
 */
import { BufferUsage, TextureUsage } from '../core/flags';
import { DataUtils } from '../math';
import { LinearFilter, NearestFilter, FloatType } from '../constants';
import type { Texture, DataImage, Source } from '../textures/Texture';
import { textureFormat, bytesPerTexel, channels, isFilterable, samplerDescriptor, samplerKey, samplerSignature, vertexFormat, type VertexFormatInfo } from './formats';

/** Structural view of BufferAttribute / InterleavedBuffer used here (avoids a hard dependency on the geometry module's classes). */
export interface AttributeLike {
  array: ArrayLike<number> & ArrayBufferView;
  itemSize: number;
  normalized?: boolean;
  version: number;
  count: number;
  updateRanges?: { start: number; count: number }[];
  clearUpdateRanges?: () => void;
  isInterleavedBufferAttribute?: boolean;
  isInstancedBufferAttribute?: boolean;
  isInstancedInterleavedBuffer?: boolean;
  data?: InterleavedLike;
  offset?: number;
  addEventListener?: (t: string, l: () => void) => void;
}

export interface InterleavedLike {
  array: ArrayLike<number> & ArrayBufferView;
  stride: number;
  count: number;
  version: number;
  updateRanges?: { start: number; count: number }[];
  clearUpdateRanges?: () => void;
  isInstancedInterleavedBuffer?: boolean;
  addEventListener?: (t: string, l: () => void) => void;
}

interface BufferEntry {
  buffer: GPUBuffer;
  version: number;
  size: number;
  format?: VertexFormatInfo;
  indexResult?: { buffer: GPUBuffer; version: number; size: number; format: GPUIndexFormat };
}

export interface TextureEntry {
  texture: GPUTexture;
  view: GPUTextureView;
  format: GPUTextureFormat;
  version: number;
  mips: number;
  width: number;
  height: number;
  depth: number;
  dimension: GPUTextureViewDimension;
}

export interface BoundTexture {
  view: GPUTextureView;
  sampler: GPUSampler;
  format: GPUTextureFormat;
  filterable: boolean;
  dimension: GPUTextureViewDimension;
  /** Identity of the underlying GPU resources (bind groups are rebuilt when it changes). */
  key: string;
}

interface BoundCache {
  gpuTex: GPUTexture;
  gpuView: GPUTextureView;
  srcVersion: number;
  sampSig: number;
  bound: BoundTexture;
}

interface MipLayerCache {
  pipe: GPURenderPipeline;
  /** Indexed by level (1..mipLevelCount-1). */
  dstViews: (GPUTextureView | undefined)[];
  bgs: (GPUBindGroup | undefined)[];
}

const FULLSCREEN_MIP_WGSL = /* wgsl */ `
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VOut;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@fragment fn fs(in: VOut) -> @location(0) vec4f { return textureSampleLevel(src, samp, in.uv, 0.0); }
`;

export class Resources {
  private buffers = new WeakMap<object, BufferEntry>();
  private disposeHooked = new WeakSet<object>();
  private retiredBuffers: GPUBuffer[] = [];
  private recording = false;
  private textures = new WeakMap<Source, TextureEntry>();
  private boundCache = new WeakMap<Texture, BoundCache>();
  private mipCache = new WeakMap<GPUTexture, Map<number, MipLayerCache>>();
  private samplers = new Map<string, GPUSampler>();
  private placeholders = new Map<string, GPUTextureView>();
  private mipPipelines = new Map<string, GPURenderPipeline>();
  private mipModule: GPUShaderModule | null = null;
  private mipSampler: GPUSampler | null = null;
  readonly zeroBuffer: GPUBuffer;
  /** Bytes uploaded this frame (diagnostics). */
  uploaded = 0;

  constructor(
    readonly device: GPUDevice,
    readonly float32Filterable: boolean,
  ) {
    this.zeroBuffer = device.createBuffer({ label: 'zero-vertex', size: 64, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });
  }

  /**
   * Mark whether a command encoder is currently open. Buffers released or replaced while recording stay
   * alive until {@link flushRetired} runs after submit (or abort) so an unsubmitted encoder never references
   * a destroyed GPUBuffer.
   */
  setRecording(on: boolean): void {
    this.recording = on;
    if (!on) this.flushRetired();
  }

  /** Destroy any buffers deferred while a command encoder was open. */
  flushRetired(): void {
    if (!this.retiredBuffers.length) return;
    for (const b of this.retiredBuffers) b.destroy();
    this.retiredBuffers.length = 0;
  }

  private destroyBuffer(b: GPUBuffer): void {
    if (this.recording) this.retiredBuffers.push(b);
    else b.destroy();
  }

  private hookDispose(key: { addEventListener?: (t: string, l: () => void) => void }): void {
    if (!key.addEventListener || this.disposeHooked.has(key)) return;
    this.disposeHooked.add(key);
    key.addEventListener('dispose', () => this.releaseBuffer(key));
  }

  // ───────────────────────────────────────── vertex / index buffers

  /** GPU buffer for a (non-interleaved) attribute, its vertex format and whether it was converted. */
  attributeBuffer(attr: AttributeLike): BufferEntry {
    let e = this.buffers.get(attr);
    if (e && e.version === attr.version) return e;
    const fmt = e?.format ?? vertexFormat(attr.array, attr.itemSize, !!attr.normalized);
    if (!e) {
      const data = convert(attr.array, fmt.convert);
      e = { buffer: this.createBuffer(data, BufferUsage.VERTEX, 'attr'), version: attr.version, size: data.byteLength, format: fmt };
      this.buffers.set(attr, e);
      this.hookDispose(attr);
      attr.clearUpdateRanges?.();
      return e;
    }
    e.version = attr.version;
    this.updateBuffer(e, attr.array, fmt.convert, attr.updateRanges, attr.itemSize, BufferUsage.VERTEX);
    attr.clearUpdateRanges?.();
    return e;
  }

  /** GPU buffer for an interleaved buffer (float32 data). */
  interleavedBuffer(ib: InterleavedLike): BufferEntry {
    let e = this.buffers.get(ib);
    if (!e) {
      e = { buffer: this.createBuffer(ib.array, BufferUsage.VERTEX, 'interleaved'), version: ib.version, size: ib.array.byteLength };
      this.buffers.set(ib, e);
      this.hookDispose(ib);
      ib.clearUpdateRanges?.();
      return e;
    }
    if (e.version !== ib.version) {
      e.version = ib.version;
      this.updateBuffer(e, ib.array, null, ib.updateRanges, 1, BufferUsage.VERTEX);
      ib.clearUpdateRanges?.();
    }
    return e;
  }

  indexBuffer(attr: AttributeLike): { buffer: GPUBuffer; version: number; size: number; format: GPUIndexFormat } {
    let e = this.buffers.get(attr);
    if (e && e.version === attr.version && e.indexResult) return e.indexResult;
    const arr = attr.array;
    const data = arr instanceof Uint16Array || arr instanceof Uint32Array ? arr : Uint32Array.from(arr as ArrayLike<number>);
    const format: GPUIndexFormat = data instanceof Uint16Array ? 'uint16' : 'uint32';
    if (!e) {
      const buffer = this.createBuffer(data, BufferUsage.INDEX, 'index');
      const indexResult = { buffer, version: attr.version, size: data.byteLength, format };
      e = { buffer, version: attr.version, size: data.byteLength, indexResult };
      this.buffers.set(attr, e);
      this.hookDispose(attr);
      return indexResult;
    }
    e.version = attr.version;
    this.updateBuffer(e, data, null, undefined, 1, BufferUsage.INDEX);
    const res = e.indexResult ?? (e.indexResult = { buffer: e.buffer, version: e.version, size: e.size, format });
    res.buffer = e.buffer;
    res.version = e.version;
    res.size = e.size;
    res.format = format;
    return res;
  }

  private writeAligned(buffer: GPUBuffer, data: ArrayBufferView): void {
    const bytes = Math.floor(data.byteLength / 4) * 4;
    if (bytes > 0) this.device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, bytes);
    if (data.byteLength % 4) {
      // tail (odd-sized uint16 index data): pad
      const tail = new Uint8Array(4);
      tail.set(new Uint8Array(data.buffer, data.byteOffset + bytes, data.byteLength - bytes));
      this.device.queue.writeBuffer(buffer, bytes, tail);
    }
    this.uploaded += data.byteLength;
  }

  private createBuffer(data: ArrayBufferView, usage: number, label: string): GPUBuffer {
    const size = Math.max(4, Math.ceil(data.byteLength / 4) * 4);
    // Avoid mappedAtCreation + getMappedRange(): on iOS Safari/WebKit a failed mapping can return a 0-byte
    // ArrayBuffer and throw RangeError mid-pass; queue.writeBuffer avoids the synchronous shmem mapping path.
    const buffer = this.device.createBuffer({ label, size, usage: usage | BufferUsage.COPY_DST });
    if (data.byteLength > 0) this.writeAligned(buffer, data);
    return buffer;
  }

  private updateBuffer(
    e: BufferEntry,
    array: ArrayLike<number> & ArrayBufferView,
    conv: 'float32' | 'uint32' | null,
    ranges: { start: number; count: number }[] | undefined,
    _itemSize: number,
    usage: number,
  ): void {
    const data = convert(array, conv);
    if (data.byteLength > e.size || e.buffer.size < Math.ceil(data.byteLength / 4) * 4) {
      this.destroyBuffer(e.buffer);
      e.buffer = this.createBuffer(data, usage, 'attr');
      e.size = data.byteLength;
      return;
    }
    const bpe = (data as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
    if (ranges && ranges.length && !conv) {
      for (const r of ranges) {
        const start = r.start * bpe;
        let bytes = r.count * bpe;
        // writeBuffer needs 4-byte aligned offsets/sizes
        const s0 = start & ~3;
        bytes = Math.min(Math.ceil((start + bytes - s0) / 4) * 4, data.byteLength - s0);
        const aligned = Math.floor(bytes / 4) * 4;
        if (aligned > 0) this.device.queue.writeBuffer(e.buffer, s0, data.buffer, data.byteOffset + s0, aligned);
        if (bytes > aligned) {
          const tail = new Uint8Array(4);
          tail.set(new Uint8Array(data.buffer, data.byteOffset + s0 + aligned, bytes - aligned));
          this.device.queue.writeBuffer(e.buffer, s0 + aligned, tail);
        }
        this.uploaded += Math.max(0, bytes);
      }
      return;
    }
    this.writeAligned(e.buffer, data);
  }

  releaseBuffer(key: object): void {
    const e = this.buffers.get(key);
    if (e) {
      this.destroyBuffer(e.buffer);
      this.buffers.delete(key);
    }
  }

  // ───────────────────────────────────────── textures

  /** Bind info for a texture (uploads / refreshes it). Returns null if the texture has no data yet. */
  bindTexture(t: Texture): BoundTexture | null {
    let gpuTex: GPUTexture;
    let view: GPUTextureView;
    let format: GPUTextureFormat;
    let mips: number;
    let srcVersion: number;
    let keyPrefix: string;
    if (t.gpu) {
      gpuTex = t.gpu.texture;
      view = t.gpu.view;
      format = t.gpu.format;
      mips = gpuTex.mipLevelCount;
      srcVersion = -1;
      const filterable = isFilterable(format, this.float32Filterable);
      const sampSig = samplerSignature(t, filterable, mips > 1);
      const cached = this.boundCache.get(t);
      if (cached && cached.gpuTex === gpuTex && cached.gpuView === view && cached.sampSig === sampSig) {
        return cached.bound;
      }
      keyPrefix = `g${(gpuTex as unknown as { __id?: number }).__id ?? tagGPU(gpuTex)}`;
      const sd = samplerDescriptor(t, filterable, mips > 1);
      const sk = samplerKey(sd);
      let sampler = this.samplers.get(sk);
      if (!sampler) {
        sampler = this.device.createSampler(sd);
        this.samplers.set(sk, sampler);
      }
      const bound: BoundTexture = { view, sampler, format, filterable, dimension: t.dimension, key: `${keyPrefix}:${sk}` };
      this.boundCache.set(t, { gpuTex, gpuView: view, srcVersion, sampSig, bound });
      return bound;
    }
    const e = this.textureEntry(t);
    if (!e) return null;
    gpuTex = e.texture;
    view = e.view;
    format = e.format;
    mips = e.mips;
    srcVersion = t.source.version;
    const filterable = isFilterable(format, this.float32Filterable);
    const sampSig = samplerSignature(t, filterable, mips > 1);
    const cached = this.boundCache.get(t);
    if (cached && cached.gpuTex === gpuTex && cached.gpuView === view && cached.srcVersion === srcVersion && cached.sampSig === sampSig) {
      return cached.bound;
    }
    keyPrefix = `s${t.source.id}.${tagGPU(gpuTex)}`;
    const sd = samplerDescriptor(t, filterable, mips > 1);
    const sk = samplerKey(sd);
    let sampler = this.samplers.get(sk);
    if (!sampler) {
      sampler = this.device.createSampler(sd);
      this.samplers.set(sk, sampler);
    }
    const bound: BoundTexture = { view, sampler, format, filterable, dimension: t.dimension, key: `${keyPrefix}:${sk}` };
    this.boundCache.set(t, { gpuTex, gpuView: view, srcVersion, sampSig, bound });
    return bound;
  }

  sampler(d: GPUSamplerDescriptor): GPUSampler {
    const k = samplerKey(d);
    let s = this.samplers.get(k);
    if (!s) {
      s = this.device.createSampler(d);
      this.samplers.set(k, s);
    }
    return s;
  }

  /** Upload (or refresh) a CPU-sourced texture. */
  textureEntry(t: Texture): TextureEntry | null {
    const src = t.source;
    const img = src.data;
    if (!img) return null;
    let e = this.textures.get(src);
    if (e && e.version === src.version) return e;
    const di = img as DataImage;
    const isData = 'data' in (img as object) && !(typeof ImageData !== 'undefined' && img instanceof ImageData);
    const width = (img as { width?: number; codedWidth?: number }).width ?? (img as { codedWidth?: number }).codedWidth ?? 1;
    const height = (img as { height?: number; codedHeight?: number }).height ?? (img as { codedHeight?: number }).codedHeight ?? 1;
    const depth = isData ? (di.depth ?? 1) : 1;
    if (isData && !di.data) return null;
    const format = textureFormat(t, this.float32Filterable);
    const wantMips = t.generateMipmaps && t.dimension === '2d' && t.minFilter !== LinearFilter && t.minFilter !== NearestFilter;
    const mips = wantMips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    if (e && (e.width !== width || e.height !== height || e.depth !== depth || e.format !== format || e.mips !== mips)) {
      e.texture.destroy();
      e = undefined;
    }
    if (!e) {
      const texture = this.device.createTexture({
        label: t.name || 'texture',
        size: { width, height, depthOrArrayLayers: depth },
        dimension: t.dimension === '3d' ? '3d' : '2d',
        format,
        mipLevelCount: mips,
        usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST | TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC,
      });
      e = { texture, view: texture.createView({ dimension: t.dimension }), format, version: -1, mips, width, height, depth, dimension: t.dimension };
      this.textures.set(src, e);
      t.addEventListener('dispose', () => {
        // only free when no other texture shares the source is not tracked: clones share sources, so a
        // disposed clone keeps the GPU texture alive; the WeakMap releases it once the Source is unreachable.
      });
    }
    if (e.version !== src.version) {
      e.version = src.version;
      if (isData) this.uploadData(e, t, di);
      else this.uploadImage(e, t, img as ImageBitmap);
      if (mips > 1) this.generateMips(e.texture, format, 0, e.depth);
    }
    return e;
  }

  private uploadData(e: TextureEntry, t: Texture, img: DataImage): void {
    const bpp = bytesPerTexel(e.format);
    let data = img.data as ArrayBufferView;
    const ch = channels(e.format);
    const half = e.format.endsWith('16float');
    if (half && data instanceof Float32Array) {
      const out = new Uint16Array(data.length);
      for (let i = 0; i < data.length; i++) out[i] = DataUtils.toHalfFloat(data[i]);
      data = out;
    } else if (t.type === FloatType && half && !(data instanceof Uint16Array)) {
      throw new Error('unsupported float texture data');
    }
    const elems = (data as unknown as { length: number }).length;
    const expected = e.width * e.height * e.depth * ch;
    if (elems < expected) throw new Error(`texture '${t.name}': ${elems} values for ${e.width}x${e.height}x${e.depth}x${ch}`);
    this.device.queue.writeTexture(
      { texture: e.texture, mipLevel: 0 },
      data.buffer as ArrayBuffer,
      { offset: data.byteOffset, bytesPerRow: e.width * bpp, rowsPerImage: e.height },
      { width: e.width, height: e.height, depthOrArrayLayers: e.depth },
    );
    this.uploaded += e.width * e.height * e.depth * bpp;
  }

  private uploadImage(e: TextureEntry, t: Texture, img: ImageBitmap): void {
    this.device.queue.copyExternalImageToTexture(
      { source: img, flipY: t.flipY },
      { texture: e.texture, premultipliedAlpha: t.premultiplyAlpha, colorSpace: 'srgb' },
      { width: e.width, height: e.height },
    );
    this.uploaded += e.width * e.height * 4;
  }

  /** Fill mip levels 1..n of a 2D (array/cube) texture from level 0 with a bilinear box filter. */
  generateMips(texture: GPUTexture, format: GPUTextureFormat, baseLayer = 0, layers = 1, encoder?: GPUCommandEncoder, maxLevels?: number): void {
    const endLevel = maxLevels !== undefined ? Math.min(texture.mipLevelCount, maxLevels) : texture.mipLevelCount;
    if (endLevel < 2) return;
    const dev = this.device;
    if (!this.mipModule) this.mipModule = dev.createShaderModule({ label: 'mipgen', code: FULLSCREEN_MIP_WGSL });
    if (!this.mipSampler) this.mipSampler = dev.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    let pipe = this.mipPipelines.get(format);
    if (!pipe) {
      pipe = dev.createRenderPipeline({
        label: `mipgen-${format}`,
        layout: 'auto',
        vertex: { module: this.mipModule, entryPoint: 'vs' },
        fragment: { module: this.mipModule, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      });
      this.mipPipelines.set(format, pipe);
    }
    let texCache = this.mipCache.get(texture);
    if (!texCache) {
      texCache = new Map();
      this.mipCache.set(texture, texCache);
    }
    const layout0 = pipe.getBindGroupLayout(0);
    const enc = encoder ?? dev.createCommandEncoder({ label: 'mipgen' });
    for (let layer = baseLayer; layer < baseLayer + layers; layer++) {
      let lc = texCache.get(layer);
      if (!lc || lc.pipe !== pipe) {
        lc = { pipe, dstViews: [], bgs: [] };
        texCache.set(layer, lc);
      }
      for (let level = 1; level < endLevel; level++) {
        let dstView = lc.dstViews[level];
        let bg = lc.bgs[level];
        if (!dstView || !bg) {
          const srcView = texture.createView({ dimension: '2d', baseMipLevel: level - 1, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
          dstView = texture.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
          bg = dev.createBindGroup({
            layout: layout0,
            entries: [
              { binding: 0, resource: srcView },
              { binding: 1, resource: this.mipSampler },
            ],
          });
          lc.dstViews[level] = dstView;
          lc.bgs[level] = bg;
        }
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
      }
    }
    if (!encoder) dev.queue.submit([enc.finish()]);
  }

  /** 1x1 placeholder view for a binding type (white for color, 1 for depth). */
  placeholder(dimension: GPUTextureViewDimension, kind: 'float' | 'depth' | 'unfilterable' = 'float'): GPUTextureView {
    const k = `${dimension}:${kind}`;
    let v = this.placeholders.get(k);
    if (v) return v;
    const dev = this.device;
    const layers = dimension === 'cube' ? 6 : 1;
    const format: GPUTextureFormat = kind === 'depth' ? 'depth32float' : kind === 'unfilterable' ? 'r32float' : 'rgba8unorm';
    const tex = dev.createTexture({
      label: `placeholder-${k}`,
      size: { width: 1, height: 1, depthOrArrayLayers: layers },
      dimension: dimension === '3d' ? '3d' : '2d',
      format,
      usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST | (kind === 'depth' ? TextureUsage.RENDER_ATTACHMENT : 0),
    });
    if (kind === 'depth') {
      const enc = dev.createCommandEncoder();
      for (let l = 0; l < layers; l++) {
        const p = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: { view: tex.createView({ dimension: '2d', baseArrayLayer: l, arrayLayerCount: 1 }), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
        });
        p.end();
      }
      dev.queue.submit([enc.finish()]);
    } else {
      const px = kind === 'unfilterable' ? new Float32Array([0]) : new Uint8Array([255, 255, 255, 255]);
      for (let l = 0; l < layers; l++)
        dev.queue.writeTexture({ texture: tex, origin: { x: 0, y: 0, z: l } }, px, { bytesPerRow: kind === 'unfilterable' ? 4 : 4 }, { width: 1, height: 1 });
    }
    v = tex.createView({ dimension });
    this.placeholders.set(k, v);
    return v;
  }
}

function convert(a: ArrayLike<number> & ArrayBufferView, c: 'float32' | 'uint32' | null): ArrayBufferView {
  if (!c) return a;
  return c === 'float32' ? Float32Array.from(a) : Uint32Array.from(a);
}

let _gpuTag = 1;
/** Stable id for a GPU object (bind group cache keys). */
export function tagGPU(o: object): number {
  const r = o as { __id?: number };
  if (!r.__id) r.__id = _gpuTag++;
  return r.__id;
}
