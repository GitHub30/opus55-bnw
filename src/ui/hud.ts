/**
 * In-game HUD (DOM overlay on the battle canvas) — contract: src/app/contracts.ts (createHud / Hud).
 *
 * Layout (all original): slim top bar (fortress health, stage + timer, speed / pause / sound /
 * quick settings / full screen), a bottom command dock (supply meter, upgrades, production cards
 * grouped by domain, specials, minimap strip), toasts, targeting banner, info cards, result screen.
 * Three layouts chosen from the HUD's own size (it may be CSS-rotated on portrait phones):
 *   desktop  ≥ 1260 × 700   two-row dock, minimap above the cards
 *   tablet   ≥ 700 × 500    dock row 1: supply · minimap · upgrades · specials, row 2: cards
 *   phone    otherwise      one-row dock (scroll-snap cards), upgrades in a drawer, minimap in the top bar
 *
 * Performance: update() is called every frame but writes the DOM at ≈ 15 Hz through value caches;
 * progress rings / cooldown wipes are CSS custom properties (≈ 30 Hz, only when changed); the minimap
 * canvas redraws at ≈ 20 Hz. Layout is only read in ResizeObserver callbacks and user interactions.
 * Global keyboard shortcuts are NOT bound here (the integration owns them) — they are only displayed.
 */
import './hud.css';
import type { Hud, HudCallbacks, HudCameraInfo, HudOptions, ResultInfo, Translator } from '../app/contracts';
import {
  DOMAINS,
  HOTKEYS,
  SPECIAL_IDS,
  TARGETED_SPECIALS,
  UPGRADE_IDS,
  keyLabel,
  type Domain,
  type SpecialId,
  type Team,
  type UnitTypeId,
  type UpgradeId,
} from '../game/ids';
import type { SimulationView, TargetClass } from '../game/types';
import { UNIT_DEFS, unitsOfDomain } from '../game/data/units';
import { buildSpeed, upgradeEffect, UPGRADE_DEFS } from '../game/data/upgrades';
import { SPECIAL_DEFS } from '../game/data/specials';
import {
  button,
  coarsePointer,
  el,
  fmtCompact,
  fmtDec,
  fmtInt,
  fmtTime,
  FocusTrap,
  localRect,
  reducedMotion,
  rotatedRangeDrag,
  setAttr,
  setProp,
  TextSlot,
  VH,
} from './dom';
import { DOMAIN_ICON, emblem, icon, SPECIAL_ICON, unitSilhouette, UPGRADE_ICON, type IconName } from './icons';
import { Minimap } from './minimap';
import { createSettingsForm, type SettingsForm } from './settingsForm';
import { Tutorial, type HintTarget } from './tutorial';

type Layout = 'phone' | 'tablet' | 'desktop';
type ToastKind = 'info' | 'warn' | 'success' | 'danger' | 'hint';

const TICK = 1 / 15;
const RING_TICK = 1 / 30;
const MAP_TICK = 1 / 20;

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const UNIT_KEY = HOTKEYS.units as Partial<Record<UnitTypeId, string>>;

// ───────────────────────────────────────────────────────────── element groups

interface Card {
  unit: UnitTypeId;
  domain: Domain;
  wrap: HTMLElement;
  btn: HTMLButtonElement;
  x: HTMLButtonElement;
  name: TextSlot;
  cost: TextSlot;
  count: TextSlot;
  lockText: TextSlot;
  /** Accessible name (visually hidden content of the button, see labels()). */
  sr: TextSlot;
  state: string;
  qty: number;
  last: boolean;
  building: boolean;
  afford: number;
}

interface UpgradeBtn {
  id: UpgradeId;
  btn: HTMLButtonElement;
  cost: TextSlot;
  sr: TextSlot;
  pips: HTMLElement;
  level: number;
  state: string;
  price: number | null;
}

interface SpecialBtn {
  id: SpecialId;
  btn: HTMLButtonElement;
  cost: TextSlot;
  sr: TextSlot;
  time: TextSlot;
  state: string;
  cd: number;
  secs: number;
}

/**
 * Technology upgrade level that unlocks units of a tier. The upgrade runs 0..max (shown as "Level x/2" on
 * its button) and its value at level L is the highest buildable tier, so with the current table tier 2
 * needs level 1 and tier 3 level 2 (not the tier number itself).
 */
function techLevelFor(tier: number): number {
  const i = UPGRADE_DEFS.tech.values.findIndex((v) => v >= tier);
  return i < 0 ? UPGRADE_DEFS.tech.max : i;
}

class HpBar {
  readonly el: HTMLElement;
  private readonly fill: HTMLElement;
  private readonly num: TextSlot;
  private readonly max: TextSlot;
  private readonly name: TextSlot;
  private f = -1;
  private hp = -1;
  private maxHp = -1;
  private flashAt = 0;
  private level = '';

  constructor(
    private readonly team: Team,
    private readonly t: Translator,
  ) {
    this.el = el('div', `swh-fort swh-fort--${team === 0 ? 'azure' : 'ember'}`, { role: 'group' });
    const emb = el('span', 'swh-fort-emblem', undefined, emblem(team));
    const body = el('div', 'swh-fort-body');
    const head = el('div', 'swh-fort-head');
    const name = el('span', 'swh-fort-name');
    const nums = el('span', 'swh-fort-num');
    const num = el('b');
    const max = el('span', 'swh-fort-max');
    nums.append(num, max);
    head.append(name, nums);
    const bar = el('div', 'swh-hp', { role: 'meter', 'aria-valuemin': '0' });
    this.fill = el('i', 'swh-hp-fill');
    bar.append(el('i', 'swh-hp-trail'), this.fill);
    body.append(head, bar);
    this.el.append(emb, body);
    this.num = new TextSlot(num);
    this.max = new TextSlot(max);
    this.name = new TextSlot(name);
    this.bar = bar;
  }
  private readonly bar: HTMLElement;

  relabel(): void {
    this.name.set(this.t(this.team === 0 ? 'faction.azure' : 'faction.ember'));
    this.hp = -1;
  }

  update(hp: number, maxHp: number, compact: boolean): void {
    const f = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 0;
    if (Math.abs(f - this.f) > 0.0004) {
      if (f < this.f - 0.0004) {
        const now = performance.now();
        if (now - this.flashAt > 280 && !reducedMotion()) {
          this.flashAt = now;
          this.bar.animate?.([{ filter: 'brightness(1.9)' }, { filter: 'brightness(1)' }], { duration: 260, easing: 'ease-out' });
        }
      }
      this.f = f;
      setProp(this.el, '--f', f.toFixed(4));
      const level = f <= 0.25 ? 'critical' : f <= 0.5 ? 'low' : 'ok';
      if (level !== this.level) {
        this.level = level;
        this.el.dataset.level = level;
      }
    }
    const h = Math.max(0, Math.ceil(hp));
    const m = Math.round(maxHp);
    if (h !== this.hp || m !== this.maxHp) {
      this.hp = h;
      this.maxHp = m;
      this.num.set(compact ? fmtCompact(h) : fmtInt(h));
      this.max.set(compact ? '' : `/ ${fmtInt(m)}`);
      setAttr(this.bar, 'aria-valuemax', String(m));
      setAttr(this.bar, 'aria-valuenow', String(h));
      const name = this.t(this.team === 0 ? 'faction.azure' : 'faction.ember');
      setAttr(this.bar, 'aria-label', this.t('hud.fortressHp', { name, hp: h, max: m }));
    }
  }

  resetCache(): void {
    this.hp = -1;
  }
}

// ───────────────────────────────────────────────────────────── the HUD

export function createHud(root: HTMLElement, opts: HudOptions): Hud {
  return new HudImpl(root, opts);
}

class HudImpl implements Hud {
  private readonly t: Translator;
  private readonly cb: HudCallbacks;
  private readonly team: Team;
  private readonly host: HTMLElement;
  private readonly root: HTMLElement;

  // top bar
  private readonly top: HTMLElement;
  private readonly hpA: HpBar;
  private readonly hpB: HpBar;
  private readonly stageNo: TextSlot;
  private readonly stageName: TextSlot;
  private readonly timer: TextSlot;
  private readonly timerEl: HTMLElement;
  private readonly speedBtns: HTMLButtonElement[] = [];
  private readonly speedCycle: HTMLButtonElement;
  private readonly speedCycleText: TextSlot;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly soundBtn: HTMLButtonElement;
  private readonly gearBtn: HTMLButtonElement;
  private readonly fsBtn: HTMLButtonElement;
  private readonly topMapSlot: HTMLElement;

  // dock
  private readonly dockWrap: HTMLElement;
  private readonly dock: HTMLElement;
  private readonly res: HTMLElement;
  private readonly resVal: TextSlot;
  private readonly resCap: TextSlot;
  private readonly resInc: TextSlot;
  private readonly resLabel: TextSlot;
  private readonly resSr: TextSlot;
  private readonly upgradesEl: HTMLElement;
  private readonly upgrades: UpgradeBtn[] = [];
  private readonly mapSlot: HTMLElement;
  private readonly minimap: Minimap;
  private readonly cardsEl: HTMLElement;
  private readonly groups: HTMLElement[] = [];
  private readonly cards: Card[] = [];
  private readonly specialsEl: HTMLElement;
  private readonly specials: SpecialBtn[] = [];
  private readonly drawerBtn: HTMLButtonElement;
  private readonly drawerBadge: TextSlot;
  private readonly drawerSr: TextSlot;
  private drawerAffordable = 0;
  private readonly drawer: HTMLElement;

  // overlays
  private readonly toasts: HTMLElement;
  private readonly live: HTMLElement;
  private readonly liveAlert: HTMLElement;
  private readonly banner: HTMLElement;
  private readonly tip: HTMLElement;
  private readonly bubble: HTMLElement;
  private readonly intro: HTMLElement;
  private quick: HTMLElement | null = null;
  private quickForm: SettingsForm | null = null;
  private result: HTMLElement | null = null;
  private pauseFallback: HTMLElement | null = null;

  // state
  private layout: Layout | null = null;
  private ins = { top: 0, bottom: 0, left: 0, right: 0 };
  private measured = false;
  private acc = TICK;
  private ringAcc = RING_TICK;
  private mapAcc = MAP_TICK;
  private view: SimulationView | null = null;
  private cam: HudCameraInfo = { x: 0, viewWidth: 100 };
  private lastSec = -1;
  private shownRes = -1;
  private lastRes = -1;
  private lastCap = -1;
  private resFull = false;
  private lastIncome = -1;
  private lineRing: Record<Domain, Card | null> = { surface: null, sub: null, air: null };
  private lineP: Record<Domain, number> = { surface: -1, sub: -1, air: -1 };
  private speed: 1 | 2 | 3 = 1;
  private paused = false;
  private targeting: SpecialId | null = null;
  private drawerOpen = false;
  private tipFor: HTMLElement | null = null;
  private tipPinned = false;
  private tipTimer = 0;
  private bubbleTimer = 0;
  private suppressClickUntil = 0;
  private lp: { id: number; x: number; y: number; timer: number } | null = null;
  private tutorial: Tutorial | null = null;
  private tutorialChecked = false;
  private introShown = false;
  private highlight: HTMLElement | null = null;
  private readonly trap = new FocusTrap();
  private readonly quickTrap = new FocusTrap();
  private readonly disposers: (() => void)[] = [];
  private readonly timers = new Set<number>();
  private readonly ro: ResizeObserver | null;
  private scoreRaf = 0;
  private resizeRaf = 0;
  private disposed = false;

  constructor(host: HTMLElement, private readonly opts: HudOptions) {
    this.t = opts.t;
    this.cb = opts.callbacks;
    this.team = opts.team;
    this.host = host;
    const t = this.t;

    const root = el('div', 'swh', { role: 'region' });
    root.style.pointerEvents = 'none'; // the layer rule would make the whole overlay opaque to input
    root.dataset.team = String(this.team);
    this.root = root;

    // ── top bar (a plain box: <header>/<footer> here would be banner / contentinfo landmarks nested in the
    // HUD region)
    this.top = el('div', 'swh-top');
    this.hpA = new HpBar(this.team, t);
    this.hpB = new HpBar((1 - this.team) as Team, t);
    const center = el('div', 'swh-center');
    const stage = el('div', 'swh-stage');
    const stageNo = el('span', 'swh-stage-no');
    const stageName = el('span', 'swh-stage-name');
    stage.append(stageNo, stageName);
    this.stageNo = new TextSlot(stageNo);
    this.stageName = new TextSlot(stageName);
    this.timerEl = el('span', 'swh-timer', { role: 'timer', 'aria-live': 'off' });
    this.timer = new TextSlot(el('span', 'swh-timer-text'));
    this.timerEl.append(el('span', 'swh-timer-icon', undefined, icon('clock')), this.timer.el);

    const ctl = el('div', 'swh-ctl');
    const speedSeg = el('div', 'swh-speed', { role: 'group' });
    for (const s of [1, 2, 3] as const) {
      const b = button('swh-btn swh-speed-btn');
      b.dataset.speed = String(s);
      b.textContent = `${s}×`;
      b.setAttribute('aria-pressed', String(s === 1));
      speedSeg.append(b);
      this.speedBtns.push(b);
    }
    this.speedCycle = button('swh-btn swh-speed-cycle', undefined, icon('speed'));
    this.speedCycleText = new TextSlot(el('span', 'swh-speed-cycle-text'));
    this.speedCycle.append(this.speedCycleText.el);
    this.pauseBtn = button('swh-btn swh-icon-btn swh-pause', undefined, icon('pause'));
    this.soundBtn = button('swh-btn swh-icon-btn swh-sound', undefined, icon('sound'));
    this.gearBtn = button('swh-btn swh-icon-btn swh-gear', undefined, icon('gear'));
    this.gearBtn.setAttribute('aria-haspopup', 'dialog');
    this.gearBtn.setAttribute('aria-expanded', 'false');
    this.fsBtn = button('swh-btn swh-icon-btn swh-fs', undefined, icon('fullscreen'));
    ctl.append(speedSeg, this.speedCycle, this.pauseBtn, this.soundBtn, this.gearBtn, this.fsBtn);
    center.append(stage, this.timerEl, ctl);
    this.topMapSlot = el('div', 'swh-top-map');
    this.top.append(this.hpA.el, this.topMapSlot, center, this.hpB.el);

    // ── dock
    this.dockWrap = el('div', 'swh-dock-wrap');
    this.dock = el('div', 'swh-dock');
    this.dockWrap.append(this.dock);

    // supply meter
    this.res = el('div', 'swh-res', { role: 'group' });
    const resTop = el('div', 'swh-res-top');
    const resIcon = el('span', 'swh-res-icon', undefined, icon('supply'));
    const resVal = el('span', 'swh-res-val');
    const resCap = el('span', 'swh-res-cap');
    const resInc = el('span', 'swh-res-inc');
    const resLabel = el('span', 'swh-res-label');
    resTop.append(resIcon, resVal, resCap, resInc);
    const resBar = el('div', 'swh-res-bar', { 'aria-hidden': 'true' }, '<i class="swh-res-fill"></i>');
    const resSr = el('span', VH);
    this.res.append(resLabel, resTop, resBar, resSr);
    this.resVal = new TextSlot(resVal);
    this.resCap = new TextSlot(resCap);
    this.resInc = new TextSlot(resInc);
    this.resLabel = new TextSlot(resLabel);
    this.resSr = new TextSlot(resSr);

    // upgrades
    this.upgradesEl = el('div', 'swh-upgrades', { role: 'group' });
    for (const id of UPGRADE_IDS) {
      const b = button('swh-upg');
      b.dataset.upgrade = id;
      b.dataset.tip = 'upgrade';
      b.setAttribute('aria-keyshortcuts', keyLabel(HOTKEYS.upgrades[id]));
      const cost = el('span', 'swh-upg-cost');
      const pips = el('span', 'swh-pips');
      b.innerHTML = `<span class="swh-upg-icon">${icon(UPGRADE_ICON[id])}</span>`;
      const body = el('span', 'swh-upg-body', { 'aria-hidden': 'true' });
      body.append(cost, pips);
      const sr = el('span', VH);
      b.append(sr, body, el('kbd', 'swh-key', { 'aria-hidden': 'true' }, esc(keyLabel(HOTKEYS.upgrades[id]))));
      this.upgradesEl.append(b);
      this.upgrades.push({ id, btn: b, cost: new TextSlot(cost), sr: new TextSlot(sr), pips, level: -1, state: '', price: -1 });
    }

    // minimap
    this.minimap = new Minimap({ team: this.team, onJump: (x) => this.cb.jumpCamera(x) });
    this.minimap.element.dataset.tip = 'minimap';
    this.mapSlot = el('div', 'swh-map-slot');
    this.mapSlot.append(this.minimap.element);

    // production cards
    this.cardsEl = el('div', 'swh-cards', { role: 'group' });
    for (const domain of DOMAINS) {
      const g = el('div', 'swh-group', { role: 'group' });
      g.dataset.domain = domain;
      g.append(el('span', 'swh-group-tag', { 'aria-hidden': 'true' }, icon(DOMAIN_ICON[domain])));
      for (const unit of unitsOfDomain(domain)) {
        const card = this.makeCard(unit, domain);
        g.append(card.wrap);
        this.cards.push(card);
      }
      this.groups.push(g);
      this.cardsEl.append(g);
    }

    // specials
    this.specialsEl = el('div', 'swh-specials', { role: 'group' });
    for (const id of SPECIAL_IDS) {
      const b = button('swh-sp');
      b.dataset.special = id;
      b.dataset.tip = 'special';
      b.setAttribute('aria-keyshortcuts', keyLabel(HOTKEYS.specials[id]));
      if (TARGETED_SPECIALS.includes(id)) b.setAttribute('aria-pressed', 'false');
      const cost = el('span', 'swh-sp-cost', { 'aria-hidden': 'true' });
      const time = el('span', 'swh-sp-time', { 'aria-hidden': 'true' });
      const sr = el('span', VH);
      b.innerHTML = `<span class="swh-sp-cd" aria-hidden="true"></span><span class="swh-sp-icon">${icon(SPECIAL_ICON[id])}</span>`;
      b.append(sr, cost, time, el('kbd', 'swh-key', { 'aria-hidden': 'true' }, esc(keyLabel(HOTKEYS.specials[id]))));
      this.specialsEl.append(b);
      this.specials.push({ id, btn: b, cost: new TextSlot(cost), sr: new TextSlot(sr), time: new TextSlot(time), state: '', cd: -1, secs: -1 });
    }

    // phone: upgrades drawer
    this.drawerBtn = button('swh-drawer-btn', undefined, icon('up'));
    this.drawerBtn.setAttribute('aria-expanded', 'false');
    const badge = el('span', 'swh-drawer-badge', { 'aria-hidden': 'true' });
    // name in visible-to-AT content (not aria-label) so it can carry the badge count too
    const drawerSr = el('span', VH);
    this.drawerBtn.append(drawerSr, badge);
    this.drawerBadge = new TextSlot(badge);
    this.drawerSr = new TextSlot(drawerSr);
    this.drawer = el('div', 'swh-drawer', { role: 'region' });
    this.drawer.id = `swh-drawer-${Math.random().toString(36).slice(2, 8)}`;
    this.drawer.hidden = true;
    this.drawerBtn.setAttribute('aria-controls', this.drawer.id);

    this.dock.append(this.res, this.mapSlot, this.upgradesEl, this.cardsEl, this.specialsEl, this.drawerBtn);

    // overlays
    this.toasts = el('div', 'swh-toasts');
    this.live = el('div', VH, { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    this.liveAlert = el('div', VH, { role: 'alert', 'aria-atomic': 'true' });
    this.banner = el('div', 'swh-banner', { role: 'status' });
    this.banner.hidden = true;
    this.tip = el('div', 'swh-tip', { role: 'tooltip' });
    this.tip.id = `swh-tip-${Math.random().toString(36).slice(2, 8)}`;
    this.tip.hidden = true;
    this.bubble = el('div', 'swh-bubble', { 'aria-hidden': 'true' });
    this.bubble.hidden = true;
    this.intro = el('div', 'swh-intro', { 'aria-hidden': 'true' });
    this.intro.hidden = true;

    root.append(this.top, this.dockWrap, this.drawer, this.toasts, this.banner, this.intro, this.bubble, this.tip, this.live, this.liveAlert);
    host.append(root);

    this.labels();
    this.bindEvents();
    this.syncSound();
    this.syncFullscreen();
    this.setSpeed(opts.settings.get().speed ?? 1);

    // The callback only schedules the work: onResize() writes --u, which resizes the observed top bar
    // and dock. Doing that inside the observer delivery re-triggers it in the same frame ("ResizeObserver
    // loop completed with undelivered notifications"); deferred to the next animation frame the second
    // pass simply finds nothing to change.
    this.ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.scheduleResize()) : null;
    this.ro?.observe(root);
    this.ro?.observe(this.top);
    this.ro?.observe(this.dock);
    this.onResize();
  }

  // ───────────────────────────────────────────────────────────── construction helpers

  private makeCard(unit: UnitTypeId, domain: Domain): Card {
    const wrap = el('div', 'swh-card');
    wrap.dataset.unit = unit;
    wrap.dataset.domain = domain;
    const btn = button('swh-card-btn');
    btn.dataset.unit = unit;
    btn.dataset.tip = 'unit';
    const code = UNIT_KEY[unit];
    if (code) btn.setAttribute('aria-keyshortcuts', keyLabel(code));
    const media = el('span', 'swh-card-media', { 'aria-hidden': 'true' });
    media.innerHTML = unitSilhouette(unit, 'swh-card-sil');
    const url = this.opts.icons[unit];
    if (url) {
      const img = el('img', 'swh-card-img', { alt: '', draggable: 'false', decoding: 'async' });
      img.addEventListener('load', () => wrap.classList.add('has-img'), { once: true });
      img.addEventListener('error', () => img.remove(), { once: true });
      img.src = url;
      media.append(img);
    }
    const name = el('span', 'swh-card-name', { 'aria-hidden': 'true' });
    const costWrap = el('span', 'swh-card-cost', { 'aria-hidden': 'true' }, icon('supply'));
    const cost = el('b');
    costWrap.append(cost);
    const afford = el('span', 'swh-card-afford', { 'aria-hidden': 'true' });
    const key = el('kbd', 'swh-key', { 'aria-hidden': 'true' }, code ? esc(keyLabel(code)) : '');
    const count = el('span', 'swh-card-count', { 'aria-hidden': 'true' });
    const lock = el('span', 'swh-card-lock', { 'aria-hidden': 'true' }, icon('lock'));
    const lockText = el('span', 'swh-card-lock-text');
    lock.append(lockText);
    const sr = el('span', VH);
    btn.append(sr, el('span', 'swh-card-ring', { 'aria-hidden': 'true' }), media, name, costWrap, afford, key, count, lock);
    const x = button('swh-card-x', undefined, icon('close'));
    x.dataset.domain = domain;
    x.hidden = true;
    wrap.append(btn, x);
    return {
      unit,
      domain,
      wrap,
      btn,
      x,
      name: new TextSlot(name),
      cost: new TextSlot(cost),
      count: new TextSlot(count),
      lockText: new TextSlot(lockText),
      sr: new TextSlot(sr),
      state: '',
      qty: -1,
      last: false,
      building: false,
      afford: -1,
    };
  }

  /** Static texts and accessible names (re-run by relabel()). */
  private labels(): void {
    const t = this.t;
    this.root.setAttribute('aria-label', t('hud.region'));
    this.hpA.relabel();
    this.hpB.relabel();
    this.hpA.el.setAttribute('aria-label', t('hud.fortress', { name: t(this.team === 0 ? 'faction.azure' : 'faction.ember') }));
    this.hpB.el.setAttribute('aria-label', t('hud.fortress', { name: t(this.team === 0 ? 'faction.ember' : 'faction.azure') }));
    this.timerEl.setAttribute('aria-label', t('hud.time'));
    (this.speedBtns[0].parentElement as HTMLElement).setAttribute('aria-label', `${t('hud.speed')} (T)`);
    for (const b of this.speedBtns) b.setAttribute('aria-label', t('hud.speedSet', { n: Number(b.dataset.speed) }));
    this.gearBtn.setAttribute('aria-label', t('hud.quickSettings'));
    this.gearBtn.dataset.tipText = t('hud.quickSettings');
    this.res.setAttribute('aria-label', t('hud.supply'));
    this.resLabel.set(t('hud.supply'));
    this.upgradesEl.setAttribute('aria-label', t('hud.upgrades'));
    this.cardsEl.setAttribute('aria-label', t('hud.production'));
    this.specialsEl.setAttribute('aria-label', t('hud.specials'));
    this.drawer.setAttribute('aria-label', t('hud.upgrades'));
    this.minimap.element.setAttribute('aria-label', `${t('hud.minimap')}. ${t('hud.minimapHint')}`);
    for (const g of this.groups) {
      const d = g.dataset.domain as Domain;
      g.setAttribute('aria-label', t('hud.lineGroup', { line: t(`line.${d}`), domain: t(`domain.${d}`) }));
      (g.firstElementChild as HTMLElement).title = `${t(`line.${d}`)} · ${t(`domain.${d}`)}`;
    }
    for (const c of this.cards) {
      c.name.set(t(`unit.${c.unit}.short`));
      c.sr.set(t('hud.cardAria', { name: t(`unit.${c.unit}.name`), cost: UNIT_DEFS[c.unit].cost }));
      c.x.setAttribute('aria-label', t('hud.cancel', { name: t(`unit.${c.unit}.name`) }));
      c.state = '';
      c.qty = -1;
    }
    for (const u of this.upgrades) {
      u.sr.set(t(`upgrade.${u.id}.name`));
      u.state = '';
      u.level = -1;
    }
    for (const s of this.specials) {
      s.sr.set(t(`special.${s.id}.name`));
      s.state = '';
      s.secs = -1;
    }
    this.syncSpeed();
    this.syncPause();
    this.syncSound();
    this.syncFullscreen();
    this.syncDrawer();
    this.lastSec = -1;
    this.lastRes = -1;
    this.lastIncome = -1;
    this.lastCap = -1;
    if (this.view) this.stageLabels(this.view);
    this.fitNames();
    this.fitTop();
  }

  private stageLabels(view: SimulationView): void {
    const key = view.stage.key;
    if (key === 'skirmish') {
      this.stageNo.set('');
      this.stageNo.el.hidden = true;
      this.stageName.set(`${this.t('stage.skirmish.name')} · ${this.t(`env.${view.stage.env}`)}`);
    } else {
      this.stageNo.el.hidden = false;
      this.stageNo.set(String(view.stage.id));
      this.stageNo.el.setAttribute('aria-label', this.t('hud.stage', { n: view.stage.id }));
      this.stageName.set(this.t(`stage.${key}.name`));
    }
  }

  // ───────────────────────────────────────────────────────────── events

  private on<K extends keyof HTMLElementEventMap>(
    target: HTMLElement | Document | Window,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    o?: AddEventListenerOptions | boolean,
  ): void {
    target.addEventListener(type, fn as EventListener, o);
    this.disposers.push(() => target.removeEventListener(type, fn as EventListener, o));
  }

  private bindEvents(): void {
    const root = this.root;
    // Pointer clicks must not leave focus on HUD buttons (Space would re-trigger them instead of pausing).
    this.on(root, 'mousedown', (e) => {
      const tgt = e.target as Element;
      if (tgt.closest('.swh-top button, .swh-dock button, .swh-drawer button, .swh-banner button')) e.preventDefault();
    });
    this.on(root, 'click', (e) => this.onClick(e));
    this.on(root, 'contextmenu', (e) => {
      const card = (e.target as Element).closest<HTMLElement>('.swh-card');
      if (card) {
        e.preventDefault();
        if (performance.now() < this.suppressClickUntil) return;
        const domain = card.dataset.domain as Domain;
        if (this.view && this.view.teams[this.team].lines[domain].queue.length > 0) this.cb.cancel(domain);
        return;
      }
      if ((e.target as Element).closest('.swh-dock, .swh-top, .swh-drawer')) e.preventDefault();
    });
    // hover info cards (mouse / pen)
    this.on(root, 'pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      const tgt = (e.target as Element).closest<HTMLElement>('[data-tip],[data-tip-text]');
      if (!tgt || tgt === this.tipFor) return;
      this.scheduleTip(tgt, 380);
    });
    this.on(root, 'pointerout', (e) => {
      if (e.pointerType === 'touch' || this.tipPinned) return;
      const from = (e.target as Element).closest<HTMLElement>('[data-tip],[data-tip-text]');
      const to = (e.relatedTarget as Element | null)?.closest?.('[data-tip],[data-tip-text]');
      if (from && from !== to) this.hideTip();
    });
    // keyboard focus shows the same card
    this.on(root, 'focusin', (e) => {
      const tgt = (e.target as Element).closest<HTMLElement>('[data-tip],[data-tip-text]');
      if (tgt && tgt.matches(':focus-visible')) this.scheduleTip(tgt, 450);
    });
    this.on(root, 'focusout', (e) => {
      if ((e.target as Element).closest('[data-tip],[data-tip-text]') && !this.tipPinned) this.hideTip();
    });
    // long-press (touch / pen) → pinned info card
    this.on(root, 'pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      const tgt = (e.target as Element).closest<HTMLElement>('[data-tip]');
      this.cancelLongPress();
      if (!tgt || tgt.dataset.tip === 'minimap') return;
      const id = e.pointerId;
      this.lp = {
        id,
        x: e.clientX,
        y: e.clientY,
        timer: window.setTimeout(() => {
          this.lp = null;
          this.suppressClickUntil = performance.now() + 900;
          this.showTip(tgt, true);
        }, 480),
      };
    });
    this.on(root, 'pointermove', (e) => {
      if (this.lp && e.pointerId === this.lp.id && Math.hypot(e.clientX - this.lp.x, e.clientY - this.lp.y) > 10) this.cancelLongPress();
    });
    this.on(root, 'pointerup', () => this.cancelLongPress());
    this.on(root, 'pointercancel', () => this.cancelLongPress());
    // dismiss pinned tips / drawer / quick settings on outside press
    this.on(
      document,
      'pointerdown',
      (e) => {
        const tgt = e.target as Element;
        if (this.tipPinned && !this.tip.contains(tgt) && !(this.tipFor && this.tipFor.contains(tgt))) this.hideTip();
        if (this.drawerOpen && !this.drawer.contains(tgt) && !this.drawerBtn.contains(tgt)) this.setDrawer(false);
        if (this.quick && !this.quick.hidden && !this.quick.contains(tgt) && !this.gearBtn.contains(tgt)) this.closeQuick(false);
      },
      true,
    );
    // Escape closes our own popovers before the integration sees it (capture on document)
    this.on(
      document,
      'keydown',
      (e) => {
        if (e.key !== 'Escape') return;
        if ((e.target as Element | null)?.closest?.('.sw-lang.is-open')) return;
        if (this.quick && !this.quick.hidden) {
          e.stopPropagation();
          e.preventDefault();
          this.closeQuick(true);
        } else if (this.tipPinned) {
          e.stopPropagation();
          this.hideTip();
        } else if (this.drawerOpen) {
          e.stopPropagation();
          this.setDrawer(false);
          this.drawerBtn.focus();
        }
      },
      true,
    );
    this.on(document, 'fullscreenchange' as keyof HTMLElementEventMap, () => this.syncFullscreen());
    this.on(document, 'webkitfullscreenchange' as keyof HTMLElementEventMap, () => this.syncFullscreen());
    const off = this.opts.settings.subscribe((s, changed) => {
      if (changed.includes('muted') || changed.includes('masterVolume')) this.syncSound();
      if (changed.includes('theme')) this.mapAcc = MAP_TICK;
    });
    this.disposers.push(off);
    // quick-settings volume sliders stay draggable in the CSS-rotated portrait fallback
    this.disposers.push(rotatedRangeDrag(root));
    this.on(this.cardsEl, 'scroll', () => this.syncScroll(), { passive: true });
    // cards row: vertical wheel scrolls horizontally on the phone strip
    this.on(
      this.cardsEl,
      'wheel',
      (e) => {
        if (this.cardsEl.scrollWidth <= this.cardsEl.clientWidth + 1) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          this.cardsEl.scrollLeft += e.deltaY;
          e.preventDefault();
        }
        e.stopPropagation();
      },
      { passive: false },
    );
  }

  private onClick(e: MouseEvent): void {
    const tgt = e.target as Element;
    if (performance.now() < this.suppressClickUntil && tgt.closest('[data-tip]')) {
      e.preventDefault();
      return;
    }
    const x = tgt.closest<HTMLElement>('.swh-card-x');
    if (x) return void this.cb.cancel(x.dataset.domain as Domain);
    const card = tgt.closest<HTMLElement>('.swh-card-btn');
    if (card) {
      this.hideTip();
      return void this.cb.build(card.dataset.unit as UnitTypeId);
    }
    const upg = tgt.closest<HTMLElement>('.swh-upg');
    if (upg) return void this.cb.upgrade(upg.dataset.upgrade as UpgradeId);
    const sp = tgt.closest<HTMLElement>('.swh-sp');
    if (sp) {
      const id = sp.dataset.special as SpecialId;
      if (this.targeting === id) return void this.cb.cancelTargeting();
      return void this.cb.special(id);
    }
    const speed = tgt.closest<HTMLElement>('.swh-speed-btn');
    if (speed) return void this.cb.setSpeed(Number(speed.dataset.speed) as 1 | 2 | 3);
    if (tgt.closest('.swh-speed-cycle')) return void this.cb.setSpeed(this.speed === 3 ? 1 : ((this.speed + 1) as 2 | 3));
    if (tgt.closest('.swh-pause')) return void this.cb.togglePause();
    if (tgt.closest('.swh-sound')) {
      const s = this.opts.settings.get();
      return void this.opts.settings.set({ muted: !s.muted });
    }
    if (tgt.closest('.swh-gear')) return void (this.quick && !this.quick.hidden ? this.closeQuick(true) : this.openQuick());
    if (tgt.closest('.swh-fs')) return void this.cb.toggleFullscreen();
    if (tgt.closest('.swh-drawer-btn')) return void this.setDrawer(!this.drawerOpen);
    if (tgt.closest('.swh-banner-cancel')) return void this.cb.cancelTargeting();
    const tipAction = tgt.closest<HTMLElement>('.swh-tip-cancel');
    if (tipAction) {
      this.cb.cancel(tipAction.dataset.domain as Domain);
      return void this.hideTip();
    }
    if (tgt.closest('.swh-tip-close')) return void this.hideTip();
    const dismiss = tgt.closest<HTMLElement>('.swh-toast-close');
    if (dismiss) return void this.removeToast(dismiss.closest('.swh-toast') as HTMLElement);
  }

  private cancelLongPress(): void {
    if (this.lp) {
      clearTimeout(this.lp.timer);
      this.lp = null;
    }
  }

  // ───────────────────────────────────────────────────────────── layout

  private scheduleResize(): void {
    if (this.resizeRaf || this.disposed) return;
    this.resizeRaf = requestAnimationFrame(() => {
      this.resizeRaf = 0;
      this.onResize();
    });
  }

  private onResize(): void {
    if (this.disposed) return;
    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    if (!w || !h) return;
    const layout: Layout = h < 500 || w < 700 ? 'phone' : w < 1260 || h < 700 ? 'tablet' : 'desktop';
    if (layout !== this.layout) this.applyLayout(layout);
    // base unit (px) for every HUD dimension — computed from the HUD's own (possibly rotated) size
    const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
    const u =
      layout === 'phone'
        ? clamp(Math.min(h * 0.031, w * 0.0175), 10.5, 12)
        : layout === 'tablet'
          ? clamp(Math.min(h * 0.0185, w * 0.0118), 11, 14)
          : clamp(Math.min(h * 0.0128, w * 0.0098), 13, 22);
    setProp(this.root, '--u', `${u.toFixed(2)}px`);
    // Tablet / desktop: shrink the whole HUD a little if the dock does not fit (everything is sized in --u,
    // so the required width scales linearly with it). Both rows count: the production cards and the row of
    // supply, minimap, upgrades and specials. A tablet-sized window that is still too narrow at the smallest
    // --u (≈ 700–830 px) moves the specials down beside the card strip, which then scrolls as on phones.
    setAttr(this.root, 'data-fit', null);
    if (layout !== 'phone') {
      const floor = layout === 'desktop' ? 11 : 10;
      const avail = this.dock.clientWidth;
      const over = this.dockOverflow(true);
      if (over > 1 && avail > 0) {
        setProp(this.root, '--u', `${Math.max(floor, (u * avail) / (avail + over) - 0.05).toFixed(2)}px`);
        if (layout === 'tablet' && this.dockOverflow(true) > 1) {
          setAttr(this.root, 'data-fit', 'wrap');
          setProp(this.root, '--u', `${u.toFixed(2)}px`);
          const rest = this.dockOverflow(false);
          if (rest > 1) setProp(this.root, '--u', `${Math.max(floor, (u * avail) / (avail + rest) - 0.05).toFixed(2)}px`);
        }
      }
    }
    this.fitNames();
    this.fitTop();
    this.syncScroll();
    this.measure();
    // a resized canvas is blank: repaint it now instead of on the next HUD tick (which may never come
    // while the game is paused or when a still is captured)
    if (this.minimap.resize() && this.view) this.minimap.draw(this.view, this.cam.x, this.cam.viewWidth, document.documentElement.dataset.theme === 'light');
    this.mapAcc = MAP_TICK;
  }

  /**
   * Tablet / desktop top bar: the centre pill keeps its natural width (hud.css), so in a narrow window the
   * fortress pills give way: first they drop the fleet names once those would be cut to a few letters,
   * then the "/ max" part of the hit points if the numbers still do not fit. Phones hide both anyway.
   */
  private fitTop(): void {
    setAttr(this.root, 'data-top', null);
    if (!this.layout || this.layout === 'phone' || !this.root.clientWidth) return;
    const u = parseFloat(this.root.style.getPropertyValue('--u')) || 11;
    const names = Array.from(this.top.querySelectorAll<HTMLElement>('.swh-fort-name'));
    const heads = Array.from(this.top.querySelectorAll<HTMLElement>('.swh-fort-head, .swh-fort'));
    const overflowing = () => heads.some((h) => h.scrollWidth > h.clientWidth + 1);
    const squeezed = names.some((n) => n.scrollWidth > n.clientWidth + 1 && n.clientWidth < u * 3.5);
    if (!squeezed && !overflowing()) return;
    setAttr(this.root, 'data-top', 'compact');
    if (overflowing()) setAttr(this.root, 'data-top', 'min');
  }

  /** Pixels by which the dock's content is wider than the dock (optionally counting the card strip's own overflow). */
  private dockOverflow(cards: boolean): number {
    const dock = this.dock.scrollWidth - this.dock.clientWidth;
    return cards ? Math.max(dock, this.cardsEl.scrollWidth - this.cardsEl.clientWidth) : dock;
  }

  /**
   * Shrink (never below 72 %) card names that do not fit their card in the current language / size.
   * Batched: one style write pass, one read pass, one write pass. Only on resize / relabel.
   */
  private fitNames(): void {
    if (!this.layout || !this.root.clientWidth) return;
    const names = this.cards.map((c) => c.name.el);
    for (const n of names) n.style.removeProperty('--fit');
    const ratios = names.map((n) => (n.scrollWidth > n.clientWidth + 0.5 ? n.clientWidth / n.scrollWidth : 1));
    names.forEach((n, i) => {
      if (ratios[i] < 1) n.style.setProperty('--fit', Math.max(0.72, ratios[i] - 0.01).toFixed(3));
    });
  }

  /** Edge fades on the card strip when it scrolls (phones, narrow tablets). */
  private syncScroll(): void {
    const c = this.cardsEl;
    // the rotated fallback lets the strip scroll on both axes (hud.css); it only ever moves sideways
    if (c.scrollTop) c.scrollTop = 0;
    const max = c.scrollWidth - c.clientWidth;
    const v = max <= 1 ? null : c.scrollLeft <= 2 ? 'start' : c.scrollLeft >= max - 2 ? 'end' : 'mid';
    setAttr(c, 'data-scroll', v);
  }

  private applyLayout(layout: Layout): void {
    this.layout = layout;
    this.root.dataset.layout = layout;
    if (layout === 'phone') {
      this.topMapSlot.append(this.minimap.element);
      this.drawer.append(this.upgradesEl);
    } else {
      this.mapSlot.append(this.minimap.element);
      this.dock.insertBefore(this.upgradesEl, this.cardsEl);
      this.setDrawer(false);
    }
    this.hideTip();
    for (const c of this.cards) c.state = ''; // compact number formats differ per layout
    this.hpA.resetCache();
    this.hpB.resetCache();
  }

  private measure(): void {
    const h = this.root.clientHeight;
    if (!h) return;
    const top = Math.round(this.top.offsetTop + this.top.offsetHeight);
    const bottom = Math.round(h - this.dockWrap.offsetTop - this.dock.offsetTop);
    this.ins = { top: top + 4, bottom: Math.max(0, bottom) + 4, left: 0, right: 0 };
    this.measured = true;
    setProp(this.root, '--swh-top', `${top}px`);
    setProp(this.root, '--swh-bottom', `${Math.max(0, bottom)}px`);
  }

  insets(): { top: number; bottom: number; left: number; right: number } {
    if (!this.measured) this.onResize();
    return { ...this.ins };
  }

  // ───────────────────────────────────────────────────────────── per-frame update

  update(view: SimulationView, cam: HudCameraInfo, dt: number): void {
    if (this.disposed) return;
    const first = this.view === null;
    this.view = view;
    this.cam = cam;
    if (first) {
      this.stageLabels(view);
      this.fitTop();
      this.takeFocus();
    }
    if (!this.tutorialChecked) {
      this.tutorialChecked = true;
      if (Tutorial.appliesTo(view)) this.tutorial = new Tutorial(this.team, (k, target) => this.hint(k, target));
    }
    if (!this.introShown && view.time < 2) this.showIntro(view);
    this.introShown = true;

    const d = Math.min(0.25, Math.max(0, dt));
    this.acc += d;
    this.ringAcc += d;
    this.mapAcc += d;
    if (this.ringAcc >= RING_TICK) {
      this.ringAcc = 0;
      this.updateRings(view);
    }
    if (this.acc >= TICK) {
      const step = this.acc;
      this.acc = 0;
      this.tick(view, step);
    }
    if (this.mapAcc >= MAP_TICK) {
      this.mapAcc = 0;
      this.minimap.draw(view, cam.x, cam.viewWidth, document.documentElement.dataset.theme === 'light');
    }
    if (!this.paused) this.tutorial?.update(view, d);
  }

  /**
   * The battle starts with the menus closing, which drops keyboard focus to <body> (their focus trap is
   * released and the focused menu button disappears). Pick it up in the HUD region instead, so Tab
   * continues among the battle controls and a screen reader lands in "Battle controls". Never steals focus
   * from anything that still holds it.
   */
  private takeFocus(): void {
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active.isConnected) return;
    this.root.tabIndex = -1;
    this.root.focus({ preventScroll: true });
  }

  private updateRings(view: SimulationView): void {
    const me = view.teams[this.team];
    for (const domain of DOMAINS) {
      const line = me.lines[domain];
      const head = line.queue[0];
      const card = head ? (this.cards.find((c) => c.unit === head) ?? null) : null;
      if (card !== this.lineRing[domain]) {
        const prev = this.lineRing[domain];
        if (prev) {
          prev.wrap.removeAttribute('data-building');
          setProp(prev.wrap, '--p', '0');
        }
        if (card) card.wrap.setAttribute('data-building', '');
        this.lineRing[domain] = card;
        this.lineP[domain] = -1;
      }
      if (card) {
        const p = Math.round(Math.max(0, Math.min(1, line.progress)) * 400) / 400;
        if (p !== this.lineP[domain]) {
          this.lineP[domain] = p;
          setProp(card.wrap, '--p', String(p));
        }
      }
    }
    for (const s of this.specials) {
      const st = me.specials[s.id];
      const cd = st.cooldownMax > 0 ? Math.round(Math.max(0, Math.min(1, st.cooldown / st.cooldownMax)) * 300) / 300 : 0;
      if (cd !== s.cd) {
        s.cd = cd;
        setProp(s.btn, '--cd', String(cd));
      }
    }
  }

  private tick(view: SimulationView, step: number): void {
    const t = this.t;
    const me = view.teams[this.team];
    const foe = view.teams[1 - this.team];
    const phone = this.layout === 'phone';

    this.hpA.update(me.fortressHp, me.fortressMaxHp, phone);
    this.hpB.update(foe.fortressHp, foe.fortressMaxHp, phone);

    const bt = view.battleTime ?? view.time;
    const sec = Math.floor(bt);
    if (sec !== this.lastSec) {
      this.lastSec = sec;
      this.timer.set(fmtTime(bt));
    }
    this.timerEl.classList.toggle('is-overtime', !!view.overtime);

    // ── supply meter (animated count)
    const value = me.resources;
    const cap = me.maxResources;
    if (this.shownRes < 0) this.shownRes = value;
    const diff = value - this.shownRes;
    this.shownRes = Math.abs(diff) < 0.6 ? value : this.shownRes + diff * (1 - Math.exp(-step * 14));
    if (this.lastRes >= 0 && value < this.lastRes - 14 && cap === this.lastCap) this.spendFloat(this.lastRes - value);
    this.lastRes = value;
    this.resVal.set(fmtInt(Math.floor(this.shownRes)));
    if (cap !== this.lastCap) {
      this.lastCap = cap;
      this.resCap.set(`/ ${phone ? fmtCompact(cap) : fmtInt(cap)}`);
    }
    setProp(this.res, '--f', (cap > 0 ? Math.min(1, value / cap) : 0).toFixed(3));
    const full = value >= cap - 0.5;
    if (full !== this.resFull) {
      this.resFull = full;
      this.res.toggleAttribute('data-full', full);
      this.resLabel.set(full ? t('hud.supplyFull') : t('hud.supply'));
    }
    const inc = Math.round(me.income * 10) / 10;
    if (inc !== this.lastIncome) {
      this.lastIncome = inc;
      this.resInc.set(t('hud.perSecond', { n: inc >= 100 ? fmtInt(inc) : fmtDec(inc, 1) }));
      this.resSr.set(t('hud.supplyAria', { value: Math.floor(value), cap, income: inc }));
    }

    // ── production cards
    const maxTech = this.team === 0 ? view.stage.playerMaxTech : 3;
    for (const c of this.cards) this.updateCard(c, view, maxTech);

    // ── upgrades
    let affordable = 0;
    for (const u of this.upgrades) {
      const level = me.upgrades[u.id];
      const max = view.upgradeMax(u.id);
      const price = view.upgradeCost(this.team, u.id);
      const state = level >= max ? 'max' : price === null ? 'locked' : me.resources < price ? 'poor' : 'ok';
      if (state === 'ok') affordable++;
      if (state !== u.state || level !== u.level || price !== u.price) {
        const levelChanged = u.level >= 0 && level > u.level;
        u.state = state;
        u.level = level;
        u.price = price;
        u.btn.dataset.state = state;
        if (u.pips.childElementCount !== max) u.pips.innerHTML = '<i></i>'.repeat(max);
        for (let i = 0; i < u.pips.children.length; i++) u.pips.children[i].classList.toggle('on', i < level);
        u.cost.set(state === 'max' ? t('hud.max') : state === 'locked' ? '—' : fmtInt(price ?? 0));
        const name = t(`upgrade.${u.id}.name`);
        let label = `${name}, ${t('hud.level', { level, max })}`;
        if (state === 'max') label += `, ${t('hud.maxLevel')}`;
        else if (state === 'locked') label += `, ${t('hud.notInStage')}`;
        else label += `, ${t('hud.cost')} ${fmtInt(price ?? 0)}${state === 'poor' ? `, ${t('hud.unaffordable')}` : ''}`;
        u.sr.set(label);
        u.btn.setAttribute('aria-disabled', String(state === 'max' || state === 'locked'));
        if (levelChanged && !reducedMotion()) u.btn.animate?.([{ transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 320, easing: 'cubic-bezier(.2,.7,.2,1)' });
        if (this.tipFor === u.btn) this.renderTip(u.btn);
      }
    }
    this.drawerBadge.set(affordable > 0 ? String(affordable) : '');
    this.drawerBtn.toggleAttribute('data-ready', affordable > 0);
    if (affordable !== this.drawerAffordable) {
      this.drawerAffordable = affordable;
      this.syncDrawer();
    }

    // ── specials
    for (const s of this.specials) {
      const st = me.specials[s.id];
      const cost = view.specialCost(s.id);
      const cooling = st.cooldown > 0.05;
      const state = this.targeting === s.id ? 'targeting' : cooling ? 'cooldown' : me.resources < cost ? 'poor' : 'ready';
      const secs = cooling ? Math.ceil(st.cooldown) : 0;
      if (state !== s.state || secs !== s.secs) {
        const stateChanged = state !== s.state;
        s.state = state;
        s.secs = secs;
        s.btn.dataset.state = state;
        s.cost.set(fmtInt(cost));
        s.time.set(cooling ? String(secs) : '');
        if (stateChanged || secs % 5 === 0) {
          const name = t(`special.${s.id}.name`);
          const status = cooling ? t('hud.cooldown', { s: secs }) : state === 'poor' ? t('hud.unaffordable') : t('hud.ready');
          s.sr.set(`${name}, ${t('hud.cost')} ${fmtInt(cost)}, ${status}`);
        }
        if (this.tipFor === s.btn) this.renderTip(s.btn);
      }
    }
  }

  private updateCard(c: Card, view: SimulationView, maxTech: number): void {
    const me = view.teams[this.team];
    const def = UNIT_DEFS[c.unit];
    const line = me.lines[c.domain];
    let qty = 0;
    for (const q of line.queue) if (q === c.unit) qty++;
    const last = line.queue.length > 0 && line.queue[line.queue.length - 1] === c.unit;
    const r = view.canBuild(this.team, c.unit);
    const state = r.ok
      ? 'ok'
      : r.reason === 'locked'
        ? def.tier > maxTech
          ? 'stage'
          : 'locked'
        : r.reason === 'resources'
          ? 'poor'
          : r.reason === 'queueFull'
            ? 'full'
            : 'off';
    const afford = state === 'poor' ? Math.round(Math.min(1, me.resources / def.cost) * 40) / 40 : 1;
    if (afford !== c.afford) {
      c.afford = afford;
      setProp(c.wrap, '--a', String(afford));
    }
    if (state === c.state && qty === c.qty && last === c.last) return;
    const t = this.t;
    c.state = state;
    c.qty = qty;
    c.last = last;
    c.wrap.dataset.state = state;
    c.count.set(qty > 0 ? String(qty) : '');
    c.wrap.toggleAttribute('data-queued', qty > 0);
    c.x.hidden = !last || state === 'off';
    c.cost.set(fmtInt(def.cost));
    c.lockText.set(state === 'locked' || state === 'stage' ? t('hud.tier', { n: def.tier }) : '');
    const name = t(`unit.${c.unit}.name`);
    let label = t('hud.cardAria', { name, cost: def.cost });
    if (state === 'locked') label += `. ${t('hud.needTech', { n: techLevelFor(def.tier) })}`;
    else if (state === 'stage') label += `. ${t('hud.notInStage')}`;
    else if (state === 'poor') label += `. ${t('hud.unaffordable')}`;
    else if (state === 'full') label += `. ${t('hud.queueFull')}`;
    if (qty > 0) label += `. ${t('hud.queued', { n: qty })}`;
    c.sr.set(label);
    c.btn.setAttribute('aria-disabled', String(state === 'locked' || state === 'stage' || state === 'off'));
    if (this.tipFor === c.btn) this.renderTip(c.btn);
  }

  private spendFloat(amount: number): void {
    if (reducedMotion() || this.res.querySelectorAll('.swh-res-float').length > 2) return;
    const f = el('span', 'swh-res-float', { 'aria-hidden': 'true' });
    f.textContent = `−${fmtInt(amount)}`;
    f.addEventListener('animationend', () => f.remove(), { once: true });
    this.res.append(f);
  }

  // ───────────────────────────────────────────────────────────── state setters (contract)

  setTargeting(special: SpecialId | null): void {
    this.targeting = special;
    for (const s of this.specials) {
      if (s.btn.hasAttribute('aria-pressed')) s.btn.setAttribute('aria-pressed', String(s.id === special));
      s.state = '';
    }
    if (!special) {
      this.banner.hidden = true;
      this.root.removeAttribute('data-targeting');
      return;
    }
    this.root.setAttribute('data-targeting', '');
    this.renderBanner();
    this.banner.hidden = false;
    this.hideTip();
    this.setDrawer(false);
  }

  private renderBanner(): void {
    const id = this.targeting;
    if (!id) return;
    const t = this.t;
    const touch = coarsePointer();
    this.banner.innerHTML =
      `<span class="swh-banner-icon">${icon(SPECIAL_ICON[id])}</span>` +
      `<span class="swh-banner-text"><b>${esc(t(`special.${id}.name`))}</b><span>${esc(t('hud.targeting'))}</span></span>` +
      `<span class="swh-banner-sub">${esc(t(touch ? 'hud.targetingTouch' : 'hud.targetingKeys'))}</span>` +
      `<button type="button" class="swh-banner-cancel">${icon('close')}<span>${esc(t('hud.cancelTargeting'))}</span></button>`;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.root.toggleAttribute('data-paused', paused);
    this.syncPause();
    if (paused) {
      this.hideTip();
      this.setDrawer(false);
      this.closeQuick(false);
    }
    // When the menus module is present it owns the pause dialog; otherwise show a minimal one.
    const menusPresent = !!document.querySelector('.swm');
    if (paused && !menusPresent && !this.result) this.showPauseFallback();
    else this.hidePauseFallback();
  }

  setSpeed(s: 1 | 2 | 3): void {
    this.speed = s === 2 || s === 3 ? s : 1;
    this.syncSpeed();
  }

  private syncSpeed(): void {
    for (const b of this.speedBtns) b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === this.speed));
    this.speedCycleText.set(`${this.speed}×`);
    this.speedCycle.setAttribute('aria-label', this.t('hud.speedCycle', { n: this.speed }));
    this.speedCycle.dataset.tipText = `${this.t('hud.speed')} · T`;
    this.root.dataset.speed = String(this.speed);
  }

  private syncPause(): void {
    const label = this.paused ? this.t('hud.resume') : this.t('hud.pause');
    this.pauseBtn.innerHTML = icon(this.paused ? 'play' : 'pause');
    this.pauseBtn.setAttribute('aria-label', `${label} (Space)`);
    this.pauseBtn.setAttribute('aria-pressed', String(this.paused));
    this.pauseBtn.dataset.tipText = `${label} · Space / P`;
  }

  private syncSound(): void {
    const s = this.opts.settings.get();
    const muted = s.muted || s.masterVolume <= 0;
    this.soundBtn.innerHTML = icon(muted ? 'mute' : 'sound');
    this.soundBtn.setAttribute('aria-pressed', String(muted));
    this.soundBtn.setAttribute('aria-label', this.t(muted ? 'hud.unmute' : 'hud.mute'));
    this.soundBtn.dataset.tipText = this.t(muted ? 'hud.unmute' : 'hud.mute');
  }

  private syncFullscreen(): void {
    const d = document as Document & { webkitFullscreenElement?: Element | null; webkitFullscreenEnabled?: boolean };
    const fs = !!(d.fullscreenElement || d.webkitFullscreenElement);
    const supported = !!(d.fullscreenEnabled || d.webkitFullscreenEnabled);
    const standalone = typeof matchMedia === 'function' && matchMedia('(display-mode: fullscreen)').matches;
    this.fsBtn.hidden = !supported || (standalone && !fs);
    this.fsBtn.innerHTML = icon(fs ? 'exitFullscreen' : 'fullscreen');
    const label = this.t(fs ? 'hud.exitFullscreen' : 'hud.fullscreen');
    this.fsBtn.setAttribute('aria-label', label);
    this.fsBtn.dataset.tipText = label;
  }

  private syncDrawer(): void {
    const base = this.t(this.drawerOpen ? 'hud.upgradesClose' : 'hud.upgradesOpen');
    const n = this.drawerAffordable;
    this.drawerSr.set(n > 0 ? `${base}, ${this.t('hud.affordable', { n })}` : base);
  }

  private setDrawer(open: boolean): void {
    if (open && this.layout !== 'phone') open = false;
    if (open === this.drawerOpen) return;
    this.drawerOpen = open;
    this.drawer.hidden = !open;
    this.drawerBtn.setAttribute('aria-expanded', String(open));
    this.root.toggleAttribute('data-drawer', open);
    this.syncDrawer();
  }

  // ───────────────────────────────────────────────────────────── quick settings

  private openQuick(): void {
    if (!this.quick) {
      const t = this.t;
      const q = el('div', 'swh-quick', { role: 'dialog', 'aria-modal': 'false' });
      const id = `swh-quick-${Math.random().toString(36).slice(2, 8)}`;
      const head = el('div', 'swh-quick-head');
      const h = el('h2', 'swh-quick-title', { id });
      const close = button('swh-btn swh-icon-btn swh-quick-close', undefined, icon('close'));
      head.append(h, close);
      q.setAttribute('aria-labelledby', id);
      this.quickForm = createSettingsForm({
        t,
        settings: this.opts.settings,
        fields: ['muted', 'masterVolume', 'musicVolume', 'sfxVolume', 'quality', 'healthBars', 'theme', 'cameraShake', 'showFps'],
      });
      const body = el('div', 'swh-quick-body');
      body.append(this.quickForm.element);
      q.append(head, body);
      close.addEventListener('click', () => this.closeQuick(true));
      this.quick = q;
      this.root.append(q);
      this.labelQuick();
    }
    this.quickForm?.sync();
    this.quick.hidden = false;
    this.gearBtn.setAttribute('aria-expanded', 'true');
    this.hideTip();
    this.quickTrap.activate(this.quick);
  }

  private labelQuick(): void {
    if (!this.quick) return;
    (this.quick.querySelector('.swh-quick-title') as HTMLElement).textContent = this.t('hud.quickSettings');
    (this.quick.querySelector('.swh-quick-close') as HTMLElement).setAttribute('aria-label', this.t('hud.close'));
    this.quickForm?.relabel();
  }

  private closeQuick(restore: boolean): void {
    if (!this.quick || this.quick.hidden) return;
    this.quick.hidden = true;
    this.gearBtn.setAttribute('aria-expanded', 'false');
    this.quickTrap.release(restore);
  }

  // ───────────────────────────────────────────────────────────── info cards

  private scheduleTip(target: HTMLElement, delay: number): void {
    if (this.tipPinned) return;
    clearTimeout(this.tipTimer);
    this.tipTimer = window.setTimeout(() => this.showTip(target, false), delay);
  }

  private showTip(target: HTMLElement, pinned: boolean): void {
    clearTimeout(this.tipTimer);
    if (!target.isConnected || this.disposed) return;
    if (target.closest('.swh-drawer') && !this.drawerOpen) return;
    this.tipFor = target;
    this.tipPinned = pinned;
    this.tip.classList.toggle('is-pinned', pinned);
    this.tip.classList.toggle('is-simple', !target.dataset.tip);
    this.renderTip(target);
    this.tip.hidden = false;
    target.setAttribute('aria-describedby', this.tip.id);
    this.placeTip(target);
  }

  private hideTip(): void {
    clearTimeout(this.tipTimer);
    if (this.tipFor) this.tipFor.removeAttribute('aria-describedby');
    this.tipFor = null;
    this.tipPinned = false;
    this.tip.hidden = true;
  }

  private placeTip(target: HTMLElement): void {
    const a = localRect(target, this.root);
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    const below = a.y + a.h / 2 < H * 0.4;
    let x = a.x + a.w / 2 - tw / 2;
    x = Math.max(8, Math.min(W - tw - 8, x));
    let y = below ? a.y + a.h + 8 : a.y - th - 8;
    y = Math.max(6, Math.min(H - th - 6, y));
    this.tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    this.tip.dataset.side = below ? 'below' : 'above';
  }

  private renderTip(target: HTMLElement): void {
    const t = this.t;
    const kind = target.dataset.tip;
    let html = '';
    if (!kind) {
      html = `<p class="swh-tip-simple">${esc(target.dataset.tipText ?? target.getAttribute('aria-label') ?? '')}</p>`;
    } else if (kind === 'unit') html = this.unitTip(target.dataset.unit as UnitTypeId);
    else if (kind === 'upgrade') html = this.upgradeTip(target.dataset.upgrade as UpgradeId);
    else if (kind === 'special') html = this.specialTip(target.dataset.special as SpecialId);
    else if (kind === 'minimap') html = `<p class="swh-tip-title">${esc(t('hud.minimap'))}</p><p class="swh-tip-desc">${esc(t('hud.minimapHint'))}</p>`;
    if (this.tipPinned) html += `<button type="button" class="swh-tip-close" aria-label="${esc(t('hud.close'))}">${icon('close')}</button>`;
    this.tip.innerHTML = html;
  }

  private statusLine(text: string, tone: 'bad' | 'warn' | 'good' | 'info'): string {
    return `<p class="swh-tip-status swh-tip-status--${tone}">${esc(text)}</p>`;
  }

  private unitTip(unit: UnitTypeId): string {
    const t = this.t;
    const def = UNIT_DEFS[unit];
    const view = this.view;
    const me = view?.teams[this.team];
    const targets = new Set<TargetClass>();
    let range = 0;
    for (const w of def.weapons) {
      for (const c of w.targets) targets.add(c);
      range = Math.max(range, w.range);
    }
    if (unit === 'carrier') for (const w of UNIT_DEFS.drone.weapons) for (const c of w.targets) targets.add(c);
    const build = def.buildTime / buildSpeed(me?.upgrades.dockyard ?? 0);
    const code = UNIT_KEY[unit];
    const chips = (['surface', 'sub', 'air', 'fortress'] as const)
      .map((c) => `<li class="${targets.has(c) ? 'on' : 'off'}">${c === 'fortress' ? icon('defense') : icon(DOMAIN_ICON[c])}<span>${esc(t(`hud.target.${c}`))}</span></li>`)
      .join('');
    let status = '';
    const card = this.cards.find((c) => c.unit === unit);
    const st = card?.state;
    if (st === 'locked') status = this.statusLine(t('hud.needTech', { n: techLevelFor(def.tier) }), 'warn');
    else if (st === 'stage') status = this.statusLine(t('hud.notInStage'), 'bad');
    else if (st === 'poor') status = this.statusLine(t('hud.unaffordable'), 'bad');
    else if (st === 'full') status = this.statusLine(t('hud.queueFull'), 'warn');
    let action = '';
    const line = me?.lines[def.domain];
    if (line && line.queue.length > 0) {
      if (card && card.qty > 0) status += this.statusLine(t('hud.queued', { n: card.qty }), 'info');
      if (this.tipPinned) {
        const lastName = t(`unit.${line.queue[line.queue.length - 1]}.name`);
        action = `<button type="button" class="swh-tip-cancel" data-domain="${def.domain}">${icon('close')}<span>${esc(t('hud.cancel', { name: lastName }))}</span></button>`;
      } else status += `<p class="swh-tip-hint">${esc(t('hud.cancelHint'))}</p>`;
    }
    return (
      `<div class="swh-tip-head"><span class="swh-tip-icon swh-tip-icon--unit">${unitSilhouette(unit)}</span>` +
      `<span class="swh-tip-headtext"><span class="swh-tip-title">${esc(t(`unit.${unit}.name`))}</span>` +
      `<span class="swh-tip-sub">${esc(t('hud.tier', { n: def.tier }))} · ${esc(t(`domain.${def.domain}`))} · ${esc(t(`line.${def.domain}`))}</span></span></div>` +
      `<p class="swh-tip-desc">${esc(t(`unit.${unit}.desc`))}</p>` +
      `<dl class="swh-tip-stats">` +
      `<div><dt>${esc(t('hud.cost'))}</dt><dd>${icon('supply')}${fmtInt(def.cost)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.hp'))}</dt><dd>${fmtInt(def.hp)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.armor'))}</dt><dd>${fmtInt(def.armor)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.speed'))}</dt><dd>${fmtDec(def.speed, 1)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.range'))}</dt><dd>${fmtInt(range)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.build'))}</dt><dd>${esc(t('hud.stat.seconds', { n: Math.round(build * 10) / 10 }))}</dd></div>` +
      `</dl>` +
      `<p class="swh-tip-label">${esc(t('hud.engages'))}</p><ul class="swh-tip-chips">${chips}</ul>` +
      status +
      action +
      (code ? `<p class="swh-tip-key"><kbd>${esc(keyLabel(code))}</kbd></p>` : '')
    );
  }

  private effectText(id: UpgradeId, value: number): string {
    return this.t(`upgrade.${id}.effect`, { value: id === 'logistics' ? fmtInt(value) : value });
  }

  private upgradeTip(id: UpgradeId): string {
    const t = this.t;
    const view = this.view;
    const me = view?.teams[this.team];
    const level = me?.upgrades[id] ?? 0;
    const eff = upgradeEffect(id, level);
    const price = view ? view.upgradeCost(this.team, id) : null;
    const max = eff.max;
    let rows = `<div><dt>${esc(t('hud.now', { effect: '' }).replace(/[:：]\s*$/, ''))}</dt><dd>${esc(this.effectText(id, eff.value))}</dd></div>`;
    if (eff.next !== undefined) rows += `<div class="is-next"><dt>${esc(t('hud.next', { effect: '' }).replace(/[:：]\s*$/, ''))}</dt><dd>${esc(this.effectText(id, eff.next))}</dd></div>`;
    if (price !== null && level < max) rows += `<div><dt>${esc(t('hud.cost'))}</dt><dd>${icon('supply')}${fmtInt(price)}</dd></div>`;
    let status = '';
    if (level >= max) status = this.statusLine(t('hud.maxLevel'), 'good');
    else if (price === null) status = this.statusLine(t('hud.notInStage'), 'bad');
    else if (me && me.resources < price) status = this.statusLine(t('hud.unaffordable'), 'bad');
    return (
      `<div class="swh-tip-head"><span class="swh-tip-icon">${icon(UPGRADE_ICON[id])}</span>` +
      `<span class="swh-tip-headtext"><span class="swh-tip-title">${esc(t(`upgrade.${id}.name`))}</span>` +
      `<span class="swh-tip-sub">${esc(t('hud.level', { level, max }))}</span></span></div>` +
      `<p class="swh-tip-desc">${esc(t(`upgrade.${id}.desc`))}</p>` +
      `<dl class="swh-tip-stats swh-tip-stats--rows">${rows}</dl>` +
      status +
      `<p class="swh-tip-key"><kbd>${esc(keyLabel(HOTKEYS.upgrades[id]))}</kbd></p>`
    );
  }

  private specialTip(id: SpecialId): string {
    const t = this.t;
    const def = SPECIAL_DEFS[id];
    const me = this.view?.teams[this.team];
    const st = me?.specials[id];
    let status = '';
    if (st && st.cooldown > 0.05) status = this.statusLine(t('hud.cooldown', { s: Math.ceil(st.cooldown) }), 'warn');
    else if (me && me.resources < def.cost) status = this.statusLine(t('hud.unaffordable'), 'bad');
    else status = this.statusLine(t('hud.ready'), 'good');
    return (
      `<div class="swh-tip-head"><span class="swh-tip-icon">${icon(SPECIAL_ICON[id])}</span>` +
      `<span class="swh-tip-headtext"><span class="swh-tip-title">${esc(t(`special.${id}.name`))}</span>` +
      `<span class="swh-tip-sub">${esc(def.targeted ? t('hud.targeting') : t('hud.global'))}</span></span></div>` +
      `<p class="swh-tip-desc">${esc(t(`special.${id}.desc`))}</p>` +
      `<dl class="swh-tip-stats">` +
      `<div><dt>${esc(t('hud.cost'))}</dt><dd>${icon('supply')}${fmtInt(def.cost)}</dd></div>` +
      `<div><dt>${esc(t('hud.stat.cooldown'))}</dt><dd>${esc(t('hud.stat.seconds', { n: def.cooldown }))}</dd></div>` +
      (def.radius > 0 ? `<div><dt>${esc(t('hud.stat.radius'))}</dt><dd>${fmtInt(def.radius)}</dd></div>` : '') +
      `</dl>` +
      status +
      `<p class="swh-tip-key"><kbd>${esc(keyLabel(HOTKEYS.specials[id]))}</kbd></p>`
    );
  }

  // ───────────────────────────────────────────────────────────── toasts / hints / denied

  toast(text: string, kind: 'info' | 'warn' | 'success' | 'danger' = 'info'): void {
    this.pushToast(text, kind);
  }

  private pushToast(text: string, kind: ToastKind, target?: HTMLElement | null): void {
    if (this.disposed || !text) return;
    const first = this.toasts.firstElementChild as HTMLElement | null;
    if (first && first.dataset.text === text && !first.classList.contains('is-leaving')) {
      const n = Number(first.dataset.count || '1') + 1;
      first.dataset.count = String(n);
      (first.querySelector('.swh-toast-count') as HTMLElement).textContent = `×${n}`;
      this.armToast(first, kind);
      return;
    }
    const iconName: IconName = kind === 'success' ? 'success' : kind === 'warn' || kind === 'danger' ? 'warn' : kind === 'hint' ? 'hint' : 'info';
    const toast = el('div', `swh-toast swh-toast--${kind}`);
    toast.dataset.text = text;
    toast.innerHTML = `<span class="swh-toast-icon">${icon(iconName)}</span><span class="swh-toast-text"></span><span class="swh-toast-count" aria-hidden="true"></span>`;
    (toast.querySelector('.swh-toast-text') as HTMLElement).textContent = text;
    if (kind === 'hint') {
      const b = button('swh-toast-close', this.t('hud.dismiss'), icon('close'));
      toast.append(b);
    }
    this.toasts.prepend(toast);
    const maxToasts = this.layout === 'phone' ? 2 : 4;
    while (this.toasts.childElementCount > maxToasts) {
      const last = this.toasts.lastElementChild as HTMLElement | null;
      if (!last) break;
      this.removeToast(last, true);
      if (last.parentNode === this.toasts) last.remove();
    }
    this.armToast(toast, kind);
    (kind === 'danger' ? this.liveAlert : this.live).textContent = text;
    if (target) this.setHighlight(target, toast);
  }

  private armToast(toast: HTMLElement, kind: ToastKind): void {
    const prev = Number(toast.dataset.timer || 0);
    if (prev) {
      clearTimeout(prev);
      this.timers.delete(prev);
    }
    const ms = kind === 'hint' ? 9000 : kind === 'danger' ? 5200 : kind === 'warn' ? 4400 : 3400;
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      this.removeToast(toast);
    }, ms);
    this.timers.add(id);
    toast.dataset.timer = String(id);
  }

  private removeToast(toast: HTMLElement | null, instant = false): void {
    if (!toast) return;
    if (toast.classList.contains('is-leaving') && !instant) return;
    const id = Number(toast.dataset.timer || 0);
    if (id) {
      clearTimeout(id);
      this.timers.delete(id);
      toast.dataset.timer = '';
    }
    if (this.highlight && this.highlight.dataset.hintFor === toast.dataset.text) this.setHighlight(null);
    if (instant || reducedMotion()) return void toast.remove();
    toast.classList.add('is-leaving');
    const done = window.setTimeout(() => {
      this.timers.delete(done);
      toast.remove();
    }, 240);
    this.timers.add(done);
    toast.dataset.timer = String(done);
  }

  private hint(key: string, target?: HintTarget): void {
    let elTarget: HTMLElement | null = null;
    if (target?.kind === 'unit') elTarget = this.cards.find((c) => c.unit === target.id)?.wrap ?? null;
    else if (target?.kind === 'upgrade') elTarget = this.upgrades.find((u) => u.id === target.id)?.btn ?? null;
    else if (target?.kind === 'special') elTarget = this.specials.find((s) => s.id === target.id)?.btn ?? null;
    else if (target?.kind === 'minimap') elTarget = this.minimap.element;
    if (elTarget && this.layout === 'phone' && elTarget.closest('.swh-drawer')) elTarget = this.drawerBtn;
    this.pushToast(this.t(key), 'hint', elTarget);
  }

  private setHighlight(target: HTMLElement | null, toast?: HTMLElement): void {
    if (this.highlight) {
      this.highlight.classList.remove('swh-highlight');
      delete this.highlight.dataset.hintFor;
    }
    this.highlight = target;
    if (target && toast) {
      target.classList.add('swh-highlight');
      target.dataset.hintFor = toast.dataset.text;
      if (target.closest('.swh-cards')) target.scrollIntoView?.({ inline: 'nearest', block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
  }

  denied(kind: 'unit' | 'upgrade' | 'special', id: string, reason: string): void {
    let target: HTMLElement | null = null;
    if (kind === 'unit') target = this.cards.find((c) => c.unit === id)?.wrap ?? null;
    else if (kind === 'upgrade') target = this.upgrades.find((u) => u.id === id)?.btn ?? null;
    else target = this.specials.find((s) => s.id === id)?.btn ?? null;
    if (target && this.layout === 'phone' && target.closest('.swh-drawer') && !this.drawerOpen) target = this.drawerBtn;
    // a card scrolled out of the strip (phones): bring it into view first so the reason points at it
    if (target && target.closest('.swh-cards')) target.scrollIntoView?.({ inline: 'nearest', block: 'nearest', behavior: 'auto' });
    if (target) {
      if (reducedMotion()) target.animate?.([{ opacity: 0.4 }, { opacity: 1 }], { duration: 300 });
      else
        target.animate?.(
          [
            { transform: 'translateX(0)' },
            { transform: 'translateX(-5px)' },
            { transform: 'translateX(5px)' },
            { transform: 'translateX(-3px)' },
            { transform: 'translateX(2px)' },
            { transform: 'translateX(0)' },
          ],
          { duration: 360, easing: 'ease-out' },
        );
      target.classList.add('is-denied');
      const tgt = target;
      const id2 = window.setTimeout(() => {
        this.timers.delete(id2);
        tgt.classList.remove('is-denied');
      }, 700);
      this.timers.add(id2);
      this.showBubble(target, reason);
    } else this.pushToast(reason, 'warn');
    this.live.textContent = reason;
  }

  private showBubble(target: HTMLElement, text: string): void {
    this.bubble.textContent = text;
    this.bubble.hidden = false;
    const a = localRect(target, this.root);
    const W = this.root.clientWidth;
    const bw = this.bubble.offsetWidth;
    const bh = this.bubble.offsetHeight;
    const x = Math.max(6, Math.min(W - bw - 6, a.x + a.w / 2 - bw / 2));
    const y = Math.max(6, a.y - bh - 8);
    this.bubble.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    this.bubble.classList.remove('is-in');
    void this.bubble.offsetWidth; // restart the entry animation
    this.bubble.classList.add('is-in');
    clearTimeout(this.bubbleTimer);
    this.bubbleTimer = window.setTimeout(() => {
      this.bubble.hidden = true;
    }, 1500);
  }

  private showIntro(view: SimulationView): void {
    const t = this.t;
    const key = view.stage.key;
    const kicker = key === 'skirmish' ? t(`env.${view.stage.env}`) : t('hud.stage', { n: view.stage.id });
    const title = key === 'skirmish' ? t('stage.skirmish.name') : t(`stage.${key}.name`);
    this.intro.innerHTML = `<p class="swh-intro-kicker"></p><p class="swh-intro-title"></p><p class="swh-intro-brief"></p>`;
    (this.intro.children[0] as HTMLElement).textContent = kicker;
    (this.intro.children[1] as HTMLElement).textContent = title;
    (this.intro.children[2] as HTMLElement).textContent = key === 'skirmish' ? '' : t(`stage.${key}.brief`);
    // the banner itself is decorative (aria-hidden); announce the stage unless a message already went out
    if (!this.live.textContent) this.live.textContent = `${kicker}: ${title}`;
    this.intro.hidden = false;
    this.intro.classList.add('is-in');
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      this.intro.hidden = true;
      this.intro.classList.remove('is-in');
    }, reducedMotion() ? 2600 : 3600);
    this.timers.add(id);
  }

  // ───────────────────────────────────────────────────────────── result screen

  showResult(info: ResultInfo): void {
    this.hideResult();
    this.hideTip();
    this.setDrawer(false);
    this.closeQuick(false);
    this.hidePauseFallback();
    this.setTargeting(null);
    const t = this.t;
    const view = this.view;
    const win = info.result === 'victory';
    const stage = view?.stage;
    const skirmish = stage?.key === 'skirmish';
    const kicker = stage
      ? skirmish
        ? `${t('stage.skirmish.name')} · ${t(`env.${stage.env}`)}`
        : `${t('hud.stage', { n: info.stageId })} · ${t(`stage.${stage.key}.name`)}`
      : t('hud.stage', { n: info.stageId });
    const me = view?.teams[this.team];
    const hpOk = me ? me.fortressHp >= me.fortressMaxHp * 0.5 : info.stars >= 2;
    const parOk = stage ? info.time <= stage.parTime : info.stars >= 3;
    const rules = [
      { ok: win, text: t('result.star.win') },
      { ok: win && hpOk, text: t('result.star.hp') },
      { ok: win && parOk, text: t('result.star.par', { time: stage ? fmtTime(stage.parTime) : '—' }) },
    ];
    const id = `swh-result-${Math.random().toString(36).slice(2, 8)}`;
    const r = el('div', 'swh-result', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': id });
    r.dataset.result = info.result;
    const stars = [0, 1, 2]
      .map((i) => `<span class="swh-star${i < info.stars ? ' is-on' : ''}" style="--i:${i}">${icon('star')}</span>`)
      .join('');
    const row = (label: string, a: number, b: number) =>
      `<tr><td class="swh-vs-a">${fmtInt(a)}</td><th scope="row">${esc(label)}</th><td class="swh-vs-b">${fmtInt(b)}</td></tr>`;
    const s = info.stats;
    const e = info.enemyStats;
    const actions: string[] = [];
    if (win && info.hasNext) actions.push(`<button type="button" class="swh-rbtn swh-rbtn--primary" data-act="next">${esc(t('result.next'))}${icon('next')}</button>`);
    actions.push(`<button type="button" class="swh-rbtn${!win ? ' swh-rbtn--primary' : ''}" data-act="retry">${icon('restart')}${esc(t('result.retry'))}</button>`);
    actions.push(`<button type="button" class="swh-rbtn" data-act="menu">${icon('menu')}${esc(t('result.menu'))}</button>`);
    r.innerHTML =
      `<div class="swh-result-card">` +
      `<div class="swh-result-main">` +
      `<div class="swh-result-head"><span class="swh-result-emblem">${emblem(win ? this.team : ((1 - this.team) as Team))}</span>` +
      `<p class="swh-result-kicker">${esc(kicker)}</p>` +
      `<h2 class="swh-result-title" id="${id}">${esc(t(win ? 'result.victory' : 'result.defeat'))}</h2>` +
      `<p class="swh-result-line">${esc(t(win ? 'result.victoryLine' : 'result.defeatLine'))}</p></div>` +
      `<div class="swh-stars" role="img" aria-label="${esc(t('result.stars', { n: info.stars }))}">${stars}</div>` +
      `<ul class="swh-rules">${rules.map((x) => `<li class="${x.ok ? 'is-ok' : ''}">${icon(x.ok ? 'check' : 'close')}<span>${esc(x.text)}</span></li>`).join('')}</ul>` +
      `</div>` +
      `<div class="swh-result-side">` +
      `<dl class="swh-result-big"><div><dt>${esc(t('result.time'))}</dt><dd>${fmtTime(info.time)}</dd></div>` +
      `<div><dt>${esc(t('result.score'))}</dt><dd class="swh-score" data-score="${Math.round(info.score)}">${fmtInt(info.score)}</dd></div></dl>` +
      `<table class="swh-vs"><caption class="${VH}">${esc(t('result.title'))}</caption>` +
      `<thead><tr><th scope="col" class="swh-vs-a">${emblem(this.team)}<span>${esc(t(this.team === 0 ? 'faction.azure' : 'faction.ember'))}</span></th><td></td>` +
      `<th scope="col" class="swh-vs-b"><span>${esc(t(this.team === 0 ? 'faction.ember' : 'faction.azure'))}</span>${emblem((1 - this.team) as Team)}</th></tr></thead><tbody>` +
      row(t('result.kills'), s.kills, e.kills) +
      row(t('result.losses'), s.losses, e.losses) +
      row(t('result.damage'), s.damageDealt, e.damageDealt) +
      row(t('result.built'), s.built, e.built) +
      `</tbody></table>` +
      `<div class="swh-result-actions">${actions.join('')}</div>` +
      `</div><div class="swh-result-rank"></div></div>`;
    r.addEventListener('click', (ev) => {
      const b = (ev.target as Element).closest<HTMLElement>('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'next') this.cb.nextStage();
      else if (act === 'retry') this.cb.restart();
      else this.cb.quit();
    });
    this.result = r;
    this.root.append(r);
    this.root.setAttribute('data-result', info.result);
    this.trap.activate(r, r.querySelector<HTMLElement>('.swh-rbtn--primary'));
    this.countScore(r.querySelector<HTMLElement>('.swh-score'), info.score);
  }

  /** Mount the online-ranking panel into the open result card (no-op when no result is shown). */
  mountRanking(node: HTMLElement): void {
    const slot = this.result?.querySelector<HTMLElement>('.swh-result-rank');
    if (slot) slot.replaceChildren(node);
  }

  private countScore(node: HTMLElement | null, score: number): void {
    if (!node || reducedMotion()) return;
    const t0 = performance.now();
    const dur = 1300;
    const stepFn = (now: number) => {
      const k = Math.min(1, (now - t0 - 500) / dur);
      node.textContent = fmtInt(score * (k <= 0 ? 0 : 1 - Math.pow(1 - k, 3)));
      if (k < 1) this.scoreRaf = requestAnimationFrame(stepFn);
    };
    node.textContent = fmtInt(0);
    this.scoreRaf = requestAnimationFrame(stepFn);
  }

  hideResult(): void {
    cancelAnimationFrame(this.scoreRaf);
    if (!this.result) return;
    this.trap.release(false);
    this.result.remove();
    this.result = null;
    this.root.removeAttribute('data-result');
  }

  // ───────────────────────────────────────────────────────────── pause fallback (no menus module)

  private showPauseFallback(): void {
    if (this.pauseFallback) return;
    const t = this.t;
    const id = `swh-pause-${Math.random().toString(36).slice(2, 8)}`;
    const p = el('div', 'swh-result swh-pausebox', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': id });
    p.innerHTML =
      `<div class="swh-result-card swh-pause-card"><h2 class="swh-result-title" id="${id}">${esc(t('hud.paused'))}</h2>` +
      `<div class="swh-result-actions swh-result-actions--col">` +
      `<button type="button" class="swh-rbtn swh-rbtn--primary" data-act="resume">${icon('play')}${esc(t('hud.resume'))}</button>` +
      `<button type="button" class="swh-rbtn" data-act="restart">${icon('restart')}${esc(t('result.retry'))}</button>` +
      `<button type="button" class="swh-rbtn" data-act="quit">${icon('menu')}${esc(t('result.menu'))}</button></div></div>`;
    p.addEventListener('click', (ev) => {
      const act = (ev.target as Element).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'resume') this.cb.togglePause();
      else if (act === 'restart') this.cb.restart();
      else if (act === 'quit') this.cb.quit();
    });
    this.pauseFallback = p;
    this.root.append(p);
    this.trap.activate(p, p.querySelector<HTMLElement>('.swh-rbtn--primary'));
  }

  private hidePauseFallback(): void {
    if (!this.pauseFallback) return;
    this.trap.release(true);
    this.pauseFallback.remove();
    this.pauseFallback = null;
  }

  // ───────────────────────────────────────────────────────────── language / teardown

  relabel(): void {
    this.labels();
    this.labelQuick();
    if (this.targeting) this.renderBanner();
    if (this.tipFor) this.renderTip(this.tipFor);
    this.mapAcc = MAP_TICK;
    this.acc = TICK;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ro?.disconnect();
    cancelAnimationFrame(this.resizeRaf);
    for (const d of this.disposers.splice(0)) d();
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    clearTimeout(this.tipTimer);
    clearTimeout(this.bubbleTimer);
    cancelAnimationFrame(this.scoreRaf);
    this.cancelLongPress();
    this.trap.release(false);
    this.quickTrap.release(false);
    this.quickForm?.destroy();
    this.minimap.dispose();
    this.root.remove();
  }
}

