/**
 * Game app entry — owned by the lead/integration. The landing page loads this chunk lazily:
 *
 *   const { bootGame } = await import('../app/main');
 *   await bootGame({ root: document.getElementById('game-root')!, onExit: () => showLanding() });
 *
 * bootGame shows a loading overlay inside `root`, creates the renderer/world, then opens the main menu.
 * (Temporary stub until the integration lands — keeps the landing page testable.)
 */
export interface BootOptions {
  root: HTMLElement;
  /** Called when the player returns to the title/landing page. */
  onExit(): void;
  /** Optional: start directly into this stage (deep link ?stage=n). */
  stage?: number;
}

export async function bootGame(opts: BootOptions): Promise<void> {
  const { root, onExit } = opts;
  root.hidden = false;
  root.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText =
    'position:absolute;inset:0;display:grid;place-items:center;background:#06121c;color:#e8f1f8;font:600 18px system-ui';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Game coming soon — back';
  btn.style.cssText = 'font:inherit;padding:12px 20px;border-radius:10px;border:1px solid #2dd4bf;background:#0e1b29;color:inherit';
  btn.addEventListener('click', () => {
    root.hidden = true;
    root.innerHTML = '';
    onExit();
  });
  box.append(btn);
  root.append(box);
}
