import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactGpuSummary,
  formatBrowserReport,
  formatLoafEntry,
  Telemetry,
  type CrashReportContextLike,
} from '../telemetry';
import { settings } from '../settings';

describe('formatLoafEntry', () => {
  it('extracts frame timing, Chrome 157 style/layout breakdowns, and top scripts sorted by duration', () => {
    const out = formatLoafEntry({
      startTime: 1000,
      duration: 420.4,
      blockingDuration: 370.2,
      renderStart: 1350,
      styleAndLayoutStart: 1380,
      firstUIEventTimestamp: 1020,
      styleDuration: 12.6,
      layoutDuration: 18.2,
      forcedStyleDuration: 4.1,
      forcedLayoutDuration: 7.9,
      scripts: [
        { invoker: 'minor', duration: 3, sourceURL: 'https://github30.github.io/opus55-bnw/assets/a.js' },
        {
          invoker: 'FrameRequestCallback',
          invokerType: 'user-callback',
          sourceURL: 'https://github30.github.io/opus55-bnw/assets/main-abc.js?v=1',
          sourceFunctionName: 'refineTerrainGeometry',
          sourceCharPosition: 4321,
          duration: 310.7,
          forcedStyleAndLayoutDuration: 15.2,
        },
        {
          invoker: 'Window.setTimeout',
          invokerType: 'user-callback',
          sourceURL: 'https://github30.github.io/opus55-bnw/assets/main-abc.js',
          sourceFunctionName: 'tick',
          sourceCharPosition: 100,
          duration: 40.3,
        },
      ],
    });

    assert.equal(out.durMs, 420);
    assert.equal(out.blockMs, 370);
    assert.equal(out.extra.renderMs, 70);
    assert.equal(out.extra.styleLayoutMs, 40);
    assert.equal(out.extra.uiDelayMs, 400);
    assert.equal(out.extra.styleMs, 13);
    assert.equal(out.extra.layoutMs, 18);
    assert.equal(out.extra.forcedStyleMs, 4);
    assert.equal(out.extra.forcedLayoutMs, 8);
    const scripts = out.extra.scripts as Array<{ fn?: string; ms: number; layoutMs?: number; src?: string }>;
    assert.equal(scripts.length, 2); // script < 5ms filtered out
    assert.equal(scripts[0].fn, 'refineTerrainGeometry');
    assert.equal(scripts[0].ms, 311);
    assert.equal(scripts[0].layoutMs, 15);
    assert.ok(!scripts[0].src?.includes('?v=1'), 'query params stripped from sourceURL');
    assert.match(out.message, /LoAF 420ms \(block 370ms\)/);
    assert.match(out.message, /refineTerrainGeometry/);
    assert.match(out.summary, /420ms blk=370ms refineTerrainGeometry\(311ms\)/);
  });

  it('attributes render-bound frames when no script exceeds threshold', () => {
    const out = formatLoafEntry({
      startTime: 500,
      duration: 310,
      blockingDuration: 260,
      renderStart: 540,
      styleAndLayoutStart: 600,
      scripts: [],
    });
    assert.match(out.message, /render 270ms \/ layout 210ms/);
    assert.equal(out.src, undefined);
  });
});

describe('formatBrowserReport', () => {
  it('reads ReportBody via toJSON and maps crash vs non-crash kinds', () => {
    const intervention = formatBrowserReport({
      type: 'intervention',
      url: 'https://github30.github.io/opus55-bnw/ja/',
      body: {
        toJSON() {
          return {
            id: 'HeavyAdIntervention',
            message: 'Browser intervened on heavy frame',
            sourceFile: 'https://github30.github.io/opus55-bnw/assets/main.js',
            lineNumber: 42,
            columnNumber: 9,
          };
        },
      },
    });
    assert.equal(intervention.kind, 'report');
    assert.match(intervention.message, /\[intervention\] HeavyAdIntervention: Browser intervened/);
    assert.match(intervention.src ?? '', /\/opus55-bnw\/assets\/main\.js:42:9$/);

    const crash = formatBrowserReport({
      type: 'crash',
      url: 'https://github30.github.io/opus55-bnw/',
      body: { reason: 'unresponsive', stack: 'at render (main.js:1:1)' },
    });
    assert.equal(crash.kind, 'crash_report');
    assert.equal(crash.stack, 'at render (main.js:1:1)');
  });
});

describe('compactGpuSummary', () => {
  it('prefers WebGPU adapter fields and falls back to WebGL renderer string', () => {
    assert.equal(
      compactGpuSummary({ vendor: 'apple', architecture: 'metal-3', description: 'Apple M3' }, { renderer: 'ANGLE' }),
      'apple metal-3 Apple M3',
    );
    assert.equal(compactGpuSummary(null, { renderer: 'ANGLE (Intel, UHD 620)' }), 'ANGLE (Intel, UHD 620)');
  });
});

describe('Telemetry LoAF, Reporting API & window.crashReport lifecycle', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origCrash = (globalThis as { crashReport?: unknown }).crashReport;
  const origDoc = (globalThis as { document?: unknown }).document;
  const origLoc = (globalThis as { location?: unknown }).location;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origScreen = (globalThis as { screen?: unknown }).screen;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    settings.set({ diagnostics: true });
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origCrash === undefined) delete (globalThis as { crashReport?: unknown }).crashReport;
    else (globalThis as { crashReport?: unknown }).crashReport = origCrash;
    if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDoc;
    if (origLoc === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = origLoc;
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (origScreen === undefined) delete (globalThis as { screen?: unknown }).screen;
    else (globalThis as { screen?: unknown }).screen = origScreen;
    globalThis.fetch = origFetch;
  });

  it('initializes window.crashReport, syncs keys, captures LoAF & reports, and clears on opt-out', async () => {
    const store = new Map<string, string>();
    let initCalls = 0;
    let initLen = 0;
    let resolveInit!: () => void;
    const mockCrashReport: CrashReportContextLike = {
      initialize(length: number) {
        initCalls++;
        initLen = length;
        return new Promise<void>((r) => {
          resolveInit = r;
        });
      },
      set(k: string, v: string) {
        store.set(k, v);
      },
      delete(k: string) {
        store.delete(k);
      },
    };

    const sent: Array<{ events: Array<{ kind: string; message?: string; extra?: Record<string, unknown> }> }> = [];
    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    const mockWin = {
      crashReport: mockCrashReport,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: (t: string, fn: (e: unknown) => void) => {
        const arr = winListeners.get(t) ?? [];
        arr.push(fn);
        winListeners.set(t, arr);
      },
    };
    (globalThis as Record<string, unknown>).window = mockWin;
    (globalThis as Record<string, unknown>).addEventListener = mockWin.addEventListener;
    (globalThis as Record<string, unknown>).innerWidth = 1280;
    (globalThis as Record<string, unknown>).innerHeight = 720;
    (globalThis as Record<string, unknown>).devicePixelRatio = 1;
    (globalThis as Record<string, unknown>).document = {
      visibilityState: 'visible',
      documentElement: { lang: 'ja' },
      getElementById: () => ({ textContent: '1.0.0' }),
      addEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).location = {
      hostname: 'github30.github.io',
      origin: 'https://github30.github.io',
      pathname: '/opus55-bnw/ja/',
      href: 'https://github30.github.io/opus55-bnw/ja/',
    };
    (globalThis as Record<string, unknown>).screen = { width: 1280, height: 720, availWidth: 1280, availHeight: 720, colorDepth: 24 };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'TestBrowser/145', hardwareConcurrency: 8, maxTouchPoints: 0 },
    });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const tm = new Telemetry();
    tm.install();
    assert.equal(initCalls, 1);
    assert.equal(initLen, 4096);

    // Keys set before initialize() resolves are buffered and synced once ready
    tm.setContext({ renderer: 'webgl', phase: 'playing', stage: 3, quality: 'high', adapter: { description: 'Mock GPU' } });
    assert.equal(store.size, 0);
    resolveInit();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(store.get('session'), tm.session);
    assert.equal(store.get('renderer'), 'webgl');
    assert.equal(store.get('phase'), 'playing');
    assert.equal(store.get('stage'), '3');
    assert.equal(store.get('gpu'), 'Mock GPU');

    // Short LoAF (90ms) is not reported and does not overwrite lastLoaf; 180ms sets lastLoaf only; 320ms reports
    tm.handleLoafEntries([
      { startTime: 100, duration: 90, blockingDuration: 40, scripts: [] },
      { startTime: 200, duration: 180, blockingDuration: 130, scripts: [{ invoker: 'rAF', sourceFunctionName: 'step', duration: 150 }] },
      { startTime: 500, duration: 320, blockingDuration: 270, scripts: [{ invoker: 'rAF', sourceFunctionName: 'freezeFn', duration: 290 }] },
      // Immediate second moderate LoAF (300ms) is suppressed by cooldown; 1200ms severe freeze bypasses cooldown
      { startTime: 900, duration: 300, blockingDuration: 250, scripts: [{ invoker: 'rAF', sourceFunctionName: 'ignoredByCooldown', duration: 260 }] },
      { startTime: 1200, duration: 1200, blockingDuration: 1150, scripts: [{ invoker: 'rAF', sourceFunctionName: 'hardFreeze', duration: 1100 }] },
    ]);
    assert.match(store.get('lastLoaf') ?? '', /1200ms blk=1150ms hardFreeze/);

    // ReportingObserver reports
    tm.handleBrowserReports([
      { type: 'intervention', url: 'https://github30.github.io/opus55-bnw/ja/', body: { id: 'Heavy', message: 'Throttled' } },
      { type: 'deprecation', url: 'https://github30.github.io/opus55-bnw/ja/', body: { id: 'OldAPI', message: 'Deprecated' } },
    ]);
    assert.match(store.get('lastReport') ?? '', /intervention:Heavy/);

    tm.flush();
    assert.equal(sent.length, 1);
    const events = sent[0].events;
    const kinds = events.map((e) => e.kind);
    assert.deepEqual(kinds, ['loaf', 'loaf', 'report', 'report']);
    assert.match(events[0].message ?? '', /freezeFn/);
    assert.match(events[1].message ?? '', /hardFreeze/);
    assert.match(events[2].message ?? '', /\[intervention\] Heavy: Throttled/);

    // Turning diagnostics OFF clears every key from window.crashReport
    settings.set({ diagnostics: false });
    assert.equal(store.size, 0);
  });
});
