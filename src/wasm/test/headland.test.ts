/// <reference types="node" />
/**
 * WASM headland generator vs the TypeScript reference (run: npx tsx --test src/wasm/test/*.test.ts).
 *
 * The Rust port evaluates the same IEEE operations in the same order as headland.ts (V8's hypot
 * algorithm, fdlibm sin / exp), so under Node the mesh is expected to match bit for bit. The tolerances
 * below only leave room for engines whose Math.sin / Math.exp round differently in the last bit (the spec
 * leaves them implementation-approximated); they are tight enough to catch any real porting error.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { azureCuts, azureFlats } from '../../render/fortress/azure';
import { buildHeadland } from '../../render/fortress/headland';
import { HEADLAND_ATTRIBUTES, initWasm, type HeadlandData } from '../index';

type Arr = ArrayLike<number>;

/** Element-wise comparison: count of differing elements and the largest absolute difference. */
function diff(a: Arr, b: Arr): { count: number; max: number } {
  assert.equal(a.length, b.length, 'array length');
  let count = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      count++;
      max = Math.max(max, Math.abs(a[i] - b[i]));
    }
  }
  return { count, max };
}

/** Deterministic pseudo-random points (mulberry32). */
function points(seed: number, n: number): [number, number, number][] {
  let s = seed >>> 0;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // the headland's extent plus a margin (sample() clamps outside the grid)
  return Array.from({ length: n }, () => [-730 + r() * 460, -30 + r() * 110, -180 + r() * 210]);
}

const ms = (v: number) => `${v.toFixed(1)} ms`;

for (const lod of [0, 1, 2] as const) {
  test(`headland lod ${lod}: WASM matches the TypeScript generator`, async () => {
    const wasm = await initWasm();
    const opts = { lod, flats: azureFlats(), cuts: azureCuts() };

    const ts = buildHeadland(opts);
    const w: HeadlandData = wasm.buildHeadlandData(opts);

    // topology: identical vertex / triangle counts and index buffer
    assert.equal(w.vertexCount, ts.stats.vertices, 'vertex count');
    assert.equal(w.triangleCount, ts.stats.triangles, 'triangle count');
    const g = ts.geometry;
    assert.equal(diff(w.indices, g.index!.array as Uint32Array).count, 0, 'indices');

    // attributes (same names / layout as the BufferGeometry)
    const tol: Record<string, number> = { position: 1e-4, normal: 1e-4, color: 1e-4, aRock: 1e-4 };
    const report: string[] = [];
    for (const a of HEADLAND_ATTRIBUTES) {
      const ref = g.getAttribute(a.name);
      assert.equal(ref.itemSize, a.itemSize, `${a.name} item size`);
      const d = diff(w[a.key], ref.array as Float32Array);
      report.push(`${a.name} ${d.count} differing (max ${d.max.toExponential(1)})`);
      assert.ok(d.max <= tol[a.name], `${a.name}: max difference ${d.max} > ${tol[a.name]}`);
      // a handful of last-bit differences at most (strata colour bands are discontinuous in y)
      assert.ok(d.count <= ref.array.length * 1e-4, `${a.name}: ${d.count} differing values`);
    }

    // placement queries on the final field
    let hMax = 0;
    let sMax = 0;
    let hDiff = 0;
    let sDiff = 0;
    for (const [x, y, z] of points(1000 + lod, 400)) {
      const dh = Math.abs(w.heightAt(x, z) - ts.heightAt(x, z));
      const ds = Math.abs(w.sdf(x, y, z) - ts.sdf(x, y, z));
      if (dh) hDiff++;
      if (ds) sDiff++;
      hMax = Math.max(hMax, dh);
      sMax = Math.max(sMax, ds);
    }
    assert.ok(hMax <= 1e-4, `heightAt max difference ${hMax}`);
    assert.ok(sMax <= 1e-4, `sdf max difference ${sMax}`);

    // timing (a second WASM build: the first one of the process also pays for V8's tier-up)
    const tsMs = ts.stats.ms;
    const wFirst = w.stats.ms;
    const w2 = wasm.buildHeadlandData(opts);
    const p = w2.stats.phases;
    console.log(
      `lod ${lod}: ${w.vertexCount} vertices, ${w.triangleCount} triangles | TS ${ms(tsMs)} | WASM ${ms(wFirst)} first, ${ms(w2.stats.ms)} warm ` +
        `(prep ${ms(p.prep)}, fine ${ms(p.fine)}, coarse ${ms(p.coarse)}, attrs ${ms(p.attrs)}, copy ${ms(p.copy)}) → ${(tsMs / w2.stats.ms).toFixed(1)}× | ` +
        `${report.join(', ')} | heightAt ${hDiff}/400 differing, sdf ${sDiff}/400 differing | heap ${(w2.stats.wasmHeapBytes / 1048576).toFixed(1)} MB`,
    );
  });
}

test('stale HeadlandData queries throw after a newer build', async () => {
  const wasm = await initWasm();
  const opts = { lod: 2 as const, flats: azureFlats(), cuts: azureCuts() };
  const a = wasm.buildHeadlandData(opts);
  const h = a.heightAt(-360, -20);
  assert.ok(Number.isFinite(h));
  const b = wasm.buildHeadlandData({ ...opts, seed: 7 });
  assert.throws(() => a.sdf(-360, 10, -20), /newer headland/);
  assert.ok(Number.isFinite(b.sdf(-360, 10, -20)));
});

test('initWasm is memoized and rejects bad options', async () => {
  const [m1, m2] = await Promise.all([initWasm(), initWasm()]);
  assert.equal(m1, m2);
  assert.throws(() => m1.buildHeadlandData({ lod: 3 as unknown as 0, flats: [], cuts: [] }), /lod/);
  // no flats / cuts is a valid (if bare) headland
  const bare = m1.buildHeadlandData({ lod: 2, flats: [], cuts: [] });
  assert.ok(bare.vertexCount > 0);
});
