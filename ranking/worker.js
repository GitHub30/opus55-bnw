/**
 * STEELWAKE ranking API — Cloudflare Worker + D1.
 *
 *   GET  /v1/health
 *   GET  /v1/board/:board?cid=<uuid>&limit=20      leaderboard (best score per player)
 *   POST /v1/score   {cid,key,name,board,result,score,stars,time,lang,v}
 *   POST /v1/name    {cid,key,name}
 *   POST /v1/t       {s,app,page,lang,ua,uach,device,events:[{kind,seq,ts,message,stack,src,extra}]}
 *                    diagnostics batch (src/app/telemetry.ts) → 204; Content-Type text/plain or JSON
 *   POST /v1/reports [{age,type,url,user_agent,body:{reason,stack,crash_report_api,...}}]
 *                    W3C Reporting API / CrashReport endpoint (application/reports+json) → 204
 *
 * Boards: c1…c12 (campaign stages), s0…s4 (skirmish difficulties).
 * A player is a random client id (public inside the game only, never returned) plus a secret key whose
 * SHA-256 is stored on first use; later writes must present the same key, so nobody can post under
 * (or rename) someone else's entry. No IP addresses are stored, only a salted daily hash for rate limits.
 *
 * Diagnostics (table `telemetry`): errors, crashes, LoAF hangs, Reporting API reports, device / browser /
 * GPU details and frame-rate samples, keyed by a random per-page-load session id (unrelated to the ranking
 * client id). Write-only: there is no read endpoint (query with ranking/telemetry.sh). Every field is
 * validated and clipped here; rows older than 90 days are deleted by the daily cron trigger (scheduled
 * handler, set up by deploy.sh).
 */

const ORIGINS = [/^https:\/\/github30\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const REPORT_ORIGINS = [...ORIGINS, /^https:\/\/steelwake[\w-]*\.(pages\.dev|workers\.dev)$/];
const BOARD_RE = /^(c([1-9]|1[0-2])|s[0-4])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const MAX_BODY = 2048;
const PEPPER = 'steelwake-ranking-v1';

// diagnostics
const TM_MAX_BODY = 65536;
const TM_MAX_EVENTS = 25;
const TM_PER_IP_HOUR = 600;
const TM_PER_SESSION = 80;
const TM_RETENTION_MS = 90 * 86400e3;
const TM_KINDS = new Set([
  'session_start',
  'error',
  'unhandledrejection',
  'resource',
  'chunk_load',
  'boot_fail',
  'webgl_lost',
  'gpu_lost',
  'gpu_error',
  'sw_error',
  'perf',
  'loaf',
  'report',
  'crash_report',
  'unclean_exit',
  'warn',
]);
const TM_SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TM_LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && path === '/v1/health') return json({ ok: true }, 200, cors);
      if (path === '/v1/t') return await telemetry(req, env, ctx, origin, cors);
      if (path === '/v1/reports') return await reportsEndpoint(req, env, ctx, origin, cors);
      const m = path.match(/^\/v1\/board\/([a-z0-9]+)$/);
      if (req.method === 'GET' && m) {
        const board = m[1];
        if (!BOARD_RE.test(board)) return json({ error: 'bad_board' }, 400, cors);
        const cid = url.searchParams.get('cid') || '';
        const limit = clampInt(url.searchParams.get('limit'), 1, 50, 20);
        const out = await boardView(env.DB, board, UUID_RE.test(cid) ? cid : null, limit);
        return json(out, 200, { ...cors, 'Cache-Control': 'no-store' });
      }
      if (req.method === 'POST' && (path === '/v1/score' || path === '/v1/name')) {
        if (origin && !ORIGINS.some((r) => r.test(origin))) return json({ error: 'origin' }, 403, cors);
        const body = await readJson(req);
        if (!body) return json({ error: 'bad_json' }, 400, cors);
        const cid = String(body.cid || '');
        const key = String(body.key || '');
        if (!UUID_RE.test(cid) || !KEY_RE.test(key)) return json({ error: 'bad_identity' }, 400, cors);
        const name = cleanName(body.name);
        if (!name) return json({ error: 'bad_name' }, 400, cors);
        const ipHash = await dailyIpHash(req);
        const now = Date.now();
        // identity: claim on first use, verify afterwards
        const keyHash = await sha256(PEPPER + ':' + key);
        const player = await env.DB.prepare('SELECT key_hash FROM players WHERE client_id = ?').bind(cid).first();
        if (player && player.key_hash !== keyHash) return json({ error: 'forbidden' }, 403, cors);
        // validate everything before any write
        let run = null;
        if (path === '/v1/score') {
          const board = String(body.board || '');
          if (!BOARD_RE.test(board)) return json({ error: 'bad_board' }, 400, cors);
          const result = body.result === 'victory' ? 'victory' : body.result === 'defeat' ? 'defeat' : null;
          if (!result) return json({ error: 'bad_result' }, 400, cors);
          const time = Number(body.time);
          const score = Number(body.score);
          const stars = result === 'victory' ? clampInt(body.stars, 0, 3, 0) : 0;
          if (!Number.isFinite(time) || time < 5 || time > 36000) return json({ error: 'bad_time' }, 400, cors);
          if (!Number.isInteger(score) || score < 0 || score > plausibleMax(time, result)) return json({ error: 'bad_score' }, 400, cors);
          const lang = /^(ja|en|zh|ko|vi)$/.test(String(body.lang)) ? String(body.lang) : null;
          run = { board, result, time, score, stars, lang };
        }
        // rate limits
        const ipCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM scores WHERE ip_hash = ? AND created_at > ?').bind(ipHash, now - 3600e3).first();
        if ((ipCount?.n || 0) >= 120) return json({ error: 'rate_limited' }, 429, cors);
        if (run) {
          const last = await env.DB.prepare('SELECT MAX(created_at) AS t FROM scores WHERE client_id = ?').bind(cid).first();
          if (last?.t && now - last.t < 5000) return json({ error: 'rate_limited' }, 429, cors);
        }
        if (player) {
          await env.DB.prepare('UPDATE players SET name = ?, updated_at = ? WHERE client_id = ?').bind(name, now, cid).run();
        } else {
          await env.DB.prepare('INSERT INTO players (client_id, key_hash, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(cid, keyHash, name, now, now).run();
        }
        if (!run) return json({ ok: true, name }, 200, cors);
        const { board, result, time, score, stars, lang } = run;
        const ins = await env.DB.prepare(
          'INSERT INTO scores (board, client_id, result, score, stars, time_s, lang, created_at, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
          .bind(board, cid, result, score, stars, Math.round(time * 10) / 10, lang, now, ipHash)
          .run();
        const view = await boardView(env.DB, board, cid, clampInt(body.limit, 1, 50, 10));
        // rank of this run among every player's best (other players only)
        const better = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM (SELECT client_id, MAX(score) AS s FROM scores WHERE board = ? AND client_id <> ? GROUP BY client_id) WHERE s > ?`,
        )
          .bind(board, cid, score)
          .first();
        return json({ ...view, entry: { id: ins.meta?.last_row_id ?? null, rank: (better?.n || 0) + 1, score, result, stars, time } }, 200, cors);
      }
      return json({ error: 'not_found' }, 404, cors);
    } catch (e) {
      return json({ error: 'server', detail: String((e && e.message) || e).slice(0, 200) }, 500, cors);
    }
  },

  /** Daily cron (deploy.sh): diagnostics are kept for 90 days. */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(env.DB.prepare('DELETE FROM telemetry WHERE ts < ?').bind(Date.now() - TM_RETENTION_MS).run());
  },
};

// ───────────────────────────────────────────────────────────── diagnostics

/**
 * POST /v1/t — answers 204 at once and stores the batch afterwards (ctx.waitUntil). Requests must come from
 * the game's own origin (a missing Origin is refused too). Unknown kinds and fields are dropped; events over
 * the rate limits (per daily IP hash per hour, per session in total) are dropped silently.
 */
async function telemetry(req, env, ctx, origin, cors) {
  if (req.method !== 'POST') return json({ error: 'method' }, 405, { ...cors, Allow: 'POST, OPTIONS' });
  if (!origin || !ORIGINS.some((r) => r.test(origin))) return json({ error: 'origin' }, 403, cors);
  const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'text/plain' && type !== 'application/json') return json({ error: 'content_type' }, 415, cors);
  const text = await readLimited(req, TM_MAX_BODY);
  if (text === null) return json({ error: 'too_large' }, 413, cors);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_json' }, 400, cors);
  }
  const now = Date.now();
  const batch = tmBatch(body, req, now);
  if (!batch) return json({ error: 'bad_batch' }, 400, cors);
  if (batch.events.length) {
    ctx.waitUntil(
      tmStore(env.DB, batch, await dailyIpHash(req), now).catch((e) => console.error('telemetry insert', String((e && e.message) || e))),
    );
  }
  return new Response(null, { status: 204, headers: { ...cors, 'Cache-Control': 'no-store' } });
}

function tmBatch(b, req, now) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const session = typeof b.s === 'string' ? b.s : '';
  if (!TM_SESSION_RE.test(session) || !Array.isArray(b.events) || b.events.length > TM_MAX_EVENTS) return null;
  const events = [];
  for (const e of b.events) {
    const ev = tmEvent(e, now);
    if (ev) events.push(ev);
  }
  const page = typeof b.page === 'string' && b.page.startsWith('/') ? clip(b.page.split(/[?#]/)[0], 200) : null;
  const lang = typeof b.lang === 'string' && TM_LANG_RE.test(b.lang) ? b.lang.slice(0, 16) : null;
  const app = typeof b.app === 'string' ? clip(b.app.replace(/[^\w.+-]/g, ''), 40) : null;
  const country = req.cf && typeof req.cf.country === 'string' && /^[A-Z0-9]{2}$/.test(req.cf.country) ? req.cf.country : null;
  return {
    session,
    events,
    app: app || null,
    page,
    lang,
    // the request header is what the browser really sent; the body copy only fills in when it is missing
    ua: clip(req.headers.get('User-Agent') || (typeof b.ua === 'string' ? b.ua : ''), 512) || null,
    uach: jsonBlob(b.uach) ?? jsonBlob(lowEntropyHints(req)),
    device: jsonBlob(b.device),
    country,
  };
}

function tmEvent(e, now) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (typeof e.kind !== 'string' || !TM_KINDS.has(e.kind)) return null;
  const ts = Number(e.ts);
  return {
    kind: e.kind,
    seq: clampInt(e.seq, 0, 1e6, null),
    client_ts: Number.isFinite(ts) && ts > now - 400 * 86400e3 && ts < now + 86400e3 ? Math.round(ts) : null,
    message: clip(e.message, 600),
    stack: clip(e.stack, 4000),
    src: clip(e.src, 300),
    extra: jsonBlob(e.extra),
  };
}

async function tmStore(db, b, ipHash, now) {
  const [ip, ses] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM telemetry WHERE ip_hash = ? AND ts > ?').bind(ipHash, now - 3600e3),
    db.prepare('SELECT COUNT(*) AS n FROM telemetry WHERE session = ?').bind(b.session),
  ]);
  const room = Math.min(TM_PER_IP_HOUR - (ip.results[0]?.n || 0), TM_PER_SESSION - (ses.results[0]?.n || 0));
  if (room <= 0) return;
  const ins = db.prepare(
    `INSERT INTO telemetry (ts, client_ts, session, seq, kind, message, stack, src, app_version, page, lang, ua, uach, device, extra, country, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  await db.batch(
    b.events
      .slice(0, room)
      .map((e) =>
        ins.bind(now, e.client_ts, b.session, e.seq, e.kind, e.message, e.stack, e.src, b.app, b.page, b.lang, b.ua, b.uach, b.device, e.extra, b.country, ipHash),
      ),
  );
}

/**
 * POST /v1/reports — W3C Reporting API v1 endpoint (`Content-Type: application/reports+json` or JSON).
 * Receives out-of-process browser CrashReports (including `body.crash_report_api` from `window.crashReport`
 * and `body.stack` from `Document-Policy: include-js-call-stacks-in-crash-reports`) plus interventions,
 * deprecations, CSP and COEP reports. Browser crash reports frequently omit `Origin` (or send `Origin: null`),
 * so every report's `url` origin is validated against REPORT_ORIGINS instead of requiring an Origin header.
 */
async function reportsEndpoint(req, env, ctx, origin, cors) {
  if (req.method !== 'POST') return json({ error: 'method' }, 405, { ...cors, Allow: 'POST, OPTIONS' });
  const rCors = REPORT_ORIGINS.some((r) => r.test(origin)) ? { ...cors, 'Access-Control-Allow-Origin': origin } : cors;
  if (origin && origin !== 'null' && !REPORT_ORIGINS.some((r) => r.test(origin))) return json({ error: 'origin' }, 403, rCors);
  const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/reports+json' && type !== 'application/json' && type !== 'text/plain') {
    return json({ error: 'content_type' }, 415, rCors);
  }
  const text = await readLimited(req, TM_MAX_BODY);
  if (text === null) return json({ error: 'too_large' }, 413, rCors);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_json' }, 400, rCors);
  }
  const now = Date.now();
  const ipHash = await dailyIpHash(req);
  const parsed = parseReportingBatch(body, req, ipHash, now);
  if (parsed === null) return json({ error: 'bad_reports' }, 400, rCors);
  if (parsed.rejected && !parsed.rows.length) return json({ error: 'origin' }, 403, rCors);
  if (parsed.rows.length) {
    ctx.waitUntil(
      tmStoreReports(env.DB, parsed.rows, ipHash, now).catch((e) => console.error('reports insert', String((e && e.message) || e))),
    );
  }
  return new Response(null, { status: 204, headers: { ...rCors, 'Cache-Control': 'no-store' } });
}

/**
 * Parse and validate a W3C Reporting API payload (array of reports or a single report object).
 * Exported so unit tests can verify validation, CrashReportContext extraction, and origin checks.
 */
export function parseReportingBatch(payload, req, ipHash, now) {
  const list = Array.isArray(payload) ? payload : payload && typeof payload === 'object' ? [payload] : null;
  if (!list || list.length === 0 || list.length > TM_MAX_EVENTS) return null;
  const country = req.cf && typeof req.cf.country === 'string' && /^[A-Z0-9]{2}$/.test(req.cf.country) ? req.cf.country : null;
  const reqUa = req.headers.get('User-Agent') || '';
  const uach = jsonBlob(lowEntropyHints(req));
  const fallbackSession = 'rep_' + String(ipHash || 'anon').slice(0, 12) + '_' + Math.floor(now / 3600e3).toString(36);
  const rows = [];
  let rejected = 0;

  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let parsedUrl;
    try {
      parsedUrl = new URL(typeof item.url === 'string' ? item.url : '');
    } catch {
      rejected++;
      continue;
    }
    if (!REPORT_ORIGINS.some((r) => r.test(parsedUrl.origin))) {
      rejected++;
      continue;
    }
    const rType = clip(item.type, 40) || 'unknown';
    const kind = rType === 'crash' ? 'crash_report' : 'report';
    const rb = item.body && typeof item.body === 'object' && !Array.isArray(item.body) ? item.body : {};
    const cra = rb.crash_report_api && typeof rb.crash_report_api === 'object' && !Array.isArray(rb.crash_report_api) ? rb.crash_report_api : null;

    const session = cra && typeof cra.session === 'string' && TM_SESSION_RE.test(cra.session) ? cra.session : fallbackSession;
    const app = cra && typeof cra.app === 'string' ? clip(cra.app.replace(/[^\w.+-]/g, ''), 40) : null;
    const page = clip(parsedUrl.pathname, 200);
    const ua = clip(reqUa || (typeof item.user_agent === 'string' ? item.user_agent : ''), 512);
    const age = typeof item.age === 'number' && Number.isFinite(item.age) && item.age >= 0 && item.age < 7 * 86400e3 ? Math.round(item.age) : null;
    const client_ts = age !== null ? Math.round(now - age) : now;
    const stack = clip(rb.stack, 4000);

    let message;
    if (rType === 'crash') {
      const reason = clip(rb.reason, 40);
      const vis = clip(rb.visibility_state, 20);
      const phase = clip(cra?.phase ?? cra?.state, 40);
      const renderer = clip(cra?.renderer, 20);
      const lastLoaf = clip(cra?.lastLoaf, 120);
      const parts = [
        `CrashReport${reason ? ` (${reason})` : ''}`,
        vis,
        phase,
        renderer,
        lastLoaf ? `loaf: ${lastLoaf}` : null,
      ].filter(Boolean);
      message = clip(parts.join(' · '), 600);
    } else {
      const id = clip(rb.id ?? rb.effectiveDirective ?? rb.featureId ?? rb.reason, 80);
      const detail = clip(rb.message ?? rb.blockedURL ?? rb.reason, 400);
      message = clip(`[${rType}]${id ? ` ${id}:` : ''}${detail ? ` ${detail}` : ''}`, 600);
    }

    let src = page;
    if (typeof rb.sourceFile === 'string' && rb.sourceFile) {
      let sf = rb.sourceFile;
      try {
        const u = new URL(sf, parsedUrl.origin);
        sf = u.origin === parsedUrl.origin ? u.pathname : u.origin + u.pathname;
      } catch {
        /* keep */
      }
      const line = typeof rb.lineNumber === 'number' && Number.isFinite(rb.lineNumber) ? `:${Math.round(rb.lineNumber)}` : '';
      const col = typeof rb.columnNumber === 'number' && Number.isFinite(rb.columnNumber) ? `:${Math.round(rb.columnNumber)}` : '';
      src = clip(`${sf}${line}${col}`, 300);
    }

    const bodyRest = {};
    for (const [k, v] of Object.entries(rb)) {
      if (k === 'stack' || k === 'crash_report_api') continue;
      bodyRest[k] = v;
    }

    const device =
      cra && (cra.gpu || cra.renderer)
        ? jsonBlob({
            renderer: cra.renderer,
            adapter: cra.gpu ? { description: cra.gpu } : undefined,
          })
        : null;

    const extra = jsonBlob({
      reportType: rType,
      age,
      reason: rb.reason,
      is_top_level: rb.is_top_level,
      visibility_state: rb.visibility_state,
      crash_report_api: cra,
      body: Object.keys(bodyRest).length ? bodyRest : undefined,
    });

    rows.push({
      session,
      client_ts,
      kind,
      message,
      stack,
      src,
      app,
      page,
      ua,
      uach,
      device,
      extra,
      country,
    });
  }
  return { rows, rejected };
}

async function tmStoreReports(db, rows, ipHash, now) {
  const ip = await db.prepare('SELECT COUNT(*) AS n FROM telemetry WHERE ip_hash = ? AND ts > ?').bind(ipHash, now - 3600e3).first();
  let ipRoom = TM_PER_IP_HOUR - (ip?.n || 0);
  if (ipRoom <= 0) return;

  const sessions = [...new Set(rows.map((r) => r.session))];
  const sesCounts = new Map();
  const sesRes = await db.batch(sessions.map((s) => db.prepare('SELECT COUNT(*) AS n FROM telemetry WHERE session = ?').bind(s)));
  for (let i = 0; i < sessions.length; i++) sesCounts.set(sessions[i], sesRes[i].results[0]?.n || 0);

  const ins = db.prepare(
    `INSERT INTO telemetry (ts, client_ts, session, seq, kind, message, stack, src, app_version, page, lang, ua, uach, device, extra, country, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmts = [];
  for (const r of rows) {
    if (ipRoom <= 0) break;
    const sc = sesCounts.get(r.session) || 0;
    if (sc >= TM_PER_SESSION) continue;
    sesCounts.set(r.session, sc + 1);
    ipRoom--;
    stmts.push(ins.bind(now, r.client_ts, r.session, null, r.kind, r.message, r.stack, r.src, r.app, r.page, null, r.ua, r.uach, r.device, r.extra, r.country, ipHash));
  }
  if (stmts.length) await db.batch(stmts);
}

/** Chromium's low-entropy client hints (sent on every request) — used when the page sent no uach. */
function lowEntropyHints(req) {
  const brands = req.headers.get('Sec-CH-UA');
  if (!brands) return null;
  return { brands, mobile: req.headers.get('Sec-CH-UA-Mobile') === '?1', platform: (req.headers.get('Sec-CH-UA-Platform') || '').replace(/"/g, '') };
}

/** Plain-text field: string only, NUL-free, clipped without splitting a surrogate pair. */
function clip(v, max) {
  if (typeof v !== 'string') return null;
  let s = v.replace(/\u0000/g, '');
  if (s.length > max) {
    s = s.slice(0, max);
    if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
  }
  return s.length ? s : null;
}

/** Re-serialize a client JSON object: bounded depth / keys / array and string lengths, finite numbers only. */
function cleanJson(v, depth) {
  if (v === null) return null;
  if (typeof v === 'string') return clip(v, 300) ?? '';
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'object' || depth >= 4) return undefined;
  if (Array.isArray(v)) return v.slice(0, 24).map((x) => cleanJson(x, depth + 1) ?? null);
  const out = {};
  let n = 0;
  for (const k of Object.keys(v)) {
    if (n >= 48) break;
    const key = k.replace(/[^\w.$-]/g, '_').slice(0, 40);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const c = cleanJson(v[k], depth + 1);
    if (c === undefined) continue;
    out[key] = c;
    n++;
  }
  return out;
}

/** A JSON object column (≤ 4 KB), or null. Oversized blobs keep their first part as a string. */
function jsonBlob(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const s = JSON.stringify(cleanJson(v, 0));
  if (s.length <= 4096) return s;
  let cut = 3800;
  let out;
  do {
    out = JSON.stringify({ _truncated: true, _json: s.slice(0, cut) });
    cut = Math.floor(cut * 0.7);
  } while (out.length > 4096);
  return out;
}

/** Request body as text, or null when it is larger than `max` bytes (checked while streaming). */
async function readLimited(req, max) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > max) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Salted, daily-rotating hash of the client IP (rate limits only; the address itself is never stored). */
function dailyIpHash(req) {
  return sha256(PEPPER + ':' + (req.headers.get('CF-Connecting-IP') || '') + ':' + new Date().toISOString().slice(0, 10));
}

async function boardView(db, board, cid, limit) {
  const best = `WITH best AS (
      SELECT s.client_id, s.result, s.score, s.stars, s.time_s, s.created_at,
             ROW_NUMBER() OVER (PARTITION BY s.client_id ORDER BY s.score DESC, s.time_s ASC, s.id ASC) AS rn
      FROM scores s WHERE s.board = ?)
    SELECT b.client_id, p.name, b.result, b.score, b.stars, b.time_s, b.created_at
    FROM best b JOIN players p ON p.client_id = b.client_id
    WHERE b.rn = 1`;
  const top = await db.prepare(best + ' ORDER BY b.score DESC, b.time_s ASC, b.created_at ASC LIMIT ?').bind(board, limit).all();
  const total = await db.prepare('SELECT COUNT(DISTINCT client_id) AS n FROM scores WHERE board = ?').bind(board).first();
  const rows = (top.results || []).map((r, i) => row(r, i + 1, cid));
  let you = null;
  if (cid) {
    const mine = await db.prepare(best + ' AND b.client_id = ?').bind(board, cid).first();
    if (mine) {
      const ahead = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM (${best}) x WHERE x.score > ? OR (x.score = ? AND x.time_s < ?) OR (x.score = ? AND x.time_s = ? AND x.created_at < ?)`,
        )
        .bind(board, mine.score, mine.score, mine.time_s, mine.score, mine.time_s, mine.created_at)
        .first();
      you = row(mine, (ahead?.n || 0) + 1, cid);
    }
  }
  return { board, total: total?.n || 0, top: rows, you };
}

function row(r, rank, cid) {
  return {
    rank,
    name: r.name,
    result: r.result,
    score: r.score,
    stars: r.stars,
    time: r.time_s,
    date: r.created_at,
    you: !!cid && r.client_id === cid,
  };
}

/** Generous upper bound on what a run of this length can score (kills + damage + victory bonuses). */
function plausibleMax(time, result) {
  const combat = 400 * time + 20000;
  const bonus = result === 'victory' ? 1500 + 600 * 3 + 2000 + 4 * 36000 : 0;
  return Math.round(combat * 1.2 + bonus);
}

function cleanName(v) {
  let s = String(v ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cps = Array.from(s);
  if (cps.length > 16) s = cps.slice(0, 16).join('');
  return s.length ? s : null;
}

function clampInt(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

async function readJson(req) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function corsHeaders(origin) {
  const ok = ORIGINS.some((r) => r.test(origin));
  return {
    'Access-Control-Allow-Origin': ok ? origin : 'https://github30.github.io',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}
