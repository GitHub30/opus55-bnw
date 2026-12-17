/**
 * STEELWAKE app icons — original artwork: a steel bow-wave chevron riding a swell, on a deep
 * navy-to-teal sea gradient. The chevron is the same mark as the landing-page logo.
 *
 *   npx tsx scripts/icons.ts                  → public/favicon.svg + public/icons/*.png
 *   npx tsx scripts/icons.ts --placeholders   → also simple placeholder hero / og / manifest screenshots
 *                                               (only where the file does not exist yet; --force overwrites)
 *
 * The real hero / og / screenshot images are rendered from the game by scripts/render-assets.ts and
 * written to the same paths; the placeholders only keep the build and Lighthouse runs complete until then.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const ARGS = new Set(process.argv.slice(2));
const FORCE = ARGS.has('--force');

/** Logo mark (64×64 box): outer bow chevron + inner wake chevron. Shared with index.html. */
const MARK_OUTER = 'M32 5Q22.5 29 3 57h13Q26 39 32 27q6 12 16 30h13Q41.5 29 32 5Z';
const MARK_INNER = 'M32 36q-4.5 10-11 21h7q2.6-5.6 4-9 1.4 3.4 4 9h7q-6.5-11-11-21Z';

const NAVY = '#071a2c';
const DEEP = '#0a3049';
const TEAL = '#0e7a72';
const STEEL_HI = '#ffffff';
const STEEL_LO = '#b4cfe0';
const AQUA = '#2dd4bf';
const FOAM = '#8fe3f5';

function out(rel: string): string {
  const file = join(PUBLIC, rel);
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

function log(msg: string): void {
  console.log(`[icons] ${msg}`);
}

/**
 * The icon artwork on a 512 box.
 * @param shape  'rounded' = rounded square with transparent corners (purpose "any");
 *               'square'  = full bleed (maskable / Apple touch icon — the platform applies its own mask).
 * @param scale  scale of the artwork around the centre (maskable icons keep it inside the 80 % safe circle).
 */
function iconSvg(shape: 'rounded' | 'square', scale = 1, size = 512): string {
  const bg = shape === 'rounded' ? '<rect width="512" height="512" rx="114" fill="url(#bg)"/><rect width="512" height="512" rx="114" fill="url(#glow)"/>' : '<rect width="512" height="512" fill="url(#bg)"/><rect width="512" height="512" fill="url(#glow)"/>';
  const rim = shape === 'rounded' ? '<rect x="3" y="3" width="506" height="506" rx="111" fill="none" stroke="#ffffff" stroke-opacity=".10" stroke-width="6"/>' : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="${NAVY}"/><stop offset=".52" stop-color="${DEEP}"/><stop offset="1" stop-color="${TEAL}"/>
  </linearGradient>
  <radialGradient id="glow" cx=".5" cy=".36" r=".62">
    <stop offset="0" stop-color="#5eead4" stop-opacity=".26"/><stop offset=".6" stop-color="#5eead4" stop-opacity=".05"/><stop offset="1" stop-color="#5eead4" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="steel" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="${STEEL_HI}"/><stop offset="1" stop-color="${STEEL_LO}"/>
  </linearGradient>
  <linearGradient id="wake" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="${FOAM}" stop-opacity="0"/><stop offset=".5" stop-color="${FOAM}" stop-opacity=".9"/><stop offset="1" stop-color="${FOAM}" stop-opacity="0"/>
  </linearGradient>
</defs>
${bg}
<g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
  <g transform="translate(256 226) scale(5) translate(-32 -31)">
    <path d="${MARK_OUTER}" fill="url(#steel)"/>
    <path d="${MARK_INNER}" fill="${AQUA}"/>
  </g>
  <path d="M96 404q40-20 80 0t80 0 80 0 80 0" fill="none" stroke="url(#wake)" stroke-width="13" stroke-linecap="round"/>
  <path d="M150 438q26-12 53 0t53 0 53 0 53 0" fill="none" stroke="url(#wake)" stroke-opacity=".55" stroke-width="9" stroke-linecap="round"/>
</g>
${rim}
</svg>`;
}

/** Small, crisp favicon: mark only (wake lines would turn to mush at 16 px). */
function faviconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${NAVY}"/><stop offset=".52" stop-color="${DEEP}"/><stop offset="1" stop-color="${TEAL}"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#b)"/><g transform="translate(32 33) scale(.8) translate(-32 -31)"><path d="${MARK_OUTER}" fill="#f4f9fc"/><path d="${MARK_INNER}" fill="${AQUA}"/></g></svg>\n`;
}

/** Manifest shortcut icon: a play glyph on the icon background. */
function playSvg(size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 96 96"><defs><linearGradient id="b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${NAVY}"/><stop offset=".52" stop-color="${DEEP}"/><stop offset="1" stop-color="${TEAL}"/></linearGradient></defs><rect width="96" height="96" rx="22" fill="url(#b)"/><path d="M38 29.5v37a2.5 2.5 0 0 0 3.8 2.1l29.6-18.5a2.5 2.5 0 0 0 0-4.2L41.8 27.4A2.5 2.5 0 0 0 38 29.5z" fill="#f4f9fc"/></svg>`;
}

async function png(svg: string, size: number, file: string, opts: { opaque?: boolean } = {}): Promise<void> {
  let img = sharp(Buffer.from(svg), { density: 72 }).resize(size, size, { kernel: 'lanczos3' });
  if (opts.opaque) img = img.flatten({ background: NAVY });
  await img.png({ compressionLevel: 9, adaptiveFiltering: true, palette: true, quality: 92, effort: 10, dither: 0.6 }).toFile(out(file));
  log(`wrote ${file}`);
}

async function icons(): Promise<void> {
  writeFileSync(out('favicon.svg'), faviconSvg());
  log('wrote favicon.svg');
  const rounded = iconSvg('rounded', 1, 1024);
  await png(rounded, 512, 'icons/icon-512.png');
  await png(rounded, 192, 'icons/icon-192.png');
  // Maskable: everything that matters inside the central 80 % circle.
  const maskable = iconSvg('square', 0.8, 1024);
  await png(maskable, 512, 'icons/maskable-512.png', { opaque: true });
  await png(maskable, 192, 'icons/maskable-192.png', { opaque: true });
  // Apple touch icon: full bleed and opaque (iOS rounds the corners itself and turns alpha black).
  await png(iconSvg('square', 0.86, 720), 180, 'icons/apple-touch-icon.png', { opaque: true });
  await png(playSvg(192), 96, 'icons/shortcut-play-96.png');
}

// ───────────────────────────────── placeholders ─────────────────────────────────

/** Deterministic PRNG for the sun glitter. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A dusk seascape (1600×900 design box, sliced to fill any aspect ratio). */
function oceanSvg(w: number, h: number, overlay = ''): string {
  const rnd = lcg(20261217);
  const glitter: string[] = [];
  for (let i = 0; i < 140; i++) {
    const t = rnd();
    const y = 600 + Math.pow(t, 1.6) * 300;
    const spread = 30 + (y - 600) * 0.9;
    const x = 1150 + (rnd() - 0.5) * 2 * spread * (0.35 + 0.65 * rnd());
    const len = 6 + (y - 600) * 0.22 * (0.4 + rnd());
    const op = (0.12 + 0.5 * rnd()) * (1 - Math.abs(x - 1150) / (spread + 1)) * 0.9;
    if (op > 0.02) glitter.push(`<rect x="${(x - len / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${len.toFixed(1)}" height="${(1 + (y - 600) / 150).toFixed(2)}" fill="#ffe2b0" fill-opacity="${op.toFixed(3)}"/>`);
  }
  const waves: string[] = [];
  for (let i = 0; i < 16; i++) {
    const y = 606 + Math.pow(i / 15, 1.7) * 290;
    const a = 1.5 + i * 0.7;
    const step = 60 + i * 14;
    let d = `M-40 ${y.toFixed(1)}`;
    for (let x = -40; x < 1640; x += step) d += `q${(step / 2).toFixed(1)} ${(-a).toFixed(1)} ${step} 0`;
    waves.push(`<path d="${d}" fill="none" stroke="#9fd8e8" stroke-opacity="${(0.035 + i * 0.004).toFixed(3)}" stroke-width="${(1 + i * 0.12).toFixed(2)}"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">
<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#040b15"/><stop offset=".45" stop-color="#0a1d30"/><stop offset=".78" stop-color="#1b3548"/><stop offset=".93" stop-color="#3d5260"/><stop offset="1" stop-color="#7a7366"/>
  </linearGradient>
  <radialGradient id="sun" cx="1150" cy="596" r="760" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#ffe0a3" stop-opacity=".95"/><stop offset=".04" stop-color="#ffc56b" stop-opacity=".5"/><stop offset=".2" stop-color="#f59e0b" stop-opacity=".14"/><stop offset=".55" stop-color="#f59e0b" stop-opacity=".04"/><stop offset="1" stop-color="#f59e0b" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#1f3f50"/><stop offset=".25" stop-color="#0f2c3d"/><stop offset="1" stop-color="#020a12"/>
  </linearGradient>
  <radialGradient id="reflect" cx="1150" cy="640" r="420" gradientTransform="translate(1150 640) scale(.42 1) translate(-1150 -640)" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#ffcf87" stop-opacity=".42"/><stop offset=".5" stop-color="#f59e0b" stop-opacity=".1"/><stop offset="1" stop-color="#f59e0b" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#c9b48f" stop-opacity="0"/><stop offset=".5" stop-color="#c9b48f" stop-opacity=".14"/><stop offset="1" stop-color="#c9b48f" stop-opacity="0"/>
  </linearGradient>
</defs>
<rect width="1600" height="600" fill="url(#sky)"/>
<rect width="1600" height="600" fill="url(#sun)"/>
<rect y="598" width="1600" height="302" fill="url(#sea)"/>
<rect y="598" width="1600" height="302" fill="url(#reflect)"/>
${waves.join('')}
${glitter.join('')}
<rect y="572" width="1600" height="52" fill="url(#haze)"/>
${overlay}
</svg>`;
}

function brandOverlay(o: { x: number; y: number; size: number; title?: boolean; tagline?: string; facts?: string; scrim?: boolean }): string {
  const s = o.size / 64;
  const scrim = o.scrim
    ? '<defs><linearGradient id="scrim" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#030a12" stop-opacity=".86"/><stop offset=".55" stop-color="#030a12" stop-opacity=".45"/><stop offset="1" stop-color="#030a12" stop-opacity="0"/></linearGradient></defs><rect width="1600" height="900" fill="url(#scrim)"/>'
    : '';
  const font = "Inter, 'Inter Display', 'DejaVu Sans', Arial, sans-serif";
  const text = o.title
    ? `<text x="${o.x}" y="${o.y + o.size + 150}" font-family="${font}" font-size="150" font-weight="800" letter-spacing="6" fill="#f4f9fc">STEELWAKE</text>` +
      (o.tagline ? `<text x="${o.x + 4}" y="${o.y + o.size + 232}" font-family="${font}" font-size="54" font-weight="600" fill="#cfe3ef">${o.tagline}</text>` : '') +
      (o.facts ? `<text x="${o.x + 4}" y="${o.y + o.size + 306}" font-family="${font}" font-size="38" font-weight="500" fill="#5eead4">${o.facts}</text>` : '')
    : '';
  return `${scrim}<g transform="translate(${o.x} ${o.y}) scale(${s})"><path d="${MARK_OUTER}" fill="#f4f9fc"/><path d="${MARK_INNER}" fill="${AQUA}"/></g>${text}`;
}

async function writeImage(svg: string, w: number, h: number, rel: string): Promise<void> {
  const file = join(PUBLIC, rel);
  if (existsSync(file) && !FORCE) {
    log(`keep ${rel} (exists)`);
    return;
  }
  const img = sharp(Buffer.from(svg)).resize(w, h, { fit: 'cover' });
  if (rel.endsWith('.avif')) await img.avif({ quality: 50, effort: 6 }).toFile(out(rel));
  else if (rel.endsWith('.webp')) await img.webp({ quality: 74, effort: 6 }).toFile(out(rel));
  else await img.jpeg({ quality: 80, mozjpeg: true, progressive: true }).toFile(out(rel));
  log(`wrote ${rel}`);
}

async function placeholders(): Promise<void> {
  for (const w of [640, 960, 1280, 1920]) {
    const h = Math.round((w * 9) / 16);
    const svg = oceanSvg(w, h);
    for (const ext of ['avif', 'webp', 'jpg']) await writeImage(svg, w, h, `hero/hero-${w}.${ext}`);
  }
  await writeImage(
    oceanSvg(1200, 630, brandOverlay({ x: 110, y: 150, size: 150, title: true, tagline: 'Naval siege strategy in photoreal 3D', facts: 'Free  ·  No download  ·  Works offline', scrim: true })),
    1200,
    630,
    'og/og-image.jpg',
  );
  const manifest = JSON.parse(readFileSync(join(PUBLIC, 'manifest.webmanifest'), 'utf8')) as { screenshots?: { src: string; sizes: string }[] };
  for (const shot of manifest.screenshots ?? []) {
    const [w, h] = shot.sizes.split('x').map(Number);
    const overlay = w >= h ? brandOverlay({ x: 610, y: 300, size: 380 }) : brandOverlay({ x: 650, y: 330, size: 300 });
    await writeImage(oceanSvg(w, h, overlay), w, h, shot.src.replace(/^\.?\//, ''));
  }
}

async function main(): Promise<void> {
  await icons();
  if (ARGS.has('--placeholders')) await placeholders();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
