/**
 * Lighthouse audit of the built site, mobile + desktop, served exactly like GitHub Pages (scripts/serve.mjs).
 *
 *   SITE_URL=http://127.0.0.1:4186/opus55-bnw/ npm run build      (canonical URLs on the audited origin)
 *   npx tsx scripts/lighthouse.ts [--port=4186] [--dir=dist] [--base=/opus55-bnw/]
 *        [--pages=/opus55-bnw/,/opus55-bnw/ja/] [--form=mobile,desktop] [--runs=1] [--out=lighthouse-reports]
 *
 * Prints every category score (incl. Agentic Browsing) and each audit that is not passing, saves HTML + JSON
 * reports to --out, and exits with code 1 when any category scores below 100.
 * Chrome: $CHROME_PATH, else the Playwright build in /opt/pw-browsers.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as chromeLauncher from 'chrome-launcher';
import lighthouse, { desktopConfig } from 'lighthouse';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? 'true'] : [a, 'true'];
  }),
);
const PORT = Number(ARGS.port ?? 4186);
const DIR = resolve(ROOT, ARGS.dir ?? 'dist');
const BASE = ARGS.base ?? '/opus55-bnw/';
const PAGES = (ARGS.pages ?? `${BASE},${BASE}ja/`).split(',').filter(Boolean);
const FORMS = (ARGS.form ?? 'mobile,desktop').split(',').filter((f) => f === 'mobile' || f === 'desktop') as ('mobile' | 'desktop')[];
const RUNS = Math.max(1, Number(ARGS.runs ?? 1));
const OUT = resolve(ROOT, ARGS.out ?? 'lighthouse-reports');
const CHROME =
  process.env.CHROME_PATH ??
  ['/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', '/opt/pw-browsers/chromium/chrome-linux64/chrome'].find((p) => existsSync(p));
const ORIGIN = `http://127.0.0.1:${PORT}`;
const METRICS = ['first-contentful-paint', 'largest-contentful-paint', 'total-blocking-time', 'cumulative-layout-shift', 'speed-index'];

async function reachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function startServer(): Promise<ChildProcess | null> {
  if (await reachable(`${ORIGIN}${BASE}`)) {
    console.log(`[lighthouse] reusing the server already listening on ${ORIGIN}`);
    return null;
  }
  if (!existsSync(join(DIR, 'index.html'))) throw new Error(`${DIR}/index.html not found — build first`);
  const child = spawn(process.execPath, ['scripts/serve.mjs', `--port=${PORT}`, `--dir=${DIR}`, `--base=${BASE}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('static server did not start')), 15_000);
    child.stdout?.on('data', (d: Buffer) => {
      if (String(d).includes('serving')) {
        clearTimeout(timer);
        ok();
      }
    });
    child.on('exit', (code) => fail(new Error(`static server exited with ${code}`)));
  });
  return child;
}

interface Row {
  page: string;
  form: string;
  run: number;
  scores: Record<string, number | null>;
}

async function audit(page: string, form: 'mobile' | 'desktop', run: number): Promise<Row> {
  const chrome = await chromeLauncher.launch({
    chromePath: CHROME,
    chromeFlags: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const result = await lighthouse(
      ORIGIN + page,
      { port: chrome.port, output: ['html', 'json'], logLevel: 'error' },
      form === 'desktop' ? desktopConfig : undefined,
    );
    if (!result) throw new Error('no result');
    const { lhr } = result;
    const slug = page.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-') || 'root';
    mkdirSync(OUT, { recursive: true });
    const reports = Array.isArray(result.report) ? result.report : [result.report];
    writeFileSync(join(OUT, `${slug}-${form}${RUNS > 1 ? `-${run}` : ''}.html`), reports[0]);
    writeFileSync(join(OUT, `${slug}-${form}${RUNS > 1 ? `-${run}` : ''}.json`), reports[1] ?? JSON.stringify(lhr));

    const scores: Record<string, number | null> = {};
    const lines: string[] = [];
    for (const [id, cat] of Object.entries(lhr.categories)) {
      scores[id] = cat.score === null ? null : Math.round(cat.score * 100);
      for (const ref of cat.auditRefs) {
        const a = lhr.audits[ref.id];
        if (!a || a.score === null || a.score >= 1) continue;
        if (['notApplicable', 'informative', 'manual'].includes(a.scoreDisplayMode)) continue;
        if (ref.weight === 0 && a.score >= 0.9) continue;
        lines.push(`    ${ref.weight ? '✗' : '·'} [${id}] ${ref.id} (${Math.round(a.score * 100)})${a.displayValue ? ` — ${a.displayValue}` : ''}: ${a.title}`);
      }
    }
    const m = METRICS.map((k) => `${k.split('-').map((w) => w[0].toUpperCase()).join('')} ${lhr.audits[k]?.displayValue ?? '?'}`).join('  ');
    console.log(
      `\n${page}  ${form}${RUNS > 1 ? ` #${run}` : ''}\n  ` +
        Object.entries(scores)
          .map(([k, v]) => `${k} ${v ?? 'n/a'}`)
          .join('  ·  ') +
        `\n  ${m}`,
    );
    if (lines.length) console.log([...new Set(lines)].join('\n'));
    return { page, form, run, scores };
  } finally {
    await chrome.kill();
  }
}

async function main(): Promise<void> {
  if (!CHROME) throw new Error('Chrome not found: set CHROME_PATH');
  const server = await startServer();
  const rows: Row[] = [];
  try {
    for (const page of PAGES) for (const form of FORMS) for (let run = 1; run <= RUNS; run++) rows.push(await audit(page, form, run));
  } finally {
    server?.kill();
  }
  const below = rows.flatMap((r) => Object.entries(r.scores).filter(([, v]) => v !== null && v < 100).map(([k, v]) => `${r.page} ${r.form} #${r.run}: ${k} ${v}`));
  console.log(`\n[lighthouse] ${rows.length} runs — reports in ${OUT}`);
  if (below.length) {
    console.log(`[lighthouse] below 100:\n  ${below.join('\n  ')}`);
    process.exitCode = 1;
  } else console.log('[lighthouse] every category scored 100');
}

main().catch((err) => {
  console.error('[lighthouse] failed:', err);
  process.exit(1);
});
