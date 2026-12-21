/**
 * Offscreen render target: one or more color attachments (+ optional depth), optionally multisampled
 * (resolved into the sampleable `texture`), with mip levels, array layers or 3D slices.
 * GPU textures are created lazily by the renderer (`ensure(device)`) and recreated on setSize().
 */
import { EventDispatcher } from '../core/EventDispatcher';
import { TextureUsage } from '../core/flags';
import { LinearFilter, LinearMipmapLinearFilter } from '../constants';
import { Texture } from './Texture';

export interface RenderTargetOptions {
  /** Color formats (one per attachment). Default ['rgba8unorm']. Pass [] for a depth-only target. */
  formats?: GPUTextureFormat[];
  /** Depth attachment format, or false. Default false. */
  depth?: GPUTextureFormat | false;
  /** Make the depth attachment sampleable (texture_depth_2d) as `depthTexture`. */
  depthTexture?: boolean;
  /** 1 or 4. The sampleable `texture` is the resolve target. */
  samples?: 1 | 4;
  /** Allocate a full mip chain (generate with renderer.generateMipmaps(rt)). */
  mipmaps?: boolean;
  /** Layers ('2d-array'), slices ('3d') or 6 for 'cube'. */
  depthOrLayers?: number;
  dimension?: '2d' | '2d-array' | '3d' | 'cube';
  /** Extra usages, e.g. STORAGE_BINDING for compute writes. */
  usage?: number;
  minFilter?: typeof LinearFilter | typeof LinearMipmapLinearFilter;
  label?: string;
}

export class RenderTargetTexture extends Texture {
  override readonly isRenderTargetTexture = true;
  constructor(readonly target: RenderTarget, readonly attachment: number) {
    super(null);
    this.flipY = false;
    this.generateMipmaps = false;
  }
}

export class RenderTarget extends EventDispatcher {
  readonly isRenderTarget = true;
  width: number;
  height: number;
  depthOrLayers: number;
  readonly formats: GPUTextureFormat[];
  readonly depthFormat: GPUTextureFormat | false;
  readonly samples: 1 | 4;
  readonly mipLevels: () => number;
  readonly dimension: '2d' | '2d-array' | '3d' | 'cube';
  readonly usage: number;
  readonly label: string;
  /** Sampleable color textures (resolved if multisampled). */
  readonly textures: RenderTargetTexture[];
  /** Depth texture (only when options.depthTexture). */
  readonly depthTexture: Texture | null;
  /** Bumped when GPU resources are recreated (bind groups that reference them must refresh). */
  generation = 0;

  // GPU state (owned by this target, created by ensure()).
  gpuColor: GPUTexture[] = [];
  gpuMsaa: (GPUTexture | null)[] = [];
  gpuDepth: GPUTexture | null = null;
  private gpuMsaaViews: (GPUTextureView | null)[] = [];
  private gpuDepthView: GPUTextureView | null = null;
  private gpuDepthOnlyView: GPUTextureView | null = null;
  private attachViews = new Map<string, GPUTextureView>();
  private device: GPUDevice | null = null;

  constructor(width = 1, height = 1, opts: RenderTargetOptions = {}) {
    super();
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.dimension = opts.dimension ?? '2d';
    this.depthOrLayers = opts.dimension === 'cube' ? 6 : Math.max(1, opts.depthOrLayers ?? 1);
    this.formats = opts.formats ?? ['rgba8unorm'];
    this.depthFormat = opts.depth ?? false;
    this.samples = opts.samples ?? 1;
    const mip = !!opts.mipmaps;
    this.mipLevels = () => (mip ? Math.floor(Math.log2(Math.max(this.width, this.height))) + 1 : 1);
    this.usage = opts.usage ?? 0;
    this.label = opts.label ?? 'rt';
    this.textures = this.formats.map((_, i) => {
      const t = new RenderTargetTexture(this, i);
      t.dimension = this.dimension;
      t.minFilter = opts.minFilter ?? (mip ? LinearMipmapLinearFilter : LinearFilter);
      return t;
    });
    this.depthTexture = opts.depthTexture && this.depthFormat ? new RenderTargetTexture(this, -1) : null;
  }

  /** First color texture. */
  get texture(): RenderTargetTexture {
    return this.textures[0];
  }

  setSize(width: number, height: number, depthOrLayers = this.depthOrLayers): void {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width === this.width && height === this.height && depthOrLayers === this.depthOrLayers) return;
    this.width = width;
    this.height = height;
    this.depthOrLayers = depthOrLayers;
    this.destroyGPU();
  }

  /** Create GPU textures if needed. */
  ensure(device: GPUDevice): void {
    if (this.device === device && (this.gpuColor.length || this.gpuDepth)) return;
    this.destroyGPU();
    this.device = device;
    const size: GPUExtent3DDict = { width: this.width, height: this.height, depthOrArrayLayers: this.depthOrLayers };
    const dim: GPUTextureDimension = this.dimension === '3d' ? '3d' : '2d';
    const mips = this.mipLevels();
    this.gpuColor = this.formats.map((format, i) =>
      device.createTexture({
        label: `${this.label}.c${i}`,
        size,
        dimension: dim,
        format,
        mipLevelCount: mips,
        usage:
          TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_SRC | TextureUsage.COPY_DST | this.usage,
      }),
    );
    this.gpuMsaa = this.formats.map((format, i) =>
      this.samples > 1
        ? device.createTexture({
            label: `${this.label}.msaa${i}`,
            size: { width: this.width, height: this.height },
            format,
            sampleCount: this.samples,
            usage: TextureUsage.RENDER_ATTACHMENT,
          })
        : null,
    );
    this.gpuMsaaViews = this.gpuMsaa.map((m) => (m ? m.createView() : null));
    if (this.depthFormat) {
      this.gpuDepth = device.createTexture({
        label: `${this.label}.depth`,
        size: { width: this.width, height: this.height, depthOrArrayLayers: this.dimension === '3d' ? 1 : this.depthOrLayers },
        format: this.depthFormat,
        sampleCount: this.samples,
        // always sampleable: the renderer copies the main view depth for soft particles / refraction
        usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING,
      });
      this.gpuDepthView = this.gpuDepth.createView();
      this.gpuDepthOnlyView = this.gpuDepth.createView({ aspect: 'depth-only' });
    }
    this.gpuColor.forEach((t, i) => {
      this.textures[i].gpu = {
        texture: t,
        view: t.createView({ dimension: this.dimension }),
        viewDimension: this.dimension,
        format: this.formats[i],
      };
    });
    if (this.depthTexture && this.gpuDepth) {
      this.depthTexture.gpu = {
        texture: this.gpuDepth,
        view: this.gpuDepth.createView({ dimension: this.dimension === 'cube' ? '2d-array' : this.dimension === '3d' ? '2d' : this.dimension, aspect: 'depth-only' }),
        viewDimension: this.dimension === 'cube' ? '2d-array' : this.dimension === '3d' ? '2d' : this.dimension,
        format: this.depthFormat as GPUTextureFormat,
      };
    }
    this.generation++;
  }

  /** Cached MSAA attachment view for color slot `i`, or null when single-sampled. */
  msaaView(i: number): GPUTextureView | null {
    return this.gpuMsaaViews[i] ?? null;
  }

  /** Cached depth attachment view (or null when target has no depth buffer). */
  depthView(): GPUTextureView | null {
    return this.gpuDepthView;
  }

  /** Cached depth-only sampleable view (for depth copy pass). */
  depthOnlyView(): GPUTextureView | null {
    return this.gpuDepthOnlyView;
  }

  /** Cached view of one color attachment for rendering (a single mip level and layer/slice). */
  attachmentView(i: number, mip = 0, layer = 0): GPUTextureView {
    const k = `${i}:${mip}:${layer}`;
    let v = this.attachViews.get(k);
    if (!v) {
      const t = this.gpuColor[i];
      v = t.createView({ dimension: '2d', baseMipLevel: mip, mipLevelCount: 1, baseArrayLayer: this.dimension === '3d' ? 0 : layer, arrayLayerCount: 1 });
      this.attachViews.set(k, v);
    }
    return v;
  }

  private destroyGPU(): void {
    for (const t of this.gpuColor) t.destroy();
    for (const t of this.gpuMsaa) t?.destroy();
    this.gpuDepth?.destroy();
    this.gpuColor = [];
    this.gpuMsaa = [];
    this.gpuMsaaViews = [];
    this.gpuDepth = null;
    this.gpuDepthView = null;
    this.gpuDepthOnlyView = null;
    this.attachViews.clear();
    for (const t of this.textures) t.gpu = null;
    if (this.depthTexture) this.depthTexture.gpu = null;
    this.device = null;
  }

  dispose(): void {
    this.destroyGPU();
    this.dispatchEvent({ type: 'dispose' });
  }
}
