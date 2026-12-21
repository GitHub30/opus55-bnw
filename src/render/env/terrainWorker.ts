/**
 * Main-thread coordinator for distant terrain refinement in a lazy Web Worker.
 * Auto-terminates after a short idle window so zero background worker RAM is held during play,
 * and falls back seamlessly to synchronous refineTerrainBuffers() when Worker is unavailable.
 */
import { refineTerrainBuffers, type TerrainRefineInput, type TerrainRefineOutput } from './terrainRefine';

interface PendingJob {
  resolve: (out: TerrainRefineOutput | null) => void;
  input: TerrainRefineInput;
}

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const pending = new Map<number, PendingJob>();

function scheduleIdleShutdown(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  if (pending.size > 0 || !worker) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0 && worker) {
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      worker = null;
    }
  }, 5000);
}

function failWorker(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
    worker = null;
  }
  const jobs = [...pending.values()];
  pending.clear();
  for (const j of jobs) {
    try {
      j.resolve(refineTerrainBuffers(j.input));
    } catch {
      j.resolve(null);
    }
  }
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL('../../workers/terrain.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; output?: TerrainRefineOutput | null }>) => {
      const job = pending.get(ev.data?.id);
      if (!job) return;
      pending.delete(ev.data.id);
      if (ev.data.ok) job.resolve(ev.data.output ?? null);
      else {
        try {
          job.resolve(refineTerrainBuffers(job.input));
        } catch {
          job.resolve(null);
        }
      }
      scheduleIdleShutdown();
    };
    w.onerror = () => failWorker();
    w.onmessageerror = () => failWorker();
    worker = w;
    return w;
  } catch {
    return null;
  }
}

/**
 * Refine a distant terrain mesh off the main thread (falls back synchronously if Worker is unavailable).
 * Note: input buffers are cloned by structured clone (the source BufferGeometry retains ownership of its arrays).
 */
export function refineTerrainInWorker(input: TerrainRefineInput): Promise<TerrainRefineOutput | null> {
  const w = getWorker();
  if (!w) return Promise.resolve(refineTerrainBuffers(input));
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  return new Promise<TerrainRefineOutput | null>((resolve) => {
    const id = nextId++;
    pending.set(id, { resolve, input });
    try {
      w.postMessage({ id, input });
    } catch {
      pending.delete(id);
      resolve(refineTerrainBuffers(input));
      scheduleIdleShutdown();
    }
  });
}
