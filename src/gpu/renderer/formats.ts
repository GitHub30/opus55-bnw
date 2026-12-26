/** Mappings from engine enums / typed arrays to WebGPU formats and states. */
import {
  AddEquation,
  AdditiveBlending,
  ClampToEdgeWrapping,
  CustomBlending,
  DstAlphaFactor,
  DstColorFactor,
  FloatType,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  MaxEquation,
  MinEquation,
  MirroredRepeatWrapping,
  MultiplyBlending,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  NoBlending,
  NormalBlending,
  OneFactor,
  OneMinusDstAlphaFactor,
  OneMinusDstColorFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  PremultipliedBlending,
  RedFormat,
  RGFormat,
  RepeatWrapping,
  ReverseSubtractEquation,
  SRGBColorSpace,
  SrcAlphaFactor,
  SrcAlphaSaturateFactor,
  SrcColorFactor,
  SubtractEquation,
  SubtractiveBlending,
  UnsignedByteType,
  ZeroFactor,
  type BlendFactor,
  type BlendEquation,
  type DepthModes,
  type Wrapping,
} from '../constants';
import type { Texture } from '../textures/Texture';
import type { Material } from '../materials/Material';

// ───────────────────────────────────────────── vertex formats

export interface VertexFormatInfo {
  format: GPUVertexFormat;
  /** The attribute's data must be converted to this typed array before upload (unsupported layouts). */
  convert: 'float32' | 'uint32' | null;
}

export function vertexFormat(array: ArrayLike<number> & { BYTES_PER_ELEMENT?: number }, itemSize: number, normalized: boolean): VertexFormatInfo {
  const n = itemSize;
  const vec = (base: string): GPUVertexFormat => (n === 1 ? base : `${base}x${n}`) as GPUVertexFormat;
  if (array instanceof Float32Array) return { format: vec('float32'), convert: null };
  if (array instanceof Uint32Array) return normalized ? { format: vec('float32'), convert: 'float32' } : { format: vec('uint32'), convert: null };
  if (array instanceof Int32Array) return normalized ? { format: vec('float32'), convert: 'float32' } : { format: vec('sint32'), convert: null };
  if (array instanceof Uint16Array) {
    if (n === 2 || n === 4) return { format: vec(normalized ? 'unorm16' : 'uint16'), convert: null };
    return normalized ? { format: vec('float32'), convert: 'float32' } : { format: vec('uint32'), convert: 'uint32' };
  }
  if (array instanceof Int16Array) {
    if (n === 2 || n === 4) return { format: vec(normalized ? 'snorm16' : 'sint16'), convert: null };
    return { format: vec('float32'), convert: 'float32' };
  }
  if (array instanceof Uint8Array || array instanceof Uint8ClampedArray) {
    if (n === 2 || n === 4) return { format: vec(normalized ? 'unorm8' : 'uint8'), convert: null };
    return normalized ? { format: vec('float32'), convert: 'float32' } : { format: vec('uint32'), convert: 'uint32' };
  }
  if (array instanceof Int8Array) {
    if (n === 2 || n === 4) return { format: vec(normalized ? 'snorm8' : 'sint8'), convert: null };
    return { format: vec('float32'), convert: 'float32' };
  }
  return { format: vec('float32'), convert: 'float32' };
}

// ───────────────────────────────────────────── texture formats

export function textureFormat(t: Texture, float32Filterable: boolean): GPUTextureFormat {
  if (t.gpuFormat) return t.gpuFormat;
  const srgb = t.colorSpace === SRGBColorSpace;
  const filterNeeded = t.magFilter !== NearestFilter || (t.minFilter !== NearestFilter && t.minFilter !== NearestMipmapNearestFilter);
  switch (t.type) {
    case HalfFloatType:
      return t.format === RedFormat ? 'r16float' : t.format === RGFormat ? 'rg16float' : 'rgba16float';
    case FloatType: {
      // float32 is only filterable with the optional feature: fall back to half floats (converted on upload)
      if (filterNeeded && !float32Filterable) return t.format === RedFormat ? 'r16float' : t.format === RGFormat ? 'rg16float' : 'rgba16float';
      return t.format === RedFormat ? 'r32float' : t.format === RGFormat ? 'rg32float' : 'rgba32float';
    }
    case UnsignedByteType:
    default:
      if (t.format === RedFormat) return 'r8unorm';
      if (t.format === RGFormat) return 'rg8unorm';
      return srgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
  }
}

export function bytesPerTexel(f: GPUTextureFormat): number {
  switch (f) {
    case 'r8unorm':
      return 1;
    case 'rg8unorm':
    case 'r16float':
      return 2;
    case 'rgba8unorm':
    case 'rgba8unorm-srgb':
    case 'bgra8unorm':
    case 'rg16float':
    case 'r32float':
      return 4;
    case 'rgba16float':
    case 'rg32float':
      return 8;
    case 'rgba32float':
      return 16;
    default:
      return 4;
  }
}

export function channels(f: GPUTextureFormat): number {
  if (f.startsWith('rgba') || f.startsWith('bgra')) return 4;
  if (f.startsWith('rg')) return 2;
  return 1;
}

export function isFilterable(f: GPUTextureFormat, float32Filterable: boolean): boolean {
  if (f.endsWith('32float')) return float32Filterable;
  if (f.includes('uint') || f.includes('sint')) return false;
  return true;
}

// ───────────────────────────────────────────── samplers

function addressMode(w: Wrapping): GPUAddressMode {
  return w === RepeatWrapping ? 'repeat' : w === MirroredRepeatWrapping ? 'mirror-repeat' : 'clamp-to-edge';
}

export function samplerDescriptor(t: Texture, filterable: boolean, hasMips: boolean): GPUSamplerDescriptor {
  const min = t.minFilter;
  const linearMin = min === LinearFilter || min === LinearMipmapLinearFilter || min === LinearMipmapNearestFilter;
  const mipLinear = min === LinearMipmapLinearFilter || min === NearestMipmapLinearFilter;
  const usesMips = hasMips && min !== LinearFilter && min !== NearestFilter;
  const d: GPUSamplerDescriptor = {
    addressModeU: addressMode(t.wrapS ?? ClampToEdgeWrapping),
    addressModeV: addressMode(t.wrapT ?? ClampToEdgeWrapping),
    addressModeW: addressMode(t.wrapR ?? ClampToEdgeWrapping),
    magFilter: filterable && t.magFilter !== NearestFilter ? 'linear' : 'nearest',
    minFilter: filterable && linearMin ? 'linear' : 'nearest',
    mipmapFilter: filterable && usesMips && mipLinear ? 'linear' : 'nearest',
    lodMaxClamp: usesMips ? 32 : 0,
  };
  // anisotropy requires all-linear filtering
  const aniso = Math.max(1, Math.min(16, Math.floor(t.anisotropy || 1)));
  if (aniso > 1 && d.magFilter === 'linear' && d.minFilter === 'linear' && d.mipmapFilter === 'linear') d.maxAnisotropy = aniso;
  return d;
}

export function samplerKey(d: GPUSamplerDescriptor): string {
  return `${d.addressModeU}${d.addressModeV}${d.addressModeW}${d.magFilter}${d.minFilter}${d.mipmapFilter}${d.lodMaxClamp}${d.maxAnisotropy ?? 1}${d.compare ?? ''}`;
}

/** Packed integer fingerprint of a Texture's sampler state (zero allocations). */
export function samplerSignature(t: Texture, filterable: boolean, hasMips: boolean): number {
  const ws = t.wrapS === RepeatWrapping ? 1 : t.wrapS === MirroredRepeatWrapping ? 2 : 0;
  const wt = t.wrapT === RepeatWrapping ? 1 : t.wrapT === MirroredRepeatWrapping ? 2 : 0;
  const wr = t.wrapR === RepeatWrapping ? 1 : t.wrapR === MirroredRepeatWrapping ? 2 : 0;
  const mag = filterable && t.magFilter !== NearestFilter ? 1 : 0;
  const min = t.minFilter;
  const linMin = filterable && (min === LinearFilter || min === LinearMipmapLinearFilter || min === LinearMipmapNearestFilter) ? 1 : 0;
  const usesMips = hasMips && min !== LinearFilter && min !== NearestFilter ? 1 : 0;
  const mipLin = filterable && usesMips && (min === LinearMipmapLinearFilter || min === NearestMipmapLinearFilter) ? 1 : 0;
  const aniso = mag && linMin && mipLin ? Math.max(1, Math.min(16, Math.floor(t.anisotropy || 1))) : 1;
  return ws | (wt << 2) | (wr << 4) | (mag << 6) | (linMin << 7) | (usesMips << 8) | (mipLin << 9) | (aniso << 10);
}

// ───────────────────────────────────────────── fixed-function state

const FACTOR: Record<number, GPUBlendFactor> = {
  [ZeroFactor]: 'zero',
  [OneFactor]: 'one',
  [SrcColorFactor]: 'src',
  [OneMinusSrcColorFactor]: 'one-minus-src',
  [SrcAlphaFactor]: 'src-alpha',
  [OneMinusSrcAlphaFactor]: 'one-minus-src-alpha',
  [DstAlphaFactor]: 'dst-alpha',
  [OneMinusDstAlphaFactor]: 'one-minus-dst-alpha',
  [DstColorFactor]: 'dst',
  [OneMinusDstColorFactor]: 'one-minus-dst',
  [SrcAlphaSaturateFactor]: 'src-alpha-saturated',
};

const EQUATION: Record<number, GPUBlendOperation> = {
  [AddEquation]: 'add',
  [SubtractEquation]: 'subtract',
  [ReverseSubtractEquation]: 'reverse-subtract',
  [MinEquation]: 'min',
  [MaxEquation]: 'max',
};

function comp(op: BlendEquation, src: BlendFactor, dst: BlendFactor): GPUBlendComponent {
  const operation = EQUATION[op] ?? 'add';
  // min/max ignore factors and require 'one'
  if (operation === 'min' || operation === 'max') return { operation, srcFactor: 'one', dstFactor: 'one' };
  return { operation, srcFactor: FACTOR[src] ?? 'one', dstFactor: FACTOR[dst] ?? 'zero' };
}

/** Compact blend state key without allocating blendState objects or calling JSON.stringify. */
export function blendKey(m: Material): string {
  const b = m.blending;
  if (b === NoBlending) return '0';
  if (b === NormalBlending) return m.transparent ? (m.premultipliedAlpha ? '1p' : '1') : '0';
  if (b === AdditiveBlending) return m.premultipliedAlpha ? '2p' : '2';
  if (b === SubtractiveBlending) return '3';
  if (b === MultiplyBlending) return '4';
  if (b === PremultipliedBlending) return '1p';
  return `c${m.blendEquation}.${m.blendSrc}.${m.blendDst}.${m.blendEquationAlpha ?? m.blendEquation}.${m.blendSrcAlpha ?? m.blendSrc}.${m.blendDstAlpha ?? m.blendDst}`;
}

export function blendState(m: Material): GPUBlendState | undefined {
  const premul = m.premultipliedAlpha;
  switch (m.blending) {
    case NoBlending:
      return undefined;
    case NormalBlending:
      if (!m.transparent) return undefined;
      return premul
        ? { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } }
        : { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
    case AdditiveBlending:
      return premul
        ? { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } }
        : { color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } };
    case SubtractiveBlending:
      return { color: { srcFactor: 'zero', dstFactor: 'one-minus-src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } };
    case MultiplyBlending:
      return { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' } };
    case PremultipliedBlending:
      return { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
    case CustomBlending:
    default:
      return {
        color: comp(m.blendEquation, m.blendSrc, m.blendDst),
        alpha: comp(m.blendEquationAlpha ?? m.blendEquation, m.blendSrcAlpha ?? m.blendSrc, m.blendDstAlpha ?? m.blendDst),
      };
  }
}

/** Semantic depth mode ("less" = closer) → reversed-Z compare function. */
export function depthCompare(mode: DepthModes, test: boolean): GPUCompareFunction {
  if (!test) return 'always';
  switch (mode) {
    case 0:
      return 'never';
    case 1:
      return 'always';
    case 2:
      return 'greater';
    case 3:
      return 'greater-equal';
    case 4:
      return 'equal';
    case 5:
      return 'less-equal';
    case 6:
      return 'less';
    case 7:
      return 'not-equal';
    default:
      return 'greater-equal';
  }
}

export function cullMode(side: number): GPUCullMode {
  return side === 0 ? 'back' : side === 1 ? 'front' : 'none';
}
