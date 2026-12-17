/**
 * Accessible language picker (collapsible listbox) with flag icons — reusable on the landing page
 * and in the in-game settings.
 *
 *   const menu = createLangMenu(container, { value: getLang(), onSelect: (lang) => … });
 *
 * Pattern: <button aria-haspopup="listbox" aria-expanded> + <ul role="listbox" aria-activedescendant>.
 * Keyboard: Enter / Space / ↓ / ↑ open; ↑ ↓ Home End move; Enter / Space select; Esc closes; Tab leaves;
 * type-ahead on names. Closes on outside pointer-down and focus loss. Opens upward when there is
 * no room below (placement 'auto').
 * Styles: `.sw-lang*` classes (src/landing/lang-menu.css). They are part of the landing page's
 * critical CSS; on other pages the stylesheet is injected automatically on first use.
 */
import { LANGS, type Lang } from '../app/contracts';
import { escapeHtml, flagSvg, htmlTag, LANG_CHEVRON as CHEVRON, nativeName } from './flags';

export { langButtonHtml } from './flags';
import { hasKey, t } from './index';

export interface LangMenuOptions {
  /** Selected language (default: first of `langs`). */
  value?: Lang;
  /** Called when the user picks a different language. */
  onSelect(lang: Lang): void | Promise<void>;
  /** Accessible label (default t('ui.lang.label') → "Language"). */
  label?: string;
  /** 'full' shows the native name, 'compact' a short code; 'responsive' switches by width (default). */
  variant?: 'full' | 'compact' | 'responsive';
  /** Horizontal alignment of the popup relative to the button (default 'end'). */
  align?: 'start' | 'end';
  /** Vertical placement of the popup (default 'auto' = below unless there is no room). */
  placement?: 'auto' | 'down' | 'up';
  /** Languages and order (default: LANGS order). */
  langs?: readonly Lang[];
  /** Extra class on the root element. */
  className?: string;
}

export interface LangMenu {
  readonly element: HTMLElement;
  readonly value: Lang;
  readonly isOpen: boolean;
  setValue(lang: Lang): void;
  setLabel(label: string): void;
  open(): void;
  close(focusButton?: boolean): void;
  destroy(): void;
}

const CHECK =
  '<svg class="sw-lang-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let uid = 0;
let cssRequested = false;

/** Inject the component CSS when the page does not already ship it (in-game / sandbox pages). */
function ensureCss(): void {
  if (cssRequested || typeof document === 'undefined') return;
  cssRequested = true;
  if (getComputedStyle(document.documentElement).getPropertyValue('--sw-lang-menu').trim()) return;
  import('../landing/lang-menu.css?inline')
    .then((m) => {
      const style = document.createElement('style');
      style.dataset.swLangMenu = '';
      style.textContent = m.default;
      document.head.append(style);
    })
    .catch(() => {
      cssRequested = false;
    });
}

export function createLangMenu(container: HTMLElement, opts: LangMenuOptions): LangMenu {
  ensureCss();
  const langs = (opts.langs ?? LANGS.map((l) => l.code)).filter((l, i, a) => a.indexOf(l) === i);
  let value: Lang = opts.value && langs.includes(opts.value) ? opts.value : langs[0];
  let label = opts.label ?? (hasKey('ui.lang.label') ? t('ui.lang.label') : 'Language');
  const id = `swlang${++uid}`;
  let isOpen = false;
  let active = 0;
  let typed = '';
  let typedAt = 0;

  const root = document.createElement('div');
  root.className = ['sw-lang', `sw-lang--${opts.variant ?? 'responsive'}`, opts.className ?? ''].join(' ').trim();
  if ((opts.align ?? 'end') === 'start') root.classList.add('sw-lang--start');

  const labelEl = document.createElement('span');
  labelEl.className = 'sw-vh';
  labelEl.id = `${id}-label`;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sw-lang-btn';
  button.id = `${id}-btn`;
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', `${id}-list`);
  // the short code shown on narrow screens is part of the name too (WCAG 2.5.3 label in name)
  button.setAttribute('aria-labelledby', `${id}-label ${id}-name ${id}-code`);

  const list = document.createElement('ul');
  list.className = 'sw-lang-list';
  list.id = `${id}-list`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-labelledby', `${id}-label`);
  list.tabIndex = -1;
  list.hidden = true;

  const options = langs.map((lang) => {
    const li = document.createElement('li');
    li.id = `${id}-${lang}`;
    li.className = 'sw-lang-opt';
    li.setAttribute('role', 'option');
    li.dataset.lang = lang;
    li.lang = htmlTag(lang);
    li.innerHTML = `<span class="sw-flag">${flagSvg(lang)}</span><span class="sw-lang-native">${escapeHtml(nativeName(lang))}</span>${CHECK}`;
    list.append(li);
    return li;
  });

  function renderButton(): void {
    labelEl.textContent = label;
    button.innerHTML =
      `<span class="sw-flag">${flagSvg(value)}</span>` +
      `<span class="sw-lang-name" id="${id}-name" lang="${htmlTag(value)}">${escapeHtml(nativeName(value))}</span>` +
      `<span class="sw-lang-code" id="${id}-code" aria-hidden="true">${value.toUpperCase()}</span>${CHEVRON}`;
    button.prepend(labelEl);
    options.forEach((li) => li.setAttribute('aria-selected', String(li.dataset.lang === value)));
  }

  function setActive(i: number): void {
    active = Math.max(0, Math.min(options.length - 1, i));
    options.forEach((li, j) => li.classList.toggle('is-active', j === active));
    list.setAttribute('aria-activedescendant', options[active].id);
    options[active].scrollIntoView?.({ block: 'nearest' });
  }

  function place(): void {
    root.classList.remove('sw-lang--up');
    const mode = opts.placement ?? 'auto';
    if (mode === 'up') return void root.classList.add('sw-lang--up');
    if (mode === 'down') return;
    const b = button.getBoundingClientRect();
    const need = list.offsetHeight + 12;
    const below = window.innerHeight - b.bottom;
    if (below < need && b.top > below) root.classList.add('sw-lang--up');
  }

  function open(): void {
    if (isOpen) return;
    isOpen = true;
    list.hidden = false;
    root.classList.add('is-open');
    button.setAttribute('aria-expanded', 'true');
    place();
    setActive(Math.max(0, langs.indexOf(value)));
    list.focus({ preventScroll: true });
    document.addEventListener('pointerdown', onOutside, true);
  }

  function close(focusButton = true): void {
    if (!isOpen) return;
    isOpen = false;
    list.hidden = true;
    root.classList.remove('is-open', 'sw-lang--up');
    button.setAttribute('aria-expanded', 'false');
    list.removeAttribute('aria-activedescendant');
    document.removeEventListener('pointerdown', onOutside, true);
    if (focusButton) button.focus({ preventScroll: true });
  }

  function choose(i: number): void {
    const lang = langs[i];
    close(true);
    if (!lang || lang === value) return;
    value = lang;
    renderButton();
    void opts.onSelect(lang);
  }

  function onOutside(e: PointerEvent): void {
    if (!root.contains(e.target as Node)) close(false);
  }

  function typeahead(ch: string): void {
    const now = performance.now();
    typed = now - typedAt > 700 ? ch : typed + ch;
    typedAt = now;
    const q = typed.toLowerCase();
    const n = options.length;
    const start = typed.length > 1 ? active : active + 1;
    for (let k = 0; k < n; k++) {
      const j = (start + k) % n;
      const lang = langs[j];
      if (nativeName(lang).toLowerCase().startsWith(q) || lang.startsWith(q)) return setActive(j);
    }
  }

  button.addEventListener('click', () => (isOpen ? close(true) : open()));
  button.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open();
    }
  });
  list.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'ArrowDown':
        setActive(active + 1);
        break;
      case 'ArrowUp':
        setActive(active - 1);
        break;
      case 'Home':
      case 'PageUp':
        setActive(0);
        break;
      case 'End':
      case 'PageDown':
        setActive(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        choose(active);
        break;
      case 'Escape':
        close(true);
        break;
      case 'Tab':
        close(false);
        return; // let focus move on
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          typeahead(e.key);
          break;
        }
        return;
    }
    e.preventDefault();
    e.stopPropagation(); // keep game hotkeys (Esc, Space, letters) out of the open menu
  });
  list.addEventListener('pointermove', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('.sw-lang-opt');
    if (li) {
      const j = options.indexOf(li as HTMLLIElement);
      if (j >= 0 && j !== active) setActive(j);
    }
  });
  list.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('.sw-lang-opt');
    if (li) choose(options.indexOf(li as HTMLLIElement));
  });
  root.addEventListener('focusout', (e) => {
    const next = e.relatedTarget as Node | null;
    if (isOpen && next && !root.contains(next)) close(false);
  });

  renderButton();
  root.append(button, list);
  container.replaceChildren(root);

  return {
    element: root,
    get value() {
      return value;
    },
    get isOpen() {
      return isOpen;
    },
    setValue(lang: Lang) {
      if (!langs.includes(lang) || lang === value) return;
      value = lang;
      renderButton();
    },
    setLabel(next: string) {
      label = next;
      labelEl.textContent = next;
    },
    open,
    close,
    destroy() {
      close(false);
      root.remove();
    },
  };
}
