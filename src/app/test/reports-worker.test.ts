import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error worker.js is plain ESM JavaScript for Cloudflare Workers
import { parseReportingBatch } from '../../../ranking/worker.js';

function fakeReq(headers: Record<string, string> = {}, country = 'JP'): Request & { cf: { country: string } } {
  const req = new Request('https://steelwake-ranking.6j.workers.dev/v1/reports', {
    method: 'POST',
    headers,
  }) as Request & { cf: { country: string } };
  req.cf = { country };
  return req;
}

describe('ranking/worker.js parseReportingBatch (W3C Reporting API / CrashReport)', () => {
  const now = 1_766_300_000_000;

  it('extracts CrashReport with crash_report_api session, stack, GPU, and phase without requiring Origin header', () => {
    const payload = [
      {
        age: 1500,
        type: 'crash',
        url: 'https://github30.github.io/opus55-bnw/ja/',
        user_agent: 'Mozilla/5.0 Chrome/145.0.0.0',
        body: {
          reason: 'unresponsive',
          is_top_level: true,
          visibility_state: 'visible',
          stack: 'Error\n    at refineTerrainGeometry (https://github30.github.io/opus55-bnw/assets/main.js:1:2)',
          crash_report_api: {
            session: 'a1b2c3d4e5f6a1b2c3d4e5f6',
            app: '1.0.0+6d69442',
            renderer: 'webgpu',
            gpu: 'intel gen-11 Intel Iris',
            phase: 'playing',
            stage: '4',
            lastLoaf: '1420ms blk=1370ms refineTerrainGeometry(1300ms)',
          },
        },
      },
    ];

    const res = parseReportingBatch(payload, fakeReq({ 'User-Agent': 'Chrome/145' }), 'deadbeef12345678', now);
    assert.ok(res);
    assert.equal(res.rejected, 0);
    assert.equal(res.rows.length, 1);
    const row = res.rows[0];
    assert.equal(row.kind, 'crash_report');
    assert.equal(row.session, 'a1b2c3d4e5f6a1b2c3d4e5f6');
    assert.equal(row.app, '1.0.0+6d69442');
    assert.equal(row.page, '/opus55-bnw/ja/');
    assert.equal(row.client_ts, now - 1500);
    assert.equal(row.country, 'JP');
    assert.match(row.message, /CrashReport \(unresponsive\)/);
    assert.match(row.message, /playing/);
    assert.match(row.message, /webgpu/);
    assert.match(row.stack, /refineTerrainGeometry/);
    const dev = JSON.parse(row.device);
    assert.equal(dev.renderer, 'webgpu');
    assert.equal(dev.adapter.description, 'intel gen-11 Intel Iris');
    const extra = JSON.parse(row.extra);
    assert.equal(extra.reason, 'unresponsive');
    assert.equal(extra.crash_report_api.stage, '4');
  });

  it('generates a valid fallback session for non-crash reports without crash_report_api', () => {
    const payload = [
      {
        age: 200,
        type: 'deprecation',
        url: 'https://github30.github.io/opus55-bnw/',
        body: {
          id: 'WebGLDebugRendererInfo',
          message: 'Deprecated extension',
          sourceFile: 'https://github30.github.io/opus55-bnw/assets/backend.js',
          lineNumber: 99,
          columnNumber: 5,
        },
      },
    ];
    const res = parseReportingBatch(payload, fakeReq(), 'abcdef0123456789', now);
    assert.ok(res);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].kind, 'report');
    assert.match(res.rows[0].session, /^rep_abcdef012345_/);
    assert.equal(res.rows[0].src, '/opus55-bnw/assets/backend.js:99:5');
    assert.match(res.rows[0].message, /\[deprecation\] WebGLDebugRendererInfo: Deprecated extension/);
  });

  it('rejects reports whose document URL is outside allowed site origins', () => {
    const payload = [
      { type: 'crash', url: 'https://evil.example/phish', body: { reason: 'oom' } },
      { type: 'crash', url: 'https://github30.github.io/opus55-bnw/', body: { reason: 'oom' } },
    ];
    const res = parseReportingBatch(payload, fakeReq(), '1122334455667788', now);
    assert.ok(res);
    assert.equal(res.rejected, 1);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].page, '/opus55-bnw/');
  });

  it('returns null for empty or oversized report arrays', () => {
    assert.equal(parseReportingBatch([], fakeReq(), '1234', now), null);
    assert.equal(parseReportingBatch('invalid', fakeReq(), '1234', now), null);
  });
});
