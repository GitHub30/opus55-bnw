/**
 * Diagnostics reporter — errors, crashes, Long Animation Frames (LoAF), Reporting API reports,
 * CrashReportContext (`window.crashReport`), device / browser / GPU details and frame-rate samples,
 * sent to the game's own Cloudflare Worker (ranking/worker.js: POST /v1/t and POST /v1/reports → D1
 * table `telemetry`; read it with ranking/telemetry.sh) so problems on devices we cannot test
 * ourselves can be investigated.
 *
 *  - Opt-out: Settings → Data → Send diagnostics (`settings.diagnostics`, on by default). Off: nothing is
 *    sent, queued events are dropped, observers are disconnected, `window.crashReport` keys are cleared
 *    and the crash record is removed.
 *  - Anonymous: a random id per page load (never stored, unrelated to the ranking id), no cookies
 *    (credentials: 'omit'); the worker keeps no IP address, only a daily-salted hash for rate limits.
 *  - Cheap and safe: never throws, never blocks a frame. Events are batched (≤ 25 per request, text/plain so
 *    there is no CORS preflight) and sent after a few seconds or when the page is hidden; identical errors
 *    are counted (extra.count) instead of re-sent; at most 60 events per page load.
 *  - Lazy on the landing page: src/landing/main.ts imports this module only when something goes wrong there,
 *    when a crash record is found, or when the game boots (the game chunk imports it statically).
 *  - Local hosts (localhost / 127.0.0.1: dev server, Lighthouse, capture tooling) send nothing unless
 *    localStorage `sw.tm.local` is '1', so test runs do not pollute the data.
 *
 * Crash & hang detection:
 *  - `unclean_exit`: while the game runs, a small record in localStorage (`sw.tm.live`) is refreshed every
 *    5 s and marked clean whenever the page is hidden or closed (mobile browsers discard background tabs:
 *    that is not a crash). A record still "live" on a later page load means the page died while visible
 *    (renderer crash, out-of-memory kill, hang); it is reported once and removed. A game still running in
 *    another tab answers a BroadcastChannel ping, so it is not mistaken for a crash.
 *  - `window.crashReport` (`CrashReportContext`, Chrome/Edge 145+): populated with compact session / app /
 *    renderer / GPU / stage / phase / quality / heap / last LoAF / last error keys so out-of-process
 *    browser CrashReports delivered via `Reporting-Endpoints` (`POST /v1/reports`) carry full diagnostic
 *    context and link back to this session.
 *  - Long Animation Frames API (`long-animation-frame`): reports severe main-thread frames (≥ 250 ms or
 *    blocking ≥ 200 ms) with offending script attribution as `loaf`, aggregates per-window LoAF counts into
 *    `perf`, and mirrors the latest long frame into `window.crashReport`.
 *  - `ReportingObserver`: captures browser interventions, deprecations, CSP / Permissions-Policy / COEP
 *    reports and forwards them as `report`.
 *
 * Hooks: telemetry.frame(engine, playing, stage) once per rendered frame; telemetry.gpuLost(info) and
 * telemetry.gpuError(message) for WebGPU device loss / uncaptured errors; telemetry.setContext({ renderer,
 * adapter, quality, phase, … }) for whatever the renderer knows best.
 */
import { safeStorage, settings } from './settings';

export type TelemetryKind =
  | 'session_start'
  | 'error'
  | 'unhandledrejection'
  | 'resource'
  | 'chunk_load'
  | 'boot_fail'
  | 'webgl_lost'
  | 'gpu_lost'
  | 'gpu_error'
  | 'sw_error'
  | 'perf'
  | 'loaf'
  | 'report'
  | 'crash_report'
  | 'unclean_exit'
  | 'warn';

export type TelemetryExtra = Record<string, unknown>;

/** Dynamic state attached to every event (extra.ctx). `adapter` goes into the device details instead. */
export interface TelemetryContext {
  /** 'webgpu' | 'webgl' (derived from the engine when not set). */
  renderer?: string;
  /** WebGPU adapter details as the renderer saw them (vendor / architecture / description …). */
  adapter?: TelemetryExtra;
  quality?: string;
  stage?: number | string;
  playing?: boolean;
  /** Current lifecycle / loading phase (mirrored to window.crashReport). */
  phase?: string;
  [key: string]: unknown;
}

/** What the frame hook reads from the engine — all optional, so it fits the WebGL and the WebGPU engine. */
export interface EngineLike {
  readonly fps?: number;
  readonly scale?: number;
  readonly quality?: { readonly level?: string };
  readonly backend?: string;
  stats?(): { calls?: number; triangles?: number; frameMs?: number; pixelRatio?: number };
}

/** Standard CrashReportContext (`window.crashReport`, Chrome/Edge 145+). */
export interface CrashReportContextLike {
  initialize(length: number): Promise<void>;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/** Long Animation Frames API script timing entry (`PerformanceScriptTiming`). */
export interface LoafScriptLike {
  readonly invoker?: string;
  readonly invokerType?: string;
  readonly sourceURL?: string;
  readonly sourceFunctionName?: string;
  readonly sourceCharPosition?: number;
  readonly duration?: number;
  readonly forcedStyleAndLayoutDuration?: number;
  readonly pauseDuration?: number;
}

/** Long Animation Frames API entry (`PerformanceLongAnimationFrameTiming`). */
export interface LoafEntryLike {
  readonly name?: string;
  readonly startTime: number;
  readonly duration: number;
  readonly blockingDuration?: number;
  readonly renderStart?: number;
  readonly styleAndLayoutStart?: number;
  readonly firstUIEventTimestamp?: number;
  readonly styleDuration?: number;
  readonly layoutDuration?: number;
  readonly forcedStyleDuration?: number;
  readonly forcedLayoutDuration?: number;
  readonly scripts?: readonly LoafScriptLike[];
}

/** Reporting API report object passed to `ReportingObserver`. */
export interface BrowserReportLike {
  readonly type: string;
  readonly url?: string;
  readonly body?: Record<string, unknown> & { toJSON?(): Record<string, unknown> };
}

interface ReportingObserverLike {
  observe(): void;
  disconnect(): void;
  takeRecords?(): BrowserReportLike[];
}

type ReportingObserverCtor = new (
  callback: (reports: readonly BrowserReportLike[], observer: ReportingObserverLike) => void,
  options?: { types?: string[]; buffered?: boolean },
) => ReportingObserverLike;

interface TmEvent {
  kind: TelemetryKind;
  seq: number;
  ts: number;
  message?: string;
  stack?: string;
  src?: string;
  extra?: TelemetryExtra;
}

interface LiveRecord {
  session: string;
  started: number;
  lastBeat: number;
  visible: boolean;
  clean: boolean;
  app?: string;
  page?: string;
  stage?: number | string;
  playing?: boolean;
  quality?: string;
  renderer?: string;
  fps?: number;
  heapMB?: number;
  heapLimitMB?: number;
}

const ENV = typeof import.meta.env === 'object' && import.meta.env ? import.meta.env : undefined;
const ENDPOINT = `${(ENV ? (import.meta.env.VITE_RANKING_API as string | undefined) : undefined) || 'https://steelwake-ranking.6j.workers.dev'}/v1/t`;
const LIVE_KEY = 'sw.tm.live';
const LOCAL_KEY = 'sw.tm.local';
const CHANNEL = 'sw.tm';
const MAX_EVENTS = 60;
const MAX_PERF = 12;
const MAX_LOAF = 8;
const MAX_REPORTS = 8;
const MAX_BATCH = 25;
const MAX_BATCH_CHARS = 48_000;
const FLUSH_MS = 4000;
const BEAT_MS = 5000;
const CRASH_REPORT_BYTES = 4096;
/** Long Animation Frame reporting thresholds (ms). */
const LOAF_REPORT_MS = 250;
const LOAF_BLOCK_MS = 200;
const LOAF_SEVERE_MS = 1000;
const LOAF_COOLDOWN_MS = 3000;
const LOAF_CRASH_CTX_MS = 150;
const REPORT_TYPES = ['intervention', 'deprecation', 'csp-violation', 'permissions-policy-violation', 'coep'];
/** Frame-time histogram bucket limits (ms); the last bucket is everything slower. Slow = over 34 ms (< 30 fps). */
const HIST = [17.5, 20.5, 25.5, 34, 50, 100];
const SLOW_BUCKET = 4;
/** Kinds whose repeats are counted instead of sent again. */
const DEDUPE = new Set<TelemetryKind>([
  'error',
  'unhandledrejection',
  'resource',
  'chunk_load',
  'boot_fail',
  'webgl_lost',
  'gpu_lost',
  'gpu_error',
  'sw_error',
  'report',
  'warn',
]);
const NOISE = /(chrome|moz|safari(-web)?)-extension:\/\/|ResizeObserver loop/;

const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

function enabled(): boolean {
  return settings.get().diagnostics !== false && (!LOCAL || safeStorage.get(LOCAL_KEY) === '1');
}

const r1 = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined);
const r2 = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined);
const clip = (s: unknown, n: number): string | undefined => (typeof s === 'string' && s ? s.slice(0, n) : undefined);

function randomId(): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** package.json version (the page footer, set by postbuild) + the commit the CI built (VITE_BUILD_ID). */
function appVersion(): string {
  const v = typeof document !== 'undefined' ? document.getElementById('sw-version')?.textContent?.trim() || '0' : '0';
  const build = String((ENV ? import.meta.env.VITE_BUILD_ID : undefined) ?? '').slice(0, 7);
  const dev = !!(ENV && import.meta.env.DEV);
  return v + (build ? `+${build}` : '') + (dev ? '-dev' : LOCAL ? '-local' : '');
}

function heap(): { heapMB?: number; heapLimitMB?: number } {
  const m =
    typeof performance !== 'undefined'
      ? (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory
      : undefined;
  return m ? { heapMB: r1(m.usedJSHeapSize / 1048576), heapLimitMB: Math.round(m.jsHeapSizeLimit / 1048576) } : {};
}

function describe(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) return { message: `${err.name}: ${err.message}`, stack: err.stack };
  if (typeof Event !== 'undefined' && err instanceof Event) {
    const t = err.target as Element | null;
    return { message: `Event: ${err.type}${t && 'tagName' in t ? ` <${t.tagName.toLowerCase()}>` : ''}` };
  }
  if (err && typeof err === 'object') {
    const o = err as { name?: unknown; message?: unknown; stack?: unknown };
    if (typeof o.message === 'string') {
      return { message: (typeof o.name === 'string' ? `${o.name}: ` : '') + o.message, stack: typeof o.stack === 'string' ? o.stack : undefined };
    }
    try {
      return { message: JSON.stringify(err).slice(0, 600) };
    } catch {
      /* cyclic */
    }
  }
  return { message: String(err) };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms))]);

function shortUrl(url: unknown, max = 140): string | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  try {
    const base = typeof location !== 'undefined' ? location.href : 'https://example.invalid/';
    const u = new URL(url, base);
    const same = typeof location !== 'undefined' && u.origin === location.origin;
    return clip(same ? u.pathname : `${u.origin}${u.pathname}`, max);
  } catch {
    return clip(url.split(/[?#]/)[0], max);
  }
}

function loafSupported(): boolean {
  try {
    return (
      typeof PerformanceObserver === 'function' &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')
    );
  } catch {
    return false;
  }
}

function reportingObserverCtor(): ReportingObserverCtor | null {
  try {
    const ctor = (globalThis as { ReportingObserver?: unknown }).ReportingObserver;
    return typeof ctor === 'function' ? (ctor as ReportingObserverCtor) : null;
  } catch {
    return null;
  }
}

function crashReportApi(): CrashReportContextLike | null {
  try {
    const g = (typeof window !== 'undefined' ? window : globalThis) as { crashReport?: unknown };
    const cr = g.crashReport as Partial<CrashReportContextLike> | undefined;
    return cr && typeof cr.initialize === 'function' && typeof cr.set === 'function' && typeof cr.delete === 'function'
      ? (cr as CrashReportContextLike)
      : null;
  } catch {
    return null;
  }
}

/** Compact GPU summary string (≤ 120 chars) for `window.crashReport`. */
export function compactGpuSummary(adapter?: TelemetryExtra | null, webgl?: TelemetryExtra | null): string | undefined {
  if (adapter && typeof adapter === 'object') {
    const s = [adapter.vendor, adapter.architecture, adapter.device, adapter.description]
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .join(' ');
    if (s) return clip(s, 120);
  }
  if (webgl && typeof webgl === 'object' && typeof webgl.renderer === 'string' && webgl.renderer) {
    return clip(webgl.renderer, 120);
  }
  return undefined;
}

export interface FormattedLoaf {
  durMs: number;
  blockMs: number;
  message: string;
  src?: string;
  summary: string;
  extra: TelemetryExtra;
}

/** Format a Long Animation Frame timing entry into a compact telemetry event payload. */
export function formatLoafEntry(entry: LoafEntryLike): FormattedLoaf {
  const durMs = Math.round(entry.duration);
  const blockMs = Math.round(entry.blockingDuration ?? Math.max(0, entry.duration - 50));
  const end = entry.startTime + entry.duration;
  const renderMs = entry.renderStart && entry.renderStart > 0 ? Math.max(0, Math.round(end - entry.renderStart)) : 0;
  const styleLayoutMs =
    entry.styleAndLayoutStart && entry.styleAndLayoutStart > 0 ? Math.max(0, Math.round(end - entry.styleAndLayoutStart)) : 0;
  const uiDelayMs =
    entry.firstUIEventTimestamp && entry.firstUIEventTimestamp > 0
      ? Math.max(0, Math.round(end - entry.firstUIEventTimestamp))
      : undefined;

  const scripts = [...(entry.scripts ?? [])]
    .filter((s) => (s.duration ?? 0) >= 5)
    .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, 3)
    .map((s) => {
      const src = shortUrl(s.sourceURL);
      const pos = typeof s.sourceCharPosition === 'number' && s.sourceCharPosition >= 0 ? Math.round(s.sourceCharPosition) : undefined;
      const layoutMs = s.forcedStyleAndLayoutDuration ? Math.round(s.forcedStyleAndLayoutDuration) : undefined;
      const pauseMs = s.pauseDuration ? Math.round(s.pauseDuration) : undefined;
      return {
        invoker: clip(s.invoker, 80),
        type: clip(s.invokerType, 24),
        src,
        fn: clip(s.sourceFunctionName, 80),
        pos,
        ms: Math.round(s.duration ?? 0),
        ...(layoutMs ? { layoutMs } : null),
        ...(pauseMs ? { pauseMs } : null),
      };
    });

  const top = scripts[0];
  let culprit = '';
  let src: string | undefined;
  if (top) {
    const loc = top.src ? `${top.src}${top.pos !== undefined ? `:${top.pos}` : ''}` : undefined;
    src = loc;
    const who = [top.invoker, top.fn ? `${top.fn}${loc ? `@${loc}` : ''}` : loc].filter(Boolean).join(' ');
    culprit = `${who || 'script'} (${top.ms}ms)`;
  } else if (renderMs > 0) {
    culprit = `render ${renderMs}ms${styleLayoutMs > 0 ? ` / layout ${styleLayoutMs}ms` : ''}`;
  }

  const message = clip(`LoAF ${durMs}ms (block ${blockMs}ms)${culprit ? ` · ${culprit}` : ''}`, 600) ?? `LoAF ${durMs}ms`;
  const summary = clip(`${durMs}ms blk=${blockMs}ms${top ? ` ${top.fn || top.invoker || 'js'}(${top.ms}ms)` : renderMs ? ` rnd=${renderMs}ms` : ''}`, 140) ?? `${durMs}ms`;

  const extra: TelemetryExtra = {
    durMs,
    blockMs,
    renderMs,
    ...(styleLayoutMs ? { styleLayoutMs } : null),
    ...(uiDelayMs !== undefined ? { uiDelayMs } : null),
    ...(typeof entry.styleDuration === 'number' ? { styleMs: Math.round(entry.styleDuration) } : null),
    ...(typeof entry.layoutDuration === 'number' ? { layoutMs: Math.round(entry.layoutDuration) } : null),
    ...(typeof entry.forcedStyleDuration === 'number' && entry.forcedStyleDuration > 0 ? { forcedStyleMs: Math.round(entry.forcedStyleDuration) } : null),
    ...(typeof entry.forcedLayoutDuration === 'number' && entry.forcedLayoutDuration > 0 ? { forcedLayoutMs: Math.round(entry.forcedLayoutDuration) } : null),
    ...(scripts.length ? { scripts } : null),
  };

  return { durMs, blockMs, message, src, summary, extra };
}

export interface FormattedReport {
  kind: 'report' | 'crash_report';
  type: string;
  message: string;
  stack?: string;
  src?: string;
  summary: string;
  extra: TelemetryExtra;
}

const REPORT_BODY_KEYS = [
  'id',
  'message',
  'reason',
  'sourceFile',
  'lineNumber',
  'columnNumber',
  'effectiveDirective',
  'blockedURL',
  'disposition',
  'anticipatedRemoval',
  'featureId',
  'stack',
] as const;

/** Normalize a browser Reporting API report (`ReportingObserver`) into a telemetry payload. */
export function formatBrowserReport(r: BrowserReportLike): FormattedReport {
  const type = clip(r.type, 40) ?? 'unknown';
  const raw = r.body;
  const body: Record<string, unknown> = {};
  if (raw && typeof raw === 'object') {
    if (typeof raw.toJSON === 'function') {
      try {
        Object.assign(body, raw.toJSON());
      } catch {
        /* ignore */
      }
    }
    for (const k of REPORT_BODY_KEYS) {
      if (body[k] === undefined && raw[k] !== undefined) body[k] = raw[k];
    }
    for (const [k, v] of Object.entries(raw)) {
      if (body[k] === undefined && typeof v !== 'function') body[k] = v;
    }
  }
  const id = clip(body.id ?? body.effectiveDirective ?? body.featureId ?? body.reason, 80);
  const detail = clip(body.message ?? body.blockedURL ?? body.reason, 450);
  const srcFile = shortUrl(body.sourceFile ?? r.url);
  const line = typeof body.lineNumber === 'number' ? body.lineNumber : undefined;
  const col = typeof body.columnNumber === 'number' ? body.columnNumber : undefined;
  const src = srcFile ? `${srcFile}${line !== undefined ? `:${line}${col !== undefined ? `:${col}` : ''}` : ''}` : undefined;
  const stack = clip(body.stack, 4000);
  const message = clip(`[${type}]${id ? ` ${id}:` : ''}${detail ? ` ${detail}` : ''}`, 600) ?? `[${type}]`;
  const summary = clip(`${type}${id ? `:${id}` : ''}${detail ? ` ${detail}` : ''}`, 140) ?? type;
  const cleanBody: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'stack' || v === undefined || v === null || typeof v === 'function') continue;
    cleanBody[k] = typeof v === 'string' ? clip(v, 300) : v;
  }
  return {
    kind: type === 'crash' ? 'crash_report' : 'report',
    type,
    message,
    stack,
    src,
    summary,
    extra: { reportType: type, ...(id ? { id } : null), body: cleanBody },
  };
}

// ───────────────────────────────────────────────────────────── device details

const matches = (q: string): boolean => typeof matchMedia === 'function' && matchMedia(q).matches;

/** Cheap, synchronous part (any event carries it). */
function baseDevice(): TelemetryExtra {
  const n = navigator as Navigator & {
    deviceMemory?: number;
    standalone?: boolean;
    connection?: { effectiveType?: string; saveData?: boolean };
  };
  const s = screen;
  return {
    screen: [s.width, s.height],
    avail: [s.availWidth, s.availHeight],
    viewport: [innerWidth, innerHeight],
    dpr: r2(devicePixelRatio),
    colorDepth: s.colorDepth,
    orientation: s.orientation?.type,
    cores: n.hardwareConcurrency,
    memory: n.deviceMemory,
    touch: n.maxTouchPoints,
    pointer: matches('(pointer: coarse)') ? 'coarse' : matches('(pointer: fine)') ? 'fine' : 'none',
    displayMode: ['fullscreen', 'standalone', 'minimal-ui'].find((m) => matches(`(display-mode: ${m})`)) ?? 'browser',
    standalone: n.standalone === true || matches('(display-mode: standalone)'),
    hdr: matches('(dynamic-range: high)'),
    p3: matches('(color-gamut: p3)'),
    net: n.connection ? { type: n.connection.effectiveType, saveData: n.connection.saveData } : undefined,
    webgpu: 'gpu' in n,
    loaf: loafSupported(),
    reporting: !!reportingObserverCtor(),
    crashReport: !!crashReportApi(),
    isolated: typeof crossOriginIsolated === 'boolean' ? crossOriginIsolated : undefined,
    sw: !!n.serviceWorker?.controller,
    quality: settings.get().quality,
  };
}

interface GpuAdapterLike {
  readonly info?: Record<string, unknown>;
  readonly features?: Iterable<string>;
  readonly limits?: Record<string, number>;
  readonly isFallbackAdapter?: boolean;
  requestAdapterInfo?(): Promise<Record<string, unknown>>;
}

/** WebGPU adapter details, without creating a device. null: navigator.gpu exists but no adapter. */
async function gpuAdapter(): Promise<TelemetryExtra | null | undefined> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<GpuAdapterLike | null> } }).gpu;
  if (!gpu) return undefined;
  try {
    const a = await within(gpu.requestAdapter(), 3000);
    if (a === undefined) return { error: 'timeout' };
    if (!a) return null;
    const info = a.info ?? (a.requestAdapterInfo ? await within(a.requestAdapterInfo(), 1000) : undefined) ?? {};
    const l = a.limits ?? {};
    return {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      fallback: a.isFallbackAdapter ?? info.isFallbackAdapter,
      features: a.features ? [...a.features].sort() : undefined,
      limits: {
        maxTextureDimension2D: l.maxTextureDimension2D,
        maxBufferSize: l.maxBufferSize,
        maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
        maxComputeWorkgroupStorageSize: l.maxComputeWorkgroupStorageSize,
        maxComputeInvocationsPerWorkgroup: l.maxComputeInvocationsPerWorkgroup,
        maxColorAttachmentBytesPerSample: l.maxColorAttachmentBytesPerSample,
      },
    };
  } catch (e) {
    return { error: describe(e).message.slice(0, 200) };
  }
}

/**
 * WebGL renderer string from a throwaway 1×1 canvas, released at once (WEBGL_lose_context). The game's own
 * canvas is never touched: getContext() on it could create a context of the wrong kind for the renderer.
 */
function webglInfo(): TelemetryExtra | null {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const gl2 = c.getContext('webgl2');
    const gl = (gl2 ?? c.getContext('webgl')) as WebGLRenderingContext | null;
    if (!gl) return null;
    // Firefox deprecates the debug extension (and warns about it); its RENDERER is the same string.
    const dbg = /Firefox\//.test(navigator.userAgent) ? null : gl.getExtension('WEBGL_debug_renderer_info');
    const out = {
      v: gl2 ? 2 : 1,
      vendor: gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) as string,
      renderer: gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) as string,
      maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      maxSamples: gl2 ? (gl2.getParameter(gl2.MAX_SAMPLES) as number) : undefined,
    };
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return out;
  } catch {
    return null;
  }
}

/** User-Agent client hints (Chromium): low-entropy values plus a few high-entropy ones. */
async function uaHints(): Promise<TelemetryExtra | null> {
  const d = (navigator as unknown as {
    userAgentData?: { brands?: unknown; mobile?: boolean; platform?: string; getHighEntropyValues?(h: string[]): Promise<TelemetryExtra> };
  }).userAgentData;
  if (!d) return null;
  const low: TelemetryExtra = { brands: d.brands, mobile: d.mobile, platform: d.platform };
  try {
    const high = d.getHighEntropyValues ? await within(d.getHighEntropyValues(['platformVersion', 'model', 'fullVersionList', 'architecture']), 1500) : undefined;
    return { ...low, ...high };
  } catch {
    return low;
  }
}

// ───────────────────────────────────────────────────────────── reporter

interface Perf {
  frames: number;
  ms: number;
  hist: number[];
}
const newPerf = (): Perf => ({ frames: 0, ms: 0, hist: HIST.map(() => 0).concat(0) });

interface LoafWindow {
  count: number;
  blockMs: number;
  maxMs: number;
}
const newLoafWindow = (): LoafWindow => ({ count: 0, blockMs: 0, maxMs: 0 });

export class Telemetry {
  /** Random id of this page load. */
  readonly session = randomId();
  private seq = 0;
  private total = 0;
  private queue: TmEvent[] = [];
  private timer = 0;
  /** While session_start collects device details, flushes wait (up to this time). */
  private holdUntil = 0;
  private installed = false;
  private started = false;
  private live = false;
  private startedAt = 0;
  private beatTimer = 0;
  private channel: BroadcastChannel | null = null;
  private readonly seen = new WeakSet<object>();
  private readonly repeats = new Map<string, { ev: TmEvent; sends: number }>();
  private readonly ctx: TelemetryContext = {};
  private device: TelemetryExtra | null = null;
  private uach: TelemetryExtra | null = null;
  private engine: EngineLike | null = null;
  private lastFrame = 0;
  private perf = newPerf();
  private perfCount = 0;
  private perfAt = 0;
  /** Long Animation Frames observer + window summary + rate-limit state. */
  private loafObserver: PerformanceObserver | null = null;
  private loafWin = newLoafWindow();
  private loafSent = 0;
  private lastLoafAt = 0;
  /** ReportingObserver (in-process interventions, deprecations, CSP/COEP). */
  private reportObserver: ReportingObserverLike | null = null;
  private reportSent = 0;
  /** CrashReportContext (`window.crashReport`, Chrome/Edge 145+). */
  private crashInit: Promise<void> | null = null;
  private crashReady = false;
  private readonly crashDesired = new Map<string, string>();
  private readonly crashWritten = new Set<string>();
  /** Crashed sessions already handled by this page (the landing page and the game boot both check). */
  private readonly crashes = new Set<string>();

  /** Global error capture + page lifecycle + LoAF / Reporting API / CrashReportContext (idempotent). */
  install(): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;
    try {
      const onEvent = (e: Event): void => this.handleEvent(e);
      addEventListener('error', onEvent, true); // capture: also failed <script>/<link>/<img> loads
      addEventListener('unhandledrejection', onEvent);
      addEventListener('pagehide', () => this.hidden(true));
      addEventListener('pageshow', (e) => {
        if ((e as PageTransitionEvent).persisted) this.shown();
      });
      document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? this.hidden(false) : this.shown()));
      if (enabled()) {
        this.initCrashReport();
        this.startObservers();
      }
      settings.subscribe((s, changed) => {
        if (!changed.includes('diagnostics')) return;
        if (s.diagnostics) {
          this.initCrashReport();
          this.startObservers();
          this.beat();
        } else {
          this.queue.length = 0;
          this.stopObservers();
          this.clearCrashReport();
          this.clearRecord();
        }
      });
    } catch {
      /* never break the page */
    }
  }

  /** The game is booting (after Play): session_start with device details, crash watch on. */
  sessionStart(): void {
    try {
      this.install();
      void this.checkUncleanExit(); // the previous game's record, before this one replaces it
      this.live = true;
      this.startedAt ||= Date.now();
      this.lastFrame = 0;
      this.answerPings();
      if (enabled()) {
        this.initCrashReport();
        this.startObservers();
      }
      this.setCrashKey('session', this.session);
      this.setCrashKey('app', appVersion());
      this.setCrashKey('page', typeof location !== 'undefined' ? location.pathname : undefined);
      this.setCrashKey('phase', 'boot');
      this.beat();
      if (!this.beatTimer) this.beatTimer = window.setInterval(() => this.beat(), BEAT_MS);
      if (this.started || !enabled()) return;
      this.started = true;
      this.holdUntil = Date.now() + 6000;
      const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
      this.push('session_start', undefined, undefined, undefined, {
        sinceLoadMs: Math.round(performance.now()),
        navigation: nav?.type,
        settings: { quality: settings.get().quality, lang: settings.get().lang, autoFullscreen: settings.get().autoFullscreen },
      });
      void (async () => {
        const [uach, adapter] = await Promise.all([uaHints(), gpuAdapter()]);
        this.uach = uach;
        const gl = webglInfo();
        this.device = { ...baseDevice(), adapter: this.ctx.adapter ?? adapter, webgl: gl };
        const gpu = compactGpuSummary(this.ctx.adapter ?? adapter, gl);
        if (gpu) this.setCrashKey('gpu', gpu);
      })()
        .catch(() => {})
        .finally(() => {
          this.holdUntil = 0;
          this.flush();
        });
    } catch {
      /* ignore */
    }
  }

  /** The player left the game (back to the title): last perf sample, crash watch off. */
  sessionEnd(): void {
    try {
      this.perfReport(10e3, true);
      this.live = false;
      clearInterval(this.beatTimer);
      this.beatTimer = 0;
      this.clearRecord();
      this.engine = null;
      this.lastFrame = 0;
      this.setCrashKey('phase', 'title');
      this.setCrashKey('stage', undefined);
      this.setCrashKey('quality', undefined);
      this.flush();
    } catch {
      /* ignore */
    }
  }

  setContext(partial: Partial<TelemetryContext>): void {
    try {
      Object.assign(this.ctx, partial);
      if (partial.adapter && this.device) this.device = { ...this.device, adapter: partial.adapter };
      if (partial.renderer !== undefined) this.setCrashKey('renderer', partial.renderer);
      if (partial.phase !== undefined) this.setCrashKey('phase', partial.phase);
      if (partial.stage !== undefined) this.setCrashKey('stage', String(partial.stage));
      if (partial.quality !== undefined) this.setCrashKey('quality', partial.quality);
      if (partial.playing !== undefined) this.setCrashKey('state', partial.playing ? 'playing' : 'menu');
      if (partial.adapter) {
        const gpu = compactGpuSummary(partial.adapter, this.device?.webgl as TelemetryExtra | undefined);
        if (gpu) this.setCrashKey('gpu', gpu);
      }
    } catch {
      /* ignore */
    }
  }

  /** Set or delete a key on `window.crashReport` (CrashReportContext, Chrome/Edge 145+). */
  setCrashKey(key: string, value: string | undefined): void {
    try {
      const k = clip(key, 32);
      if (!k) return;
      const v = clip(value, 200);
      if (v === undefined) {
        this.crashDesired.delete(k);
        if (this.crashReady && this.crashWritten.has(k)) {
          try {
            crashReportApi()?.delete(k);
          } catch {
            /* ignore */
          }
          this.crashWritten.delete(k);
        }
        return;
      }
      if (this.crashDesired.get(k) === v && (!this.crashReady || this.crashWritten.has(k))) return;
      this.crashDesired.set(k, v);
      if (this.crashReady && enabled()) this.writeCrashKey(k, v);
    } catch {
      /* ignore */
    }
  }

  report(kind: TelemetryKind, message?: string, extra?: TelemetryExtra): void {
    try {
      this.push(kind, message, undefined, undefined, extra);
    } catch {
      /* ignore */
    }
  }

  /** An exception (or anything thrown / rejected) as `kind` (default 'error'). */
  error(err: unknown, extra?: TelemetryExtra, kind: TelemetryKind = 'error', src?: string): void {
    try {
      const { message, stack } = describe(err);
      if (NOISE.test(`${message} ${stack ?? ''} ${src ?? ''}`)) return;
      this.setCrashKey('lastError', clip(`${kind}:${message}`, 160));
      this.push(kind, message, stack, src, extra);
    } catch {
      /* ignore */
    }
  }

  /** WebGPU: device.lost resolved (GPUDeviceLostInfo). */
  gpuLost(info?: { reason?: string; message?: string } | null, extra?: TelemetryExtra): void {
    const msg = info?.message || 'GPU device lost';
    this.setCrashKey('lastError', clip(`gpu_lost:${info?.reason || ''} ${msg}`, 160));
    this.report('gpu_lost', msg, { reason: info?.reason, ...extra });
  }

  /** WebGPU: uncapturederror / popErrorScope() message (repeats are counted, not re-sent). */
  gpuError(message: string, extra?: TelemetryExtra): void {
    const msg = String(message);
    this.setCrashKey('lastError', clip(`gpu_error:${msg}`, 160));
    this.report('gpu_error', msg, extra);
  }

  /** window 'error' (capture: resources too) / 'unhandledrejection' events, also those buffered by the landing page. */
  handleEvent(e: Event): void {
    try {
      if (this.seen.has(e)) return;
      this.seen.add(e);
      if (e.type === 'unhandledrejection') return this.error((e as PromiseRejectionEvent).reason, undefined, 'unhandledrejection');
      if (e.type !== 'error') return;
      const t = e.target;
      if (t instanceof Element) return this.resource(t);
      const ee = e as ErrorEvent;
      const src = ee.filename ? `${ee.filename}:${ee.lineno}:${ee.colno}` : undefined;
      if (ee.error != null) return this.error(ee.error, undefined, 'error', src);
      if (!ee.message || (ee.message === 'Script error.' && !src)) return; // opaque cross-origin error
      if (!NOISE.test(`${ee.message} ${src ?? ''}`)) {
        this.setCrashKey('lastError', clip(`error:${ee.message}`, 160));
        this.push('error', ee.message, undefined, src);
      }
    } catch {
      /* ignore */
    }
  }

  /** Process Long Animation Frame entries (from PerformanceObserver or tests). */
  handleLoafEntries(entries: readonly LoafEntryLike[]): void {
    try {
      for (const entry of entries) {
        if (!entry || typeof entry.duration !== 'number' || !Number.isFinite(entry.duration)) continue;
        const block = entry.blockingDuration ?? Math.max(0, entry.duration - 50);
        this.loafWin.count++;
        this.loafWin.blockMs += Math.max(0, block);
        if (entry.duration > this.loafWin.maxMs) this.loafWin.maxMs = entry.duration;

        if (entry.duration < LOAF_CRASH_CTX_MS && block < LOAF_BLOCK_MS) continue;
        const formatted = formatLoafEntry(entry);
        this.setCrashKey('lastLoaf', formatted.summary);

        if (!enabled() || this.loafSent >= MAX_LOAF) continue;
        if (entry.duration < LOAF_REPORT_MS && block < LOAF_BLOCK_MS) continue;
        const now = performance.now();
        if (this.lastLoafAt && now - this.lastLoafAt < LOAF_COOLDOWN_MS && entry.duration < LOAF_SEVERE_MS) continue;
        this.lastLoafAt = now;
        this.loafSent++;
        const e = this.engine;
        this.push('loaf', formatted.message, undefined, formatted.src, {
          ...formatted.extra,
          vis: typeof document !== 'undefined' ? document.visibilityState : undefined,
          fps: r1(e?.fps),
          scale: r2(e?.scale),
          quality: e?.quality?.level ?? this.ctx.quality,
          ...heap(),
        });
      }
    } catch {
      /* ignore */
    }
  }

  /** Process ReportingObserver reports (interventions, deprecations, CSP/COEP, etc.). */
  handleBrowserReports(reports: readonly BrowserReportLike[]): void {
    try {
      for (const r of reports) {
        if (!r || typeof r.type !== 'string') continue;
        const formatted = formatBrowserReport(r);
        if (NOISE.test(`${formatted.message} ${formatted.src ?? ''}`)) continue;
        if (formatted.type === 'intervention' || formatted.type === 'crash') {
          this.setCrashKey('lastReport', formatted.summary);
        }
        if (!enabled() || this.reportSent >= MAX_REPORTS) continue;
        this.reportSent++;
        this.push(formatted.kind, formatted.message, formatted.stack, formatted.src, formatted.extra);
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Once per rendered frame: frame-time statistics while `playing` (perf event after 60 s of play for the
   * first three, then every 5 min, and a last one when the game ends); the engine is read only then.
   */
  frame(engine: EngineLike | null | undefined, playing: boolean, stage?: number | string): void {
    const now = performance.now();
    const ms = this.lastFrame ? now - this.lastFrame : 0;
    this.lastFrame = now;
    this.engine = engine ?? null;
    if (this.ctx.playing !== playing) {
      this.ctx.playing = playing;
      this.setCrashKey('state', playing ? 'playing' : 'menu');
    }
    if (stage !== undefined && this.ctx.stage !== stage) {
      this.ctx.stage = stage;
      this.setCrashKey('stage', String(stage));
    }
    if (!playing || ms <= 0 || ms > 1000) return; // paused / menus / back from a hidden tab
    const p = this.perf;
    p.frames++;
    p.ms += ms;
    let i = 0;
    while (i < HIST.length && ms > HIST[i]) i++;
    p.hist[i]++;
    if (p.ms >= (this.perfCount < 3 ? 60e3 : 300e3)) this.perfReport(60e3, false);
  }

  /** Report the record of a game page that died while visible (see the header). */
  async checkUncleanExit(): Promise<void> {
    try {
      const rec = readRecord();
      if (!rec || rec.session === this.session || this.crashes.has(rec.session)) return;
      this.crashes.add(rec.session);
      if (rec.clean || !rec.visible || !enabled()) {
        safeStorage.remove(LIVE_KEY); // closed / hidden normally, or diagnostics off
        return;
      }
      if (await this.isAlive(rec)) return;
      const cur = readRecord();
      if (cur?.session === rec.session) safeStorage.remove(LIVE_KEY);
      else if (cur?.session !== this.session) return; // another tab handled it meanwhile
      const { session, started, lastBeat, ...rest } = rec;
      this.push('unclean_exit', `page ended unexpectedly while visible (${rec.playing ? 'in battle' : 'in menus'})`, undefined, undefined, {
        ...rest,
        crashed: session,
        lastBeat,
        upS: Math.round((lastBeat - started) / 1000),
        agoS: Math.round((Date.now() - lastBeat) / 1000),
      });
      this.flush();
    } catch {
      /* ignore */
    }
  }

  /** Send what is queued: fetch(keepalive), or sendBeacon while the page is going away. */
  flush(unloading = false): void {
    try {
      if (this.timer) clearTimeout(this.timer);
      this.timer = 0;
      if (!enabled()) {
        this.queue.length = 0;
        return;
      }
      if (!unloading && this.holdUntil > Date.now()) return void this.schedule();
      while (this.queue.length) {
        const batch: TmEvent[] = [];
        let size = 0;
        while (this.queue.length && batch.length < MAX_BATCH) {
          const n = JSON.stringify(this.queue[0]).length;
          if (batch.length && size + n > MAX_BATCH_CHARS) break;
          batch.push(this.queue.shift()!);
          size += n;
        }
        this.send(
          JSON.stringify({
            v: 1,
            s: this.session,
            app: appVersion(),
            page: location.pathname,
            lang: document.documentElement.lang || undefined,
            ua: navigator.userAgent,
            uach: this.uach ?? undefined,
            device: this.device ?? (this.device = baseDevice()),
            events: batch,
          }),
          unloading,
        );
      }
    } catch {
      /* ignore */
    }
  }

  // ─────────────────────────────────────────────────────────── internals

  private initCrashReport(): void {
    if (!enabled()) return;
    const cr = crashReportApi();
    if (!cr) return;
    this.setCrashKey('session', this.session);
    this.setCrashKey('app', appVersion());
    this.setCrashKey('page', typeof location !== 'undefined' ? location.pathname : undefined);
    if (this.crashReady) {
      this.syncCrashKeys();
      return;
    }
    if (this.crashInit) return;
    try {
      this.crashInit = Promise.resolve(cr.initialize(CRASH_REPORT_BYTES))
        .then(() => {
          this.crashReady = true;
          if (enabled()) this.syncCrashKeys();
          else this.clearCrashReport();
        })
        .catch((err: unknown) => {
          // InvalidStateError means another caller already initialized the document's crashReport buffer.
          if ((err as { name?: string })?.name === 'InvalidStateError') {
            this.crashReady = true;
            if (enabled()) this.syncCrashKeys();
          }
        });
    } catch (err) {
      if ((err as { name?: string })?.name === 'InvalidStateError') {
        this.crashReady = true;
        if (enabled()) this.syncCrashKeys();
      }
    }
  }

  private syncCrashKeys(): void {
    if (!this.crashReady || !enabled()) return;
    for (const [k, v] of this.crashDesired) this.writeCrashKey(k, v);
  }

  private writeCrashKey(k: string, v: string): void {
    const cr = crashReportApi();
    if (!cr) return;
    try {
      cr.set(k, v);
      this.crashWritten.add(k);
    } catch {
      /* QuotaExceededError or invalid state: ignore */
    }
  }

  private clearCrashReport(): void {
    const cr = crashReportApi();
    if (cr && this.crashReady) {
      for (const k of this.crashWritten) {
        try {
          cr.delete(k);
        } catch {
          /* ignore */
        }
      }
    }
    this.crashWritten.clear();
  }

  private startObservers(): void {
    if (!enabled()) return;
    if (!this.loafObserver && loafSupported()) {
      try {
        const obs = new PerformanceObserver((list) => {
          this.handleLoafEntries(list.getEntries() as unknown as LoafEntryLike[]);
        });
        obs.observe({ type: 'long-animation-frame', buffered: true });
        this.loafObserver = obs;
      } catch {
        /* unsupported */
      }
    }
    if (!this.reportObserver) {
      const Ctor = reportingObserverCtor();
      if (Ctor) {
        try {
          const cb = (reports: readonly BrowserReportLike[]) => this.handleBrowserReports(reports);
          let obs: ReportingObserverLike;
          try {
            obs = new Ctor(cb, { types: REPORT_TYPES, buffered: true });
          } catch {
            obs = new Ctor(cb, { buffered: true });
          }
          obs.observe();
          this.reportObserver = obs;
        } catch {
          /* unsupported */
        }
      }
    }
  }

  private stopObservers(): void {
    try {
      this.loafObserver?.disconnect();
    } catch {
      /* ignore */
    }
    this.loafObserver = null;
    try {
      this.reportObserver?.disconnect();
    } catch {
      /* ignore */
    }
    this.reportObserver = null;
  }

  private push(kind: TelemetryKind, message?: string, stack?: string, src?: string, extra?: TelemetryExtra): void {
    if (!enabled()) return;
    const key = DEDUPE.has(kind) ? `${kind}|${message}|${src ?? stack?.split('\n', 2).join('|') ?? ''}` : '';
    const prev = key ? this.repeats.get(key) : undefined;
    if (prev && this.queue.includes(prev.ev)) {
      prev.ev.extra = { ...prev.ev.extra, count: ((prev.ev.extra?.count as number | undefined) ?? 1) + 1 };
      return;
    }
    if (prev && prev.sends >= 3) return; // already sent three times: enough
    if (this.total >= MAX_EVENTS) return;
    this.total++;
    const ctx = { ...this.ctx, adapter: undefined, renderer: this.ctx.renderer ?? backendOf(this.engine) };
    const ev: TmEvent = {
      kind,
      seq: ++this.seq,
      ts: Date.now(),
      message: clip(message, 600),
      stack: clip(stack, 4000),
      src: clip(src, 300),
      extra: { ...extra, ...(prev ? { repeat: true } : null), ctx },
    };
    if (key) this.repeats.set(key, { ev, sends: (prev?.sends ?? 0) + 1 });
    this.queue.push(ev);
    if (this.queue.length >= 10) this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (this.timer || typeof window === 'undefined') return;
    const wait = Math.max(FLUSH_MS, this.holdUntil - Date.now());
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.flush();
    }, wait);
  }

  private send(body: string, unloading: boolean): void {
    if (unloading && typeof navigator.sendBeacon === 'function') {
      try {
        if (navigator.sendBeacon(ENDPOINT, body)) return; // text/plain;charset=UTF-8
      } catch {
        /* fall through */
      }
    }
    try {
      fetch(ENDPOINT, {
        method: 'POST',
        body,
        mode: 'cors',
        credentials: 'omit',
        keepalive: body.length < 60_000,
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      }).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  private resource(el: Element): void {
    const tag = el.tagName.toLowerCase();
    if (tag === 'link' && /prefetch|preconnect/.test((el as HTMLLinkElement).rel)) return; // hints only
    const url = (el as HTMLImageElement).currentSrc || (el as HTMLScriptElement).src || (el as HTMLLinkElement).href || '';
    if (!url) return;
    let path = url;
    try {
      const u = new URL(url, location.href);
      path = u.origin === location.origin ? u.pathname : u.origin + u.pathname;
    } catch {
      /* keep */
    }
    this.push('resource', `<${tag}> failed to load: ${path}`, undefined, path, { tag, online: navigator.onLine });
  }

  /**
   * Frame-time sample of at least `minMs` of play. At most one a minute, except the `final` one (game left /
   * page closed); the page being hidden sends one too (a phone may discard the tab afterwards).
   */
  private perfReport(minMs: number, final: boolean): void {
    const p = this.perf;
    if (p.ms < minMs || this.perfCount >= MAX_PERF || (!final && Date.now() - this.perfAt < 60e3)) return;
    this.perf = newPerf();
    const lw = this.loafWin;
    this.loafWin = newLoafWindow();
    this.perfCount++;
    this.perfAt = Date.now();
    const e = this.engine;
    let st: ReturnType<NonNullable<EngineLike['stats']>> | undefined;
    try {
      st = e?.stats?.();
    } catch {
      /* engine gone */
    }
    const pct = (q: number): number => {
      let acc = 0;
      for (let i = 0; i < p.hist.length; i++) if ((acc += p.hist[i]) >= q * p.frames) return HIST[i] ?? 1000;
      return 1000;
    };
    const slow = p.hist.slice(SLOW_BUCKET).reduce((a, b) => a + b, 0);
    this.push('perf', undefined, undefined, undefined, {
      secs: Math.round(p.ms / 1000),
      frames: p.frames,
      fps: r1((p.frames * 1000) / p.ms),
      slowPct: r1((100 * slow) / p.frames),
      p50: pct(0.5),
      p95: pct(0.95),
      hist: p.hist,
      ...(lw.count > 0 ? { loafCount: lw.count, loafMaxMs: Math.round(lw.maxMs), loafBlockMs: Math.round(lw.blockMs) } : null),
      emaFps: r1(e?.fps),
      scale: r2(e?.scale),
      quality: e?.quality?.level,
      pixelRatio: r2(st?.pixelRatio),
      calls: st?.calls,
      tris: st?.triangles,
      cpuMs: r2(st?.frameMs),
      ...heap(),
      final,
    });
  }

  private hidden(unload: boolean): void {
    try {
      this.perfReport(10e3, unload);
      this.beat(true);
      this.flush(true);
    } catch {
      /* ignore */
    }
  }

  private shown(): void {
    this.lastFrame = 0;
    this.beat();
  }

  /** Refresh the crash-detection record (clean = hidden / closing: a later disappearance is no crash). */
  private beat(clean = false): void {
    if (!this.live || !enabled()) return;
    const visible = document.visibilityState === 'visible';
    const h = heap();
    const quality = this.engine?.quality?.level ?? this.ctx.quality;
    const renderer = this.ctx.renderer ?? backendOf(this.engine);
    const fps = r1(this.engine?.fps);
    const rec: LiveRecord = {
      session: this.session,
      started: this.startedAt,
      lastBeat: Date.now(),
      visible,
      clean: clean || !visible,
      app: appVersion(),
      page: location.pathname,
      stage: this.ctx.stage,
      playing: this.ctx.playing,
      quality,
      renderer,
      fps,
      ...h,
    };
    safeStorage.set(LIVE_KEY, JSON.stringify(rec));
    if (renderer) this.setCrashKey('renderer', renderer);
    if (quality) {
      const sc = r2(this.engine?.scale);
      this.setCrashKey('quality', `${quality}${sc !== undefined ? ` s=${sc}` : ''}${fps !== undefined ? ` fps=${fps}` : ''}`);
    }
    if (h.heapMB !== undefined) this.setCrashKey('heap', `${h.heapMB}/${h.heapLimitMB ?? '?'}MB`);
    if (this.startedAt) this.setCrashKey('upS', String(Math.round((Date.now() - this.startedAt) / 1000)));
  }

  private clearRecord(): void {
    if (readRecord()?.session === this.session) safeStorage.remove(LIVE_KEY);
  }

  private answerPings(): void {
    if (this.channel || typeof BroadcastChannel !== 'function') return;
    try {
      const ch = new BroadcastChannel(CHANNEL);
      ch.onmessage = (e: MessageEvent<{ ping?: string }>) => {
        if (this.live && e.data?.ping === this.session) ch.postMessage({ pong: this.session });
      };
      this.channel = ch;
    } catch {
      /* ignore */
    }
  }

  /** Is the game of that record still running in another tab? */
  private isAlive(rec: LiveRecord): Promise<boolean> {
    if (typeof BroadcastChannel !== 'function') return Promise.resolve(Date.now() - rec.lastBeat < 3 * BEAT_MS);
    return new Promise((resolve) => {
      const ch = new BroadcastChannel(CHANNEL);
      const done = (alive: boolean): void => {
        clearTimeout(timer);
        ch.close();
        resolve(alive);
      };
      const timer = setTimeout(() => done(false), 1500);
      ch.onmessage = (e: MessageEvent<{ pong?: string }>) => {
        if (e.data?.pong === rec.session) done(true);
      };
      ch.postMessage({ ping: rec.session });
    });
  }
}

function readRecord(): LiveRecord | null {
  try {
    const v = JSON.parse(safeStorage.get(LIVE_KEY) || 'null') as LiveRecord | null;
    return v && typeof v === 'object' && typeof v.session === 'string' && typeof v.lastBeat === 'number' ? v : null;
  } catch {
    return null;
  }
}

function backendOf(engine: EngineLike | null): string | undefined {
  if (!engine) return undefined;
  if (engine.backend) return engine.backend;
  return (engine as { renderer?: { isWebGLRenderer?: boolean } }).renderer?.isWebGLRenderer ? 'webgl' : undefined;
}

export const telemetry = new Telemetry();
