/// <reference types="node" />
/**
 * Unit tests for Web Worker cores (headland, ship textures, distant terrain refinement),
 * async parallel shader compilation (primary vs MSAA twins + SSAO/PostFX), and hot-path
 * GPU bind-group / uniform reuse.
 *
 * Run: npx tsx --test src/workers/test/workers.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { azureCuts, azureFlats } from '../../render/fortress/azure';
import { buildHeadland, headlandFromTransfer } from '../../render/fortress/headland';
import { buildHeadlandArrays, createHeadlandEvaluator } from '../../render/fortress/headlandCore';
import { initWasm } from '../../wasm';
import { ShipTextureGenSession, generateAllShipTextures } from '../../render/models/textureGen';
import { refineTerrainBuffers } from '../../render/env/terrainRefine';
import { refineTerrainGeometry, TerrainSystem, terrainExtension } from '../../render/env/terrain';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  StandardMaterial,
  Vector4,
} from '../../gpu';
import { PostFX } from '../../gpu/post/postfx';
import { Renderer } from '../../gpu/renderer/Renderer';
import { SSAO } from '../../gpu/renderer/ssao';
import type { GPUContext } from '../../gpu/core/device';

function makeMockGPU(opts?: { deferAsyncPipelines?: boolean }) {
  let bindGroupCount = 0;
  const syncPipeLabels: string[] = [];
  const asyncPending: { label: string; sampleCount: number; targetFormat: string; resolve: () => void }[] = [];
  const bufferWrites: { label?: string; data: Float32Array }[] = [];

  const makeView = () => ({ __view: true });
  const makeTexture = (desc: { size: unknown; format?: string; mipLevelCount?: number }) => {
    const s = Array.isArray(desc.size)
      ? { width: desc.size[0], height: desc.size[1] ?? 1 }
      : (desc.size as { width: number; height?: number });
    return {
      width: s.width ?? 1,
      height: s.height ?? 1,
      mipLevelCount: desc.mipLevelCount ?? 1,
      createView: () => makeView(),
      destroy() {},
    };
  };

  const device = {
    lost: new Promise(() => {}),
    features: new Set<string>(),
    limits: { maxTextureDimension2D: 8192 },
    addEventListener() {},
    destroy() {},
    createBuffer(desc: { label?: string; size: number; usage: number }) {
      return { label: desc.label, size: desc.size, usage: desc.usage, destroy() {} };
    },
    createTexture: (desc: { size: unknown; format?: string; mipLevelCount?: number }) => makeTexture(desc),
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => {
      bindGroupCount++;
      return {};
    },
    createRenderPipeline: (desc?: { label?: string }) => {
      syncPipeLabels.push(desc?.label ?? '');
      return { getBindGroupLayout: () => ({}) };
    },
    createRenderPipelineAsync: (desc: { label?: string; multisample?: { count?: number }; fragment?: { targets?: ({ format?: string } | null)[] } }) => {
      const pipe = { getBindGroupLayout: () => ({}) };
      if (!opts?.deferAsyncPipelines) return Promise.resolve(pipe);
      return new Promise((res) => {
        asyncPending.push({
          label: desc.label ?? '',
          sampleCount: desc.multisample?.count ?? 1,
          targetFormat: desc.fragment?.targets?.[0]?.format ?? '',
          resolve: () => res(pipe),
        });
      });
    },
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        draw() {},
        drawIndexed() {},
        end() {},
      }),
      beginComputePass: () => ({
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      }),
      copyTextureToTexture() {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(buf: { label?: string }, _offset: number, src: ArrayBuffer | ArrayBufferView, srcOffset = 0, size?: number) {
        const bytes =
          src instanceof ArrayBuffer
            ? new Uint8Array(src, srcOffset, size ?? src.byteLength - srcOffset)
            : new Uint8Array(src.buffer, src.byteOffset + srcOffset, size ?? src.byteLength - srcOffset);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        if (copy.byteLength % 4 === 0) {
          bufferWrites.push({ label: buf.label, data: new Float32Array(copy.buffer) });
        }
      },
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  };

  const gpu = {
    adapter: {} as GPUAdapter,
    device: device as unknown as GPUDevice,
    preferredFormat: 'bgra8unorm' as GPUTextureFormat,
    caps: {
      float32Filterable: false,
      rg11b10Renderable: true,
      maxTextureDimension2D: 8192,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
      timestampQuery: false,
    },
  } as unknown as GPUContext;

  return {
    gpu,
    device: device as unknown as GPUDevice,
    get bindGroupCount() {
      return bindGroupCount;
    },
    get syncPipeCount() {
      return syncPipeLabels.length;
    },
    syncPipeLabels,
    asyncPending,
    bufferWrites,
  };
}

test('Headland worker core: buildHeadlandArrays + createHeadlandEvaluator match WASM & TS bit-for-bit', async () => {
  const opts = { lod: 2 as const, flats: azureFlats(), cuts: azureCuts() };
  const transfer = buildHeadlandArrays(opts);
  const fromWorker = headlandFromTransfer(transfer, opts.cuts);
  const ref = buildHeadland(opts);
  const wasm = await initWasm();
  const wData = wasm.buildHeadlandData(opts);

  assert.equal(fromWorker.stats.vertices, wData.vertexCount);
  assert.equal(fromWorker.stats.triangles, wData.triangleCount);
  assert.deepEqual(transfer.indices, wData.indices);
  assert.deepEqual(transfer.positions, wData.positions);

  const evals = createHeadlandEvaluator(transfer.fields, transfer.seed, opts.cuts);
  for (const [x, y, z] of [
    [-360, 12, -20],
    [-420, 28, -50],
    [-510, 4, -85],
    [-305, 0, -5],
  ] as const) {
    assert.ok(Math.abs(evals.heightAt(x, z) - wData.heightAt(x, z)) < 1e-4);
    assert.ok(Math.abs(evals.sdf(x, y, z) - wData.sdf(x, y, z)) < 1e-4);
    assert.equal(evals.heightAt(x, z), ref.heightAt(x, z));
    assert.equal(evals.sdf(x, y, z), ref.sdf(x, y, z));
  }
  fromWorker.geometry.dispose();
  ref.geometry.dispose();
});

test('Ship textures worker core: generateAllShipTextures produces all 12 valid plate textures matching session', () => {
  const payloads = generateAllShipTextures(0.25, false);
  assert.equal(payloads.length, 12);

  const expectedKeys = [
    'hullNormal',
    'hullORM',
    'hullAlbedo:0',
    'hullAlbedo:1',
    'bottomAlbedo',
    'superNormal',
    'superORM',
    'superAlbedo:0',
    'superAlbedo:1',
    'deckNormal',
    'deckORM',
    'deckAlbedo',
  ];
  assert.deepEqual(
    payloads.map((p) => p.key),
    expectedKeys,
  );

  const session = new ShipTextureGenSession(0.25);
  for (const p of payloads) {
    assert.equal(p.kind, 'data');
    assert.equal(p.data.byteLength, p.width * p.height * 4);
    if (p.key.endsWith('Normal')) {
      // tangent-space normal Z channel must point outward (> 127)
      let minZ = 255;
      for (let i = 2; i < p.data.length; i += 4) if (p.data[i] < minZ) minZ = p.data[i];
      assert.ok(minZ > 127, `${p.key} expected normal Z > 127, got ${minZ}`);
    }
  }
  const refHull = session.generate('hullNormal', 0);
  assert.equal(refHull.kind, 'data');
  assert.deepEqual(payloads[0].kind === 'data' ? payloads[0].data : null, refHull.data);
});

test('Terrain refinement worker core: refineTerrainBuffers matches refineTerrainGeometry and TerrainSystem.flush settles', async () => {
  const pos = new Float32Array([
    0, 20, 0,
    40, 25, 0,
    80, 18, 0,
    0, 30, 40,
    40, 50, 40,
    80, 22, 40,
    0, 15, 80,
    40, 35, 80,
    80, 12, 80,
  ]);
  const col = new Float32Array(pos.length).fill(0.5);
  const idx = new Uint16Array([
    0, 3, 1, 1, 3, 4,
    1, 4, 2, 2, 4, 5,
    3, 6, 4, 4, 6, 7,
    4, 7, 5, 5, 7, 8,
  ]);
  const src = new BufferGeometry();
  src.setAttribute('position', new BufferAttribute(pos, 3));
  src.setAttribute('color', new BufferAttribute(col, 3));
  src.setIndex(new BufferAttribute(idx, 1));
  src.computeVertexNormals();

  const ref = refineTerrainGeometry(src, 15);
  assert.ok(ref);
  const raw = refineTerrainBuffers({
    position: pos,
    normal: (src.getAttribute('normal') as BufferAttribute).array as Float32Array,
    index: idx,
    extras: [{ name: 'color', itemSize: 3, normalized: false, array: col }],
    targetEdge: 15,
  });
  assert.ok(raw);
  assert.deepEqual(raw.positions, (ref.getAttribute('position') as BufferAttribute).array);
  assert.deepEqual(raw.normals, (ref.getAttribute('normal') as BufferAttribute).array);
  assert.deepEqual(raw.index, ref.getIndex()!.array);

  const mat = new StandardMaterial({ name: 'scenery.land', extension: terrainExtension() });
  const mesh = new Mesh(src, mat);
  const sys = new TerrainSystem(16, Array.from({ length: 8 }, () => new Vector4()), new Vector4());
  sys.setDetail(20);
  sys.update(mesh);
  await sys.flush();
  assert.notEqual(mesh.geometry, src);
  sys.dispose();
  ref.dispose();
  src.dispose();
  mat.dispose();
});

test('Renderer async parallel compile: primary pipelines unblock before slow MSAA twins and warm SSAO concurrently', async () => {
  const mock = makeMockGPU({ deferAsyncPipelines: true });
  const r = new Renderer(mock.gpu);
  r.asyncPipelines = true;
  r.warmSamples = [1, 4];
  r.shadows.enabled = true;
  r.ao.enabled = true;

  const scene = new Scene();
  const sun = new DirectionalLight(0xffffff, 2);
  sun.position.set(10, 20, 10);
  sun.castShadow = true;
  scene.add(sun);
  const geo = new BoxGeometry(2, 2, 2);
  const mat = new StandardMaterial({ color: 0x8899aa });
  const mesh = new Mesh(geo, mat);
  mesh.castShadow = true;
  scene.add(mesh);

  const cam = new PerspectiveCamera(45, 16 / 9, 0.5, 1000);
  cam.position.set(0, 5, 15);
  cam.lookAt(0, 0, 0);
  const hdr = new RenderTarget(320, 180, { formats: ['rgba16float'], depth: 'depth32float', samples: 4, label: 'hdr' });

  let compileDone = false;
  const compilePromise = r.compile(scene, cam, hdr).then(() => {
    compileDone = true;
  });

  // Primary pipelines (sampleCount 4 color + shadow + depthCopy + ssao) and sampleCount 1 twin should all be queued concurrently
  assert.ok(mock.asyncPending.length >= 5, `expected >= 5 concurrent async pipelines, got ${mock.asyncPending.length}`);
  const isTwin = (p: { label: string; sampleCount: number; targetFormat: string }) =>
    p.sampleCount === 1 && p.targetFormat === 'rgba16float' && !p.label.startsWith('ssao');
  const twins = mock.asyncPending.filter(isTwin);
  const primaries = mock.asyncPending.filter((p) => !isTwin(p));
  assert.ok(twins.length >= 1, 'expected at least 1 MSAA twin queued in background');
  assert.ok(primaries.length >= 4, 'expected color, shadow, depthCopy, and SSAO primaries');

  // Resolve ONLY primary pipelines — compile() must resolve even while MSAA twins are still compiling!
  for (const p of primaries) p.resolve();
  await compilePromise;
  assert.equal(compileDone, true);
  assert.deepEqual(
    mock.syncPipeLabels.filter((l) => !l.startsWith('mipgen')),
    [],
    'async compile must not create synchronous scene/shadow/depthCopy/SSAO pipelines',
  );

  // Switching to sampleCount=1 while the twin is still pending must promote it to primary
  const hdr1 = new RenderTarget(320, 180, { formats: ['rgba16float'], depth: 'depth32float', samples: 1, label: 'hdr1' });
  let promotedDone = false;
  const compile1 = r.compile(scene, cam, hdr1).then(() => {
    promotedDone = true;
  });
  await Promise.resolve();
  assert.equal(promotedDone, false, 'promoted twin must block compile() for the new sampleCount');
  for (const t of mock.asyncPending) t.resolve();
  await compile1;
  assert.equal(promotedDone, true);

  hdr1.dispose();
  hdr.dispose();
  geo.dispose();
  mat.dispose();
  r.dispose();
});

test('PostFX & SSAO hot-path caching: zero new bind groups after warmup + sharpen wired to active pass only', async () => {
  const mock = makeMockGPU();
  const r = new Renderer(mock.gpu);
  const post = new PostFX(mock.device, r.resources, true);
  await post.warm('bgra8unorm');
  assert.equal(mock.syncPipeCount, 0, 'PostFX.warm should compile all 6 pipelines asynchronously');

  const hdrTex = mock.device.createTexture({ size: [320, 180], format: 'rgba16float', usage: 0x14 });
  const outView = mock.device.createTexture({ size: [320, 180], format: 'bgra8unorm', usage: 0x10 }).createView();

  // Frame 1 (FXAA on): populates cached bind groups; composite gets sharpen=0, fxaa gets sharpen=0.25
  post.settings.fxaa = true;
  post.settings.sharpen = 0.25;
  post.newFrame();
  post.render(mock.device.createCommandEncoder(), hdrTex, outView, 'bgra8unorm');
  const bgAfterFrame1 = mock.bindGroupCount;
  const writesF1 = mock.bufferWrites.slice(-2);
  assert.equal(writesF1[0].data[18], 0, 'composite pass must not sharpen when fxaa is enabled');
  assert.ok(Math.abs(writesF1[1].data[18] - 0.25) < 1e-6, 'fxaa pass must receive settings.sharpen');

  // Frame 2 (FXAA on, same targets): MUST create zero new GPUBindGroups
  post.newFrame();
  post.render(mock.device.createCommandEncoder(), hdrTex, outView, 'bgra8unorm');
  assert.equal(mock.bindGroupCount, bgAfterFrame1, 'PostFX must reuse cached GPUBindGroups on steady-state frames');

  // Frame 3 (MSAA path, FXAA off): composite pass receives settings.sharpen
  post.settings.fxaa = false;
  post.settings.sharpen = 0.22;
  post.newFrame();
  post.render(mock.device.createCommandEncoder(), hdrTex, outView, 'bgra8unorm');
  const lastWrite = mock.bufferWrites[mock.bufferWrites.length - 1];
  assert.ok(Math.abs(lastWrite.data[18] - 0.22) < 1e-6, 'composite pass must receive sharpen when fxaa is off');

  // Frame 4 (thumbnail keepAlpha=true): sharpen suppressed to 0
  post.settings.keepAlpha = true;
  post.newFrame();
  post.render(mock.device.createCommandEncoder(), hdrTex, outView, 'bgra8unorm');
  assert.equal(mock.bufferWrites[mock.bufferWrites.length - 1].data[18], 0, 'keepAlpha thumbnails must suppress sharpen');

  // SSAO async warm + steady-state bind group reuse
  const ssao = new SSAO(mock.device);
  assert.equal(ssao.ready, false);
  await ssao.warm();
  assert.equal(ssao.ready, true);
  const frameBuf = mock.device.createBuffer({ label: 'frame', size: 256, usage: 0x48 });
  const depthTex = mock.device.createTexture({ size: [320, 180], format: 'r32float', usage: 0x14 });
  ssao.run(mock.device.createCommandEncoder(), frameBuf, depthTex);
  const bgAfterSsao1 = mock.bindGroupCount;
  ssao.run(mock.device.createCommandEncoder(), frameBuf, depthTex);
  assert.equal(mock.bindGroupCount, bgAfterSsao1, 'SSAO must reuse cached GPUBindGroups across frames');

  ssao.destroy();
  post.dispose();
  r.dispose();
});
