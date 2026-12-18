/**
 * Texture descriptions. A Texture is CPU-side state (pixels or an image + sampling parameters); the renderer
 * uploads it on first use and re-uploads when `needsUpdate = true`. Clones share their `source` (one GPU
 * texture) but have their own sampler state and UV transform (repeat/offset/rotation/center).
 *
 * UV convention: v = 0 is the FIRST row of `data` (DataTexture) or — with flipY (images/canvases, default) —
 * the BOTTOM row of the image, exactly as before. For render targets, uv (0,0) is the top-left pixel of what
 * was rendered (WebGPU framebuffer origin); fullscreen passes use the same convention so generators and
 * samplers agree.
 */
import { EventDispatcher } from '../core/EventDispatcher';
import {
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RGBAFormat,
  UnsignedByteType,
  type ColorSpace,
  type MagFilter,
  type MinFilter,
  type PixelFormat,
  type TextureDataType,
  type Wrapping,
} from '../constants';
import { Matrix3, Vector2 } from '../math';

export interface DataImage {
  data: ArrayBufferView | null;
  width: number;
  height: number;
  depth?: number;
}

export type ImageLike = ImageBitmap | HTMLCanvasElement | OffscreenCanvas | HTMLImageElement | ImageData | VideoFrame;

/** Shared pixel source (clones of a texture point to the same Source → one GPU upload). */
export class Source {
  private static _id = 0;
  readonly id = Source._id++;
  version = 0;
  constructor(public data: DataImage | ImageLike | null) {}
  set needsUpdate(v: boolean) {
    if (v) this.version++;
  }
}

/** A GPU texture owned elsewhere (render target attachment, compute output, IBL cube…). */
export interface GPUTextureBinding {
  texture: GPUTexture;
  view: GPUTextureView;
  viewDimension: GPUTextureViewDimension;
  format: GPUTextureFormat;
}

let _texId = 0;

export class Texture extends EventDispatcher {
  readonly isTexture = true;
  readonly id = _texId++;
  name = '';
  source: Source;
  /** '2d' | '3d' | '2d-array' | 'cube' (what the shader binds). */
  dimension: GPUTextureViewDimension = '2d';
  format: PixelFormat = RGBAFormat;
  type: TextureDataType = UnsignedByteType;
  /** Explicit GPU format (overrides format/type/colorSpace mapping). */
  gpuFormat: GPUTextureFormat | null = null;
  colorSpace: ColorSpace = NoColorSpace;
  wrapS: Wrapping = ClampToEdgeWrapping;
  wrapT: Wrapping = ClampToEdgeWrapping;
  wrapR: Wrapping = ClampToEdgeWrapping;
  magFilter: MagFilter = LinearFilter;
  minFilter: MinFilter = LinearMipmapLinearFilter;
  anisotropy = 1;
  generateMipmaps = true;
  flipY = true;
  premultiplyAlpha = false;
  /** UV transform (applied by materials that support it: map/normalMap/roughnessMap…). */
  readonly offset = new Vector2(0, 0);
  readonly repeat = new Vector2(1, 1);
  readonly center = new Vector2(0, 0);
  rotation = 0;
  readonly matrix = new Matrix3();
  matrixAutoUpdate = true;
  userData: Record<string, unknown> = {};
  /** Set for GPU-native textures (render targets, compute outputs). */
  gpu: GPUTextureBinding | null = null;
  readonly isRenderTargetTexture: boolean = false;

  constructor(image: DataImage | ImageLike | null = null) {
    super();
    this.source = new Source(image);
  }

  get image(): DataImage | ImageLike | null {
    return this.source.data;
  }
  set image(v: DataImage | ImageLike | null) {
    this.source.data = v;
  }

  get version(): number {
    return this.source.version;
  }
  set needsUpdate(v: boolean) {
    if (v) this.source.version++;
  }

  /** Width/height of the source (0 if unknown). */
  get width(): number {
    if (this.gpu) return this.gpu.texture.width;
    const i = this.source.data as { width?: number; codedWidth?: number } | null;
    return i?.width ?? i?.codedWidth ?? 0;
  }
  get height(): number {
    if (this.gpu) return this.gpu.texture.height;
    const i = this.source.data as { height?: number; codedHeight?: number } | null;
    return i?.height ?? i?.codedHeight ?? 0;
  }

  updateMatrix(): void {
    this.matrix.setUvTransform(this.offset.x, this.offset.y, this.repeat.x, this.repeat.y, this.rotation, this.center.x, this.center.y);
  }

  /** True when the UV transform is the identity (lets materials skip the matrix). */
  get hasTransform(): boolean {
    return this.offset.x !== 0 || this.offset.y !== 0 || this.repeat.x !== 1 || this.repeat.y !== 1 || this.rotation !== 0;
  }

  copy(src: Texture): this {
    this.name = src.name;
    this.source = src.source;
    this.dimension = src.dimension;
    this.format = src.format;
    this.type = src.type;
    this.gpuFormat = src.gpuFormat;
    this.colorSpace = src.colorSpace;
    this.wrapS = src.wrapS;
    this.wrapT = src.wrapT;
    this.wrapR = src.wrapR;
    this.magFilter = src.magFilter;
    this.minFilter = src.minFilter;
    this.anisotropy = src.anisotropy;
    this.generateMipmaps = src.generateMipmaps;
    this.flipY = src.flipY;
    this.premultiplyAlpha = src.premultiplyAlpha;
    this.offset.copy(src.offset);
    this.repeat.copy(src.repeat);
    this.center.copy(src.center);
    this.rotation = src.rotation;
    this.matrixAutoUpdate = src.matrixAutoUpdate;
    this.matrix.copy(src.matrix);
    this.gpu = src.gpu;
    this.userData = { ...src.userData };
    return this;
  }

  clone(): Texture {
    return new (this.constructor as new () => Texture)().copy(this);
  }

  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}

/** Raw pixel texture (row 0 = v 0). */
export class DataTexture extends Texture {
  readonly isDataTexture = true;
  constructor(
    data: ArrayBufferView | null = null,
    width = 1,
    height = 1,
    format: PixelFormat = RGBAFormat,
    type: TextureDataType = UnsignedByteType,
  ) {
    super({ data, width, height });
    this.format = format;
    this.type = type;
    this.flipY = false;
    this.generateMipmaps = false;
    this.magFilter = LinearFilter;
    this.minFilter = LinearFilter;
  }
}

/** 3D pixel texture (slices along z). */
export class Data3DTexture extends Texture {
  readonly isData3DTexture = true;
  constructor(data: ArrayBufferView | null = null, width = 1, height = 1, depth = 1) {
    super({ data, width, height, depth });
    this.dimension = '3d';
    this.flipY = false;
    this.generateMipmaps = false;
    this.magFilter = LinearFilter;
    this.minFilter = LinearFilter;
  }
}

/** 2D array texture (layers along z). */
export class DataArrayTexture extends Texture {
  readonly isDataArrayTexture = true;
  constructor(data: ArrayBufferView | null = null, width = 1, height = 1, depth = 1) {
    super({ data, width, height, depth });
    this.dimension = '2d-array';
    this.flipY = false;
    this.generateMipmaps = false;
    this.magFilter = LinearFilter;
    this.minFilter = LinearFilter;
  }
}

/** Canvas texture: set `needsUpdate = true` after redrawing the canvas. */
export class CanvasTexture extends Texture {
  readonly isCanvasTexture = true;
  constructor(canvas: HTMLCanvasElement | OffscreenCanvas | ImageBitmap | null = null) {
    super(canvas);
    this.source.needsUpdate = true;
  }
}

/** Wrap an existing GPU texture (owned by the caller) so materials can sample it. */
export class ExternalTexture extends Texture {
  constructor(binding: GPUTextureBinding) {
    super(null);
    this.gpu = binding;
    this.dimension = binding.viewDimension;
    this.gpuFormat = binding.format;
    this.flipY = false;
    this.generateMipmaps = false;
    this.minFilter = binding.texture.mipLevelCount > 1 ? LinearMipmapLinearFilter : LinearFilter;
  }
}
