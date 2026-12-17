#!/usr/bin/env -S npx tsx
/**
 * STEELWAKE audio verification (numerical — we cannot listen in CI).
 *
 *   npx tsx scripts/audiotest.ts                 # starts Vite on :5188 if needed, runs the suite, prints a table
 *   npx tsx scripts/audiotest.ts --no-images     # skip PNG output
 *   npx tsx scripts/audiotest.ts --port=5188 --sr=44100
 *
 * Node has no Web Audio, so the suite (src/audio/testsuite.ts) runs inside headless Chromium on
 * dev/audio.html and renders through the real graph in OfflineAudioContexts. Checks: no NaN/Inf,
 * peak ≤ 0.98 after the limiter, loudness / duration inside each sound's design range, no DC offset,
 * no silence or dropouts, panning / distance / underwater muffling, music layers per intensity,
 * progression variety, ambience levels + crossfade, and a timed barrage (caps, stealing, cleanup).
 * Waveform + spectrogram PNGs are written to shots/audio-*.png. Exit code 1 on any failure.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// playwright is provided by the environment (global install, NODE_PATH), not package.json: minimal local types
interface PwMessage {
  type(): string;
  text(): string;
}
interface PwPage {
  on(ev: 'console', cb: (m: PwMessage) => void): void;
  on(ev: 'pageerror', cb: (e: Error) => void): void;
  goto(url: string, o?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForFunction(expr: string, arg?: unknown, o?: { timeout?: number }): Promise<unknown>;
  evaluate(expr: string): Promise<unknown>;
}
interface PwBrowser {
  newPage(o?: { viewport?: { width: number; height: number } }): Promise<PwPage>;
  close(): Promise<void>;
}
const { chromium } = require('playwright') as { chromium: { launch(o?: { args?: string[] }): Promise<PwBrowser> } };

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? 'true'] : [a, 'true'];
  }),
) as Record<string, string>;
const port = +(args.port ?? 5188);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const url = `http://127.0.0.1:${port}/dev/audio.html`;

async function reachable(): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureServer(): Promise<ChildProcess | null> {
  if (await reachable()) return null;
  console.log(`starting vite on :${port}…`);
  const child = spawn('npx', ['vite', '--port', String(port)], {
    cwd: root,
    env: { ...process.env, VITE_CACHE_DIR: 'node_modules/.vite-audio' },
    stdio: 'ignore',
    detached: true,
  });
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await reachable()) return child;
  }
  throw new Error('vite did not start');
}

type Stats = {
  peak: number;
  peakDb: number;
  rmsDb: number;
  maxShortRmsDb: number;
  activeDur: number;
  dc: number;
  centroid: number;
  balanceDb: number;
  nonFinite: number;
  longestGap: number;
};
type Row = { name: string; ok: boolean; issues: string[]; stats: Stats; scheduled?: number; renderMs: number; extra?: Record<string, number | string> };
type Report = {
  sampleRate: number;
  sounds: Row[];
  music: Row[];
  ambience: Row[];
  checks: { name: string; ok: boolean; detail: string }[];
  images: Record<string, string>;
  ok: boolean;
  totalMs: number;
  perf: { menu: number; battle: number; lite: number; barrage: number };
};

const pad = (s: string | number, n: number, left = false) => {
  const str = String(s);
  return left ? str.padEnd(n) : str.padStart(n);
};
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : String(x));

function table(title: string, rows: Row[]): void {
  console.log(`\n${title}`);
  console.log(
    `${pad('name', 18, true)}${pad('peak dBFS', 10)}${pad('loud dB', 9)}${pad('RMS dB', 8)}${pad('dur s', 7)}${pad('sched', 7)}${pad('DC', 9)}${pad('centroid', 9)}${pad('bal', 6)}${pad('ms', 7)}  status`,
  );
  for (const r of rows) {
    const s = r.stats;
    console.log(
      `${pad(r.name, 18, true)}${pad(f(s.peakDb), 10)}${pad(f(s.maxShortRmsDb), 9)}${pad(f(s.rmsDb), 8)}${pad(f(s.activeDur, 2), 7)}${pad(r.scheduled !== undefined ? f(r.scheduled, 2) : '-', 7)}${pad(s.dc.toExponential(1), 9)}${pad(Math.round(s.centroid), 9)}${pad(f(s.balanceDb), 6)}${pad(Math.round(r.renderMs), 7)}  ${r.ok ? 'ok' : 'FAIL: ' + r.issues.join('; ')}`,
    );
  }
}

(async () => {
  const server = await ensureServer();
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const errors: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('console', (m) => {
      const t = m.text();
      if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${t}`);
      else if (t.startsWith('[audiotest]')) process.stdout.write(`\r${t.padEnd(60)}`);
    });
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction('window.__ready === true', null, { timeout: 120000 });
    const sr = +(args.sr ?? 48000);
    const images = args['no-images'] !== 'true';
    // evaluated as a string: tsx/esbuild would inject helpers (__name) into a serialised function
    const report = (await page.evaluate(
      `window.__audioTest.run({ sampleRate: ${sr}, images: ${images}, onProgress: (m) => console.log('[audiotest] ' + m) })`,
    )) as Report;
    process.stdout.write('\r'.padEnd(62) + '\r');
    console.log(`STEELWAKE audio suite — ${report.sampleRate} Hz — ${(report.totalMs / 1000).toFixed(1)} s in Chromium`);
    table('SFX (one play each, centre, through compressor + limiter, master = 1)', report.sounds);
    table('Music (20 s at intensity 0 / 0.5 / 1)', report.music);
    for (const m of report.music) if (m.extra) console.log(`  ${m.name}: notes ${JSON.stringify(m.extra)}`);
    table('Ambience (12 s per preset)', report.ambience);
    console.log('\nChecks');
    for (const c of report.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'}  ${pad(c.name, 34, true)} ${c.detail}`);
    const pc = (x: number) => `${(x * 100).toFixed(1)} %`;
    console.log(
      `\nCPU (offline render time / real time ≈ audio-thread share of one core): menu ${pc(report.perf.menu)} · battle ${pc(report.perf.battle)} · lite battle ${pc(report.perf.lite)} · extreme barrage ${pc(report.perf.barrage)}`,
    );
    if (images) {
      const dir = join(root, 'shots');
      mkdirSync(dir, { recursive: true });
      for (const [name, dataUrl] of Object.entries(report.images)) {
        const file = join(dir, `${name}.png`);
        writeFileSync(file, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
        console.log(`wrote ${file}`);
      }
    }
    if (errors.length) {
      console.log('\nConsole errors / warnings:');
      for (const e of errors) console.log(`  ${e}`);
    }
    const ok = report.ok && errors.length === 0;
    console.log(`\n${ok ? 'ALL AUDIO CHECKS PASSED' : 'AUDIO CHECKS FAILED'}`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    await browser.close();
    if (server?.pid) {
      try {
        process.kill(-server.pid);
      } catch {
        /* already gone */
      }
    }
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
