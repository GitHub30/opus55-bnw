import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { selectRendererOrder } from '../../render/backend';
import { seabedHeightAt as webgpuSeabed } from '../../render/env/seabed';
import { seabedHeightAt as webglSeabed } from '../../webgl/env/seabed';

describe('selectRendererOrder (WebGPU primary + WebGL2 fallback)', () => {
  it('tries WebGPU first and falls back to WebGL2 when WebGPU is available', () => {
    assert.deepEqual(selectRendererOrder({ webgpu: true }), ['webgpu', 'webgl']);
    assert.deepEqual(selectRendererOrder({ webgpu: true, query: '' }), ['webgpu', 'webgl']);
  });

  it('uses WebGL2 directly when WebGPU is not supported', () => {
    assert.deepEqual(selectRendererOrder({ webgpu: false }), ['webgl']);
  });

  it('honours explicit ?renderer=webgl / ?renderer=webgpu overrides', () => {
    assert.deepEqual(selectRendererOrder({ webgpu: true, query: 'webgl' }), ['webgl']);
    assert.deepEqual(selectRendererOrder({ webgpu: true, query: 'webgl2' }), ['webgl']);
    assert.deepEqual(selectRendererOrder({ webgpu: true, query: 'webgpu' }), ['webgpu']);
    assert.deepEqual(selectRendererOrder({ webgpu: false, query: 'webgpu' }), []);
  });
});

describe('WebGPU / WebGL2 seabed parity', () => {
  it('returns identical seabed heights across the battle lane so wrecks rest on the visible floor in both backends', () => {
    for (let x = -400; x <= 400; x += 25) {
      assert.ok(
        Math.abs(webgpuSeabed(x, 0) - webglSeabed(x, 0)) < 1e-6,
        `seabed mismatch at x=${x}: webgpu=${webgpuSeabed(x, 0)} webgl=${webglSeabed(x, 0)}`,
      );
    }
  });
});
