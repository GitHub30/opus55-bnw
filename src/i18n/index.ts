/**
 * i18n core — owned by the shell. Contract: src/app/contracts.ts (Translator, Lang, LANGS).
 *
 * Dictionaries: src/i18n/<ns>/<lang>.ts with `export default { key: 'text' }` for ns = landing | game.
 * They are code-split (import.meta.glob) and loaded on demand; missing files/keys fall back to
 * English, then to the key itself. Static landing pages are localized at build time
 * (scripts/postbuild.ts) through `data-i18n="key"` (text) and `data-i18n-attr="attr:key;attr2:key2"`;
 * setLang() swaps those at runtime too, so the landing behind the game follows in-game language changes.
 *
 * Interpolation: t('toast.upgraded', { name, level }) replaces {name} / {level}; numbers are formatted
 * with formatNumber() for the current language.
 */
import { LANGS, type Lang, type Translator } from '../app/contracts';
import { isLang, matchLang, settings } from '../app/settings';

export { LANGS };
export type { Lang, Translator };
export type Namespace = 'landing' | 'game';
type Dict = Record<string, string>;

const loaders = import.meta.glob<{ default: Dict }>('./{landing,game}/*.ts');

const dicts: Record<Namespace, Partial<Record<Lang, Dict>>> = { landing: {}, game: {} };
/** Strings shipped inline with the page (postbuild) — usable before any dictionary chunk loads. */
const seeds: Partial<Record<Lang, Dict>> = {};
const pending = new Map<string, Promise<void>>();
const usedNs = new Set<Namespace>();
const listeners = new Set<(lang: Lang) => void>();

const info = (lang: Lang) => LANGS.find((l) => l.code === lang) ?? LANGS[1];

/** BCP 47 tag used for <html lang> / Intl ('zh' → 'zh-Hans'). */
export function htmlLang(lang: Lang): string {
  return info(lang).htmlLang;
}

/** Map an <html lang> value back to a Lang. */
export function fromHtmlLang(tag: string | null | undefined): Lang | null {
  if (!tag) return null;
  const exact = LANGS.find((l) => l.htmlLang.toLowerCase() === tag.toLowerCase());
  return exact ? exact.code : matchLang(tag);
}

/** Saved preference → navigator.languages → 'en'. */
export function detectLang(): Lang {
  return settings.get().lang;
}

function urlLang(): Lang | null {
  if (typeof location === 'undefined') return null;
  const v = new URLSearchParams(location.search).get('lang');
  return isLang(v) ? v : null;
}

function initialLang(): Lang {
  return (
    urlLang() ??
    (typeof document !== 'undefined' ? fromHtmlLang(document.documentElement.getAttribute('lang')) : null) ??
    detectLang()
  );
}

let current: Lang = initialLang();

export function getLang(): Lang {
  return current;
}

function lookup(lang: Lang, key: string): string | undefined {
  return dicts.game[lang]?.[key] ?? dicts.landing[lang]?.[key] ?? seeds[lang]?.[key];
}

/** True if a translation (or English fallback) exists for the key. */
export function hasKey(key: string, lang: Lang = current): boolean {
  return lookup(lang, key) !== undefined || lookup('en', key) !== undefined;
}

export const t: Translator = (key, params) => {
  let s = lookup(current, key) ?? lookup('en', key) ?? key;
  if (params) {
    s = s.replace(/\{(\w+)\}/g, (m, name: string) => {
      const v = params[name];
      return v === undefined ? m : typeof v === 'number' ? formatNumber(v) : String(v);
    });
  }
  return s;
};

const numberFormats = new Map<string, Intl.NumberFormat>();

export function formatNumber(n: number, opts?: Intl.NumberFormatOptions): string {
  const k = current + (opts ? JSON.stringify(opts) : '');
  let f = numberFormats.get(k);
  if (!f) {
    try {
      f = new Intl.NumberFormat(htmlLang(current), opts);
    } catch {
      f = new Intl.NumberFormat('en', opts);
    }
    numberFormats.set(k, f);
  }
  return f.format(n);
}

/** Merge inline strings (e.g. the `ui.*` subset shipped in the page) for a language. */
export function seedStrings(lang: Lang, entries: Record<string, string>): void {
  seeds[lang] = { ...seeds[lang], ...entries };
}

function loadOne(ns: Namespace, lang: Lang): Promise<void> {
  if (dicts[ns][lang]) return Promise.resolve();
  const k = `${ns}/${lang}`;
  let p = pending.get(k);
  if (!p) {
    const loader = loaders[`./${ns}/${lang}.ts`];
    p = loader
      ? loader().then(
          (m) => {
            dicts[ns][lang] = m.default ?? {};
          },
          (err: unknown) => {
            pending.delete(k); // allow a retry later (offline, flaky network)
            console.warn(`[i18n] could not load ${k}`, err);
          },
        )
      : Promise.resolve().then(() => {
          dicts[ns][lang] = {}; // not written (yet) → English / key fallback
        });
    pending.set(k, p);
  }
  return p;
}

/** Load a namespace for a language (plus English as fallback). Never rejects. */
export async function loadNamespace(ns: Namespace, lang: Lang = current): Promise<void> {
  usedNs.add(ns);
  await Promise.all([loadOne(ns, lang), lang === 'en' ? undefined : loadOne(ns, 'en')]);
}

function documentHasStrings(): boolean {
  return typeof document !== 'undefined' && !!document.querySelector('[data-i18n],[data-i18n-attr]');
}

/**
 * Re-translate every [data-i18n] / [data-i18n-attr] element under `root` with the current language.
 * Only keys that resolve are applied, so untranslated markup keeps its text.
 */
export function applyTranslations(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key && hasKey(key)) el.textContent = t(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-attr]').forEach((el) => {
    for (const pair of (el.dataset.i18nAttr ?? '').split(';')) {
      const i = pair.indexOf(':');
      if (i < 1) continue;
      const attr = pair.slice(0, i).trim();
      const key = pair.slice(i + 1).trim();
      if (attr && key && hasKey(key)) el.setAttribute(attr, t(key));
    }
  });
}

/** Site base path ('/opus55-bnw/' in production, '/' in dev). */
export const BASE_URL: string = import.meta.env.BASE_URL || '/';

/** Absolute path of a language's landing page, e.g. '/opus55-bnw/ja/'. */
export function langPath(lang: Lang): string {
  return BASE_URL + info(lang).path;
}

/** Language encoded in a landing-page path ('/opus55-bnw/ja/' → 'ja', '/opus55-bnw/' → 'en'), or null. */
export function langFromPath(pathname: string): Lang | null {
  if (!pathname.startsWith(BASE_URL)) return null;
  const rest = pathname.slice(BASE_URL.length).replace(/index\.html$/, '');
  if (rest === '') return 'en';
  const m = /^([a-z]{2})\/$/.exec(rest);
  return m && isLang(m[1]) && m[1] !== 'en' ? m[1] : null;
}

function replaceUrl(lang: Lang): void {
  if (typeof location === 'undefined' || langFromPath(location.pathname) === null) return; // not a landing URL
  const url = new URL(langPath(lang), location.href);
  const q = new URLSearchParams(location.search);
  q.delete('lang');
  url.search = q.toString();
  url.hash = location.hash;
  history.replaceState(history.state, '', url);
}

/**
 * Switch language: loads the dictionaries in use (+ landing when the page has localizable markup),
 * updates <html lang>, swaps [data-i18n] texts, optionally persists the choice (default true) and
 * rewrites the URL to that language's page (default false). Listeners fire after the swap.
 */
export async function setLang(lang: Lang, opts: { persist?: boolean; updateUrl?: boolean } = {}): Promise<void> {
  if (!isLang(lang)) return;
  const nss = new Set(usedNs);
  const hasDom = documentHasStrings();
  if (hasDom) nss.add('landing');
  await Promise.all([...nss].map((ns) => loadNamespace(ns, lang)));
  const changed = lang !== current;
  current = lang;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = htmlLang(lang);
    if (hasDom) applyTranslations(document);
  }
  if (opts.persist ?? true) settings.set({ lang });
  if (opts.updateUrl) replaceUrl(lang);
  if (changed) {
    for (const cb of [...listeners]) {
      try {
        cb(lang);
      } catch (err) {
        console.error(err);
      }
    }
  }
}

export function onLangChange(cb: (lang: Lang) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
