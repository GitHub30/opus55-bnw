/**
 * Ranking panel: used inside the result screen (after an automatic submission) and in the main menu's
 * ranking sheet (board picker). All player-supplied text is written with textContent only.
 */
import './ranking.css';
import { formatNumber, t } from '../i18n';
import { ranking, type BoardId, type BoardView, type RankRow } from '../app/ranking';

export interface RankingPanelOptions {
  /** Boards offered in a picker (menu sheet). Omit for a single fixed board (result screen). */
  boards?: readonly BoardId[];
  board: BoardId;
  /** Show the name editor (result screen and menu sheet). */
  nameEditor?: boolean;
  limit?: number;
}

export interface RankingPanel {
  readonly el: HTMLElement;
  /** Show a spinner while a submission / fetch is in flight. */
  loading(): void;
  /** Render a board (null = could not reach the server). `queued`: the run was stored for a later retry. */
  show(view: BoardView | null, opts?: { queued?: boolean }): void;
  /** Fetch and show a board (menu sheet). */
  load(board: BoardId): Promise<void>;
  dispose(): void;
}

export function boardLabel(board: BoardId): string {
  if (board.startsWith('c')) return t('ranking.board.campaign', { n: Number(board.slice(1)) });
  return t('ranking.board.skirmish', { level: t('ranking.level.' + board.slice(1)) });
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

let uid = 0;

export function createRankingPanel(o: RankingPanelOptions): RankingPanel {
  const id = `swr-${++uid}`;
  const limit = o.limit ?? 10;
  const root = h('section', 'swr');
  root.setAttribute('aria-labelledby', id + '-h');

  const head = h('div', 'swr-head');
  const title = h('h3', 'swr-title', t('ranking.global'));
  title.id = id + '-h';
  head.append(title);
  let select: HTMLSelectElement | null = null;
  if (o.boards && o.boards.length > 1) {
    select = h('select', 'swr-select');
    select.setAttribute('aria-label', t('ranking.chooseBoard'));
    for (const b of o.boards) {
      const opt = h('option', undefined, boardLabel(b));
      opt.value = b;
      select.append(opt);
    }
    select.value = o.board;
    select.addEventListener('change', () => void panel.load(select!.value));
    head.append(select);
  } else {
    head.append(h('span', 'swr-board', boardLabel(o.board)));
  }
  root.append(head);

  const summary = h('p', 'swr-summary');
  summary.setAttribute('aria-live', 'polite');
  const list = h('ol', 'swr-list');
  list.setAttribute('aria-label', t('ranking.title'));
  root.append(summary, list);

  let nameForm: HTMLFormElement | null = null;
  if (o.nameEditor) {
    nameForm = h('form', 'swr-name');
    const label = h('label', 'swr-name-label', t('ranking.name'));
    const input = h('input', 'swr-name-input');
    input.id = id + '-name';
    label.htmlFor = input.id;
    input.maxLength = 32;
    input.setAttribute('autocomplete', 'nickname');
    input.spellcheck = false;
    input.value = ranking.name();
    const save = h('button', 'swr-name-save', t('ranking.saveName'));
    save.type = 'submit';
    nameForm.append(label, input, save);
    nameForm.addEventListener('submit', (e) => {
      e.preventDefault();
      save.disabled = true;
      void ranking.setName(input.value).then((name) => {
        input.value = name;
        save.disabled = false;
        summary.textContent = t('ranking.nameSaved');
        for (const li of list.querySelectorAll<HTMLElement>('.swr-row.is-you .swr-player')) li.textContent = name;
      });
    });
    // keep game hotkeys from firing while typing
    input.addEventListener('keydown', (e) => e.stopPropagation());
    root.append(nameForm);
  }
  root.append(h('p', 'swr-note', t('ranking.note')));

  function rowEl(r: RankRow): HTMLLIElement {
    const li = h('li', 'swr-row' + (r.you ? ' is-you' : '') + (r.rank <= 3 ? ' is-top' + r.rank : ''));
    li.append(
      h('span', 'swr-rank', String(r.rank)),
      h('span', 'swr-player', r.name),
      h('span', 'swr-result ' + (r.result === 'victory' ? 'is-win' : 'is-loss'), r.result === 'victory' ? '★'.repeat(r.stars) || t('ranking.victory') : t('ranking.defeat')),
      h('span', 'swr-score', formatNumber(r.score)),
      h('span', 'swr-time', fmtTime(r.time)),
    );
    if (r.you) li.setAttribute('aria-current', 'true');
    return li;
  }

  const panel: RankingPanel = {
    el: root,
    loading() {
      root.classList.add('is-loading');
      summary.textContent = t('ranking.loading');
      list.replaceChildren();
    },
    show(view, opts) {
      root.classList.remove('is-loading');
      list.replaceChildren();
      if (!view) {
        summary.textContent = opts?.queued ? t('ranking.offline') : t('ranking.error');
        return;
      }
      const parts: string[] = [];
      if (view.entry) parts.push(t('ranking.thisRun', { rank: view.entry.rank, total: Math.max(view.total, view.entry.rank) }));
      if (view.you) parts.push(t('ranking.yourBest', { rank: view.you.rank }));
      summary.textContent = parts.join(' · ') || (view.top.length ? '' : t('ranking.empty'));
      for (const r of view.top) list.append(rowEl(r));
      if (view.you && !view.top.some((r) => r.you)) {
        list.append(h('li', 'swr-gap', '…'));
        list.append(rowEl(view.you));
      }
    },
    async load(board) {
      panel.loading();
      const view = await ranking.board(board, limit);
      if (select && select.value !== board) return; // a newer choice is loading
      panel.show(view);
    },
    dispose() {
      root.remove();
    },
  };
  return panel;
}
