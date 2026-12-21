/**
 * Game app entry — the landing page loads this chunk lazily:
 *
 *   const { bootGame } = await import('../app/main');
 *   await bootGame({ root: document.getElementById('game-root')!, onExit: () => showLanding() });
 *
 * bootGame shows a loading overlay inside `root`, creates the renderer/world, then opens the main menu
 * (or starts `stage` directly when the player has already unlocked it).
 *
 * While the game runs, browser/OS Back is routed into the game (see BackGuard): it pauses a battle or
 * goes back one menu level instead of leaving the site; from the main menu it returns to the title.
 * If the game cannot start, a localized error dialog (above everything, focus inside) offers the way back.
 */
import { GameApp } from './game';
import { BackGuard } from './backGuard';
import { exitGameMode } from './platform';
import { telemetry } from './telemetry';
import { bootText } from '../i18n/boot';

export interface BootOptions {
  root: HTMLElement;
  /** Called when the player returns to the title/landing page. */
  onExit(): void;
  /** Optional: start directly into this stage (deep link ?stage=n) — honoured only if already unlocked. */
  stage?: number;
}

let current: GameApp | null = null;
const back = new BackGuard();

export async function bootGame(opts: BootOptions): Promise<void> {
  current?.dispose();
  telemetry.sessionStart();
  // The landing page marks <html aria-busy> while this chunk downloads; from here on the game root has its
  // own progress dialog (and aria-* attributes are not allowed on <html> anyway).
  document.documentElement.removeAttribute('aria-busy');
  consumeStageParam();
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    telemetry.sessionEnd();
    if (current === app) current = null;
    back.disarm();
    opts.onExit();
  };
  const app = new GameApp({ root: opts.root, stage: opts.stage, onExit: exit });
  current = app;
  if (import.meta.env.DEV) (window as unknown as { __game?: GameApp }).__game = app;
  back.arm(() => app.handleBack());
  try {
    await app.init();
  } catch (err) {
    console.error(err);
    if (exited) return;
    telemetry.error(err, { phase: 'init' }, 'boot_fail');
    app.dispose();
    const leave = (): void => {
      void exitGameMode();
      exit();
    };
    showFatal(opts.root, err, leave);
    back.arm(() => {
      leave();
      return 'leave';
    });
  }
}

/** Drop ?stage=n from the address once used, so a later Play opens the main menu as usual. */
function consumeStageParam(): void {
  const q = new URLSearchParams(location.search);
  if (!q.has('stage')) return;
  q.delete('stage');
  const s = q.toString();
  history.replaceState(history.state, '', location.pathname + (s ? `?${s}` : '') + location.hash);
}

function showFatal(root: HTMLElement, err: unknown, leave: () => void): void {
  root.hidden = false;
  root.querySelector('.sw-fatal')?.remove();
  const noGpu = /webgpu|webgl/i.test(String((err as Error)?.message || err));
  const box = document.createElement('div');
  box.className = 'sw-fatal';
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-labelledby', 'sw-fatal-title');
  box.setAttribute('aria-describedby', 'sw-fatal-text');
  const card = document.createElement('div');
  card.className = 'sw-fatal-card';
  const h = document.createElement('h2');
  h.id = 'sw-fatal-title';
  h.textContent = bootText('fatal.title');
  const p = document.createElement('p');
  p.id = 'sw-fatal-text';
  p.textContent = bootText(noGpu ? 'fatal.webgpu' : 'fatal.generic');
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = bootText('fatal.back');
  b.addEventListener('click', leave, { once: true });
  // the only control: keep keyboard focus on it, Escape works like the button
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      b.click();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      b.focus();
    }
  });
  card.append(h, p, b);
  box.append(card);
  root.append(box);
  b.focus({ preventScroll: true });
}
