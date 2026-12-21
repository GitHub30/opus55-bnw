/// <reference types="node" />
/**
 * GPU resilience tests: buffer uploads without mappedAtCreation, safe frame abort / recovery on
 * silent WebKit InvalidStateError device loss, inFlight stall attribution, and terrain refinement.
 * Run: npx tsx --test src/gpu/test/resilience.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BufferUsage } from '../core/flags';
import { BufferAttribute, BufferGeometry } from '../geometry';
import { Mesh, StandardMaterial, Vector4 } from '../index';
import { createEngine, isDeviceLostError } from '../Engine';
import { Renderer } from '../renderer/Renderer';
import { Resources } from '../renderer/resources';
import { refineTerrainGeometry, TerrainSystem, terrainExtension } from '../../render/env/terrain';
import { createEnvTextures } from '../../render/env/textures';
import type { GPUContext } from '../core/device';

interface FakeBuffer {
  label?: string;
  size: number;
  usage: number;
  destroyed: boolean;
  mappedAtCreation?: boolean;
  writes: { offset: number; bytes: Uint8Array }[];
  destroy(): void;
}

function makeFakeGPU(opts?: {
  failEncoder?: () => Error | null;
  failCurrentTexture?: () => Error | null;
  deferWorkDone?: boolean;
}) {
  const buffers: FakeBuffer[] = [];
  const encoders: { label?: string; finished: boolean }[] = [];
  const submitted: unknown[] = [];
  const workDoneResolvers: (() => void)[] = [];
  let resolveLost!: (info: { reason: string; message: string }) => void;
  const lostPromise = new Promise<{ reason: string; message: string }>((r) => {
    resolveLost = r;
  });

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
    lost: lostPromise,
    features: new Set<string>(),
    limits: { maxTextureDimension2D: 8192 },
    addEventListener() {},
    destroy() {},
    createBuffer(desc: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }) {
      const b: FakeBuffer = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        mappedAtCreation: desc.mappedAtCreation,
        destroyed: false,
        writes: [],
        destroy() {
          b.destroyed = true;
        },
      };
      buffers.push(b);
      return b;
    },
    createTexture: (desc: { size: unknown; format?: string; mipLevelCount?: number }) => makeTexture(desc),
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createCommandEncoder(desc?: { label?: string }) {
      const err = opts?.failEncoder?.();
      if (err) throw err;
      const enc = {
        label: desc?.label,
        finished: false,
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
        clearBuffer() {},
        finish() {
          enc.finished = true;
          return { __cmd: enc.label };
        },
      };
      encoders.push(enc);
      return enc;
    },
    queue: {
      writeBuffer(buf: FakeBuffer, offset: number, src: ArrayBuffer | ArrayBufferView, srcOffset = 0, size?: number) {
        const view =
          src instanceof ArrayBuffer
            ? new Uint8Array(src, srcOffset, size ?? src.byteLength - srcOffset)
            : new Uint8Array(src.buffer, src.byteOffset + srcOffset, size ?? src.byteLength - srcOffset);
        assert.equal(offset % 4, 0, 'writeBuffer dstOffset must be 4-byte aligned');
        assert.equal(view.byteLength % 4, 0, 'writeBuffer byteLength must be 4-byte aligned');
        buf.writes.push({ offset, bytes: view.slice() });
      },
      writeTexture() {},
      submit(cmds: unknown[]) {
        submitted.push(...cmds);
      },
      onSubmittedWorkDone() {
        if (opts?.deferWorkDone) {
          return new Promise<void>((r) => {
            workDoneResolvers.push(r);
          });
        }
        return Promise.resolve();
      },
    },
  };

  const gpu: GPUContext = {
    adapter: {} as GPUAdapter,
    device: device as unknown as GPUDevice,
    preferredFormat: 'bgra8unorm',
    info: { vendor: 'test', architecture: 'test', description: 'test', device: '0', isFallbackAdapter: false },
    caps: {
      float32Filterable: false,
      rg11b10Renderable: false,
      timestampQuery: false,
      bc: false,
      etc2: false,
      astc: false,
      shaderF16: false,
      clipDistances: false,
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxSampledTexturesPerShaderStage: 16,
      maxColorAttachmentBytesPerSample: 32,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
    },
  };

  const canvas = {
    width: 640,
    height: 360,
    clientWidth: 640,
    clientHeight: 360,
    getContext() {
      return {
        configure() {},
        unconfigure() {},
        getCurrentTexture() {
          const err = opts?.failCurrentTexture?.();
          if (err) throw err;
          return makeTexture({ size: [640, 360] });
        },
      };
    },
  } as unknown as HTMLCanvasElement;

  return { gpu, canvas, buffers, encoders, submitted, workDoneResolvers, resolveLost };
}

test('Resources: uploads buffers via queue.writeBuffer (no mappedAtCreation), handles odd Uint16 tails, and retires disposed buffers safely', () => {
  const { gpu, buffers } = makeFakeGPU();
  const res = new Resources(gpu.device, false);

  // Odd-length Uint16Array index buffer (3 indices = 6 bytes -> 4 aligned + 2 padded tail)
  const idx = new BufferAttribute(new Uint16Array([0, 1, 2]), 1);
  const ib = res.indexBuffer(idx);
  const fakeBuf = ib.buffer as unknown as FakeBuffer;
  assert.equal(fakeBuf.mappedAtCreation, undefined, 'must not use mappedAtCreation');
  assert.ok((fakeBuf.usage & BufferUsage.COPY_DST) !== 0, 'must set COPY_DST');
  assert.equal(fakeBuf.size, 8);
  assert.equal(fakeBuf.writes.length, 2);
  assert.deepEqual([...new Uint16Array(fakeBuf.writes[0].bytes.buffer)], [0, 1]);
  assert.deepEqual([...new Uint16Array(fakeBuf.writes[1].bytes.buffer)], [2, 0]);

  // Vertex buffer disposed while recording is deferred until recording ends
  const pos = new BufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3);
  const vb = res.attributeBuffer(pos).buffer as unknown as FakeBuffer;
  res.setRecording(true);
  pos.dispose();
  assert.equal(vb.destroyed, false, 'buffer disposed mid-frame stays alive until submit/abort');
  res.setRecording(false);
  assert.equal(vb.destroyed, true, 'retired buffer is destroyed once frame finishes');

  // Outside a frame, dispose destroys immediately
  idx.dispose();
  assert.equal(fakeBuf.destroyed, true);
  assert.ok(buffers.length >= 3);
});

test('Renderer: abortFrame clears stuck encoder and resets frame UBOs without leaking', () => {
  const { gpu, buffers } = makeFakeGPU();
  const r = new Renderer(gpu);

  r.beginFrame();
  // Allocate a frame UBO by invoking capture/shadow path or internal prepareShadows on an empty scene
  const enc1 = r.encoder;
  assert.ok(enc1);
  const countBefore = buffers.filter((b) => b.label?.startsWith('frame')).length;

  // Simulate mid-frame abort: encoder must be dropped without submitting, and next frame reuses buffers
  r.abortFrame();
  r.beginFrame();
  const enc2 = r.encoder;
  assert.notEqual(enc2, enc1, 'next frame gets a fresh command encoder');
  r.endFrame();
  const countAfter = buffers.filter((b) => b.label?.startsWith('frame')).length;
  assert.equal(countAfter, countBefore, 'aborted frame must not leak extra frame UBOs');
});

function withFakeRAF(fn: (ctx: { tick(now: number): void; pending(): number }) => Promise<void> | void): Promise<void> {
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: (now: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const origRAF = g.requestAnimationFrame;
  const origCAF = g.cancelAnimationFrame;
  let nextId = 1;
  const cbs = new Map<number, (now: number) => void>();
  g.requestAnimationFrame = (cb) => {
    const id = nextId++;
    cbs.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id) => {
    cbs.delete(id);
  };
  const restore = () => {
    g.requestAnimationFrame = origRAF;
    g.cancelAnimationFrame = origCAF;
  };
  return Promise.resolve()
    .then(() =>
      fn({
        tick(now: number) {
          const entries = [...cbs.entries()];
          cbs.clear();
          for (const [, cb] of entries) cb(now);
        },
        pending: () => cbs.size,
      }),
    )
    .finally(restore);
}

test('Engine: silent InvalidStateError aborts frame and triggers onDeviceLost once without cascading errors', async () => {
  await withFakeRAF(async () => {
    let failTex = false;
    const lostEvents: { reason: string; message: string }[] = [];
    const { gpu, canvas, submitted } = makeFakeGPU({
      failCurrentTexture: () => (failTex ? new DOMException('GPUTexture.createView: Unable to create view.', 'InvalidStateError') : null),
    });

    const engine = await createEngine(canvas, {
      gpu,
      quality: {
        level: 'medium',
        maxPixelRatio: 1,
        shadows: false,
        shadowMapSize: 1024,
        bloom: false,
        msaa: 0,
        smaa: false,
        grade: false,
      },
      onDeviceLost: (info) => lostEvents.push(info),
    });

    // First frame succeeds
    engine.renderFrame(1 / 60, true);
    assert.equal(engine.lost, false);
    const submitsOk = submitted.length;
    assert.ok(submitsOk > 0);

    // Simulate Safari GPU process dying silently with InvalidStateError
    failTex = true;
    assert.doesNotThrow(() => engine.renderFrame(1 / 60, true));
    assert.equal(engine.lost, true);
    assert.equal(lostEvents.length, 1);
    assert.equal(submitted.length, submitsOk, 'aborted frame must not be submitted');

    // Subsequent frames must be no-ops while lost
    engine.renderFrame(1 / 60, true);
    assert.equal(lostEvents.length, 1);
    assert.equal(isDeviceLostError(new DOMException('dead', 'InvalidStateError')), true);
    assert.equal(isDeviceLostError(new RangeError('out of bounds')), false);

    // handleGPUError returns true for InvalidStateError and false for unrelated errors
    assert.equal(engine.handleGPUError(new RangeError('unrelated')), false);
    assert.equal(engine.handleGPUError(new DOMException('Unable to make command encoder', 'InvalidStateError')), true);
    assert.equal(lostEvents.length, 1, 'device lost callback fires only once per device');

    engine.dispose();
  });
});

test('Engine: STALL_RESET_MS attributes stall duration to GPU time and isolates stale completions', async () => {
  await withFakeRAF(async ({ tick }) => {
    const origNow = performance.now.bind(performance);
    let fakeNow = 1000;
    performance.now = () => fakeNow;
    try {
      const { gpu, canvas, workDoneResolvers } = makeFakeGPU({ deferWorkDone: true });
      const engine = await createEngine(canvas, {
        gpu,
        quality: {
          level: 'medium',
          maxPixelRatio: 1,
          shadows: false,
          shadowMapSize: 1024,
          bloom: false,
          msaa: 0,
          smaa: false,
          grade: false,
        },
      });
      const gaps: number[] = [];
      engine.onFrame((f) => gaps.push(f.gapMs));
      engine.start();

      // Frames 1 & 2 fill MAX_IN_FLIGHT (2)
      tick(fakeNow);
      fakeNow += 16;
      tick(fakeNow);
      assert.equal(gaps.length, 2);
      assert.equal(workDoneResolvers.length, 2);

      // Next tick within STALL_RESET_MS (4000ms) must be skipped
      fakeNow += 1000;
      tick(fakeNow);
      assert.equal(gaps.length, 2);

      // Once STALL_RESET_MS elapses, the stall duration is recorded as GPU time and frame 3 runs
      fakeNow += 3200; // total stalled = 4216ms since frame 1
      tick(fakeNow);
      assert.equal(gaps.length, 3);
      assert.ok(gaps[2] >= 4000, `expected frame gap >= 4000ms, got ${gaps[2]}`);
      const gpuMs = engine.takeGpuMaxMs();
      assert.ok(gpuMs >= 4000, `expected gpuMaxMs >= 4000 after stall reset, got ${gpuMs}`);

      // Frame 4 fills the new epoch to MAX_IN_FLIGHT = 2
      fakeNow += 16;
      tick(fakeNow);
      assert.equal(gaps.length, 4);

      // Resolving the two STALE pre-reset completions must NOT decrement the new epoch's inFlight count
      workDoneResolvers[0]();
      workDoneResolvers[1]();
      await Promise.resolve();
      fakeNow += 16;
      tick(fakeNow);
      assert.equal(gaps.length, 4, 'stale pre-reset completions must not unlock new frames');

      // Resolving a current-epoch completion DOES unlock the next frame
      workDoneResolvers[2]();
      await Promise.resolve();
      fakeNow += 16;
      tick(fakeNow);
      assert.equal(gaps.length, 5);

      engine.dispose();
    } finally {
      performance.now = origNow;
    }
  });
});

test('EnvTextures: createEnvTextures flushes batches and ensureNoise3D splits 128^3 into 8 Z-slice submits', () => {
  const { gpu, submitted, buffers } = makeFakeGPU();
  const r = new Renderer(gpu);
  const beforeEnv = submitted.length;
  const tex = createEnvTextures(r, false);
  const afterEnv = submitted.length;
  assert.ok(afterEnv - beforeEnv >= 5, `expected separate flushes for env bakes, got ${afterEnv - beforeEnv}`);

  tex.ensureNoise3D(128);
  const noiseSubmits = submitted.length - afterEnv;
  assert.equal(noiseSubmits, 8, '128^3 noise3D must flush in 8 slices of 16 Z-layers');
  const sliceOffsets = buffers
    .filter((b) => b.label?.startsWith('env.noise3D.z'))
    .map((b) => new Uint32Array(b.writes[0].bytes.buffer)[0]);
  assert.deepEqual(sliceOffsets, [0, 16, 32, 48, 64, 80, 96, 112]);

  tex.dispose();
  r.dispose();
});

test('Terrain: refineTerrainGeometry produces valid normals matching BufferGeometry and TerrainSystem skips redundant rebuilds', () => {
  // Build a small 2x2 quad grid well above waterline so relief and normals are exercised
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

  const refined = refineTerrainGeometry(src, 15);
  assert.ok(refined, 'expected subdivision when targetEdge < meanEdge');
  const refinedNormals = (refined.getAttribute('normal') as BufferAttribute).array as Float32Array;
  const refCopy = refined.clone();
  refCopy.computeVertexNormals();
  const refNormals = (refCopy.getAttribute('normal') as BufferAttribute).array as Float32Array;
  assert.equal(refinedNormals.length, refNormals.length);
  for (let i = 0; i < refNormals.length; i++) {
    assert.ok(Math.abs(refinedNormals[i] - refNormals[i]) < 1e-5, `normal[${i}] mismatch: ${refinedNormals[i]} vs ${refNormals[i]}`);
  }

  // TerrainSystem: skips rebuild when targetEdge maps to the same subdiv, and disposes old attributes on change
  const mat = new StandardMaterial({ name: 'scenery.land', extension: terrainExtension() });
  const mesh = new Mesh(src, mat);
  const skyline = Array.from({ length: 8 }, () => new Vector4());
  const sys = new TerrainSystem(16, skyline, new Vector4());
  sys.setDetail(26); // meanEdge ~51 / 26 -> n = 2
  sys.update(mesh);
  const firstOut = mesh.geometry;
  assert.notEqual(firstOut, src);

  let disposedAttrs = 0;
  firstOut.getIndex()!.addEventListener('dispose', () => disposedAttrs++);
  (firstOut.getAttribute('position') as BufferAttribute).addEventListener('dispose', () => disposedAttrs++);

  // Changing targetEdge slightly with the same subdiv (n=2) must NOT rebuild or dispose
  sys.setDetail(28);
  assert.equal(mesh.geometry, firstOut);
  assert.equal(disposedAttrs, 0);

  // Changing to Infinity restores src and disposes owned refined attributes
  sys.setDetail(Infinity);
  assert.equal(mesh.geometry, src);
  assert.equal(disposedAttrs, 2);

  sys.dispose();
  src.dispose();
  mat.dispose();
});
