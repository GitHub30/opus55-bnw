/**
 * Renders the marketing / PWA image assets from the real game (headless Chromium, WebGPU on SwiftShader Vulkan).
 *
 *   npx tsx scripts/render-assets.ts [--only=thumbs,hero,og,shots] [--port=5190] [--keep=dir]
 *
 *   thumbs → public/thumbs/<unit>-<team>.webp        (256×256, transparent; HUD production cards)
 *   hero   → public/hero/hero-<w>.{avif,webp,jpg}    (640 / 960 / 1280 / 1920, 16:9; landing hero)
 *   og     → public/og/og-image.jpg                  (1200×630; Open Graph / Twitter card)
 *   shots  → every screenshot listed in public/manifest.webmanifest (wide = gameplay with HUD,
 *            narrow = landing page on a phone)
 *
 * Starts its own Vite dev server (dev/capture.html is a dev-only page). Takes several minutes:
 * SwiftShader renders on the CPU.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createServer, type ViteDevServer } from 'vite';

const require = createRequire(import.meta.url);
// Playwright is pre-installed globally (resolved through NODE_PATH).
const { chromium } = require('playwright') as typeof import('playwright');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? 'true'] : [a, 'true'];
  }),
);
const ONLY = new Set((args.only ?? 'thumbs,hero,og,shots').split(','));
const PORT = Number(args.port ?? 5190);
const KEEP = args.keep ? resolve(args.keep) : null;
const BASE = `http://127.0.0.1:${PORT}`;
// WebGPU in headless Chromium: SwiftShader Vulkan for both WebGPU and the compositor (without the Vulkan/ANGLE
// flags, presenting a WebGPU canvas drops the GPU instance).
const LAUNCH_ARGS = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-angle=vulkan',
  '--use-webgpu-adapter=swiftshader',
  '--disable-vulkan-fallback-to-gl-for-testing',
  '--ignore-gpu-blocklist',
  '--autoplay-policy=no-user-gesture-required',
];

/**
 * Cinematic stills (attract battle; zoom 1 = the in-game default framing). Tuned by looking at the renders:
 * seed 7 at ≈ 165 s is a three-ship surface action around x ≈ -40 with subs below and aircraft / missile
 * trails above. The OG frame sits a little further left so the action lands in the right half, clear of
 * the title overlay. The wide store screenshot plays stage 9 (noon) with the HUD: two Ember cruisers
 * trading missiles with an Azure destroyer, attack subs underneath.
 */
const HERO_SCENE = { preset: 'golden', seconds: 164, x: -40, zoom: 1.1, seed: 7 };
const OG_SCENE = { preset: 'golden', seconds: 164, x: -48, zoom: 1.15, seed: 7 };
const PLAY_SCENE = { preset: 'noon', seconds: 287, x: 'front', zoom: 1, seed: 5, stage: 9 };

function out(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

function log(msg: string): void {
  console.log(`[render-assets] ${msg}`);
}

type Browser = Awaited<ReturnType<typeof chromium.launch>>;

async function capturePage(
  browser: Browser,
  url: string,
  o: { w: number; h: number; dpr: number; mobile?: boolean; lang?: string; dark?: boolean; selector?: string; waitReady?: boolean },
): Promise<Buffer> {
  const ctx = await browser.newContext({
    viewport: { width: o.w, height: o.h },
    deviceScaleFactor: o.dpr,
    isMobile: !!o.mobile,
    hasTouch: !!o.mobile,
    locale: o.lang ?? 'en-US',
    colorScheme: o.dark === false ? 'light' : 'dark',
    reducedMotion: 'reduce',
  });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`  [page ${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load', timeout: 120_000 });
  if (o.waitReady !== false) {
    await page.waitForFunction('window.__ready === true', undefined, { timeout: 30 * 60_000, polling: 500 });
    const err = await page.evaluate('window.__error');
    if (err) throw new Error(`capture page failed: ${err}`);
  } else {
    await page.waitForTimeout(1500);
  }
  log(`  ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const buf = o.selector ? await page.locator(o.selector).screenshot({ animations: 'disabled' }) : await page.screenshot({ animations: 'disabled' });
  await ctx.close();
  return buf;
}

async function renderThumbs(browser: Browser): Promise<void> {
  log('thumbnails…');
  const ctx = await browser.newContext({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`  [page ${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  await page.goto(`${BASE}/dev/capture.html?mode=thumbs&size=512`, { waitUntil: 'load' });
  await page.waitForFunction('window.__ready === true', undefined, { timeout: 30 * 60_000, polling: 500 });
  const err = await page.evaluate('window.__error');
  if (err) throw new Error(String(err));
  const thumbs = (await page.evaluate('window.__thumbs')) as Record<string, string>;
  await ctx.close();
  for (const [key, url] of Object.entries(thumbs)) {
    const png = Buffer.from(url.split(',')[1], 'base64');
    if (KEEP) writeFileSync(out(join(KEEP, `thumb-${key}.png`)), png);
    await sharp(png)
      .resize(256, 256, { kernel: 'lanczos3' })
      .webp({ quality: 86, alphaQuality: 92, effort: 6 })
      .toFile(out(join(PUBLIC, 'thumbs', `${key}.webp`)));
  }
  log(`  wrote ${Object.keys(thumbs).length} thumbnails`);
}

function sceneUrl(s: Record<string, string | number>, extra = ''): string {
  const qs = Object.entries(s)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${BASE}/dev/capture.html?mode=scene&q=ultra&${qs}${extra}`;
}

async function renderHero(browser: Browser): Promise<void> {
  log('hero…');
  const png = await capturePage(browser, sceneUrl(HERO_SCENE), { w: 1920, h: 1080, dpr: 1.5 });
  if (KEEP) writeFileSync(out(join(KEEP, 'hero-src.png')), png);
  for (const w of [640, 960, 1280, 1920]) {
    const h = Math.round((w * 9) / 16);
    const base = sharp(png).resize(w, h, { kernel: 'lanczos3', fit: 'cover' });
    await base.clone().avif({ quality: 52, effort: 6 }).toFile(out(join(PUBLIC, 'hero', `hero-${w}.avif`)));
    await base.clone().webp({ quality: 76, effort: 6 }).toFile(out(join(PUBLIC, 'hero', `hero-${w}.webp`)));
    await base.clone().jpeg({ quality: 78, mozjpeg: true, progressive: true }).toFile(out(join(PUBLIC, 'hero', `hero-${w}.jpg`)));
  }
  log('  wrote hero 640/960/1280/1920 × avif/webp/jpg');
}

async function renderOg(browser: Browser): Promise<void> {
  log('og image…');
  const png = await capturePage(browser, sceneUrl(OG_SCENE, '&overlay=1'), { w: 1200, h: 630, dpr: 2 });
  if (KEEP) writeFileSync(out(join(KEEP, 'og-src.png')), png);
  await sharp(png).resize(1200, 630, { kernel: 'lanczos3' }).jpeg({ quality: 84, mozjpeg: true }).toFile(out(join(PUBLIC, 'og', 'og-image.jpg')));
  log('  wrote og/og-image.jpg');
}

async function encode(png: Buffer, w: number, h: number, file: string): Promise<void> {
  const img = sharp(png).resize(w, h, { kernel: 'lanczos3', fit: 'cover' });
  const ext = extname(file).toLowerCase();
  if (ext === '.webp') await img.webp({ quality: 82, effort: 6 }).toFile(out(file));
  else if (ext === '.jpg' || ext === '.jpeg') await img.jpeg({ quality: 82, mozjpeg: true }).toFile(out(file));
  else await img.png({ compressionLevel: 9, palette: false }).toFile(out(file));
}

async function renderShots(browser: Browser, server: ViteDevServer | null): Promise<void> {
  const manifestPath = join(PUBLIC, 'manifest.webmanifest');
  if (!existsSync(manifestPath)) {
    log('no public/manifest.webmanifest — skipping store screenshots');
    return;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { screenshots?: { src: string; sizes: string; form_factor?: string }[] };
  for (const s of manifest.screenshots ?? []) {
    const [w, h] = s.sizes.split('x').map(Number);
    const file = join(PUBLIC, s.src.replace(/^\.?\//, ''));
    log(`screenshot ${s.src} (${s.form_factor ?? 'any'} ${w}×${h})…`);
    let png: Buffer;
    if (s.form_factor === 'narrow' || h > w) {
      // the landing page on a phone (the game itself always runs in landscape)
      if (!server) throw new Error('dev server required');
      png = await capturePage(browser, `${BASE}/`, { w: Math.round(w / 2), h: Math.round(h / 2), dpr: 2, mobile: true, waitReady: false });
    } else {
      png = await capturePage(browser, sceneUrl(PLAY_SCENE), { w, h, dpr: 2 });
    }
    if (KEEP) writeFileSync(out(join(KEEP, `shot-${w}x${h}.png`)), png);
    await encode(png, w, h, file);
  }
}

async function main(): Promise<void> {
  process.env.VITE_CACHE_DIR ??= 'node_modules/.vite-capture';
  const server = await createServer({
    root: ROOT,
    configFile: join(ROOT, 'vite.config.ts'),
    server: { port: PORT, host: '127.0.0.1', strictPort: true },
    logLevel: 'warn',
  });
  await server.listen();
  log(`dev server on ${BASE}`);
  const browser = await chromium.launch({ args: LAUNCH_ARGS });
  try {
    if (ONLY.has('thumbs')) await renderThumbs(browser);
    if (ONLY.has('hero')) await renderHero(browser);
    if (ONLY.has('og')) await renderOg(browser);
    if (ONLY.has('shots')) await renderShots(browser, server);
  } finally {
    await browser.close();
    await server.close();
  }
  log('done');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
