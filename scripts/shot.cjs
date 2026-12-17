#!/usr/bin/env node
/**
 * Screenshot helper for sandbox pages and the game (headless Chromium + SwiftShader WebGL2).
 *
 *   node scripts/shot.cjs <url> <out.png> [--w=1280] [--h=720] [--dpr=1] [--wait=1500]
 *        [--ready] [--timeout=240000] [--eval="js expression"] [--after=ms] [--mobile] [--landscape]
 *        [--full] [--dark] [--lang=ja-JP]
 *
 *   --ready    wait until `window.__ready === true` (sandboxes set it after the first good frames)
 *   --eval     JS evaluated in the page after ready/wait (e.g. move the camera), then --after ms wait
 *   --mobile   emulate touch + isMobile (use with --w/--h)
 * Prints console messages / page errors so failures are visible. Exit code 1 on page errors.
 */
const { chromium } = require('playwright');

function parse(argv) {
  const o = { _: [] };
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m) o[m[1]] = m[2] === undefined ? true : m[2];
    else o._.push(a);
  }
  return o;
}

(async () => {
  const a = parse(process.argv.slice(2));
  const [url, out] = a._;
  if (!url || !out) {
    console.error('usage: node scripts/shot.cjs <url> <out.png> [options]');
    process.exit(2);
  }
  const w = +(a.w || 1280);
  const h = +(a.h || 720);
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: +(a.dpr || 1),
    isMobile: !!a.mobile,
    hasTouch: !!a.mobile,
    colorScheme: a.dark ? 'dark' : 'light',
    locale: a.lang || 'en-US',
  });
  const page = await context.newPage();
  const logs = [];
  let errors = 0;
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => {
    errors++;
    logs.push(`[pageerror] ${e.message}\n${e.stack || ''}`);
  });
  page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure() && r.failure().errorText}`));
  const timeout = +(a.timeout || 240000);
  const t0 = Date.now();
  try {
    await page.goto(url, { waitUntil: 'load', timeout });
    if (a.ready) await page.waitForFunction(() => window.__ready === true, null, { timeout, polling: 250 });
    if (a.wait) await page.waitForTimeout(+a.wait);
    if (a.eval) {
      const r = await page.evaluate(a.eval);
      if (r !== undefined) logs.push(`[eval] ${JSON.stringify(r)}`);
      if (a.after) await page.waitForTimeout(+a.after);
    }
    await page.screenshot({ path: out, fullPage: !!a.full });
  } catch (e) {
    logs.push(`[shot-error] ${e.message}`);
    errors++;
    try {
      await page.screenshot({ path: out });
    } catch {}
  }
  console.log(`shot ${out} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (logs.length) console.log(logs.slice(-60).join('\n'));
  await browser.close();
  process.exit(errors ? 1 : 0);
})();
