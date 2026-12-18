/**
 * WebGPU adapter/device acquisition and capability report. The engine is WebGPU-only: callers check
 * `webgpuSupported()` first and show an "unsupported browser" message when it fails.
 */

export interface GPUContextInfo {
  vendor: string;
  architecture: string;
  description: string;
  device: string;
  isFallbackAdapter: boolean;
}

export interface GPUCaps {
  /** float32 textures can be sampled with linear filtering. */
  float32Filterable: boolean;
  /** rg11b10ufloat can be a render attachment (cheaper HDR bloom chain). */
  rg11b10Renderable: boolean;
  timestampQuery: boolean;
  /** Block-compressed / ETC2 / ASTC texture formats (not used yet — reported for diagnostics). */
  bc: boolean;
  etc2: boolean;
  astc: boolean;
  shaderF16: boolean;
  /** Clip distances in vertex shaders (WGSL `clip_distances`). */
  clipDistances: boolean;
  maxTextureDimension2D: number;
  maxTextureArrayLayers: number;
  maxStorageBufferBindingSize: number;
  maxSampledTexturesPerShaderStage: number;
  maxColorAttachmentBytesPerSample: number;
  minUniformBufferOffsetAlignment: number;
  minStorageBufferOffsetAlignment: number;
}

export interface GPUContext {
  adapter: GPUAdapter;
  device: GPUDevice;
  caps: GPUCaps;
  info: GPUContextInfo;
  /** Format the canvas swap chain prefers (bgra8unorm on most desktops, rgba8unorm on Android/SwiftShader). */
  preferredFormat: GPUTextureFormat;
}

export interface InitOptions {
  powerPreference?: GPUPowerPreference;
  /** Called once if the device is lost (driver reset, GPU process crash, tab backgrounded on some mobiles). */
  onLost?: (info: { reason: string; message: string }) => void;
  /** Called for validation / out-of-memory errors no error scope caught. */
  onError?: (message: string, kind: 'validation' | 'out-of-memory' | 'internal' | 'unknown') => void;
}

/** True when the browser exposes WebGPU at all (an adapter may still be unavailable). */
export function webgpuSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.gpu && typeof isSecureContext !== 'undefined' && isSecureContext;
}

/** Adapter info without creating a device (diagnostics / support check). */
export async function probeAdapter(): Promise<GPUContextInfo | null> {
  if (!webgpuSupported()) return null;
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    return adapter ? adapterInfo(adapter) : null;
  } catch {
    return null;
  }
}

function adapterInfo(adapter: GPUAdapter): GPUContextInfo {
  const i = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
  return {
    vendor: i?.vendor ?? '',
    architecture: i?.architecture ?? '',
    description: i?.description ?? '',
    device: i?.device ?? '',
    isFallbackAdapter: !!(i as (GPUAdapterInfo & { isFallbackAdapter?: boolean }) | undefined)?.isFallbackAdapter ||
      !!(adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter,
  };
}

const WANTED_FEATURES: GPUFeatureName[] = [
  'float32-filterable',
  'rg11b10ufloat-renderable',
  'timestamp-query',
  'texture-compression-bc',
  'texture-compression-etc2',
  'texture-compression-astc',
  'shader-f16',
  'clip-distances' as GPUFeatureName,
];

export async function initGPU(opts: InitOptions = {}): Promise<GPUContext> {
  if (!webgpuSupported()) throw new Error('WebGPU is not available in this browser');
  const adapter =
    (await navigator.gpu.requestAdapter({ powerPreference: opts.powerPreference ?? 'high-performance' })) ??
    (await navigator.gpu.requestAdapter());
  if (!adapter) throw new Error('No WebGPU adapter');

  const requiredFeatures = WANTED_FEATURES.filter((f) => adapter.features.has(f));
  const L = adapter.limits;
  // Ask for the adapter's real limits where the engine benefits (big storage buffers for particles/instances,
  // more sampled textures for the PBR + environment bind groups).
  const requiredLimits: Record<string, number> = {
    maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
    maxBufferSize: L.maxBufferSize,
    maxSampledTexturesPerShaderStage: L.maxSampledTexturesPerShaderStage,
    maxSamplersPerShaderStage: L.maxSamplersPerShaderStage,
    maxTextureDimension2D: L.maxTextureDimension2D,
    maxTextureArrayLayers: L.maxTextureArrayLayers,
    maxColorAttachmentBytesPerSample: L.maxColorAttachmentBytesPerSample,
    maxComputeWorkgroupStorageSize: L.maxComputeWorkgroupStorageSize,
    maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup,
    maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX,
    maxComputeWorkgroupSizeY: L.maxComputeWorkgroupSizeY,
    maxStorageBuffersPerShaderStage: L.maxStorageBuffersPerShaderStage,
    maxVertexBuffers: L.maxVertexBuffers,
    maxVertexAttributes: L.maxVertexAttributes,
    maxBindGroups: L.maxBindGroups,
    maxUniformBufferBindingSize: L.maxUniformBufferBindingSize,
    maxInterStageShaderVariables: L.maxInterStageShaderVariables,
  };
  for (const k of Object.keys(requiredLimits)) if (!(k in L) || !Number.isFinite(requiredLimits[k])) delete requiredLimits[k];

  const device = await adapter.requestDevice({ requiredFeatures, requiredLimits, label: 'steelwake' });
  device.lost.then((l) => {
    if (l.reason === 'destroyed') return;
    opts.onLost?.({ reason: String(l.reason ?? 'unknown'), message: l.message });
  });
  device.addEventListener('uncapturederror', (ev) => {
    const err = (ev as GPUUncapturedErrorEvent).error;
    const kind =
      typeof GPUValidationError !== 'undefined' && err instanceof GPUValidationError
        ? 'validation'
        : typeof GPUOutOfMemoryError !== 'undefined' && err instanceof GPUOutOfMemoryError
          ? 'out-of-memory'
          : typeof GPUInternalError !== 'undefined' && err instanceof GPUInternalError
            ? 'internal'
            : 'unknown';
    if (import.meta.env?.DEV) console.error('[gpu]', kind, err.message);
    opts.onError?.(err.message, kind);
  });

  const f = device.features;
  const DL = device.limits;
  const caps: GPUCaps = {
    float32Filterable: f.has('float32-filterable'),
    rg11b10Renderable: f.has('rg11b10ufloat-renderable'),
    timestampQuery: f.has('timestamp-query'),
    bc: f.has('texture-compression-bc'),
    etc2: f.has('texture-compression-etc2'),
    astc: f.has('texture-compression-astc'),
    shaderF16: f.has('shader-f16'),
    clipDistances: f.has('clip-distances' as GPUFeatureName),
    maxTextureDimension2D: DL.maxTextureDimension2D,
    maxTextureArrayLayers: DL.maxTextureArrayLayers,
    maxStorageBufferBindingSize: DL.maxStorageBufferBindingSize,
    maxSampledTexturesPerShaderStage: DL.maxSampledTexturesPerShaderStage,
    maxColorAttachmentBytesPerSample: DL.maxColorAttachmentBytesPerSample,
    minUniformBufferOffsetAlignment: DL.minUniformBufferOffsetAlignment,
    minStorageBufferOffsetAlignment: DL.minStorageBufferOffsetAlignment,
  };
  return { adapter, device, caps, info: adapterInfo(adapter), preferredFormat: navigator.gpu.getPreferredCanvasFormat() };
}
