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

export interface DeviceProfile {
  gpu: string;
  coarse: boolean;
  small: boolean;
  cores: number;
  mem: number;
}

/**
 * Pure classification used by {@link autoQuality}.
 *  - software rasterisers (SwiftShader, llvmpipe, Microsoft Basic Render…)  → low
 *  - desktop / laptop (fine pointer):
 *      - older / low-power integrated GPUs (Intel Gen9–12LP / UHD / Iris, AMD GCN) → medium
 *      - newer integrated GPUs (AMD Radeon APU, Intel Xe-LPG)                      → high
 *      - discrete GPUs & Apple Silicon                                             → ultra
 *  - tablets and capable phones                                                    → high
 *  - low-memory / few-core phones and tablets, or old phone GPUs                   → medium
 */
export function classifyAutoQuality(p: DeviceProfile): QualityLevel {
  const gpu = p.gpu.toLowerCase();
  if (/swiftshader|llvmpipe|softpipe|software|basic render|fallback/.test(gpu)) return 'low';
  if (!p.coarse) {
    // Older Intel iGPUs and AMD GCN iGPUs/GPUs struggle with 4K + 4× MSAA ultra (and can hit Windows TDR)
    if (/\bintel\b.*\b(gen-(9|11|12lp)|xe-lp)\b|\b(uhd|hd)\s+graphics\b|\biris(?:\(r\))?\s+(plus|pro|xe)\b|\bgcn-[1-5]\b/.test(gpu)) return 'medium';
    // Modern integrated GPUs (AMD APUs reporting generic "Radeon(TM) Graphics" without RX/PRO, Intel Xe-LPG)
    // run comfortably on high and "auto" can still raise to ultra if they have headroom.
    if (/\bradeon(?:\(tm\))?\s+graphics\b|\bintel\b.*\b(xe-lpg|gen-12)\b/.test(gpu)) return 'high';
    return 'ultra';
  }
  if (p.small) {
    // phones (iOS reports vendor "apple" and clamps hardwareConcurrency, so trust the GPU family; WebGPU
    // adapter info gives e.g. vendor "arm" + architecture "valhall", vendor "qualcomm" + "adreno-6xx")
    if (/apple/.test(gpu)) return 'high';
    if (p.cores <= 4 || p.mem <= 3 || /mali-g(5\d|6\d|7[0-6])\b|bifrost|midgard|adreno[- (tm)]*([1-5]\d\d|6[0-2]\d|[1-5]xx)\b|powervr|imagination/.test(gpu)) return 'medium';
    return 'high';
  }
  // tablets
  return p.mem <= 2 ? 'medium' : 'high';
}

/**
 * "auto" aims for the best picture the device can carry; the engine's dynamic resolution (and, on ultra,
 * its supersampling budget) then trades resolution for frame rate where needed. The player can still pick
 * any level in Settings.
 */
export function autoQualityFromGpu(gpu: string): QualityLevel {
  return classifyAutoQuality({
    gpu,
    coarse: matchMedia('(pointer: coarse)').matches,
    small: Math.max(screen.width, screen.height) < 1100,
    cores: navigator.hardwareConcurrency || 4,
    mem: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8,
  });
}

export function autoQuality(renderer: Renderer): QualityLevel {
  return autoQualityFromGpu(gpuName(renderer));
}
