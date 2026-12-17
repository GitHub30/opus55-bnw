/**
 * Settings form shared by the menu Settings sheet (all fields) and the HUD quick-settings popover
 * (a subset). Native controls only (radio groups styled as segmented buttons, range sliders,
 * checkbox switches) so keyboard and screen-reader support come for free. Every change is written to
 * the SettingsStore immediately; external changes are reflected through subscribe().
 */
import type { Lang, ProgressStore, Settings, SettingsStore, Translator } from '../app/contracts';
import { createLangMenu, type LangMenu } from '../i18n/langMenu';
import { getLang } from '../i18n';
import { el, nextId, rotatedRangeTouchGuard } from './dom';
import { icon, type IconName } from './icons';
import './settings.css';

export type SettingsField =
  | 'quality'
  | 'masterVolume'
  | 'musicVolume'
  | 'sfxVolume'
  | 'muted'
  | 'theme'
  | 'lang'
  | 'autoFullscreen'
  | 'healthBars'
  | 'cameraShake'
  | 'showFps'
  | 'diagnostics'
  | 'resetProgress';

export interface SettingsFormOptions {
  t: Translator;
  settings: SettingsStore;
  fields: readonly SettingsField[];
  /** Section headings (full sheet) vs a flat list (quick popover). */
  sections?: boolean;
  onLanguage?(lang: Lang): void;
  progress?: ProgressStore;
  /** Called after progress was reset (menus refresh their stage list). */
  onProgressReset?(): void;
  /** Announce a short status message (screen readers / toast). */
  announce?(text: string): void;
}

export interface SettingsForm {
  readonly element: HTMLElement;
  relabel(): void;
  /** Re-read the store (e.g. when the sheet is opened). */
  sync(): void;
  destroy(): void;
}

type Choice = { value: string; key: string };
interface Spec {
  key: keyof Settings | 'resetProgress';
  kind: 'segment' | 'range' | 'switch' | 'lang' | 'action';
  label: string;
  /** Explanation under the control (switches), linked with aria-describedby. */
  help?: string;
  choices?: Choice[];
  section: 'graphics' | 'audio' | 'display' | 'gameplay' | 'data';
  icon?: IconName;
}

const SPECS: Record<SettingsField, Spec> = {
  quality: {
    key: 'quality',
    kind: 'segment',
    label: 'settings.quality',
    section: 'graphics',
    choices: ['auto', 'low', 'medium', 'high', 'ultra'].map((v) => ({ value: v, key: `settings.q.${v}` })),
  },
  masterVolume: { key: 'masterVolume', kind: 'range', label: 'settings.master', section: 'audio' },
  musicVolume: { key: 'musicVolume', kind: 'range', label: 'settings.music', section: 'audio' },
  sfxVolume: { key: 'sfxVolume', kind: 'range', label: 'settings.sfx', section: 'audio' },
  muted: { key: 'muted', kind: 'switch', label: 'settings.mute', section: 'audio' },
  theme: {
    key: 'theme',
    kind: 'segment',
    label: 'settings.theme',
    section: 'display',
    choices: ['system', 'light', 'dark'].map((v) => ({ value: v, key: `settings.theme.${v}` })),
  },
  lang: { key: 'lang', kind: 'lang', label: 'settings.language', section: 'display' },
  autoFullscreen: { key: 'autoFullscreen', kind: 'switch', label: 'settings.autoFullscreen', section: 'display' },
  healthBars: {
    key: 'healthBars',
    kind: 'segment',
    label: 'settings.healthBars',
    section: 'gameplay',
    choices: ['always', 'damaged', 'never'].map((v) => ({ value: v, key: `settings.hb.${v}` })),
  },
  cameraShake: { key: 'cameraShake', kind: 'switch', label: 'settings.cameraShake', section: 'gameplay' },
  showFps: { key: 'showFps', kind: 'switch', label: 'settings.showFps', section: 'gameplay' },
  diagnostics: { key: 'diagnostics', kind: 'switch', label: 'settings.diagnostics', help: 'settings.diagnosticsHelp', section: 'data' },
  resetProgress: { key: 'resetProgress', kind: 'action', label: 'settings.resetProgress', section: 'data', icon: 'trash' },
};

const SECTION_ICON: Record<Spec['section'], IconName> = {
  graphics: 'palette',
  audio: 'sound',
  display: 'fullscreen',
  gameplay: 'target',
  data: 'trash',
};

export function createSettingsForm(opts: SettingsFormOptions): SettingsForm {
  const { t, settings } = opts;
  const form = el('div', 'sws-form' + (opts.sections ? ' sws-form--sections' : ' sws-form--flat'));
  const relabelers: (() => void)[] = [];
  const syncers: (() => void)[] = [];
  let langMenu: LangMenu | null = null;
  const sectionEls = new Map<Spec['section'], HTMLElement>();

  function container(spec: Spec): HTMLElement {
    if (!opts.sections) return form;
    let sec = sectionEls.get(spec.section);
    if (!sec) {
      sec = el('section', 'sws-section');
      const id = nextId('sws-sec');
      const h = el('h3', 'sws-section-title', { id });
      sec.setAttribute('aria-labelledby', id);
      sec.append(h);
      relabelers.push(() => {
        h.innerHTML = `${icon(SECTION_ICON[spec.section])}<span></span>`;
        (h.lastElementChild as HTMLElement).textContent = t(`settings.${spec.section === 'audio' ? 'audio' : spec.section}`);
      });
      sectionEls.set(spec.section, sec);
      form.append(sec);
    }
    return sec;
  }

  for (const field of opts.fields) {
    const spec = SPECS[field];
    const parent = container(spec);
    const row = el('div', `sws-row sws-row--${spec.kind}`);
    row.dataset.field = field;
    parent.append(row);

    if (spec.kind === 'segment') {
      const fs = el('fieldset', 'sws-seg');
      const legend = el('legend', 'sws-label');
      fs.append(legend);
      const group = el('div', 'sws-seg-group');
      const name = nextId('sws-r');
      const inputs: HTMLInputElement[] = [];
      for (const c of spec.choices ?? []) {
        const lab = el('label', 'sws-seg-opt');
        const input = el('input', '', { type: 'radio', name, value: c.value });
        const span = el('span', 'sws-seg-text');
        lab.append(input, span);
        group.append(lab);
        inputs.push(input);
        input.addEventListener('change', () => {
          if (input.checked) settings.set({ [spec.key]: c.value } as Partial<Settings>);
        });
        relabelers.push(() => (span.textContent = t(c.key)));
      }
      fs.append(group);
      row.append(fs);
      relabelers.push(() => (legend.textContent = t(spec.label)));
      syncers.push(() => {
        const v = String(settings.get()[spec.key as keyof Settings]);
        for (const i of inputs) i.checked = i.value === v;
      });
    } else if (spec.kind === 'range') {
      const id = nextId('sws-range');
      const head = el('div', 'sws-range-head');
      const lab = el('label', 'sws-label', { for: id });
      const out = el('output', 'sws-range-out', { for: id });
      head.append(lab, out);
      const input = el('input', 'sws-range', { type: 'range', min: '0', max: '100', step: '5', id });
      rotatedRangeTouchGuard(input);
      const paint = () => {
        input.style.setProperty('--v', `${input.value}%`);
        out.textContent = t('settings.percent', { n: Number(input.value) });
        input.setAttribute('aria-valuetext', out.textContent);
      };
      input.addEventListener('input', () => {
        paint();
        settings.set({ [spec.key]: Number(input.value) / 100 } as Partial<Settings>);
      });
      row.append(head, input);
      relabelers.push(() => {
        lab.textContent = t(spec.label);
        paint();
      });
      syncers.push(() => {
        input.value = String(Math.round((settings.get()[spec.key as keyof Settings] as number) * 100));
        paint();
      });
    } else if (spec.kind === 'switch') {
      const id = nextId('sws-sw');
      const lab = el('label', 'sws-switch', { for: id });
      const text = el('span', 'sws-label');
      const input = el('input', 'sws-switch-input', { type: 'checkbox', role: 'switch', id });
      const track = el('span', 'sws-switch-track', { 'aria-hidden': 'true' }, '<span class="sws-switch-thumb"></span>');
      lab.append(text, input, track);
      row.append(lab);
      if (spec.help) {
        const help = el('p', 'sws-help', { id: nextId('sws-help') });
        input.setAttribute('aria-describedby', help.id);
        row.append(help);
        relabelers.push(() => (help.textContent = t(spec.help!)));
      }
      input.addEventListener('change', () => settings.set({ [spec.key]: input.checked } as Partial<Settings>));
      relabelers.push(() => (text.textContent = t(spec.label)));
      syncers.push(() => {
        input.checked = !!settings.get()[spec.key as keyof Settings];
      });
    } else if (spec.kind === 'lang') {
      const lab = el('span', 'sws-label');
      const host = el('div', 'sws-lang-host');
      row.append(lab, host);
      langMenu = createLangMenu(host, {
        value: getLang(),
        label: t('settings.language'),
        variant: 'full',
        align: 'end',
        placement: 'auto',
        onSelect: (lang) => opts.onLanguage?.(lang),
      });
      relabelers.push(() => {
        lab.textContent = t(spec.label);
        langMenu?.setLabel(t('settings.language'));
      });
      syncers.push(() => langMenu?.setValue(getLang()));
    } else if (spec.kind === 'action') {
      const b = el('button', 'sws-action', { type: 'button' });
      const confirmBox = el('div', 'sws-confirm', { role: 'group' });
      confirmBox.hidden = true;
      const msg = el('p', 'sws-confirm-text');
      const yes = el('button', 'sws-btn sws-btn--danger', { type: 'button' });
      const no = el('button', 'sws-btn', { type: 'button' });
      confirmBox.append(msg, el('div', 'sws-confirm-actions'));
      (confirmBox.lastElementChild as HTMLElement).append(no, yes);
      row.append(b, confirmBox);
      b.addEventListener('click', () => {
        confirmBox.hidden = false;
        b.hidden = true;
        no.focus();
      });
      no.addEventListener('click', () => {
        confirmBox.hidden = true;
        b.hidden = false;
        b.focus();
      });
      yes.addEventListener('click', () => {
        opts.progress?.reset();
        confirmBox.hidden = true;
        b.hidden = false;
        b.focus();
        opts.announce?.(t('settings.resetDone'));
        opts.onProgressReset?.();
      });
      relabelers.push(() => {
        b.innerHTML = `${icon(spec.icon ?? 'trash')}<span></span>`;
        (b.lastElementChild as HTMLElement).textContent = t(spec.label);
        msg.textContent = t('settings.resetConfirm');
        yes.textContent = t('settings.resetYes');
        no.textContent = t('settings.resetNo');
      });
    }
  }

  const relabel = () => relabelers.forEach((f) => f());
  const sync = () => syncers.forEach((f) => f());
  relabel();
  sync();
  const off = settings.subscribe(() => sync());

  return {
    element: form,
    relabel,
    sync,
    destroy() {
      off();
      langMenu?.destroy();
      form.remove();
    },
  };
}
