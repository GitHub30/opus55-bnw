/**
 * Loading-screen slideshow: the how-to tips (`howto.tipTitleN` + `howto.tipN`) over full-bleed photoreal
 * art (src/ui/loadingArt.ts), cross-faded every SLIDE_MS with a slow push-in.
 *
 * - Two stacked <img> layers: the next picture is decoded off-screen and faded in only once it can paint,
 *   so a slow network never shows a half-loaded frame (the caption still changes on time).
 * - The slide after the current one is fetched while the current one shows; the landing page has
 *   usually prefetched them all already (same URL, see loadingArt.ts).
 * - Dots pick a tip, ← → step, a tap on the picture goes to the next one; the pause button stops the
 *   rotation (WCAG 2.2.2). The next loading screen opens on the tip after the last one shown.
 * - Pictures are decorative (alt=""): the caption carries the content.
 */
import type { Translator } from '../app/contracts';
import { button, el } from './dom';
import { icon } from './icons';
import { LOADING_SLIDES, firstSlide, loadingSrc, rememberSlide } from './loadingArt';

const SLIDE_MS = 7000;
/** Longest the caption waits for its picture before it changes anyway. */
const CAPTION_WAIT_MS = 450;
const N = LOADING_SLIDES.length;

export class LoadingShow {
  /** Full-bleed picture layers (first child of the overlay). */
  readonly art: HTMLElement;
  /** Caption + controls (placed in the overlay's panel). */
  readonly tip: HTMLElement;
  readonly nav: HTMLElement;
  private readonly layers: HTMLImageElement[];
  private readonly kicker: HTMLElement;
  private readonly count: HTMLElement;
  private readonly title: HTMLElement;
  private readonly text: HTMLElement;
  private readonly dots: HTMLButtonElement[];
  private readonly pauseBtn: HTMLButtonElement;
  private front = 0;
  private cur = -1;
  private token = 0;
  private timer = 0;
  private running = false;
  private paused = false;

  constructor(private t: Translator) {
    this.art = el('div', 'swm-ld-art', { 'aria-hidden': 'true' });
    this.layers = [0, 1].map(() => {
      const img = el('img', 'swm-ld-img', { alt: '', decoding: 'async', draggable: 'false' });
      this.art.append(img);
      return img;
    });

    this.tip = el('div', 'swm-ld-tip');
    this.kicker = el('span', 'swm-ld-kicker');
    this.count = el('span', 'swm-ld-count');
    const eyebrow = el('p', 'swm-ld-eyebrow');
    eyebrow.append(this.kicker, this.count);
    this.title = el('p', 'swm-ld-title');
    this.text = el('p', 'swm-ld-text');
    this.tip.append(eyebrow, this.title, this.text);

    this.nav = el('div', 'swm-ld-nav', { role: 'group' });
    this.dots = LOADING_SLIDES.map((_, i) => {
      const b = button('swm-ld-dot');
      b.addEventListener('click', () => this.go(i, true));
      this.nav.append(b);
      return b;
    });
    this.pauseBtn = button('swm-ld-pause');
    this.pauseBtn.addEventListener('click', () => this.setPaused(!this.paused));
    this.nav.append(this.pauseBtn);
    this.art.addEventListener('click', () => this.step(1));
    this.relabel();
  }

  /** Overlay shown: open on the tip after the last one shown, then rotate. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.go(firstSlide(), false);
  }

  /** Overlay hidden: stop rotating and remember where the next loading screen starts. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.timer);
    this.token++;
    if (this.cur >= 0) rememberSlide(this.cur + 1);
  }

  /** ← / → from the overlay's key handler. */
  step(d: 1 | -1): void {
    if (this.running) this.go((this.cur + d + N) % N, true);
  }

  relabel(): void {
    const { t } = this;
    this.kicker.textContent = t('howto.tips');
    this.nav.setAttribute('aria-label', t('loading.tipNav'));
    this.dots.forEach((b, i) =>
      b.setAttribute('aria-label', t('loading.tipGo', { n: i + 1, total: N, title: t(`howto.tipTitle${i + 1}`) })),
    );
    this.pauseBtn.innerHTML = icon(this.paused ? 'play' : 'pause');
    this.pauseBtn.setAttribute('aria-label', t(this.paused ? 'loading.play' : 'loading.pause'));
    if (this.cur >= 0) this.caption(this.cur);
  }

  dispose(): void {
    this.stop();
    for (const img of this.layers) img.removeAttribute('src');
  }

  private setPaused(p: boolean): void {
    this.paused = p;
    this.relabel();
    clearTimeout(this.timer);
    if (!p) this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.running && !this.paused) this.timer = window.setTimeout(() => this.go((this.cur + 1) % N, false), SLIDE_MS);
  }

  private caption(i: number): void {
    const n = i + 1;
    this.count.textContent = `${n} / ${N}`;
    this.title.textContent = this.t(`howto.tipTitle${n}`);
    this.text.textContent = this.t(LOADING_SLIDES[i].tip);
    this.dots.forEach((b, k) => (k === i ? b.setAttribute('aria-current', 'true') : b.removeAttribute('aria-current')));
  }

  private go(i: number, manual: boolean): void {
    if (i === this.cur) return this.schedule();
    const token = ++this.token;
    this.cur = i;
    clearTimeout(this.timer);
    const back = this.layers[1 - this.front];
    const front = this.layers[this.front];
    // the back layer is invisible (faded out): drop its frozen push-in so the next one starts afresh
    back.classList.remove('is-on', 'is-out');
    const src = loadingSrc(i);
    let captioned = false;
    const showCaption = () => {
      if (captioned || token !== this.token) return;
      captioned = true;
      this.caption(i);
      this.tip.classList.remove('is-in');
      void this.tip.offsetWidth; // restart the caption's entrance
      this.tip.classList.add('is-in');
    };
    const wait = window.setTimeout(showCaption, manual ? 0 : CAPTION_WAIT_MS);
    const swap = () => {
      if (token !== this.token) return;
      clearTimeout(wait);
      showCaption();
      back.classList.add('is-on');
      front.classList.replace('is-on', 'is-out'); // fades out where its push-in stands
      this.front = 1 - this.front;
      this.warm((i + 1) % N);
      this.schedule();
    };
    if (back.getAttribute('src') !== src) back.src = src;
    back.decode().then(swap, () => {
      // missing or undecodable picture: keep the caption rotating over the plain backdrop
      if (token !== this.token) return;
      clearTimeout(wait);
      showCaption();
      front.classList.replace('is-on', 'is-out');
      this.schedule();
    });
  }

  /** Fetch the next picture into the HTTP cache (and the service worker's) while this one shows. */
  private warm(i: number): void {
    const img = new Image();
    img.decoding = 'async';
    img.src = loadingSrc(i);
  }
}
