/**
 * Picks a starting quality level for "auto" from the GPU / device class. The engine's dynamic
 * resolution then fine-tunes the frame rate.
 */
import type * as THREE from 'three';
import type { QualityLevel } from '../render/contracts';

export function gpuName(renderer: THREE.WebGLRenderer): string {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {
    return '';
  }
}

export function autoQuality(renderer: THREE.WebGLRenderer): QualityLevel {
  const gpu = gpuName(renderer).toLowerCase();
  const coarse = matchMedia('(pointer: coarse)').matches;
  const small = Math.max(screen.width, screen.height) < 1100;
  const cores = navigator.hardwareConcurrency || 4;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;

  if (/swiftshader|llvmpipe|software|basic render/.test(gpu)) return 'low';
  if (coarse && small) {
    // phones
    if (cores <= 4 || mem <= 3 || /mali-g(5|6|7[0-6])|adreno \(tm\) [1-6]\d\d\b|powervr/.test(gpu)) return 'low';
    return 'medium';
  }
  if (coarse) {
    // tablets
    if (/apple gpu|apple m\d/.test(gpu)) return 'high';
    return mem <= 4 ? 'low' : 'medium';
  }
  if (/rtx|radeon rx [67]\d{3}|radeon rx 9\d{3}|apple m[2-9] (pro|max|ultra)/.test(gpu)) return 'ultra';
  if (/nvidia|geforce|quadro|radeon|amd|apple m\d|apple gpu/.test(gpu)) return 'high';
  if (/intel|iris|uhd|hd graphics|adreno|mali/.test(gpu)) return 'medium';
  return 'medium';
}
