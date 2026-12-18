/**
 * Loader and typed wrappers for the Rust/WebAssembly module (wasm/ → src/wasm/steelwake.wasm, built by
 * `npm run wasm`).
 *
 *   await initWasm();                       // once, before the fortress is built (memoized)
 *   const head = buildHeadlandData({ lod, flats: azureFlats(), cuts: azureCuts() });
 *   head.positions / normals / colors / rock / indices, head.heightAt(x, z), head.sdf(x, y, z)
 *
 * The binary is referenced with `new URL('./steelwake.wasm', import.meta.url)`: Vite emits it as a hashed
 * asset (dist/assets/steelwake-<hash>.wasm, precached by the service worker like every other asset) and the
 * same line works unchanged in Node (tests read the file with fs). A static `import url from
 * './steelwake.wasm?url'` would do the same for Vite but cannot be evaluated by Node / tsx at all.
 *
 * Linear memory can grow (and detach every view on it) during any call that allocates, so views are only
 * created right after the call whose result they read, and results are copied out into fresh arrays.
 */
import type { HeadlandData, HeadlandOptions } from './types';

export * from './types';

interface Exports {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  free(ptr: number, bytes: number): void;
  headland_build(params: number, count: number): number;
  headland_height_at(x: number, z: number): number;
  headland_sdf(x: number, y: number, z: number): number;
  headland_generation(): number;
}

export interface WasmModule {
  /**
   * Builds the headland terrain (same output as buildHeadland() in src/render/fortress/headland.ts).
   * Synchronous; heightAt / sdf of the result stay valid until the next headland build (the module keeps
   * only the last field) and throw afterwards.
   */
  buildHeadlandData(opts: HeadlandOptions): HeadlandData;
  /** Current size of the module's linear memory in bytes. */
  memoryBytes(): number;
}

const WASM_URL = new URL('./steelwake.wasm', import.meta.url);

/** Parameter / descriptor layouts: see wasm/src/headland.rs. */
const PARAMS_VERSION = 1;
const FLAT_STRIDE = 8;
const CUT_STRIDE = 7;
const DESC_LEN = 16;

let loading: Promise<WasmModule> | null = null;
let ready: WasmModule | null = null;

/** Loads and instantiates the module once; later calls return the same promise. */
export function initWasm(): Promise<WasmModule> {
  loading ??= instantiate().then(
    (instance) => (ready = wrap(instance.exports as unknown as Exports)),
    (err: unknown) => {
      loading = null; // allow a retry (e.g. after coming back online)
      throw err;
    },
  );
  return loading;
}

/** The module once initWasm() has resolved, else null. */
export function wasmModule(): WasmModule | null {
  return ready;
}

/** Shorthand for `(await initWasm()).buildHeadlandData(opts)` when initWasm() is known to have resolved. */
export function buildHeadlandData(opts: HeadlandOptions): HeadlandData {
  if (!ready) throw new Error('buildHeadlandData: await initWasm() first');
  return ready.buildHeadlandData(opts);
}

function isNode(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return typeof window === 'undefined' && typeof proc?.versions?.node === 'string';
}

async function instantiate(): Promise<WebAssembly.Instance> {
  const imports = { env: { now: () => performance.now() } };
  if (isNode()) {
    // Node (tests / scripts): read the file directly. The specifier is a variable so bundlers leave it
    // alone and the browser build never references node modules.
    const fsModule = 'node:fs/promises';
    const { readFile } = (await import(/* @vite-ignore */ fsModule)) as { readFile(path: URL): Promise<Uint8Array<ArrayBuffer>> };
    return (await WebAssembly.instantiate(await readFile(WASM_URL), imports)).instance;
  }
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      return (await WebAssembly.instantiateStreaming(fetch(WASM_URL), imports)).instance;
    } catch {
      // e.g. served without `Content-Type: application/wasm`: compile from the bytes instead
    }
  }
  const res = await fetch(WASM_URL);
  if (!res.ok) throw new Error(`steelwake.wasm: HTTP ${res.status}`);
  return (await WebAssembly.instantiate(await res.arrayBuffer(), imports)).instance;
}

function wrap(ex: Exports): WasmModule {
  /** Generation of the field the module currently holds (set by every build). */
  let liveGeneration = -1;

  function buildHeadlandData(opts: HeadlandOptions): HeadlandData {
    const t0 = performance.now();
    const { lod, flats, cuts } = opts;
    if (lod !== 0 && lod !== 1 && lod !== 2) throw new Error(`buildHeadlandData: lod must be 0, 1 or 2 (got ${String(lod)})`);
    const count = 5 + flats.length * FLAT_STRIDE + cuts.length * CUT_STRIDE;
    const ptr = ex.alloc(count * 8);
    if (!ptr) throw new Error('buildHeadlandData: out of WebAssembly memory');
    const p = new Float64Array(ex.memory.buffer, ptr, count); // after alloc: memory may have grown
    p[0] = PARAMS_VERSION;
    p[1] = lod;
    p[2] = opts.seed ?? 1337;
    p[3] = flats.length;
    p[4] = cuts.length;
    let o = 5;
    for (const f of flats) {
      const boxed = f.hx !== undefined && f.hz !== undefined;
      p[o] = f.x;
      p[o + 1] = f.z;
      p[o + 2] = f.y;
      p[o + 3] = f.r;
      p[o + 4] = f.blend;
      p[o + 5] = boxed ? 1 : 0;
      p[o + 6] = boxed ? f.hx! : 0;
      p[o + 7] = boxed ? f.hz! : 0;
      o += FLAT_STRIDE;
    }
    for (const c of cuts) {
      p.set([c.min[0], c.min[1], c.min[2], c.max[0], c.max[1], c.max[2], c.r], o);
      o += CUT_STRIDE;
    }
    // consumes the parameter block (the module resets its heap at the start of every build)
    const descPtr = ex.headland_build(ptr, count);
    if (!descPtr) throw new Error('buildHeadlandData: the module rejected the parameters');
    const tCopy = performance.now();
    const buf = ex.memory.buffer; // views only after the call
    const d = new Float64Array(buf, descPtr, DESC_LEN);
    if (d[0] !== 1) throw new Error('buildHeadlandData: build failed');
    const vertexCount = d[1];
    const indexCount = d[2];
    const f32 = (at: number, n: number) => new Float32Array(buf, at, n).slice();
    const positions = f32(d[3], vertexCount * 3);
    const normals = f32(d[4], vertexCount * 3);
    const colors = f32(d[5], vertexCount * 3);
    const rock = f32(d[6], vertexCount * 2);
    const indices = new Uint32Array(buf, d[7], indexCount).slice();
    const generation = d[15];
    liveGeneration = generation;
    const live = (what: string) => {
      if (liveGeneration !== generation) throw new Error(`HeadlandData.${what}: a newer headland was built since (only the last field is kept)`);
    };
    const tEnd = performance.now();
    return {
      positions,
      normals,
      colors,
      rock,
      indices,
      vertexCount,
      triangleCount: indexCount / 3,
      heightAt(x: number, z: number): number {
        live('heightAt');
        return ex.headland_height_at(x, z);
      },
      sdf(x: number, y: number, z: number): number {
        live('sdf');
        return ex.headland_sdf(x, y, z);
      },
      stats: {
        ms: tEnd - t0,
        triangles: indexCount / 3,
        vertices: vertexCount,
        phases: { prep: d[8], fine: d[9], coarse: d[10], attrs: d[11], copy: tEnd - tCopy },
        wasmHeapBytes: d[14],
      },
    };
  }

  return { buildHeadlandData, memoryBytes: () => ex.memory.buffer.byteLength };
}
