/**
 * Web Worker for Azure headland terrain generation.
 * Runs the Rust/WASM generator (steelwake.wasm) off the main thread with automatic TypeScript fallback,
 * computes the lightweight 2D base fields for main-thread sdf()/heightAt() queries, and transfers every
 * typed-array buffer back zero-copy.
 */
import { initWasm } from '../wasm';
import { buildFields2DData, buildHeadlandArrays, type HeadlandOptions, type HeadlandTransfer } from '../render/fortress/headlandCore';

interface Request {
  id: number;
  opts: HeadlandOptions;
}

interface SuccessResponse {
  id: number;
  ok: true;
  payload: HeadlandTransfer;
}

interface ErrorResponse {
  id: number;
  ok: false;
  error: string;
}

async function generate(opts: HeadlandOptions): Promise<HeadlandTransfer> {
  const seed = opts.seed ?? 1337;
  try {
    const wasm = await initWasm();
    const d = wasm.buildHeadlandData(opts);
    const fields = buildFields2DData(opts);
    return {
      positions: d.positions,
      normals: d.normals,
      colors: d.colors,
      rock: d.rock,
      indices: d.indices,
      vertexCount: d.vertexCount,
      triangleCount: d.triangleCount,
      fields,
      seed,
      backend: 'wasm',
      stats: {
        ms: d.stats.ms,
        triangles: d.triangleCount,
        vertices: d.vertexCount,
        phases: { ...d.stats.phases, wasm: 1, worker: 1 },
      },
    };
  } catch {
    const ts = buildHeadlandArrays(opts);
    if (ts.stats.phases) ts.stats.phases.worker = 1;
    return ts;
  }
}

self.onmessage = async (ev: MessageEvent<Request>) => {
  const { id, opts } = ev.data;
  try {
    const payload = await generate(opts);
    const transfers: Transferable[] = [
      payload.positions.buffer,
      payload.normals.buffer,
      payload.colors.buffer,
      payload.rock.buffer,
      payload.indices.buffer,
      payload.fields.H.buffer,
      payload.fields.G.buffer,
      payload.fields.D.buffer,
      payload.fields.F.buffer,
      payload.fields.W.buffer,
    ];
    const msg: SuccessResponse = { id, ok: true, payload };
    (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfers);
  } catch (err) {
    const msg: ErrorResponse = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);
  }
};
