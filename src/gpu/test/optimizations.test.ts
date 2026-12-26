/// <reference types="node" />
/**
 * Unit tests for FPS & photorealism optimizations:
 *  - UniformBuffer dirty-diff skipping redundant queue.writeBuffer calls
 *  - Resources.generateMips cached views/bind groups and maxLevels cap
 *  - Renderer: dead sceneColor skip, ping-pong material bind-group caching, shared InstanceBlock
 *    deduplication (InstancedMesh & SkinnedMesh), and MSAA storeOp:'discard'
 *  - AgX Punchy inverseTonemap round-trip fidelity for UI health bar colors
 *
 * Run: npx tsx --test src/gpu/test/optimizations.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Bone,
  BoxGeometry,
  Color,
  DataTexture,
  InstancedMesh,
  Matrix3,
  Mesh,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  ShaderMaterial,
  Skeleton,
  SkinnedMesh,
  StandardMaterial,
  Vector3,
  Vector4,
} from '../index';
import { BufferAttribute, InstancedBufferGeometry, InstancedInterleavedBuffer, InterleavedBufferAttribute } from '../geometry';
import { UniformBuffer, UniformLayout } from '../core/uniforms';
import { Renderer } from '../renderer/Renderer';
import { Resources } from '../renderer/resources';
import { inverseTonemap } from '../../render/fx/bars';
import type { GPUContext } from '../core/device';

function makeTrackingGPU() {
  let writeBufferCount = 0;
  let createBindGroupCount = 0;
  let createViewCount = 0;
  let copyTexCount = 0;
  const createdTextures: { label?: string; format?: string; mipLevelCount?: number }[] = [];
  const renderPassDescs: { label?: string; colorAttachments?: ({ storeOp?: string; resolveTarget?: unknown } | null)[] }[] = [];
  const writtenBuffers: { label?: string; byteLength: number }[] = [];
  const indexedDraws: { count: number; instances: number; vbs: ({ size: number } | undefined)[] }[] = [];

  const makeTexture = (desc: { label?: string; size: unknown; format?: string; mipLevelCount?: number }) => {
    createdTextures.push({ label: desc.label, format: desc.format, mipLevelCount: desc.mipLevelCount });
    const s = Array.isArray(desc.size)
      ? { width: desc.size[0], height: desc.size[1] ?? 1 }
      : (desc.size as { width: number; height?: number });
    return {
      label: desc.label,
      width: s.width ?? 1,
      height: s.height ?? 1,
      mipLevelCount: desc.mipLevelCount ?? 1,
      createView: () => {
        createViewCount++;
        return { __view: createViewCount };
      },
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
    createTexture: (desc: { label?: string; size: unknown; format?: string; mipLevelCount?: number }) => makeTexture(desc),
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => {
      createBindGroupCount++;
      return { __bg: createBindGroupCount };
    },
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createCommandEncoder: () => ({
      beginRenderPass(desc: { label?: string; colorAttachments?: ({ storeOp?: string; resolveTarget?: unknown } | null)[] }) {
        renderPassDescs.push(desc);
        const boundVBs: ({ size: number } | undefined)[] = [];
        return {
          setPipeline() {},
          setBindGroup() {},
          setVertexBuffer(slot: number, buf: { size: number }) {
            boundVBs[slot] = buf;
          },
          setIndexBuffer() {},
          draw() {},
          drawIndexed(count: number, instances = 1) {
            indexedDraws.push({ count, instances, vbs: boundVBs.slice() });
          },
          end() {},
        };
      },
      beginComputePass: () => ({
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      }),
      copyTextureToTexture() {
        copyTexCount++;
      },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(buf: { label?: string }, _offset: number, src: ArrayBuffer | ArrayBufferView, _srcOffset = 0, size?: number) {
        writeBufferCount++;
        writtenBuffers.push({ label: buf.label, byteLength: size ?? src.byteLength });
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
    createdTextures,
    renderPassDescs,
    writtenBuffers,
    indexedDraws,
    get writeBufferCount() {
      return writeBufferCount;
    },
    get createBindGroupCount() {
      return createBindGroupCount;
    },
    get createViewCount() {
      return createViewCount;
    },
    get copyTexCount() {
      return copyTexCount;
    },
  };
}

test('UniformBuffer.upload skips redundant queue.writeBuffer when unchanged and uploads on mutation or force', () => {
  const mock = makeTrackingGPU();
  const layout = new UniformLayout('TestBlock', [
    { name: 'a', type: 'vec4f' },
    { name: 'b', type: 'f32' },
  ]);
  const ub = new UniformBuffer(mock.device, layout, 'test-ub');

  ub.set('a', new Vector4(1, 2, 3, 4));
  ub.set('b', 0.5);
  ub.upload();
  assert.equal(mock.writeBufferCount, 1, 'initial upload must write to GPU');

  // Identical rewrite must be skipped by u32 diff
  ub.set('a', new Vector4(1, 2, 3, 4));
  ub.set('b', 0.5);
  ub.upload();
  assert.equal(mock.writeBufferCount, 1, 'unchanged upload must skip writeBuffer');

  // Force flag bypasses diff
  ub.upload(true);
  assert.equal(mock.writeBufferCount, 2, 'upload(true) must always write');

  // Changing a single float triggers upload
  ub.set('b', 0.75);
  ub.upload();
  assert.equal(mock.writeBufferCount, 3, 'mutated field must trigger writeBuffer');

  ub.destroy();
});

test('Resources.generateMips caches per-level views/bindGroups and respects maxLevels cap', () => {
  const mock = makeTrackingGPU();
  const res = new Resources(mock.device, false);
  const tex = mock.device.createTexture({
    label: 'mip-target',
    size: [256, 256],
    format: 'rgba16float',
    mipLevelCount: 9,
    usage: 0x14,
  });

  // First call with maxLevels=5 should render only 4 mip transitions (levels 1..4)
  const passesBefore = mock.renderPassDescs.length;
  res.generateMips(tex, 'rgba16float', 0, 1, mock.device.createCommandEncoder(), 5);
  assert.equal(mock.renderPassDescs.length - passesBefore, 4, 'maxLevels=5 must run 4 mip passes');

  const viewsAfter1 = mock.createViewCount;
  const bgsAfter1 = mock.createBindGroupCount;

  // Steady-state repeat call must allocate 0 new views and 0 new bind groups
  res.generateMips(tex, 'rgba16float', 0, 1, mock.device.createCommandEncoder(), 5);
  assert.equal(mock.createViewCount, viewsAfter1, 'repeat generateMips must reuse cached texture views');
  assert.equal(mock.createBindGroupCount, bgsAfter1, 'repeat generateMips must reuse cached bind groups');
});

test('Renderer skips dead sceneColor copy, caches ping-pong bind groups, shares InstanceBlock, and discards MSAA color', () => {
  const mock = makeTrackingGPU();
  const r = new Renderer(mock.gpu);
  r.shadows.enabled = false;
  r.ao.enabled = false;

  const scene = new Scene();
  const cam = new PerspectiveCamera(45, 16 / 9, 0.5, 500);
  cam.position.set(0, 5, 20);
  cam.lookAt(0, 0, 0);

  // Two InstancedMeshes sharing the same instanceMatrix (like units mesh + shadow)
  const geo = new BoxGeometry(1, 1, 1);
  const matOpaque = new StandardMaterial({ name: 'opaque', color: 0x8899aa });
  const instA = new InstancedMesh(geo, matOpaque, 4);
  const instB = new InstancedMesh(geo, matOpaque, 4);
  instB.instanceMatrix = instA.instanceMatrix;
  scene.add(instA, instB);

  // Two SkinnedMeshes sharing the same Skeleton (like fortress rig parts)
  const skinGeo = new BoxGeometry(1, 1, 1);
  const vc = skinGeo.getAttribute('position')!.count;
  skinGeo.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(vc * 4), 4));
  const weights = new Float32Array(vc * 4);
  for (let i = 0; i < vc; i++) weights[i * 4] = 1;
  skinGeo.setAttribute('skinWeight', new BufferAttribute(weights, 4));
  const bone = new Bone();
  const skel = new Skeleton([bone]);
  const skinMat = new StandardMaterial({ name: 'skin', color: 0x778899 });
  const sk1 = new SkinnedMesh(skinGeo, skinMat);
  const sk2 = new SkinnedMesh(skinGeo, skinMat);
  sk1.bind(skel);
  sk2.bind(skel);
  scene.add(sk1, sk2);

  // Transparent shader with ping-ponging texture (simulating CloudPass targets[0]/[1]), NOT reading sceneColor
  const tex0 = new DataTexture(new Uint8Array(16), 2, 2);
  const tex1 = new DataTexture(new Uint8Array(16), 2, 2);
  const pingSlot = { value: tex0 as DataTexture | null, type: 'texture_2d' as const };
  const pingMat = new ShaderMaterial({
    name: 'ping-pong',
    code: /* wgsl */ `
      struct VIn { @location(0) position: vec3f }
      struct VOut { @builtin(position) clip: vec4f }
      @vertex fn vs(in: VIn) -> VOut { var o: VOut; o.clip = frame.viewProj * vec4f(in.position, 1.0); return o; }
      @fragment fn fs(in: VOut) -> @location(0) vec4f { return textureSampleLevel(tPing, tPing_s, vec2f(0.5), 0.0); }
    `,
    uniforms: { tPing: pingSlot },
    transparent: true,
    depthWrite: false,
  });
  const pingMesh = new Mesh(geo, pingMat);
  scene.add(pingMesh);

  const hdr = new RenderTarget(320, 180, { formats: ['rgba16float'], depth: 'depth32float', samples: 4, label: 'hdr' });

  // Frame 1 (tex0) and Frame 2 (tex1) warm both ping-pong bind groups
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();

  pingSlot.value = tex1;
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();

  // No sceneColor texture should have been allocated or copied since no shader reads sceneColor
  assert.equal(
    mock.createdTextures.some((t) => t.label === 'sceneColor'),
    false,
    'sceneColor texture must not be allocated when unused by shaders',
  );
  assert.equal(mock.copyTexCount, 0, 'no sceneColor copyTextureToTexture when unused');

  // Final MSAA color attachment with resolveTarget should use storeOp: 'discard'
  const msaaColorPasses = mock.renderPassDescs.filter(
    (d) => d.colorAttachments && d.colorAttachments[0]?.resolveTarget,
  );
  assert.ok(msaaColorPasses.length >= 2, 'expected resolved MSAA render passes');
  assert.equal(
    msaaColorPasses[msaaColorPasses.length - 1].colorAttachments![0]!.storeOp,
    'discard',
    'final resolved MSAA pass must use storeOp: discard',
  );

  // Frame 3 (tex0) & Frame 4 (tex1): steady-state ping-pong must create 0 new GPUBindGroups
  const bgsBeforeSteady = mock.createBindGroupCount;
  pingSlot.value = tex0;
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();
  pingSlot.value = tex1;
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();
  assert.equal(mock.createBindGroupCount, bgsBeforeSteady, 'ping-ponging material textures must hit bind group cache with 0 allocations');

  // Verify shared InstanceBlock deduplication: instA+instB + sk1+sk2 + pingMesh = 3 unique blocks (<= 4 * 256 B),
  // NOT 5 unshared blocks (5 * 256 = 1280 B).
  const instWrites = mock.writtenBuffers.filter((w) => w.label?.startsWith('instances'));
  assert.ok(instWrites.length > 0, 'expected instances storage buffer writes');
  const lastInstBytes = instWrites[instWrites.length - 1].byteLength;
  assert.ok(lastInstBytes <= 4 * 256, `shared InstanceBlock should deduplicate instB & sk2 uploads, got ${lastInstBytes} B`);

  hdr.dispose();
  geo.dispose();
  skinGeo.dispose();
  tex0.dispose();
  tex1.dispose();
  matOpaque.dispose();
  skinMat.dispose();
  pingMat.dispose();
  r.dispose();
});

test('AgX Punchy inverseTonemap round-trips in-gamut colors exactly and keeps saturated UI hues accurate across exposures', () => {
  const INSET = new Matrix3().set(
    0.856627153315983, 0.0951212405381588, 0.0482516061458583,
    0.137318972929847, 0.761241990602591, 0.101439036467562,
    0.11189821299995, 0.0767994186031903, 0.811302368396859,
  );
  const OUTSET = new Matrix3().set(
    1.1271005818144368, -0.11060664309660323, -0.016493938717834573,
    -0.1413297634984383, 1.157823702216272, -0.016493938717834257,
    -0.14132976349843826, -0.11060664309660294, 1.2519364065950405,
  );
  const agxContrast = (x: number) => {
    const x2 = x * x;
    const x4 = x2 * x2;
    return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
  };
  const forwardAgX = (c0: Vector3): Vector3 => {
    const minEv = -12.47393;
    const maxEv = 4.026069;
    const c = c0.clone().multiplyScalar(1.23);
    c.set(Math.max(c.x, 1e-10), Math.max(c.y, 1e-10), Math.max(c.z, 1e-10)).applyMatrix3(INSET);
    const enc = (v: number) => agxContrast((Math.min(Math.max(Math.log2(Math.max(v, 1e-10)), minEv), maxEv) - minEv) / (maxEv - minEv));
    c.set(enc(c.x), enc(c.y), enc(c.z));
    const l = 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z;
    const look = (v: number) => l + (Math.pow(Math.max(v, 0), 1.12) - l) * 1.14;
    c.set(look(c.x), look(c.y), look(c.z)).applyMatrix3(OUTSET);
    c.set(
      Math.min(Math.max(Math.pow(Math.max(c.x, 0), 2.2), 0), 1),
      Math.min(Math.max(Math.pow(Math.max(c.y, 0), 2.2), 0), 1),
      Math.min(Math.max(Math.pow(Math.max(c.z, 0), 2.2), 0), 1),
    );
    return c;
  };

  // In-gamut colors must round-trip to < 1e-3 across all exposures
  const inGamut = [0x0b1116, 0x020406, 0xf3ece0, 0x4b8f9c, 0x9a7b58];
  const saturated = [0x2dd4bf, 0x169a8b, 0xf59e0b, 0xb86e06, 0xc87d32];
  const hdr = new Vector3();
  const target = new Color();
  for (const exp of [0.75, 1.0, 1.35]) {
    for (const hex of inGamut) {
      target.setHex(hex);
      inverseTonemap(hex, exp, hdr);
      const out = forwardAgX(hdr.clone().multiplyScalar(exp));
      assert.ok(Math.abs(out.x - target.r) < 1e-3, `R mismatch for 0x${hex.toString(16)} @ exp=${exp}: ${out.x} vs ${target.r}`);
      assert.ok(Math.abs(out.y - target.g) < 1e-3, `G mismatch for 0x${hex.toString(16)} @ exp=${exp}: ${out.y} vs ${target.g}`);
      assert.ok(Math.abs(out.z - target.b) < 1e-3, `B mismatch for 0x${hex.toString(16)} @ exp=${exp}: ${out.z} vs ${target.b}`);
    }
    for (const hex of saturated) {
      target.setHex(hex);
      inverseTonemap(hex, exp, hdr);
      assert.ok(hdr.x >= 0 && hdr.y >= 0 && hdr.z >= 0 && Number.isFinite(hdr.x + hdr.y + hdr.z));
      const out = forwardAgX(hdr.clone().multiplyScalar(exp));
      // Saturated bright UI colors hit AgX's non-negative gamut boundary on their smallest channel,
      // while the dominant channels match closely
      if (hdr.x > 0) assert.ok(Math.abs(out.x - target.r) < 0.04, `dominant R mismatch for 0x${hex.toString(16)}`);
      if (hdr.y > 0) assert.ok(Math.abs(out.y - target.g) < 0.04, `dominant G mismatch for 0x${hex.toString(16)}`);
      if (hdr.z > 0) assert.ok(Math.abs(out.z - target.b) < 0.04, `dominant B mismatch for 0x${hex.toString(16)}`);
    }
  }
});

test('Renderer: replacing same-name interleaved attributes on a geometry rebinds the new larger GPU buffer', () => {
  const mock = makeTrackingGPU();
  const r = new Renderer(mock.gpu);
  const scene = new Scene();
  const cam = new PerspectiveCamera(45, 16 / 9, 0.5, 500);
  cam.position.set(0, 5, 20);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();

  const STRIDE = 32; // 128 bytes per instance (matches ParticlePool)
  const geo = new InstancedBufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  geo.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));

  const smallBuf = new InstancedInterleavedBuffer(new Float32Array(1800 * STRIDE), STRIDE, 1);
  for (let i = 0; i < 8; i++) geo.setAttribute('a' + i, new InterleavedBufferAttribute(smallBuf, 4, i * 4));
  geo.instanceCount = 1800;

  const mat = new ShaderMaterial({
    name: 'fx.particles.test',
    code: /* wgsl */ `
      struct VIn {
        @location(0) position: vec3f,
        @location(1) a0: vec4f,
      }
      struct VOut { @builtin(position) clip: vec4f }
      @vertex fn vs(in: VIn) -> VOut { var o: VOut; o.clip = frame.viewProj * vec4f(in.position + in.a0.xyz, 1.0); return o; }
      @fragment fn fs(in: VOut) -> @location(0) vec4f { return vec4f(1.0); }
    `,
    attributes: ['position', 'a0'],
    transparent: true,
    depthWrite: false,
  });
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  scene.add(mesh);

  const hdr = new RenderTarget(320, 180, { formats: ['rgba16float'], depth: 'depth32float', samples: 1, label: 'hdr' });

  // Frame 1: High quality (1800 instances, 230,400 bytes)
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();
  const draw1 = mock.indexedDraws[mock.indexedDraws.length - 1];
  assert.ok(draw1, 'expected initial instanced draw');
  assert.equal(draw1.instances, 1800);
  assert.equal(draw1.vbs[1]?.size, 1800 * STRIDE * 4);

  // Quality switch High -> Ultra: replace same-name attributes with larger InstancedInterleavedBuffer (2800 instances, 358,400 bytes)
  r.resources.releaseBuffer(smallBuf);
  const largeBuf = new InstancedInterleavedBuffer(new Float32Array(2800 * STRIDE), STRIDE, 1);
  for (let i = 0; i < 8; i++) geo.setAttribute('a' + i, new InterleavedBufferAttribute(largeBuf, 4, i * 4));
  largeBuf.needsUpdate = true;
  geo.instanceCount = 2800;

  // Frame 2: Must bind the new 358,400-byte buffer at slot 1, not the stale 230,400-byte buffer
  r.beginFrame();
  r.render(scene, cam, { target: hdr });
  r.endFrame();
  const draw2 = mock.indexedDraws[mock.indexedDraws.length - 1];
  assert.equal(draw2.instances, 2800);
  assert.equal(draw2.vbs[1]?.size, 2800 * STRIDE * 4, 'slot 1 vertex buffer must resize to 358,400 bytes after same-name attribute replacement');
  assert.notEqual(draw2.vbs[1], draw1.vbs[1]);

  hdr.dispose();
  geo.dispose();
  mat.dispose();
  r.dispose();
});

