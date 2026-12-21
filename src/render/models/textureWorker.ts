/**
 * Main-thread coordinator for off-thread procedural ship texture prebuilding.
 * Launched at the start of GameApp.buildWorld() in parallel with environment setup and the headland worker,
 * then consumed synchronously by createTextureLibrary() on either WebGPU or WebGL2.
 */
import { textureScaleFor, type ShipTexturePayload } from './textureGen';

export interface PrebuiltShipTextureSet {
  readonly scale: number;
  readonly map: Map<string, ShipTexturePayload>;
  readonly workerMs: number;
}

const inflight = new Map<number, Promise<PrebuiltShipTextureSet | null>>();
const ready = new Map<number, PrebuiltShipTextureSet>();
let nextId = 1;

/** Start off-thread generation of all procedural ship textures for a quality level (idempotent, never rejects). */
export function startShipTexturesPrebuild(qualityLevel: string): Promise<PrebuiltShipTextureSet | null> {
  const scale = textureScaleFor(qualityLevel);
  const cached = ready.get(scale);
  if (cached) return Promise.resolve(cached);
  const existing = inflight.get(scale);
  if (existing) return existing;
  if (typeof Worker === 'undefined') return Promise.resolve(null);

  const job = new Promise<PrebuiltShipTextureSet | null>((resolve) => {
    let worker: Worker | null = null;
    let settled = false;
    const finish = (res: PrebuiltShipTextureSet | null): void => {
      if (settled) return;
      settled = true;
      inflight.delete(scale);
      if (res) ready.set(scale, res);
      try {
        worker?.terminate();
      } catch {
        /* ignore */
      }
      worker = null;
      resolve(res);
    };
    try {
      worker = new Worker(new URL('../../workers/textures.worker.ts', import.meta.url), { type: 'module' });
      const id = nextId++;
      worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; items?: ShipTexturePayload[]; ms?: number }>) => {
        if (ev.data?.id !== id) return;
        if (ev.data.ok && ev.data.items) {
          const map = new Map<string, ShipTexturePayload>();
          for (const it of ev.data.items) map.set(it.key, it);
          finish({ scale, map, workerMs: ev.data.ms ?? 0 });
        } else finish(null);
      };
      worker.onerror = () => finish(null);
      worker.onmessageerror = () => finish(null);
      worker.postMessage({ id, scale, includeCanvas: true });
    } catch {
      finish(null);
    }
  });
  inflight.set(scale, job);
  return job;
}

/** Synchronously consume a prebuilt texture set for `scale` if ready (else null). */
export function takePrebuiltShipTextures(scale: number): PrebuiltShipTextureSet | null {
  const hit = ready.get(scale) ?? null;
  if (hit) ready.delete(scale);
  return hit;
}

/** Clear cached prebuilt ship textures (releasing any untransferred ImageBitmaps). */
export function clearPrebuiltShipTextures(): void {
  for (const set of ready.values()) {
    for (const item of set.map.values()) {
      if (item.kind === 'bitmap') {
        try {
          item.bitmap.close();
        } catch {
          /* ignore */
        }
      }
    }
  }
  ready.clear();
}
