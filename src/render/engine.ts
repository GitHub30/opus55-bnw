/**
 * Rendering engine shared by the game and every sandbox page (dev/*.html): STEELWAKE's own WebGPU engine
 * (src/gpu/Engine.ts — HDR scene render with cascaded shadows and IBL → bloom → tone mapping + grade → FXAA)
 * configured with the game's quality presets. WebGPU only: check `webgpuSupported()` before calling.
 */
import { createEngine as createGPUEngine, type Engine as GPUEngine, type EngineOptions as GPUEngineOptions } from '../gpu/Engine';
import type { QualitySettings } from './contracts';
import { QUALITY_PRESETS } from './contracts';

export { webgpuSupported } from '../gpu/core/device';

export type Engine = GPUEngine<QualitySettings>;
export type EngineOptions = GPUEngineOptions<QualitySettings>;

/** Create the engine (async: requests the WebGPU adapter and device). Rejects when WebGPU is unavailable. */
export function createEngine(canvas: HTMLCanvasElement, opts: EngineOptions): Promise<Engine> {
  return createGPUEngine<QualitySettings>(canvas, opts);
}

/** Parse ?q=low|medium|high|ultra (sandbox helper). */
export function qualityFromUrl(fallback: keyof typeof QUALITY_PRESETS = 'high'): QualitySettings {
  const q = new URLSearchParams(location.search).get('q') as keyof typeof QUALITY_PRESETS | null;
  return { ...QUALITY_PRESETS[q && q in QUALITY_PRESETS ? q : fallback] };
}
