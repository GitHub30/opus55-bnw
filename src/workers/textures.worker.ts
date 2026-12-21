/**
 * Web Worker for procedural ship PBR textures (plate normal / ORM / albedo + OffscreenCanvas markings
 * and carrier flight decks). Transfers all ArrayBuffers and ImageBitmaps zero-copy back to the main thread.
 */
import { generateAllShipTextures, type ShipTexturePayload } from '../render/models/textureGen';

interface Request {
  id: number;
  scale: number;
  includeCanvas: boolean;
}

interface SuccessResponse {
  id: number;
  ok: true;
  items: ShipTexturePayload[];
  ms: number;
}

interface ErrorResponse {
  id: number;
  ok: false;
  error: string;
}

self.onmessage = (ev: MessageEvent<Request>) => {
  const { id, scale, includeCanvas } = ev.data;
  try {
    const t0 = performance.now();
    const items = generateAllShipTextures(scale, includeCanvas);
    const ms = performance.now() - t0;
    const transfers: Transferable[] = items.map((it) => (it.kind === 'data' ? it.data.buffer : it.bitmap));
    const msg: SuccessResponse = { id, ok: true, items, ms };
    (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfers);
  } catch (err) {
    const msg: ErrorResponse = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);
  }
};
