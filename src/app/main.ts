/**
 * Game app entry — the landing page loads this chunk lazily:
 *
 *   const { bootGame } = await import('../app/main');
 *   await bootGame({ root: document.getElementById('game-root')!, onExit: () => showLanding() });
 *
 * bootGame shows a loading overlay inside `root`, creates the renderer/world, then opens the main menu
 * (or starts `stage` directly).
 */
import { GameApp } from './game';

export interface BootOptions {
  root: HTMLElement;
  /** Called when the player returns to the title/landing page. */
  onExit(): void;
  /** Optional: start directly into this stage (deep link ?stage=n). */
  stage?: number;
}

let current: GameApp | null = null;

export async function bootGame(opts: BootOptions): Promise<void> {
  current?.dispose();
  const app = new GameApp({
    root: opts.root,
    stage: opts.stage,
    onExit: () => {
      current = null;
      opts.onExit();
    },
  });
  current = app;
  if (import.meta.env.DEV) (window as unknown as { __game?: GameApp }).__game = app;
  try {
    await app.init();
  } catch (err) {
    console.error(err);
    showFatal(opts.root, err, () => {
      app.dispose();
      current = null;
      opts.onExit();
    });
  }
}

function showFatal(root: HTMLElement, err: unknown, back: () => void): void {
  root.hidden = false;
  const box = document.createElement('div');
  box.className = 'sw-fatal';
  box.setAttribute('role', 'alertdialog');
  const h = document.createElement('h2');
  h.textContent = 'STEELWAKE could not start';
  const p = document.createElement('p');
  p.textContent =
    String((err as Error)?.message || err).includes('WebGL')
      ? 'This browser or device does not provide WebGL 2. Please try a recent Chrome, Edge, Safari or Firefox.'
      : 'An unexpected error occurred while loading the 3D engine.';
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = 'Back';
  b.addEventListener('click', back);
  box.append(h, p, b);
  root.append(box);
  b.focus();
}
