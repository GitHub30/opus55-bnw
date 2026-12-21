/**
 * Main-thread coordinator for prebuilding the Azure headland in a Web Worker.
 * Start early in buildWorld() so WASM/TS surface-nets generation overlaps with GPU environment
 * creation and ship texture generation, then consume synchronously in buildHeadlandAuto() with 0 ms stall.
 */
import type { HeadlandOptions, HeadlandTransfer } from './headlandCore';

const inflight = new Map<string, Promise<HeadlandTransfer | null>>();
const ready = new Map<string, HeadlandTransfer>();
let nextId = 1;

function keyFor(opts: HeadlandOptions): string {
  const seed = opts.seed ?? 1337;
  return `${opts.lod}|${seed}|${opts.flats.length}|${opts.cuts.length}`;
}

/** Kick off off-thread headland generation (idempotent per options key; never rejects). */
export function startHeadlandPrebuild(opts: HeadlandOptions): Promise<HeadlandTransfer | null> {
  const key = keyFor(opts);
  const cached = ready.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = inflight.get(key);
  if (existing) return existing;
  if (typeof Worker === 'undefined') return Promise.resolve(null);

  const job = new Promise<HeadlandTransfer | null>((resolve) => {
    let worker: Worker | null = null;
    let settled = false;
    const finish = (result: HeadlandTransfer | null): void => {
      if (settled) return;
      settled = true;
      inflight.delete(key);
      if (result) ready.set(key, result);
      try {
        worker?.terminate();
      } catch {
        /* ignore */
      }
      worker = null;
      resolve(result);
    };
    try {
      worker = new Worker(new URL('../../workers/headland.worker.ts', import.meta.url), { type: 'module' });
      const id = nextId++;
      worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; payload?: HeadlandTransfer }>) => {
        if (ev.data?.id !== id) return;
        finish(ev.data.ok && ev.data.payload ? ev.data.payload : null);
      };
      worker.onerror = () => finish(null);
      worker.onmessageerror = () => finish(null);
      worker.postMessage({ id, opts });
    } catch {
      finish(null);
    }
  });
  inflight.set(key, job);
  return job;
}

/** Synchronously consume a prebuilt headland buffer transfer if ready (else null). */
export function takePrebuiltHeadland(opts: HeadlandOptions): HeadlandTransfer | null {
  const key = keyFor(opts);
  const hit = ready.get(key) ?? null;
  if (hit) ready.delete(key);
  return hit;
}

/** Clear cached prebuilt headland transfers (used by tests or cleanup). */
export function clearPrebuiltHeadland(): void {
  ready.clear();
}
