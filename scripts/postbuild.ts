/**
 * Post-build step (package.json "build": `vite build && node scripts/postbuild.mjs`).
 *
 *   dist/index.html, dist/{ja,zh,ko,vi}/index.html
 *       fully localized landing pages: text, title, meta / Open Graph / Twitter tags, canonical + hreflang,
 *       JSON-LD @graph (WebSite, WebPage, ImageObject, VideoGame + WebApplication, FAQPage, HowTo),
 *       pre-rendered language button (flag + native name), hotkeys from src/game/ids.ts, version,
 *       inlined runtime `ui.*` strings and the game-chunk list for idle prefetch (#sw-data)
 *   dist/sitemap.xml (+ hreflang alternates), robots.txt, llms.txt, llms-full.txt, 404.html, .nojekyll
 *   dist/manifest.webmanifest, dist/{ja,zh,ko,vi}/manifest.webmanifest
 *       one web app manifest per language page (localized description, screenshot labels, shortcut);
 *       id / start_url / scope / name / icons are identical in all of them, so switching language never
 *       looks like a different app or an identity change to the browser
 *   dist/sw.js
 *       versioned precache of everything needed offline (unchanged files are copied from the previous
 *       cache instead of downloaded again), cache-first for assets, network-first navigations with a
 *       cached fallback, old-cache cleanup, waiting-worker update flow (SKIP_WAITING message).
 *       Never touched by it: <base>audio/ (large result tracks, media Range requests: network only, not
 *       precached) and every cross-origin request (e.g. the online ranking API).
 *
 *   node scripts/postbuild.mjs [--dist=dist]       env: SITE_URL (canonical origin + path), BASE_PATH
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parse, TextNode, type HTMLElement } from 'node-html-parser';
import { LANGS, type Lang } from '../src/app/contracts';
import { FACTIONS, HOTKEYS, keyLabel, SPECIAL_IDS, STAGES, UNIT_IDS, UPGRADE_IDS } from '../src/game/ids';
import { langButtonHtml } from '../src/i18n/flags';
import gameEn from '../src/i18n/game/en';
import en from '../src/i18n/landing/en';
import ja from '../src/i18n/landing/ja';
import ko from '../src/i18n/landing/ko';
import vi from '../src/i18n/landing/vi';
import zh from '../src/i18n/landing/zh';

type Dict = Record<string, string>;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? 'true'] : [a, 'true'];
  }),
);
const DIST = resolve(ROOT, ARGS.dist ?? 'dist');
const DEFAULT_SITE = 'https://github30.github.io/opus55-bnw/';
const SITE_URL = withSlash(process.env.SITE_URL || DEFAULT_SITE);
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const BUILD_DATE = new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now())
  .toISOString()
  .slice(0, 10);
const DICTS: Record<Lang, Dict> = { en, ja, zh, ko, vi };
const OG_IMAGE = `${SITE_URL}og/og-image.jpg`;

let warnings = 0;
function warn(msg: string): void {
  warnings++;
  console.warn(`[postbuild] warning: ${msg}`);
}
function log(msg: string): void {
  console.log(`[postbuild] ${msg}`);
}
function withSlash(u: string): string {
  return u.endsWith('/') ? u : `${u}/`;
}
function hash(data: string | Buffer, n = 10): string {
  return createHash('sha256').update(data).digest('hex').slice(0, n);
}
function write(rel: string, data: string | Buffer): void {
  const file = join(DIST, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}
const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
/** JSON for an inline <script> (no `</script>` / `<!--` breakouts). */
const inlineJson = (v: unknown, pretty = false) =>
  JSON.stringify(v, null, pretty ? 1 : undefined)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

function tr(lang: Lang, key: string): string {
  const v = DICTS[lang][key] ?? DICTS.en[key];
  if (v === undefined) throw new Error(`missing landing string "${key}" (en)`);
  if (DICTS[lang][key] === undefined) warn(`"${key}" missing in ${lang}, using English`);
  return v;
}

const langInfo = (code: Lang) => LANGS.find((l) => l.code === code)!;
const pageUrl = (code: Lang) => SITE_URL + langInfo(code).path;

async function minifyJs(code: string): Promise<string> {
  try {
    const esbuild = await import('esbuild');
    const out = await esbuild.transform(code, { minify: true, target: 'es2017', legalComments: 'none' });
    return out.code.trim();
  } catch (err) {
    warn(`JS minification skipped (${(err as Error).message.split('\n')[0]})`);
    return code.trim();
  }
}

// ───────────────────────────────────────────────────────────── build output discovery

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
const relPath = (file: string) => relative(DIST, file).split(sep).join('/');

/** Base path the bundle was built for (from the entry script URL, so it always matches vite.config). */
function detectBase(html: string): { base: string; entry: string } {
  const m = /<script type="module"[^>]*\bsrc="([^"]+\/)assets\/([^"/]+\.js)"/.exec(html);
  if (!m) throw new Error('entry <script type="module" src=".../assets/*.js"> not found in dist/index.html');
  const fromEnv = process.env.BASE_PATH;
  if (fromEnv && withSlash(fromEnv) !== m[1]) warn(`BASE_PATH=${fromEnv} but the bundle uses ${m[1]}`);
  return { base: m[1], entry: `assets/${m[2]}` };
}

/**
 * The game chunk (exports `bootGame`) plus the JS / CSS it needs, as preloaded by Vite when the landing
 * page imports it — the landing page prefetches these on idle so Play starts instantly.
 */
function findGameChunks(entryRel: string): string[] {
  const assets = join(DIST, 'assets');
  const jsFiles = readdirSync(assets).filter((f) => f.endsWith('.js'));
  const game = jsFiles.find((f) => /export\s*\{[^}]*\bbootGame\b[^}]*\}/.test(readFileSync(join(assets, f), 'utf8')));
  if (!game) {
    warn('no chunk exporting bootGame found — game prefetch disabled');
    return [];
  }
  const entry = readFileSync(join(DIST, entryRel), 'utf8');
  const deps = /m\.f\|\|\(m\.f=(\[[^\]]*\])/.exec(entry);
  const table: string[] = deps ? (JSON.parse(deps[1]) as string[]) : [];
  const call = new RegExp(`import\\(\\s*[\`"']\\./${game.replace(/[.$]/g, '\\$&')}[\`"']\\s*\\)\\s*,\\s*__vite__mapDeps\\(\\[([\\d,\\s]*)\\]`).exec(entry);
  let list: string[];
  if (call && table.length) {
    list = call[1]
      .split(',')
      .filter(Boolean)
      .map((i) => table[Number(i)]);
  } else {
    // Fallback: static import closure of the game chunk + every CSS file.
    const seen = new Set<string>();
    const visit = (f: string) => {
      if (seen.has(f)) return;
      seen.add(f);
      const code = readFileSync(join(assets, f), 'utf8');
      for (const m of code.matchAll(/(?:^|[;\n}])\s*import\s*(?:[\w$*{}\s,]+from\s*)?["']\.\/([^"']+\.js)["']/g)) visit(m[1]);
    };
    visit(game);
    list = [...seen].map((f) => `assets/${f}`).concat(readdirSync(assets).filter((f) => f.endsWith('.css')).map((f) => `assets/${f}`));
  }
  if (!list.includes(`assets/${game}`)) list.unshift(`assets/${game}`);
  // Emitted Web Worker entry scripts (`new URL('./...worker.ts', import.meta.url)` → `assets/<name>.worker-<hash>.js`)
  // plus any WebAssembly modules loaded by the game chunks or workers: prefetch them with the JS.
  const scanQueue = [...list];
  const scanned = new Set<string>();
  while (scanQueue.length) {
    const f = scanQueue.shift()!;
    if (scanned.has(f) || !f.endsWith('.js') || !existsSync(join(DIST, f))) continue;
    scanned.add(f);
    const code = readFileSync(join(DIST, f), 'utf8');
    for (const m of code.matchAll(/["'`/]([\w.-]+\.worker-[\w-]+\.js)["'`]/g)) {
      const rel = `assets/${m[1]}`;
      if (!list.includes(rel) && existsSync(join(DIST, rel))) {
        list.push(rel);
        scanQueue.push(rel);
      }
    }
    for (const m of code.matchAll(/["'`/]([\w.-]+\.wasm)["'`]/g)) {
      const rel = `assets/${m[1]}`;
      if (!list.includes(rel)) list.push(rel);
    }
  }
  // The diagnostics chunk (src/app/telemetry.ts) is a dependency of the game, but the landing page loads it
  // only when something goes wrong: keep it out of the idle prefetch so a normal visit fetches nothing new.
  return [...new Set(list)].filter((f) => f !== entryRel && !/\/telemetry-[\w-]+\.js$/.test(f) && existsSync(join(DIST, f)));
}

// ───────────────────────────────────────────────────────────── page localization

const KEY_TEXT: Record<string, string> = {
  Space: 'Space',
  Escape: 'Esc',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Equal: '+',
  NumpadAdd: '+',
  Minus: '−',
  NumpadSubtract: '−',
};
const keyText = (code: string) => KEY_TEXT[code] ?? keyLabel(code);
const kbd = (code: string) => `<kbd data-key="${escAttr(code)}">${escText(keyText(code))}</kbd>`;

interface HotkeyRow {
  codes: string[];
  /** Render as "first–last" (consecutive digits). */
  range?: boolean;
}

/** Hotkey rows of the "Controls → Keyboard" card, always in sync with HOTKEYS. */
function hotkeyRows(): Record<string, HotkeyRow> {
  const unitKeys = Object.values(HOTKEYS.units).filter((k): k is string => !!k);
  const digits = unitKeys.filter((k) => k.startsWith('Digit'));
  const air = unitKeys.filter((k) => !k.startsWith('Digit'));
  const consecutive = digits.length > 2 && digits.every((k, i) => i === 0 || Number(keyLabel(k)) === Number(keyLabel(digits[i - 1])) + 1);
  return {
    'controls.k.units': { codes: consecutive ? [digits[0], digits[digits.length - 1]] : digits, range: consecutive },
    'controls.k.air': { codes: air },
    'controls.k.upgrades': { codes: Object.values(HOTKEYS.upgrades) },
    'controls.k.specials': { codes: Object.values(HOTKEYS.specials) },
    'controls.k.pause': { codes: [...HOTKEYS.pause] },
    'controls.k.speed': { codes: [...HOTKEYS.speed] },
    'controls.k.pan': { codes: [...HOTKEYS.panLeft, ...HOTKEYS.panRight] },
    'controls.k.jump': { codes: [...HOTKEYS.homeFortress, ...HOTKEYS.enemyFortress] },
    'controls.k.zoom': { codes: [HOTKEYS.zoomIn[0], HOTKEYS.zoomOut[0]] },
    'controls.k.menu': { codes: [...HOTKEYS.menu] },
  };
}
const rowHtml = (r: HotkeyRow) => r.codes.map(kbd).join(r.range ? '–' : '');
const rowText = (r: HotkeyRow) => r.codes.map(keyText).join(r.range ? '–' : ' / ');

// ───────────────────────────────────────────────────────────── game facts (live data, with a fallback)

interface GameFacts {
  /** Buildable units in HUD order. */
  order: string[];
  units: Record<string, { domain: string; tier: number; cost?: number }>;
  upgrades: Record<string, { max?: number }>;
  specials: Record<string, { cost?: number; cooldown?: number }>;
}

const FALLBACK_UNITS: GameFacts['units'] = {
  patrol: { domain: 'surface', tier: 1 },
  corvette: { domain: 'surface', tier: 1 },
  destroyer: { domain: 'surface', tier: 2 },
  cruiser: { domain: 'surface', tier: 2 },
  battleship: { domain: 'surface', tier: 3 },
  carrier: { domain: 'surface', tier: 3 },
  attackSub: { domain: 'sub', tier: 1 },
  missileSub: { domain: 'sub', tier: 3 },
  helicopter: { domain: 'air', tier: 1 },
  fighter: { domain: 'air', tier: 2 },
  patrolPlane: { domain: 'air', tier: 2 },
  bomber: { domain: 'air', tier: 3 },
};

/** Unit tiers / costs etc. from the simulation's data tables, so the page and llms-full.txt never drift. */
async function loadGameFacts(): Promise<GameFacts> {
  const facts: GameFacts = {
    order: UNIT_IDS.filter((id) => (HOTKEYS.units as Record<string, string | undefined>)[id]),
    units: { ...FALLBACK_UNITS },
    upgrades: {},
    specials: {},
  };
  try {
    const mod = (await import('../src/game/data/units')) as unknown as {
      UNIT_DEFS?: Record<string, { domain?: string; tier?: number; cost?: number }>;
      BUILD_ORDER?: readonly string[];
    };
    if (mod.BUILD_ORDER?.length) facts.order = [...mod.BUILD_ORDER];
    for (const id of facts.order) {
      const def = mod.UNIT_DEFS?.[id];
      if (def && typeof def.tier === 'number' && typeof def.domain === 'string') facts.units[id] = { domain: def.domain, tier: def.tier, cost: def.cost };
    }
  } catch (err) {
    warn(`unit data not importable, using built-in tiers (${(err as Error).message.split('\n')[0]})`);
  }
  try {
    const mod = (await import('../src/game/data/upgrades')) as unknown as { UPGRADE_DEFS?: Record<string, { max?: number }> };
    for (const [id, def] of Object.entries(mod.UPGRADE_DEFS ?? {})) facts.upgrades[id] = { max: def.max };
  } catch {
    /* optional */
  }
  try {
    const mod = (await import('../src/game/data/specials')) as unknown as { SPECIAL_DEFS?: Record<string, { cost?: number; cooldown?: number }> };
    for (const [id, def] of Object.entries(mod.SPECIAL_DEFS ?? {})) facts.specials[id] = { cost: def.cost, cooldown: def.cooldown };
  } catch {
    /* optional */
  }
  return facts;
}

function setText(el: HTMLElement, text: string): void {
  el.set_content(new TextNode(escText(text), el));
}

function keysIn(doc: HTMLElement, prefix: string): string[] {
  return doc
    .querySelectorAll('[data-i18n]')
    .map((el) => el.getAttribute('data-i18n') ?? '')
    .filter((k) => k.startsWith(prefix));
}

function jsonLd(code: Lang, doc: HTMLElement, facts: GameFacts): unknown {
  const L = langInfo(code);
  const t = (k: string) => tr(code, k);
  const url = pageUrl(code);
  const allLangs = LANGS.map((l) => l.htmlLang);
  const faqKeys = keysIn(doc, 'faq.q.').map((k) => k.slice('faq.q.'.length));
  const steps = keysIn(doc, 'howto.step').filter((k) => k.endsWith('.title'));
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}#website`,
        url: SITE_URL,
        name: 'STEELWAKE',
        alternateName: t('meta.alternateName'),
        description: t('meta.description'),
        inLanguage: allLangs,
      },
      {
        '@type': 'WebPage',
        '@id': `${url}#webpage`,
        url,
        name: t('meta.title'),
        description: t('meta.description'),
        inLanguage: L.htmlLang,
        isPartOf: { '@id': `${SITE_URL}#website` },
        about: { '@id': `${SITE_URL}#game` },
        primaryImageOfPage: { '@id': `${SITE_URL}#image` },
        dateModified: BUILD_DATE,
      },
      {
        '@type': 'ImageObject',
        '@id': `${SITE_URL}#image`,
        url: OG_IMAGE,
        contentUrl: OG_IMAGE,
        width: 1200,
        height: 630,
        caption: t('meta.ogImageAlt'),
      },
      {
        '@type': ['VideoGame', 'WebApplication'],
        '@id': `${SITE_URL}#game`,
        name: 'STEELWAKE',
        alternateName: t('meta.alternateName'),
        url: SITE_URL,
        description: t('meta.appDescription'),
        image: { '@id': `${SITE_URL}#image` },
        screenshot: `${SITE_URL}screenshots/wide-1280x720.jpg`,
        genre: ['Strategy', 'Real-time strategy', 'Naval warfare', 'Tower defense'],
        keywords: t('meta.keywords'),
        gamePlatform: ['Web browser', 'Windows', 'macOS', 'Linux', 'Android', 'iOS', 'iPadOS'],
        operatingSystem: 'Windows, macOS, Linux, ChromeOS, Android, iOS, iPadOS',
        applicationCategory: 'GameApplication',
        applicationSubCategory: 'Strategy game',
        browserRequirements: 'Requires JavaScript and WebGPU or WebGL2',
        playMode: 'SinglePlayer',
        numberOfPlayers: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 1 },
        inLanguage: allLangs,
        isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', availability: 'https://schema.org/InStock', url },
        softwareVersion: VERSION,
        installUrl: url,
        gameItem: facts.order.map((id) => ({ '@type': 'Thing', name: t(`units.${id}.name`), description: t(`units.${id}.text`) })),
        potentialAction: { '@type': 'PlayAction', target: `${url}?play=1` },
      },
      {
        '@type': 'FAQPage',
        '@id': `${url}#faq`,
        url: `${url}#faq`,
        inLanguage: L.htmlLang,
        isPartOf: { '@id': `${url}#webpage` },
        mainEntity: faqKeys.map((k) => ({
          '@type': 'Question',
          name: t(`faq.q.${k}`),
          acceptedAnswer: { '@type': 'Answer', text: t(`faq.a.${k}`) },
        })),
      },
      {
        '@type': 'HowTo',
        '@id': `${url}#how-to-play`,
        name: t('meta.howtoName'),
        description: t('howto.intro'),
        inLanguage: L.htmlLang,
        totalTime: 'PT10M',
        estimatedCost: { '@type': 'MonetaryAmount', currency: 'USD', value: '0' },
        step: steps.map((k, i) => ({
          '@type': 'HowToStep',
          position: i + 1,
          name: t(k),
          text: t(k.replace(/\.title$/, '.text')),
          url: `${url}#how-to-play`,
        })),
      },
    ],
  };
}

interface PageInput {
  template: string;
  base: string;
  bootScript: string;
  game: string[];
  facts: GameFacts;
}

function localize(code: Lang, input: PageInput): string {
  const { base } = input;
  const L = langInfo(code);
  const url = pageUrl(code);
  const doc = parse(input.template.split(DEFAULT_SITE).join(SITE_URL), {
    comment: false,
    blockTextElements: { script: true, style: true },
  });
  const html = doc.querySelector('html');
  if (!html) throw new Error('no <html> element');
  html.setAttribute('lang', L.htmlLang);
  html.setAttribute('dir', 'ltr');
  if (code !== 'en') html.removeAttribute('data-root');

  // text + attributes
  for (const el of doc.querySelectorAll('[data-i18n]')) setText(el, tr(code, el.getAttribute('data-i18n') ?? ''));
  for (const el of doc.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of (el.getAttribute('data-i18n-attr') ?? '').split(';')) {
      const [attr, key] = pair.split(':').map((s) => s.trim());
      if (attr && key) el.setAttribute(attr, escAttr(tr(code, key)));
    }
  }

  // SEO: canonical, hreflang, Open Graph locale + url
  doc.querySelector('link[rel="canonical"]')?.setAttribute('href', url);
  for (const link of doc.querySelectorAll('link[rel="alternate"][hreflang]')) {
    const hl = link.getAttribute('hreflang') ?? '';
    const target = hl === 'x-default' ? LANGS.find((l) => l.code === 'en')! : LANGS.find((l) => l.htmlLang === hl);
    if (!target) warn(`unknown hreflang ${hl}`);
    else link.setAttribute('href', SITE_URL + target.path);
  }
  doc.querySelector('meta[property="og:url"]')?.setAttribute('content', url);
  const ogLocale = doc.querySelector('meta[property="og:locale"]');
  if (ogLocale) {
    ogLocale.setAttribute('content', L.ogLocale);
    for (const m of doc.querySelectorAll('meta[property="og:locale:alternate"]')) m.remove();
    ogLocale.insertAdjacentHTML(
      'afterend',
      LANGS.filter((l) => l.code !== code)
        .map((l) => `\n<meta property="og:locale:alternate" content="${l.ogLocale}">`)
        .join(''),
    );
  }
  for (const sel of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) doc.querySelector(sel)?.setAttribute('content', OG_IMAGE);
  doc.querySelector('link[rel="alternate"][type="text/markdown"]')?.setAttribute('href', `${base}llms.txt`);
  doc.querySelector('link[rel="manifest"]')?.setAttribute('href', `${base}${L.path}manifest.webmanifest`);

  // structured data + inline runtime data
  const ld = doc.querySelector('#sw-ld');
  if (ld) ld.textContent = inlineJson(jsonLd(code, doc, input.facts));
  const data = doc.querySelector('#sw-data');
  if (data) {
    const strings: Dict = {};
    for (const key of Object.keys(DICTS.en)) if (key.startsWith('ui.')) strings[key] = tr(code, key);
    data.textContent = inlineJson({ strings, game: input.game.map((f) => base + f) });
  }
  const boot = doc.querySelector('#sw-boot');
  if (boot) boot.textContent = input.bootScript;

  // components that need no JS to show their final state
  const slot = doc.querySelector('#lang-menu');
  if (slot) slot.set_content(`<div class="sw-lang sw-lang--responsive">${langButtonHtml(code, tr(code, 'ui.lang.label'))}</div>`);
  for (const a of doc.querySelectorAll('[data-lang-link]')) {
    if (a.getAttribute('data-lang-link') === code) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const rows = hotkeyRows();
  for (const dd of doc.querySelectorAll('dd[data-i18n]')) {
    const row = rows[dd.getAttribute('data-i18n') ?? ''];
    const dt = row ? dd.parentNode?.querySelector('dt') : null;
    if (row && dt) dt.set_content(rowHtml(row));
  }
  for (const el of doc.querySelectorAll('kbd[data-unit]')) {
    const id = el.getAttribute('data-unit') ?? '';
    const key = (HOTKEYS.units as Record<string, string | undefined>)[id];
    if (key) setText(el, keyText(key));
    else warn(`no hotkey for unit ${id}`);
    // tier badge of the card
    const card = el.closest('article');
    const tier = input.facts.units[id]?.tier;
    const label = card?.querySelector('[data-i18n^="units.tier"]');
    if (card && tier && label) {
      card.classList.remove('t1');
      card.classList.remove('t2');
      card.classList.remove('t3');
      card.classList.add(`t${tier}`);
      label.setAttribute('data-i18n', `units.tier${tier}`);
      setText(label, tr(code, `units.tier${tier}`));
    }
  }
  const ver = doc.querySelector('#sw-version');
  if (ver) setText(ver, VERSION);

  const out = doc.toString();
  if (/%BASE_URL%|data-i18n="[^"]*"\s*><\/|\{mode\}/.test(out.replace(/<script[\s\S]*?<\/script>/g, ''))) warn(`${code}: suspicious leftovers in page`);
  return out;
}

// ───────────────────────────────────────────────────────────── sitemap / robots / llms

function sitemap(): string {
  const alternates = LANGS.map((l) => `    <xhtml:link rel="alternate" hreflang="${l.htmlLang}" href="${SITE_URL}${l.path}"/>`)
    .concat(`    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}"/>`)
    .join('\n');
  const order: Lang[] = ['en', 'ja', 'zh', 'ko', 'vi'];
  const urls = order
    .map(
      (code) => `  <url>
    <loc>${SITE_URL}${langInfo(code).path}</loc>
    <lastmod>${BUILD_DATE}</lastmod>
${alternates}
    <image:image><image:loc>${OG_IMAGE}</image:loc></image:image>
  </url>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${urls}
</urlset>
`;
}

function robots(): string {
  return `# STEELWAKE — free photoreal 3D naval strategy game (${SITE_URL})
# Search engines and AI assistants are welcome to crawl, index and cite this site.
User-agent: *
Allow: /

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: Claude-User
User-agent: PerplexityBot
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
Allow: /

# Plain-language summary for language models: ${SITE_URL}llms.txt
Sitemap: ${SITE_URL}sitemap.xml
`;
}

/** Upgrade / special names and effects exactly as the game shows them (English game dictionary). */
const GAME_EN = gameEn as Record<string, string>;
const gameText = (key: string, fallback: string) => GAME_EN[key] ?? (warn(`game string "${key}" missing`), fallback);
const upgradeInfo = (id: string): [string, string] => [gameText(`upgrade.${id}.name`, id), gameText(`upgrade.${id}.desc`, '')];
const specialInfo = (id: string): [string, string] => [gameText(`special.${id}.name`, id), gameText(`special.${id}.desc`, '')];

/** Facts shared by llms.txt and llms-full.txt (English). */
const FLAGS_FACT =
  "Their bases fly real national flags: the player's Azure Fleet base on the left flies the flag of Taiwan (Republic of China), and the enemy Ember Armada base on the right flies the flag of the People's Republic of China.";
const RANKING_PRIVACY =
  'The online ranking stores only the commander name the player chooses, a random player ID and each finished battle\'s result, score, stars, time and language. There is no account, and no IP addresses are stored (only a one-way daily hash used to limit abuse).';
const DIAGNOSTICS_PRIVACY =
  "To fix bugs, the game sends anonymous diagnostics (errors, crashes, frame rate, the browser's User-Agent, device, screen and GPU details) to its own Cloudflare Worker, with a random ID that changes on every visit; IP addresses are not stored (only a one-way daily hash used to limit abuse), records are deleted after 90 days, and players can turn this off in Settings (Send diagnostics).";

function llmsTxt(facts: GameFacts): string {
  const d = (k: string) => tr('en', k);
  return `# STEELWAKE

> ${d('meta.appDescription')} The player commands the ${FACTIONS[0].name}: build warships, submarines and aircraft on three production lines, push across a strait and destroy the ${FACTIONS[1].name}'s fortress.

STEELWAKE is an original game: its name, the fictional factions (${FACTIONS[0].name} and ${FACTIONS[1].name}), units, stages and art are its own designs. ${FLAGS_FACT} Key facts:

- Price: free — no ads, no in-app purchases, no account.
- Runs in: modern browsers with WebGPU (recent Chrome/Edge, Safari 26+, Firefox 141+) with automatic WebGL2 fallback on desktop, tablet and phone; installable as an app (PWA), full-screen landscape, works offline.
- Genre: real-time naval lane strategy / siege, single player; ${STAGES.length} campaign stages plus skirmish.
- Online ranking: every finished battle (victory or defeat) is registered automatically on a world ranking for its campaign stage or skirmish difficulty, under a commander name the player picks.
- Languages: English, Japanese, Simplified Chinese, Korean, Vietnamese (follows the browser language).
- Privacy: no cookies, no ads, no third-party scripts; progress and settings are stored only in the browser. ${DIAGNOSTICS_PRIVACY} ${RANKING_PRIVACY}

## Play

${LANGS.slice()
  .sort((a, b) => (a.code === 'en' ? -1 : b.code === 'en' ? 1 : 0))
  .map((l) => `- [${l.native}](${SITE_URL}${l.path}): ${DICTS[l.code]['meta.title']}`)
  .join('\n')}

## Docs

- [Full game guide](${SITE_URL}llms-full.txt): controls, all ${facts.order.length} units, fortress upgrades, special strikes, campaign stages and FAQ in Markdown

## Optional

- [Sitemap](${SITE_URL}sitemap.xml)
- [Web app manifest](${SITE_URL}manifest.webmanifest)
`;
}

function llmsFullTxt(facts: GameFacts): string {
  const d = (k: string) => tr('en', k);
  const hasCost = facts.order.every((id) => typeof facts.units[id]?.cost === 'number');
  const unitTable = (domain: string) =>
    (hasCost ? '| Unit | Tier | Hotkey | Cost | Role |\n|---|---|---|---|---|\n' : '| Unit | Tier | Hotkey | Role |\n|---|---|---|---|\n') +
    facts.order
      .filter((id) => facts.units[id]?.domain === domain)
      .map((id) => {
        const u = facts.units[id];
        const key = keyText((HOTKEYS.units as Record<string, string>)[id] ?? '');
        return `| ${d(`units.${id}.name`)} | ${u.tier} | ${key} |${hasCost ? ` ${u.cost} |` : ''} ${d(`units.${id}.text`)} |`;
      })
      .join('\n');
  const rows = hotkeyRows();
  const features = ['ocean', 'fronts', 'fortress', 'specials', 'campaign', 'anywhere'];
  const faq = ['free', 'offline', 'devices', 'languages', 'install', 'save', 'ranking', 'privacy'];
  return `# STEELWAKE — full guide

> ${d('meta.appDescription')}

STEELWAKE is an original real-time naval siege strategy game in photoreal 3D. The name, the fictional factions (the ${FACTIONS[0].name}, played by you, and the ${FACTIONS[1].name}), the units, the stages and the artwork are its own designs. ${FLAGS_FACT} It is free and runs entirely in the web browser; the only data it sends anywhere is finished-battle results for the online ranking (see "Online ranking").

- Website: ${SITE_URL}
- Languages: ${LANGS.map((l) => `${l.native} (${SITE_URL}${l.path})`).join(', ')}
- Version: ${VERSION}
- Price: free — no ads, no in-app purchases, no account
- Platforms: Windows, macOS, Linux, ChromeOS, Android, iPhone and iPad in browsers with WebGPU or WebGL2; installable web app (full-screen, landscape) that works offline
- Built with: its own WebGPU engine (WGSL shaders) with lazy-loaded WebGL2 fallback, Rust compiled to WebAssembly for terrain generation, TypeScript, Vite; hosted on GitHub Pages

## Overview

${d('features.intro')}

${features.map((f) => `- **${d(`features.${f}.title`)}** — ${d(`features.${f}.text`)}`).join('\n')}

## How to play

${d('howto.intro')}

${[1, 2, 3, 4].map((i) => `${i}. **${d(`howto.step${i}.title`)}** — ${d(`howto.step${i}.text`)}`).join('\n')}

## Controls

### Keyboard

| Keys | Action |
|---|---|
${Object.entries(rows)
  .map(([key, row]) => `| ${rowText(row)} | ${d(key)} |`)
  .join('\n')}

### Mouse

${['click', 'drag', 'wheel', 'aim', 'right'].map((k) => `- **${d(`controls.m.${k}`)}** — ${d(`controls.m.${k}Text`)}`).join('\n')}

### Touch

${['tap', 'swipe', 'pinch', 'aim', 'map'].map((k) => `- **${d(`controls.t.${k}`)}** — ${d(`controls.t.${k}Text`)}`).join('\n')}

## Units

${d('units.intro')} Carriers also launch strike drones, which cannot be built directly.

### ${d('units.surface.title')} (${d('units.surface.line').toLowerCase()})

${unitTable('surface')}

### ${d('units.sub.title')} (${d('units.sub.line').toLowerCase()})

${unitTable('sub')}

### ${d('units.air.title')} (${d('units.air.line').toLowerCase()})

${unitTable('air')}

## Fortress upgrades

The currency is ${gameText('hud.supply', 'Supply').toLowerCase()}: it arrives every second and pays for units, upgrades and specials. Upgrades are bought instantly with ${gameText('hud.supply', 'Supply').toLowerCase()}; each has several levels with rising prices.

| Upgrade | Hotkey | Levels | Effect |
|---|---|---|---|
${UPGRADE_IDS.map((id) => `| ${upgradeInfo(id)[0]} | ${keyText(HOTKEYS.upgrades[id])} | ${facts.upgrades[id]?.max ?? '–'} | ${upgradeInfo(id)[1]} |`).join('\n')}

## Special strikes

Specials cost ${gameText('hud.supply', 'Supply').toLowerCase()} and need time to recharge after each use; targeted specials are aimed by clicking or tapping the sea.

| Special | Hotkey | Cooldown | Effect |
|---|---|---|---|
${SPECIAL_IDS.map((id) => `| ${specialInfo(id)[0]} | ${keyText(HOTKEYS.specials[id])} | ${facts.specials[id]?.cooldown ? `${facts.specials[id].cooldown} s` : '–'} | ${specialInfo(id)[1]} |`).join('\n')}

## Campaign

${STAGES.length} stages, each with its own sky and sea (dawn, noon, overcast, golden hour, dusk, storm and night), followed by skirmish mode:

${STAGES.map((s) => `${s.id}. ${s.name}`).join('\n')}

## Online ranking

Every finished battle, victory or defeat, is registered automatically on a world ranking, under a commander name the player chooses. Results of battles played offline are sent the next time the device is online.

- Boards: one per campaign stage (${STAGES.length}) and one per skirmish difficulty (5); each commander appears once per board with their best score.
- The boards are shown inside the game; there is no separate ranking website.
- Privacy: ${RANKING_PRIVACY.replace(/^The online ranking/, 'the ranking')}

## FAQ

${faq.map((k) => `### ${d(`faq.q.${k}`)}\n\n${d(`faq.a.${k}`)}`).join('\n\n')}
`;
}

// ───────────────────────────────────────────────────────────── web app manifests

interface ManifestImage {
  src: string;
  [k: string]: unknown;
}
interface WebManifest {
  icons?: ManifestImage[];
  screenshots?: (ManifestImage & { form_factor?: string; label?: string })[];
  shortcuts?: { name?: string; short_name?: string; description?: string; url?: string; icons?: ManifestImage[] }[];
  [k: string]: unknown;
}

/**
 * public/manifest.webmanifest is the template. Every language page links its own copy with localized
 * description, screenshot labels and shortcut (which opens that language's page). All URLs become
 * absolute under the base path, so the copies in ja/ … vi/ resolve exactly like the root one. id,
 * start_url (the root page, whose boot script picks the language), scope, name, short_name and icons are
 * identical everywhere: browsers key an installed app on its id and ask the user to confirm name / icon
 * changes, so a language switch must not change them (the name is the brand).
 */
function writeManifests(base: string): void {
  const file = join(DIST, 'manifest.webmanifest');
  if (!existsSync(file)) return void warn('manifest.webmanifest missing');
  const src = JSON.parse(readFileSync(file, 'utf8')) as WebManifest;
  const abs = (u: string) => (/^(\/|[a-z]+:)/i.test(u) ? u : base + u.replace(/^\.\//, ''));
  const imgs = <T extends ManifestImage>(list: T[] | undefined) => list?.map((i) => ({ ...i, src: abs(i.src) }));
  for (const l of LANGS) {
    const t = (k: string) => tr(l.code, k);
    const m: WebManifest = {
      ...src,
      id: base,
      start_url: base,
      scope: base,
      lang: l.htmlLang,
      dir: 'ltr',
      description: t('manifest.description'),
      icons: imgs(src.icons),
      screenshots: imgs(src.screenshots)?.map((sc) => ({ ...sc, label: t(sc.form_factor === 'narrow' ? 'manifest.shot.narrow' : 'manifest.shot.wide') })),
      shortcuts: src.shortcuts?.map((sh) => ({
        ...sh,
        name: t('manifest.shortcut.name'),
        short_name: t('manifest.shortcut.short'),
        description: t('manifest.shortcut.description'),
        url: `${base}${l.path}?play=1`,
        icons: imgs(sh.icons),
      })),
    };
    write(`${l.path}manifest.webmanifest`, JSON.stringify(m));
  }
}

// ───────────────────────────────────────────────────────────── 404

const MARK =
  '<svg class="mark" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><path fill="currentColor" d="M32 5Q22.5 29 3 57h13Q26 39 32 27q6 12 16 30h13Q41.5 29 32 5Z"/><path fill="#2dd4bf" d="M32 36q-4.5 10-11 21h7q2.6-5.6 4-9 1.4 3.4 4 9h7q-6.5-11-11-21Z"/></svg>';

/** Per-language font stacks of the 404 page — the same faces as the landing page (src/styles/landing.css). */
const FONT_STACKS_404 = [
  ':root:lang(ja),[lang|=ja]{font-family:system-ui,"Hiragino Sans","Yu Gothic UI",Meiryo,"Noto Sans CJK JP","IPAexGothic","IPAPGothic",sans-serif}',
  ':root:lang(zh),[lang|=zh]{font-family:system-ui,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei",sans-serif}',
  ':root:lang(ko),[lang|=ko]{font-family:system-ui,"Apple SD Gothic Neo","Malgun Gothic","Noto Sans CJK KR","NanumGothic","WenQuanYi Zen Hei",sans-serif}',
  ':lang(ja){line-break:strict}:lang(ko){word-break:keep-all}',
].join('\n');

async function notFoundPage(base: string): Promise<string> {
  const strings = Object.fromEntries(
    LANGS.map((l) => [
      l.code,
      { lang: l.htmlLang, path: l.path, title: tr(l.code, 'notfound.title'), heading: tr(l.code, 'notfound.heading'), text: tr(l.code, 'notfound.text'), home: tr(l.code, 'notfound.home') },
    ]),
  );
  const script = await minifyJs(`(function () {
  var S = ${inlineJson(strings)}, B = ${JSON.stringify(base)}, d = document, r = d.documentElement, s = {}, l, m, n, i, c;
  try { s = JSON.parse(localStorage.getItem('sw.settings') || '{}') || {}; } catch (e) {}
  if (s.theme === 'light' || s.theme === 'dark') r.setAttribute('data-theme', s.theme);
  m = location.pathname.slice(B.length).match(/^(ja|zh|ko|vi)\\//);
  l = m ? m[1] : S[s.lang] ? s.lang : '';
  if (!l) {
    n = navigator.languages || [navigator.language || ''];
    for (i = 0; i < n.length && !l; i++) { c = String(n[i]).toLowerCase().split('-')[0]; if (S[c]) l = c; }
  }
  var t = S[l] || S.en;
  r.lang = t.lang;
  d.title = t.title + ' — STEELWAKE';
  d.getElementById('h').textContent = t.heading;
  d.getElementById('p').textContent = t.text;
  var a = d.getElementById('home');
  a.textContent = t.home;
  a.href = B + t.path;
  // An explicit language link wins over browser detection on the root page: remember the choice first.
  d.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('a[data-lang-link]') : null, v;
    if (!el) return;
    try {
      v = JSON.parse(localStorage.getItem('sw.settings') || '{}') || {};
      v.lang = el.getAttribute('data-lang-link');
      localStorage.setItem('sw.settings', JSON.stringify(v));
    } catch (err) {}
  });
})();`);
  const e = (k: string) => escText(tr('en', k));
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${e('notfound.title')} — STEELWAKE</title>
<meta name="robots" content="noindex, follow">
<meta name="description" content="${escAttr(tr('en', 'notfound.text'))}">
<meta name="theme-color" content="#050b12">
<meta name="color-scheme" content="dark light">
<link rel="icon" href="${base}favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${base}icons/apple-touch-icon.png">
<style>
:root{color-scheme:dark;--bg:#050b12;--bg2:#0b2235;--text:#e8f1f8;--dim:#a9bccb;--accent:#2dd4bf;--ink:#03211d;--line:rgba(148,196,230,.18);font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif}
${FONT_STACKS_404}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]){color-scheme:light;--bg:#eef3f7;--bg2:#d6e4ee;--text:#0b1b2b;--dim:#2f4a60;--accent:#0f766e;--ink:#fff;--line:rgba(15,40,64,.16)}}
:root[data-theme=light]{color-scheme:light;--bg:#eef3f7;--bg2:#d6e4ee;--text:#0b1b2b;--dim:#2f4a60;--accent:#0f766e;--ink:#fff;--line:rgba(15,40,64,.16)}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(120% 80% at 70% 110%,var(--bg2),var(--bg) 70%);color:var(--text);line-height:1.6}
main{max-width:34rem;text-align:center}
.mark{width:64px;height:64px;color:var(--text)}
.code{margin:12px 0 0;font:700 14px/1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.3em;color:var(--accent)}
h1{margin:8px 0 12px;font-size:clamp(28px,6vw,44px);line-height:1.15;letter-spacing:-.01em}
p{margin:0 0 28px;color:var(--dim)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:12px 24px;border-radius:999px;background:var(--accent);color:var(--ink);font-weight:700;text-decoration:none}
.btn:focus-visible,nav a:focus-visible{outline:3px solid #7dd3fc;outline-offset:3px}
nav ul{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 18px;margin:32px 0 0;padding:16px 0 0;border-top:1px solid var(--line);list-style:none}
nav a{display:inline-block;padding:8px 4px;color:var(--dim)}
</style>
</head>
<body>
<main>
${MARK}
<p class="code">404</p>
<h1 id="h">${e('notfound.heading')}</h1>
<p id="p">${e('notfound.text')}</p>
<a class="btn" id="home" href="${base}">${e('notfound.home')}</a>
<nav aria-label="Languages"><ul>
${LANGS.map((l) => `<li><a href="${base}${l.path}" lang="${l.htmlLang}" hreflang="${l.htmlLang}" data-lang-link="${l.code}">${escText(l.native)}</a></li>`).join('\n')}
</ul></nav>
</main>
<script>${script}</script>
</body>
</html>
`;
}

// ───────────────────────────────────────────────────────────── service worker

/** Files that are not needed offline (store / crawler assets and fallback image formats). */
function precacheable(rel: string): boolean {
  if (/^(sw\.js|404\.html|sitemap\.xml|robots\.txt|llms(-full)?\.txt|\.nojekyll|_headers|THIRD-PARTY-LICENSES\.txt)$/.test(rel)) return false;
  if (/^(og|screenshots|press)\//.test(rel)) return false; // press/: article images (Qiita), not used by the game
  // Result tracks (several MB each): streamed with Range requests, never stored by the service worker.
  if (/^audio\//.test(rel)) return false;
  if (/^hero\/.*\.(jpe?g|webp)$/.test(rel)) return false; // every browser that can run the game decodes AVIF
  // Loading-screen art (4 sizes × 2 formats per tip): a device uses one size, which the landing page
  // prefetches and the asset handler then keeps (runtime cache) — precaching all of them would cost MBs.
  if (/^loading\//.test(rel)) return false;
  if (/(^|\/)\./.test(rel)) return false;
  return true;
}

function serviceWorker(base: string, entries: [string, string][], version: string): string {
  const pages = LANGS.map((l) => l.path);
  return `/* STEELWAKE service worker ${VERSION} (${version}) — generated by scripts/postbuild.ts; do not edit. */
const VERSION = ${JSON.stringify(version)};
const PREFIX = 'steelwake-';
const CACHE = PREFIX + VERSION;
const BASE = ${JSON.stringify(base)};
const PAGES = ${JSON.stringify(pages)};
const PRECACHE = ${JSON.stringify(entries)};
const OPTIONAL = /\\.(?:png|jpe?g|webp|avif|svg|gif)$/;
const NAV_TIMEOUT = 3500;
const AUDIO = BASE + 'audio/';

const abs = (p) => new URL(BASE + p, self.location.origin).href;
const ROOT = abs('');
const MANIFEST_KEY = abs('__precache.json');
const PAGE_KEYS = new Set(PAGES.map(abs));

function pageKey(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  if (u.pathname.endsWith('/index.html')) u.pathname = u.pathname.slice(0, -10);
  return PAGE_KEYS.has(u.href) ? u.href : null;
}

/** A response safe to store and to serve for any request mode (no redirect flag). */
async function storable(res) {
  if (!res.redirected) return res;
  const body = await res.blob();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function previousEntries() {
  const found = new Map();
  for (const name of await caches.keys()) {
    if (!name.startsWith(PREFIX) || name === CACHE) continue;
    const cache = await caches.open(name);
    const manifest = await cache.match(MANIFEST_KEY);
    if (!manifest) continue;
    try {
      const revs = await manifest.json();
      for (const url of Object.keys(revs)) if (!found.has(url)) found.set(url, { rev: revs[url], cache });
    } catch (e) {}
  }
  return found;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      const old = await previousEntries();
      const revs = {};
      await Promise.all(
        PRECACHE.map(async ([path, rev]) => {
          const url = abs(path);
          const prev = old.get(url);
          if (prev && prev.rev === rev) {
            const hit = await prev.cache.match(url);
            if (hit) {
              await cache.put(url, hit);
              revs[url] = rev;
              return;
            }
          }
          try {
            const res = await fetch(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
            if (!res.ok) throw new Error(res.status + ' ' + url);
            await cache.put(url, await storable(res));
            revs[url] = rev;
          } catch (err) {
            if (!OPTIONAL.test(path)) throw err; // a missing image must not block offline support
          }
        }),
      );
      await cache.put(MANIFEST_KEY, new Response(JSON.stringify(revs), { headers: { 'content-type': 'application/json' } }));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.enable();
        } catch (e) {}
      }
      for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'SKIP_WAITING' || (data && data.type === 'SKIP_WAITING')) self.skipWaiting();
});

function offline() {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — STEELWAKE</title>' +
      '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#050b12;color:#e8f1f8;font:16px/1.6 system-ui,sans-serif;text-align:center">' +
      '<main><h1 style="font-size:28px">STEELWAKE</h1><p>You are offline. Connect once to download the game for offline play.</p></main>',
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

async function fromNetwork(event, key) {
  const res = (await event.preloadResponse) || (await fetch(event.request));
  if (key && res && res.ok && res.type === 'basic') {
    const copy = await storable(res.clone());
    const cache = await caches.open(CACHE);
    await cache.put(key, copy);
  }
  return res;
}

async function navigate(event, network, key) {
  const cache = await caches.open(CACHE);
  const cached = key ? await cache.match(key) : undefined;
  if (!cached) {
    try {
      return await network;
    } catch (err) {
      return (await cache.match(ROOT)) || offline();
    }
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(cached), NAV_TIMEOUT);
    network.then(
      (res) => {
        clearTimeout(timer);
        resolve(res && (res.ok || res.type === 'opaqueredirect') ? res : cached);
      },
      () => {
        clearTimeout(timer);
        resolve(cached);
      },
    );
  });
}

async function asset(event, url) {
  const cache = await caches.open(CACHE);
  const hit = (await cache.match(event.request)) || (await cache.match(url.origin + url.pathname));
  if (hit) return hit;
  const res = await fetch(event.request);
  if (res.status === 200 && res.type === 'basic' && !url.search) event.waitUntil(cache.put(event.request, res.clone()).catch(() => {}));
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Not handled at all (the browser goes straight to the network): non-GET requests (e.g. ranking
  // submissions), media Range requests, every cross-origin request (the online ranking API and anything
  // else off-site is never cached or intercepted) and everything under <base>audio/ (large result
  // tracks: network only, neither precached nor runtime-cached).
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (url.pathname.startsWith(AUDIO)) return;
  if (req.mode === 'navigate') {
    const key = pageKey(req.url);
    const network = fromNetwork(event, key);
    event.waitUntil(network.then(() => undefined, () => undefined));
    event.respondWith(navigate(event, network, key));
    return;
  }
  if (url.pathname === BASE + 'sw.js' || url.href === MANIFEST_KEY) return;
  event.respondWith(asset(event, url));
});
`;
}

// ───────────────────────────────────────────────────────────── main

async function main(): Promise<void> {
  const indexFile = join(DIST, 'index.html');
  if (!existsSync(indexFile)) throw new Error(`${indexFile} not found — run vite build first`);
  const template = readFileSync(indexFile, 'utf8');
  const { base, entry } = detectBase(template);
  log(`dist=${relative(ROOT, DIST) || '.'}  base=${base}  site=${SITE_URL}  version=${VERSION}`);

  // all keys the page uses must exist in the English dictionary
  const probe = parse(template, { blockTextElements: { script: true, style: true } });
  const used = new Set<string>();
  for (const el of probe.querySelectorAll('[data-i18n]')) used.add(el.getAttribute('data-i18n') ?? '');
  for (const el of probe.querySelectorAll('[data-i18n-attr]'))
    for (const pair of (el.getAttribute('data-i18n-attr') ?? '').split(';')) used.add(pair.split(':')[1]?.trim() ?? '');
  used.delete('');
  const missing = [...used].filter((k) => !(k in DICTS.en));
  if (missing.length) throw new Error(`index.html uses keys missing from src/i18n/landing/en.ts: ${missing.join(', ')}`);
  for (const l of LANGS) for (const k of used) if (!(k in DICTS[l.code])) warn(`${l.code} is missing "${k}"`);

  const bootSrc = /<script id="sw-boot">([\s\S]*?)<\/script>/.exec(template)?.[1] ?? '';
  const bootScript = bootSrc ? await minifyJs(bootSrc) : '';
  const game = findGameChunks(entry);
  const facts = await loadGameFacts();
  log(`game chunks: ${game.join(', ') || '(none)'}`);

  const pages = new Map<string, string>();
  for (const l of LANGS) {
    const out = localize(l.code, { template, base, bootScript, game, facts });
    const rel = `${l.path}index.html`;
    write(rel, out);
    pages.set(l.path, out);
  }

  write('sitemap.xml', sitemap());
  write('robots.txt', robots());
  write('llms.txt', llmsTxt(facts));
  write('llms-full.txt', llmsFullTxt(facts));
  write('404.html', await notFoundPage(base));
  write('.nojekyll', '');

  writeManifests(base);

  // service worker: every offline file, revisioned by content
  const entries: [string, string][] = [];
  for (const [path, content] of pages) entries.push([path, hash(content)]);
  for (const file of walk(DIST)) {
    const rel = relPath(file);
    if (/(^|\/)index\.html$/.test(rel) || !precacheable(rel)) continue;
    entries.push([rel, /^assets\//.test(rel) ? 'h' : hash(readFileSync(file))]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const version = hash(JSON.stringify(entries));
  write('sw.js', await minifyJs(serviceWorker(base, entries, version)));

  // report
  const gz = (s: string | Buffer) => gzipSync(s).length;
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
  const entryJs = readFileSync(join(DIST, entry));
  const precacheBytes = entries.reduce((sum, [p]) => sum + statSync(join(DIST, p === '' || p.endsWith('/') ? `${p}index.html` : p)).size, 0);
  log(`pages: ${[...pages].map(([p, h]) => `/${p} ${kb(gz(h))} gz`).join(', ')}`);
  log(`landing JS (${entry}): ${kb(gz(entryJs))} gz${gz(entryJs) > 15 * 1024 ? '  ← over the 15 KB budget' : ''}`);
  log(`service worker ${version}: ${entries.length} files, ${kb(precacheBytes)} precache`);
  log(`wrote sitemap.xml, robots.txt, llms.txt, llms-full.txt, 404.html, .nojekyll, sw.js${warnings ? ` (${warnings} warnings)` : ''}`);
}

main().catch((err) => {
  console.error('[postbuild] failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
