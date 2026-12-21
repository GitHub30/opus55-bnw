/**
 * Web Worker for distant terrain mesh refinement (Phong tessellation + ridged relief + normals).
 * Transfers all output typed arrays back to the main thread zero-copy.
 */
import { refineTerrainBuffers, type TerrainRefineInput, type TerrainRefineOutput } from '../render/env/terrainRefine';

interface Request {
  id: number;
  input: TerrainRefineInput;
}

interface Response {
  id: number;
  ok: boolean;
  output?: TerrainRefineOutput | null;
  error?: string;
}

self.onmessage = (ev: MessageEvent<Request>) => {
  const { id, input } = ev.data;
  try {
    const output = refineTerrainBuffers(input);
    const transfers: Transferable[] = [];
    if (output) {
      transfers.push(output.positions.buffer, output.normals.buffer, output.index.buffer);
      for (const e of output.extras) transfers.push(e.array.buffer);
    }
    const msg: Response = { id, ok: true, output };
    (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfers);
  } catch (err) {
    const msg: Response = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);
  }
};
