/**
 * Settings store (localStorage key `sw.settings`) — owned by the shell.
 *
 * Only values the player explicitly changed are persisted (a sparse object), so the inline head
 * script can tell "the player picked a language" apart from "the language was detected".
 * Robust to corrupted JSON, wrong types, disabled storage (private mode / quota) — it then keeps
 * working in memory. Also keeps `<html data-theme>` / `<html data-theme-pref>` and the
 * `theme-color` metas in sync with the theme preference (and with the OS while it is `system`).
 */
import { LANGS, type Lang, type Settings, type SettingsStore, type ThemePref } from './contracts';

export const SETTINGS_KEY = 'sw.settings';

// ───────────────────────────────────────────────────────────── safe storage

/** localStorage that never throws (private mode, disabled cookies, quota, sandboxed iframes). */
export const safeStorage = {
  get(key: string): string | null {
    try {
      return globalThis.localStorage ? globalThis.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: string): boolean {
    try {
      globalThis.localStorage?.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  },
  remove(key: string): void {
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

/** Parse a JSON object from storage; anything else (null, arrays, garbage) yields {}. */
export function readJsonObject(key: string): Record<string, unknown> {
  const raw = safeStorage.get(key);
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ───────────────────────────────────────────────────────────── language helpers

const LANG_CODES = LANGS.map((l) => l.code) as readonly Lang[];

export function isLang(v: unknown): v is Lang {
  return typeof v === 'string' && (LANG_CODES as readonly string[]).includes(v);
}

/** Map a BCP 47 tag ('ja-JP', 'zh-Hant-TW', 'en-GB', 'vi') to a supported Lang, or null. */
export function matchLang(tag: string | null | undefined): Lang | null {
  if (!tag) return null;
  const primary = String(tag).trim().toLowerCase().split(/[-_]/)[0];
  return isLang(primary) ? primary : null;
}

/** First supported language in navigator.languages, else 'en'. */
export function browserLang(): Lang {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const list = nav ? (nav.languages && nav.languages.length ? nav.languages : [nav.language]) : [];
  for (const tag of list) {
    const l = matchLang(tag);
    if (l) return l;
  }
  return 'en';
}

// ───────────────────────────────────────────────────────────── schema

type Validators = { [K in keyof Settings]: (v: unknown) => Settings[K] | undefined };

const unit = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const oneOf =
  <T extends string | number>(...allowed: T[]) =>
  (v: unknown): T | undefined =>
    (allowed as unknown[]).includes(v) ? (v as T) : undefined;

const VALIDATE: Validators = {
  quality: oneOf('auto', 'low', 'medium', 'high', 'ultra'),
  masterVolume: unit,
  musicVolume: unit,
  sfxVolume: unit,
  muted: bool,
  theme: oneOf<ThemePref>('system', 'light', 'dark'),
  lang: (v) => (isLang(v) ? v : undefined),
  autoFullscreen: bool,
  healthBars: oneOf('always', 'damaged', 'never'),
  cameraShake: bool,
  showFps: bool,
  diagnostics: bool,
  speed: oneOf<1 | 2 | 3>(1, 2, 3),
};
const KEYS = Object.keys(VALIDATE) as (keyof Settings)[];

function defaults(): Settings {
  return {
    quality: 'auto',
    masterVolume: 0.8,
    musicVolume: 0.6,
    sfxVolume: 0.9,
    muted: false,
    theme: 'system',
    lang: browserLang(),
    autoFullscreen: true,
    healthBars: 'damaged',
    cameraShake: true,
    showFps: false,
    diagnostics: true,
    speed: 1,
  };
}

function sanitize(obj: Record<string, unknown>): Partial<Settings> {
  const out: Partial<Record<keyof Settings, unknown>> = {};
  for (const k of KEYS) {
    if (!(k in obj)) continue;
    const v = VALIDATE[k](obj[k]);
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<Settings>;
}

// ───────────────────────────────────────────────────────────── store

type Listener = (s: Readonly<Settings>, changed: (keyof Settings)[]) => void;

class LocalSettingsStore implements SettingsStore {
  private overrides: Partial<Settings>;
  private current: Readonly<Settings>;
  private readonly listeners = new Set<Listener>();

  constructor() {
    this.overrides = sanitize(readJsonObject(SETTINGS_KEY));
    this.current = Object.freeze({ ...defaults(), ...this.overrides });
    if (typeof window !== 'undefined') {
      // Another tab changed the settings → adopt them.
      window.addEventListener('storage', (e) => {
        if (e.key !== SETTINGS_KEY && e.key !== null) return;
        this.overrides = sanitize(readJsonObject(SETTINGS_KEY));
        this.commit({ ...defaults(), ...this.overrides });
      });
    }
  }

  get(): Readonly<Settings> {
    return this.current;
  }

  /** True if the player explicitly chose this value (it is persisted). */
  isExplicit(key: keyof Settings): boolean {
    return key in this.overrides;
  }

  set(patch: Partial<Settings>): void {
    const clean = sanitize(patch as Record<string, unknown>);
    const next = { ...this.overrides, ...clean };
    this.overrides = next;
    safeStorage.set(SETTINGS_KEY, JSON.stringify(next));
    this.commit({ ...this.current, ...clean });
  }

  /** Forget every explicit choice (back to defaults). */
  reset(): void {
    this.overrides = {};
    safeStorage.remove(SETTINGS_KEY);
    this.commit(defaults());
  }

  subscribe(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private commit(next: Settings): void {
    const changed = KEYS.filter((k) => next[k] !== this.current[k]);
    if (!changed.length) return;
    this.current = Object.freeze(next);
    for (const cb of [...this.listeners]) {
      try {
        cb(this.current, changed);
      } catch (err) {
        console.error(err);
      }
    }
  }
}

export const settings: SettingsStore & { isExplicit(key: keyof Settings): boolean; reset(): void } =
  new LocalSettingsStore();

// ───────────────────────────────────────────────────────────── theme sync

/** Browser UI colours (match --sw-bg of tokens.css). */
export const THEME_COLORS = { light: '#eef3f7', dark: '#050b12' } as const;

export function systemTheme(): 'light' | 'dark' {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function resolveTheme(pref: ThemePref): 'light' | 'dark' {
  return pref === 'light' || pref === 'dark' ? pref : systemTheme();
}

/** Apply a theme preference to <html> (data-theme + data-theme-pref) and the theme-color metas. */
export function applyTheme(pref: ThemePref = settings.get().theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const theme = resolveTheme(pref);
  root.dataset.theme = theme;
  root.dataset.themePref = pref;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
    // Explicit choice → both metas show the chosen colour; system → each meta keeps its own media colour.
    const own = (m.media || '').includes('light') ? THEME_COLORS.light : THEME_COLORS.dark;
    m.content = pref === 'system' ? own : THEME_COLORS[theme];
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  settings.subscribe((s, changed) => {
    if (changed.includes('theme')) applyTheme(s.theme);
  });
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => {
      if (settings.get().theme === 'system') applyTheme('system');
    });
  }
}
