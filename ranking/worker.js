/**
 * STEELWAKE ranking API — Cloudflare Worker + D1.
 *
 *   GET  /v1/health
 *   GET  /v1/board/:board?cid=<uuid>&limit=20      leaderboard (best score per player)
 *   POST /v1/score   {cid,key,name,board,result,score,stars,time,lang,v}
 *   POST /v1/name    {cid,key,name}
 *
 * Boards: c1…c12 (campaign stages), s0…s4 (skirmish difficulties).
 * A player is a random client id (public inside the game only, never returned) plus a secret key whose
 * SHA-256 is stored on first use; later writes must present the same key, so nobody can post under
 * (or rename) someone else's entry. No IP addresses are stored, only a salted daily hash for rate limits.
 */

const ORIGINS = [/^https:\/\/github30\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const BOARD_RE = /^(c([1-9]|1[0-2])|s[0-4])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const MAX_BODY = 2048;
const PEPPER = 'steelwake-ranking-v1';

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && path === '/v1/health') return json({ ok: true }, 200, cors);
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
        const ipHash = await sha256(PEPPER + ':' + (req.headers.get('CF-Connecting-IP') || '') + ':' + new Date().toISOString().slice(0, 10));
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
};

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
