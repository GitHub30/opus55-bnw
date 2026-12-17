/**
 * Language flag icons — hand-built SVG from the official geometric constructions, all in a 3:2 box.
 * Used only to label languages in the language menu (decorative: the native language name is always
 * shown next to the flag). Works in the browser and in Node (postbuild pre-renders the current flag).
 *
 *   en → United States, ja → Japan, zh → China (Simplified Chinese), ko → South Korea, vi → Vietnam
 */
import { LANGS, type Lang } from '../app/contracts';

const r3 = (n: number): string => String(Math.round(n * 1000) / 1000);

/** Regular five-pointed star polygon (pentagram outline), first point at `deg` (SVG angles, -90 = up). */
function star(cx: number, cy: number, radius: number, deg = -90): string {
  const inner = radius * 0.381966; // cos72 / cos36
  let d = '';
  for (let i = 0; i < 10; i++) {
    const a = ((deg + i * 36) * Math.PI) / 180;
    const rr = i % 2 ? inner : radius;
    d += (i ? 'L' : 'M') + r3(cx + rr * Math.cos(a)) + ',' + r3(cy + rr * Math.sin(a));
  }
  return d + 'Z';
}

function usa(id: string): string {
  const h = 20 / 13; // stripe height
  let stripes = '';
  for (let i = 1; i < 13; i += 2) stripes += `M0,${r3(i * h)}h30v${r3(h)}H0z`;
  const cw = 12; // canton width: 40 % of the fly
  const ch = 7 * h; // canton height: seven stripes
  const dx = cw / 12; // 11 star columns
  const dy = ch / 10; // 9 star rows
  // 50 stars = a checkerboard lattice, drawn with a 2-star pattern tile.
  const rs = 0.6;
  const tile =
    `<pattern id="${id}" width="${r3(2 * dx)}" height="${r3(2 * dy)}" x="${r3(dx / 2)}" y="${r3(dy / 2)}" patternUnits="userSpaceOnUse">` +
    `<path fill="#fff" d="${star(dx / 2, dy / 2, rs)}${star(dx * 1.5, dy * 1.5, rs)}"/></pattern>`;
  return (
    `<defs>${tile}</defs><rect width="30" height="20" fill="#b22234"/><path fill="#fff" d="${stripes}"/>` +
    `<rect width="${cw}" height="${r3(ch)}" fill="#3c3b6e"/>` +
    `<rect width="${r3(cw - 0.5)}" height="${r3(ch - 0.5)}" fill="url(#${id})"/>`
  );
}

function japan(): string {
  // Disc diameter = 3/5 of the hoist, centred.
  return '<rect width="30" height="20" fill="#fff"/><circle cx="15" cy="10" r="6" fill="#bc002d"/>';
}

function china(): string {
  // Official 30 × 20 grid: large star at (5,5) r=3; small stars r=1, each pointing at the large star's centre.
  let d = star(5, 5, 3);
  for (const [x, y] of [
    [10, 2],
    [12, 4],
    [12, 7],
    [10, 9],
  ] as const) {
    d += star(x, y, 1, (Math.atan2(5 - y, 5 - x) * 180) / Math.PI);
  }
  return `<rect width="30" height="20" fill="#de2910"/><path fill="#ffde00" d="${d}"/>`;
}

function korea(): string {
  // viewBox -36 -24 72 48. Taegeuk Ø 24 (½ hoist); trigram bars 12 × 2, gaps 1, 6 from the circle,
  // laid on the flag diagonals (atan 2/3): geon ☰ upper-left, gon ☷ lower-right, gam ☵ upper-right, ri ☲ lower-left.
  const bars = 'M-6-25H6M-6-22H6M-6-19H6M-6 19H6M-6 22H6M-6 25H6';
  return (
    '<rect x="-36" y="-24" width="72" height="48" fill="#fff"/>' +
    `<g transform="rotate(-56.3099)"><path stroke="#000" stroke-width="2" d="${bars}"/>` +
    '<path stroke="#fff" d="M0 17V27"/><circle r="12" fill="#cd2e3a"/>' +
    '<path fill="#0047a0" d="M0-12A6 6 0 0 0 0 0A6 6 0 0 1 0 12A12 12 0 0 1 0-12Z"/></g>' +
    `<g transform="rotate(-123.6901)"><path stroke="#000" stroke-width="2" d="${bars}"/>` +
    '<path stroke="#fff" d="M0-23.5V-20.5M0 17V20.5M0 23.5V26.5"/></g>'
  );
}

function vietnam(): string {
  // Gold star centred, circumradius = 1/5 of the fly.
  return `<rect width="30" height="20" fill="#da251d"/><path fill="#ff0" d="${star(15, 10, 6)}"/>`;
}

let seq = 0;
const runtimePrefix = 'swf' + Math.random().toString(36).slice(2, 6);

export interface FlagOptions {
  className?: string;
  width?: number;
  height?: number;
  /** Deterministic id prefix (for build-time rendering). Ids are only needed by the US star pattern. */
  idPrefix?: string;
}

/** SVG markup of a language flag (decorative: aria-hidden). */
export function flagSvg(lang: Lang, opts: FlagOptions = {}): string {
  const w = opts.width ?? 24;
  const h = opts.height ?? 16;
  const vb = lang === 'ko' ? '-36 -24 72 48' : '0 0 30 20';
  let body: string;
  switch (lang) {
    case 'en':
      body = usa(`${opts.idPrefix ?? runtimePrefix}${++seq}`);
      break;
    case 'ja':
      body = japan();
      break;
    case 'zh':
      body = china();
      break;
    case 'ko':
      body = korea();
      break;
    case 'vi':
      body = vietnam();
      break;
    default:
      body = '<rect width="30" height="20" fill="#888"/>';
  }
  const cls = opts.className ? ` class="${opts.className}"` : '';
  return `<svg${cls} xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${w}" height="${h}" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
}

/** DOM element version of flagSvg (browser only). */
export function flagElement(lang: Lang, opts: FlagOptions = {}): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML = flagSvg(lang, opts);
  return tpl.content.firstElementChild as SVGSVGElement;
}

// ── language button markup (pure: shared by the runtime menu and the build-time pre-render)

export const LANG_CHEVRON =
  '<svg class="sw-lang-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const nativeName = (lang: Lang): string => LANGS.find((l) => l.code === lang)?.native ?? lang;
export const htmlTag = (lang: Lang): string => LANGS.find((l) => l.code === lang)?.htmlLang ?? lang;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}

/** Static markup of the closed language button (postbuild pre-renders it so the header paints its final layout before JS). */
export function langButtonHtml(lang: Lang, label: string, idPrefix = 'swlang'): string {
  return (
    `<button type="button" class="sw-lang-btn" id="${idPrefix}-btn" aria-haspopup="listbox" aria-expanded="false" ` +
    `aria-labelledby="${idPrefix}-label ${idPrefix}-name ${idPrefix}-code">` +
    `<span class="sw-vh" id="${idPrefix}-label">${escapeHtml(label)}</span>` +
    `<span class="sw-flag">${flagSvg(lang, { idPrefix: `${idPrefix}-f` })}</span>` +
    `<span class="sw-lang-name" id="${idPrefix}-name" lang="${htmlTag(lang)}">${escapeHtml(nativeName(lang))}</span>` +
    `<span class="sw-lang-code" id="${idPrefix}-code" aria-hidden="true">${lang.toUpperCase()}</span>${LANG_CHEVRON}</button>`
  );
}
