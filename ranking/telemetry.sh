#!/usr/bin/env bash
# Read-only queries over the diagnostics table (POST /v1/t → D1 `telemetry`) via the Cloudflare REST API.
# Same credentials as deploy.sh, from the environment only:
#   CLOUDFLARE_API_TOKEN, or CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL; optional CLOUDFLARE_ACCOUNT_ID.
#
#   bash ranking/telemetry.sh summary [hours=24]   counts by kind, top 20 errors (hits, sessions, first/last
#                                                  seen, top browser), crashes, WebGPU availability, GPUs, perf
#   bash ranking/telemetry.sh recent [n=30]        newest events
#   bash ranking/telemetry.sh session <id>         every event of one page load (+ its device / UA details)
#   bash ranking/telemetry.sh sql "SELECT …"       any read-only query (SELECT / WITH only)
#
# Times are UTC. Nothing here writes to the database.
set -euo pipefail
exec python3 - "$@" <<'PY'
import json, os, re, subprocess, sys, time
from collections import Counter, defaultdict

API = 'https://api.cloudflare.com/client/v4'
NAME = 'steelwake-ranking'
if os.environ.get('CLOUDFLARE_API_TOKEN'):
    AUTH = ['-H', 'Authorization: Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']]
elif os.environ.get('CLOUDFLARE_API_KEY') and os.environ.get('CLOUDFLARE_EMAIL'):
    AUTH = ['-H', 'X-Auth-Email: ' + os.environ['CLOUDFLARE_EMAIL'], '-H', 'X-Auth-Key: ' + os.environ['CLOUDFLARE_API_KEY']]
else:
    sys.exit('set CLOUDFLARE_API_TOKEN, or CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL')


def cf(path, body=None):
    args = ['curl', '-sS', *AUTH, API + path]
    if body is not None:
        args += ['-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', '@-']
    out = subprocess.run(args, input=None if body is None else json.dumps(body), capture_output=True, text=True)
    if out.returncode:
        sys.exit('curl failed: ' + out.stderr.strip())
    d = json.loads(out.stdout)
    if not d.get('success'):
        sys.exit('API error: ' + json.dumps(d.get('errors'))[:500])
    return d['result']


ACC = os.environ.get('CLOUDFLARE_ACCOUNT_ID') or cf('/accounts')[0]['id']
DB = next((x['uuid'] for x in cf(f'/accounts/{ACC}/d1/database?name={NAME}') if x['name'] == NAME), None) or sys.exit('database not found')


def q(sql, *params):
    """Rows as dicts (column order kept)."""
    r = cf(f'/accounts/{ACC}/d1/database/{DB}/raw', {'sql': sql, 'params': list(params)})[0]['results']
    cols = r.get('columns', [])
    return cols, [dict(zip(cols, row)) for row in r.get('rows', [])]


def when(ms):
    return time.strftime('%m-%d %H:%M:%S', time.gmtime(ms / 1000)) if isinstance(ms, (int, float)) else ''


def short(s, n):
    s = '' if s is None else str(s).replace('\n', ' ⏎ ')
    return s if len(s) <= n else s[: n - 1] + '…'


def table(cols, rows, widths=None):
    if not rows:
        print('  (none)')
        return
    widths = widths or {}
    cells = [[short(r.get(c), widths.get(c, 60)) for c in cols] for r in rows]
    w = [max(len(c), *(len(x[i]) for x in cells)) for i, c in enumerate(cols)]
    print('  ' + '  '.join(c.ljust(w[i]) for i, c in enumerate(cols)))
    print('  ' + '  '.join('-' * w[i] for i in range(len(cols))))
    for x in cells:
        print('  ' + '  '.join(v.ljust(w[i]) for i, v in enumerate(x)))


def browser(ua):
    """'Chrome 131 / Android 10' from a User-Agent string."""
    if not ua:
        return '?'
    name = '?'
    for pat, label in [
        (r'EdgA?/(\d+)|EdgiOS/(\d+)', 'Edge'),
        (r'SamsungBrowser/(\d+)', 'Samsung'),
        (r'OPR/(\d+)', 'Opera'),
        (r'Firefox/(\d+)|FxiOS/(\d+)', 'Firefox'),
        (r'CriOS/(\d+)', 'Chrome'),
        (r'Chrome/(\d+)', 'Chrome'),
        (r'Version/(\d+(?:\.\d+)?).*Safari', 'Safari'),
    ]:
        m = re.search(pat, ua)
        if m:
            name = f'{label} {next(g for g in m.groups() if g)}'
            break
    if m := re.search(r'(?:iPhone|iPad|CPU) OS (\d+)', ua):
        os_ = f'iOS {m.group(1)}'
    elif m := re.search(r'Android (\d+)', ua):
        os_ = f'Android {m.group(1)}'
    elif 'Windows' in ua:
        os_ = 'Windows'
    elif 'Mac OS X' in ua:
        os_ = 'macOS'
    elif 'CrOS' in ua:
        os_ = 'ChromeOS'
    elif 'Linux' in ua:
        os_ = 'Linux'
    else:
        os_ = '?'
    return f'{name} / {os_}'


ERROR_KINDS = ('error', 'unhandledrejection', 'resource', 'chunk_load', 'boot_fail', 'gpu_error', 'gpu_lost', 'webgl_lost', 'sw_error', 'loaf', 'report', 'crash_report', 'warn')


def summary(hours):
    since = int(time.time() * 1000 - hours * 3600e3)
    print(f'== diagnostics, last {hours:g} h (since {when(since)} UTC)\n')
    _, tot = q('SELECT COUNT(*) AS events, COUNT(DISTINCT session) AS sessions FROM telemetry WHERE ts > ?', since)
    print(f"events {tot[0]['events']}, sessions {tot[0]['sessions']}\n")

    print('-- by kind')
    cols, rows = q(
        'SELECT kind, COUNT(*) AS events, COUNT(DISTINCT session) AS sessions, '
        "SUM(COALESCE(json_extract(extra, '$.count'), 1)) AS hits FROM telemetry WHERE ts > ? GROUP BY kind ORDER BY events DESC",
        since,
    )
    table(cols, rows)

    print('\n-- top 20 errors (hits = occurrences incl. de-duplicated repeats)')
    marks = ','.join('?' * len(ERROR_KINDS))
    _, raw = q(
        f"SELECT kind, message, ua, COUNT(*) AS n, SUM(COALESCE(json_extract(extra, '$.count'), 1)) AS hits, "
        f'COUNT(DISTINCT session) AS sessions, MIN(ts) AS first, MAX(ts) AS last FROM telemetry '
        f'WHERE ts > ? AND kind IN ({marks}) GROUP BY kind, message, ua',
        since,
        *ERROR_KINDS,
    )
    agg = defaultdict(lambda: {'hits': 0, 'sessions': 0, 'first': None, 'last': None, 'browsers': Counter()})
    for r in raw:
        a = agg[(r['kind'], r['message'])]
        a['hits'] += r['hits'] or 0
        a['sessions'] += r['sessions'] or 0
        a['first'] = min(x for x in (a['first'], r['first']) if x is not None)
        a['last'] = max(x for x in (a['last'], r['last']) if x is not None)
        a['browsers'][browser(r['ua'])] += r['hits'] or 0
    top = sorted(agg.items(), key=lambda kv: -kv[1]['hits'])[:20]
    rows = []
    for (kind, msg), a in top:
        b, n = a['browsers'].most_common(1)[0]
        rows.append({
            'kind': kind, 'hits': a['hits'], 'sess': a['sessions'], 'first': when(a['first']), 'last': when(a['last']),
            'top browser': f"{b} ({round(100 * n / max(1, a['hits']))}%)", 'message': msg,
        })
    table(['kind', 'hits', 'sess', 'first', 'last', 'top browser', 'message'], rows, {'message': 90, 'top browser': 34})

    print('\n-- crashes (unclean_exit: the game page died while visible; reported on the next visit)')
    cols, rows = q(
        "SELECT COUNT(*) AS crashes, COUNT(DISTINCT json_extract(extra, '$.crashed')) AS crashed_sessions, "
        "ROUND(AVG(json_extract(extra, '$.heapMB')), 1) AS avg_heap_mb FROM telemetry WHERE kind = 'unclean_exit' AND ts > ?",
        since,
    )
    table(cols, rows)
    _, crash = q("SELECT ua, extra FROM telemetry WHERE kind = 'unclean_exit' AND ts > ?", since)
    if crash:
        c = Counter(browser(r['ua']) for r in crash)
        print('  by browser: ' + ', '.join(f'{k} ×{v}' for k, v in c.most_common(8)))
        st = Counter(str((json.loads(r['extra'] or '{}')).get('stage', '?')) for r in crash)
        print('  by stage:   ' + ', '.join(f'{k} ×{v}' for k, v in st.most_common(8)))

    print('\n-- WebGPU availability (session_start)')
    cols, rows = q(
        "SELECT COUNT(*) AS sessions, SUM(json_extract(device, '$.webgpu') = 1) AS has_navigator_gpu, "
        "SUM(json_type(device, '$.adapter') = 'object') AS got_adapter, "
        "ROUND(100.0 * SUM(json_type(device, '$.adapter') = 'object') / MAX(COUNT(*), 1), 1) AS adapter_pct "
        "FROM telemetry WHERE kind = 'session_start' AND ts > ?",
        since,
    )
    table(cols, rows)

    print('\n-- browsers and GPUs (session_start)')
    _, ss = q("SELECT ua, device FROM telemetry WHERE kind = 'session_start' AND ts > ?", since)
    bc = Counter(browser(r['ua']) for r in ss)
    print('  browsers: ' + (', '.join(f'{k} ×{v}' for k, v in bc.most_common(10)) or '(none)'))
    gc = Counter()
    for r in ss:
        d = json.loads(r['device'] or '{}')
        gl = d.get('webgl') or {}
        ad = d.get('adapter') or {}
        gc[gl.get('renderer') or ad.get('description') or ad.get('vendor') or '?'] += 1
    for k, v in gc.most_common(10):
        print(f'  {v:>4} × {short(k, 100)}')

    print('\n-- frame rate (perf samples while playing)')
    cols, rows = q(
        "SELECT json_extract(extra, '$.quality') AS quality, COUNT(*) AS samples, COUNT(DISTINCT session) AS sessions, "
        "ROUND(AVG(json_extract(extra, '$.fps')), 1) AS avg_fps, ROUND(MIN(json_extract(extra, '$.fps')), 1) AS min_fps, "
        "ROUND(AVG(json_extract(extra, '$.slowPct')), 1) AS avg_slow_pct, ROUND(AVG(json_extract(extra, '$.scale')), 2) AS avg_scale "
        "FROM telemetry WHERE kind = 'perf' AND ts > ? GROUP BY quality ORDER BY samples DESC",
        since,
    )
    table(cols, rows)


def recent(n):
    cols, rows = q(
        'SELECT id, ts, kind, session, message, src, app_version, page, country, ua FROM telemetry ORDER BY id DESC LIMIT ?', n
    )
    for r in rows:
        r['time'] = when(r['ts'])
        r['browser'] = browser(r['ua'])
    table(['id', 'time', 'kind', 'session', 'browser', 'country', 'app_version', 'page', 'message'], rows, {'message': 80})


def session(sid):
    cols, rows = q('SELECT * FROM telemetry WHERE session = ? ORDER BY seq, id', sid)
    if not rows:
        print('no events for session ' + sid)
        return
    f = rows[0]
    print(f"session {sid}: {len(rows)} events, app {f['app_version']}, page {f['page']}, lang {f['lang']}, country {f['country']}")
    print(f"UA      {f['ua']}  ({browser(f['ua'])})")
    for key in ('uach', 'device'):
        v = next((r[key] for r in rows if r[key]), None)
        if v:
            print(f'{key:<7} ' + json.dumps(json.loads(v), ensure_ascii=False, indent=2).replace('\n', '\n        '))
    for r in rows:
        print(f"\n#{r['seq']} {when(r['ts'])}  {r['kind']}  {r['message'] or ''}")
        if r['src']:
            print('   src   ' + r['src'])
        if r['extra']:
            print('   extra ' + json.dumps(json.loads(r['extra']), ensure_ascii=False))
        if r['stack']:
            print('   ' + r['stack'].replace('\n', '\n   '))


def sql(text):
    body = re.sub(r'--[^\n]*|/\*.*?\*/', ' ', text, flags=re.S).strip().rstrip(';').strip()
    if not re.match(r'(?is)^(select|with)\b', body) or ';' in body or re.search(
        r'(?i)\b(insert|update|delete|drop|alter|create|pragma|attach|detach|vacuum|reindex|replace\s+into)\b', body
    ):
        sys.exit('refused: only a single read-only SELECT / WITH … SELECT statement is allowed')
    cols, rows = q(body)
    table(cols, rows, {c: 120 for c in cols})
    print(f'\n({len(rows)} rows)')


args = sys.argv[1:]
cmd = args[0] if args else 'help'
if cmd == 'summary':
    summary(float(args[1]) if len(args) > 1 else 24)
elif cmd == 'recent':
    recent(int(args[1]) if len(args) > 1 else 30)
elif cmd == 'session' and len(args) > 1:
    session(args[1])
elif cmd == 'sql' and len(args) > 1:
    sql(args[1])
else:
    print('usage: bash ranking/telemetry.sh summary [hours] | recent [n] | session <id> | sql "SELECT …"')
    sys.exit(0 if cmd in ('help', '-h', '--help') else 2)
PY
