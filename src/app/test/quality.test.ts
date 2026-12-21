/// <reference types="node" />
/**
 * Auto-quality GPU classification tests (run: npx tsx --test src/app/test/quality.test.ts).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyAutoQuality } from '../quality';

test('classifyAutoQuality: software adapters always start on low', () => {
  assert.equal(classifyAutoQuality({ gpu: 'google swiftshader', coarse: false, small: false, cores: 16, mem: 16 }), 'low');
  assert.equal(classifyAutoQuality({ gpu: 'microsoft basic render driver fallback software', coarse: false, small: false, cores: 8, mem: 8 }), 'low');
});

test('classifyAutoQuality: desktop integrated GPUs do not default to 4K ultra', () => {
  // Windows AMD Vega APU (seen hitting DXGI_ERROR_DEVICE_HUNG on ultra)
  assert.equal(
    classifyAutoQuality({ gpu: 'amd gcn-5 0x00001638 amd radeon(tm) graphics', coarse: false, small: false, cores: 16, mem: 8 }),
    'medium',
  );
  // Windows Intel Gen-12LP iGPU
  assert.equal(
    classifyAutoQuality({ gpu: 'intel gen-12lp 0x46a6 intel(r) uhd graphics', coarse: false, small: false, cores: 12, mem: 8 }),
    'medium',
  );
  // Windows AMD RDNA-2 APU (smooth on high, 14fps on ultra)
  assert.equal(
    classifyAutoQuality({ gpu: 'amd rdna-2 0x000015e7 amd radeon(tm) graphics', coarse: false, small: false, cores: 16, mem: 8 }),
    'high',
  );
  // Intel Meteor Lake Xe-LPG iGPU
  assert.equal(
    classifyAutoQuality({ gpu: 'intel xe-lpg 0x7d55 intel(r) arc(tm) graphics', coarse: false, small: false, cores: 16, mem: 16 }),
    'high',
  );
});

test('classifyAutoQuality: discrete desktop GPUs and Apple Silicon keep ultra', () => {
  assert.equal(
    classifyAutoQuality({ gpu: 'nvidia ada-lovelace 0x2704 nvidia geforce rtx 4080', coarse: false, small: false, cores: 16, mem: 16 }),
    'ultra',
  );
  assert.equal(
    classifyAutoQuality({ gpu: 'amd rdna-3 0x744c amd radeon rx 7900 xtx', coarse: false, small: false, cores: 16, mem: 32 }),
    'ultra',
  );
  assert.equal(
    classifyAutoQuality({ gpu: 'apple common-3', coarse: false, small: false, cores: 10, mem: 16 }),
    'ultra',
  );
});

test('classifyAutoQuality: mobile phones and tablets keep mobile classification', () => {
  assert.equal(classifyAutoQuality({ gpu: 'apple', coarse: true, small: true, cores: 4, mem: 4 }), 'high');
  assert.equal(classifyAutoQuality({ gpu: 'arm valhall mali-g715', coarse: true, small: true, cores: 8, mem: 8 }), 'high');
  assert.equal(classifyAutoQuality({ gpu: 'qualcomm adreno-610', coarse: true, small: true, cores: 8, mem: 6 }), 'medium');
  assert.equal(classifyAutoQuality({ gpu: 'arm bifrost mali-g57', coarse: true, small: true, cores: 8, mem: 6 }), 'medium');
  assert.equal(classifyAutoQuality({ gpu: 'apple', coarse: true, small: false, cores: 8, mem: 2 }), 'medium');
  assert.equal(classifyAutoQuality({ gpu: 'apple', coarse: true, small: false, cores: 8, mem: 8 }), 'high');
});
