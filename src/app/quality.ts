/**
 * Picks a starting quality level for "auto" from the GPU / device class. The engine's dynamic
 * resolution then fine-tunes the frame rate.
 */
import type { Renderer } from '../gpu';
import type { QualityLevel } from '../render/contracts';

/** WebGPU adapter description: vendor, architecture, device and description joined (lower-case matching). */
export function gpuName(renderer: Renderer): string {
  const i = renderer.gpu.info;
  return [i.vendor, i.architecture, i.device, i.description, i.isFallbackAdapter ? 'fallback software' : ''].filter(Boolean).join(' ');
}

/**
 * "auto" aims for the best picture the device can carry; the engine's dynamic resolution (and, on ultra,
 * its supersampling budget) then trades resolution for frame rate where needed. The player can still pick
 * any level in Settings.
 *  - software rasterisers (SwiftShader, llvmpipe, Microsoft Basic Render…)  → low
 *  - desktop / laptop (fine pointer) with a hardware GPU                       → ultra
 *  - tablets and capable phones                                               → high
 *  - low-memory / few-core phones and tablets, or old phone GPUs               → medium
 */
export function autoQuality(renderer: Renderer): QualityLevel {
  const gpu = gpuName(renderer).toLowerCase();
  const coarse = matchMedia('(pointer: coarse)').matches;
  const small = Math.max(screen.width, screen.height) < 1100;
  const cores = navigator.hardwareConcurrency || 4;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;

  if (/swiftshader|llvmpipe|softpipe|software|basic render|fallback/.test(gpu)) return 'low';
  if (!coarse) return 'ultra';
  if (small) {
    // phones (iOS reports vendor "apple" and clamps hardwareConcurrency, so trust the GPU family; WebGPU
    // adapter info gives e.g. vendor "arm" + architecture "valhall", vendor "qualcomm" + "adreno-6xx")
    if (/apple/.test(gpu)) return 'high';
    if (cores <= 4 || mem <= 3 || /mali-g(5\d|6\d|7[0-6])\b|bifrost|midgard|adreno[- (tm)]*([1-5]\d\d|6[0-2]\d|[1-5]xx)\b|powervr|imagination/.test(gpu)) return 'medium';
    return 'high';
  }
  // tablets
  return mem <= 2 ? 'medium' : 'high';
}
