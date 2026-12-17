/**
 * Minimap strip: the whole strait from fortress to fortress on a small canvas. Unit dots are coloured
 * by team and shaped by domain (surface ●, subsurface ◆, air ▲), shots in flight are faint specks (so
 * the fighting stands out), fortresses show their health, and the camera viewport is a frame.
 * Click / drag / tap moves the camera (HudCallbacks.jumpCamera); Enter / Space jumps to the front line.
 * Drawing is throttled by the HUD (≈ 20 Hz).
 */
import type { Team } from '../game/ids';
import type { SimulationView } from '../game/types';
import { WORLD } from '../game/world';
import { localPoint, localRect } from './dom';

const X0 = -WORLD.fortressBackX - 6;
const X1 = WORLD.fortressBackX + 6;
const Y_TOP = 46;
const Y_BOT = WORLD.seabedY - 2;

interface Colors {
  sky: string;
  sea: string;
  deep: string;
  bed: string;
  surfaceLine: string;
  team: [string, string];
  teamDim: [string, string];
  frame: string;
  frameFill: string;
}
const DARK: Colors = {
  sky: 'rgba(120,170,220,0.10)',
  sea: 'rgba(40,110,170,0.28)',
  deep: 'rgba(8,40,80,0.55)',
  bed: 'rgba(120,105,80,0.55)',
  surfaceLine: 'rgba(190,230,255,0.55)',
  team: ['#2dd4bf', '#fbbf24'],
  teamDim: ['rgba(45,212,191,0.35)', 'rgba(251,191,36,0.35)'],
  frame: 'rgba(240,248,255,0.95)',
  frameFill: 'rgba(240,248,255,0.10)',
};
const LIGHT: Colors = {
  sky: 'rgba(60,120,190,0.08)',
  sea: 'rgba(30,110,170,0.22)',
  deep: 'rgba(10,60,110,0.42)',
  bed: 'rgba(110,90,60,0.5)',
  surfaceLine: 'rgba(20,90,150,0.55)',
  team: ['#0f766e', '#b45309'],
  teamDim: ['rgba(15,118,110,0.3)', 'rgba(180,83,9,0.3)'],
  frame: 'rgba(11,27,43,0.9)',
  frameFill: 'rgba(11,27,43,0.08)',
};

export interface MinimapOptions {
  team: Team;
  onJump(x: number): void;
}

export class Minimap {
  readonly element: HTMLButtonElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private dragging = false;
  private lastView: SimulationView | null = null;
  private readonly disposers: (() => void)[] = [];

  constructor(private readonly opts: MinimapOptions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swh-minimap';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'swh-minimap-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    b.append(this.canvas);
    this.element = b;
    this.ctx = this.canvas.getContext('2d', { alpha: true });

    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      b.addEventListener(type, fn);
      this.disposers.push(() => b.removeEventListener(type, fn));
    };
    on('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this.dragging = true;
      b.setPointerCapture?.(e.pointerId);
      this.jumpTo(e.clientX, e.clientY);
      e.preventDefault();
    });
    on('pointermove', (e) => {
      if (this.dragging) this.jumpTo(e.clientX, e.clientY);
    });
    const end = (e: PointerEvent) => {
      this.dragging = false;
      b.releasePointerCapture?.(e.pointerId);
    };
    on('pointerup', end);
    on('pointercancel', end);
    on('click', (e) => {
      // keyboard activation (Enter / Space) arrives as a click with detail 0
      if (e.detail === 0) this.opts.onJump(this.frontLine());
    });
  }

  /**
   * Re-measure the canvas (call from a resize observer, never per frame). Returns true when the backing
   * store was re-allocated (the canvas is blank until the next draw()).
   */
  resize(): boolean {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === this.w && h === this.h && dpr === this.dpr) return false;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    return true;
  }

  private worldX(clientX: number, clientY: number): number {
    const root = this.element.closest('.swh') ?? document.documentElement;
    const p = localPoint(clientX, clientY, root);
    const r = localRect(this.canvas, root);
    const f = Math.min(1, Math.max(0, (p.x - r.x) / Math.max(1, r.w)));
    return X0 + f * (X1 - X0);
  }

  private jumpTo(clientX: number, clientY: number): void {
    const x = this.worldX(clientX, clientY);
    this.opts.onJump(Math.max(WORLD.cameraMinX, Math.min(WORLD.cameraMaxX, x)));
  }

  /** The most advanced friendly unit (or our own fortress front if the lane is empty). */
  frontLine(): number {
    const v = this.lastView;
    const dir = this.opts.team === 0 ? 1 : -1;
    let best = -Infinity;
    if (v) for (const u of v.units) if (u.alive && u.team === this.opts.team && u.x * dir > best) best = u.x * dir;
    if (best === -Infinity) return dir * (-WORLD.fortressFrontX + 40);
    return Math.max(WORLD.cameraMinX, Math.min(WORLD.cameraMaxX, best * dir - dir * 20));
  }

  draw(view: SimulationView, camX: number, viewWidth: number, light: boolean): void {
    this.lastView = view;
    const ctx = this.ctx;
    if (!ctx || this.w < 8 || this.h < 6) return;
    const c = light ? LIGHT : DARK;
    const { w, h, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const sx = w / (X1 - X0);
    const px = (x: number) => (x - X0) * sx;
    const py = (y: number) => ((Y_TOP - y) / (Y_TOP - Y_BOT)) * h;
    const sea = py(0);

    // water column + seabed
    ctx.fillStyle = c.sky;
    ctx.fillRect(0, 0, w, sea);
    ctx.fillStyle = c.sea;
    ctx.fillRect(0, sea, w, h - sea);
    ctx.fillStyle = c.deep;
    ctx.fillRect(0, py(-14), w, h - py(-14));
    ctx.fillStyle = c.bed;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i <= 24; i++) {
      const x = X0 + ((X1 - X0) * i) / 24;
      const t = Math.min(1, Math.abs(x) / WORLD.fortressFrontX);
      const bed = WORLD.seabedY + (1 - Math.cos(t * Math.PI * 0.5)) * 0 + Math.pow(t, 3) * 22;
      ctx.lineTo(px(x), py(bed));
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = c.surfaceLine;
    ctx.fillRect(0, Math.round(sea) - 0.5, w, 1);

    // fortresses (health shown as fill height)
    for (const team of [0, 1] as const) {
      const ts = view.teams[team];
      const frac = ts.fortressMaxHp > 0 ? Math.max(0, ts.fortressHp / ts.fortressMaxHp) : 0;
      const xa = team === 0 ? -WORLD.fortressBackX : WORLD.fortressFrontX;
      const xb = team === 0 ? -WORLD.fortressFrontX : WORLD.fortressBackX;
      const top = py(30);
      const bottom = py(-6);
      const x = px(xa);
      const fw = px(xb) - x;
      ctx.fillStyle = c.teamDim[team];
      ctx.fillRect(x, top, fw, bottom - top);
      ctx.fillStyle = c.team[team];
      const fh = (bottom - top) * frac;
      ctx.fillRect(x, bottom - fh, fw, fh);
    }

    // shots in flight: faint team-coloured specks that show where the fighting is
    if (view.projectiles.length) {
      ctx.globalAlpha = 0.7;
      const sz = Math.max(1, Math.min(1.6, h / 26));
      for (const team of [0, 1] as const) {
        ctx.fillStyle = c.team[team];
        for (const p of view.projectiles) {
          if (!p.alive || p.team !== team) continue;
          const y = Math.min(h - sz, Math.max(0, py(p.y)));
          ctx.fillRect(px(p.x) - sz / 2, y - sz / 2, sz, sz);
        }
      }
      ctx.globalAlpha = 1;
    }

    // units, batched per team × domain
    const r = Math.max(1.6, Math.min(3, h / 14));
    for (const team of [0, 1] as const) {
      ctx.fillStyle = c.team[team];
      ctx.beginPath();
      for (const u of view.units) {
        if (!u.alive || u.team !== team) continue;
        const x = px(u.x);
        if (u.domain === 'surface') {
          const y = sea - r * 0.2;
          ctx.moveTo(x + r, y);
          ctx.arc(x, y, r, 0, Math.PI * 2);
        } else if (u.domain === 'sub') {
          const y = Math.min(h - r, py(u.y));
          ctx.moveTo(x, y - r);
          ctx.lineTo(x + r, y);
          ctx.lineTo(x, y + r);
          ctx.lineTo(x - r, y);
          ctx.closePath();
        } else {
          const y = Math.max(r, py(u.y));
          ctx.moveTo(x, y - r * 1.1);
          ctx.lineTo(x + r, y + r * 0.8);
          ctx.lineTo(x - r, y + r * 0.8);
          ctx.closePath();
        }
      }
      ctx.fill();
    }

    // camera frame
    const fx0 = px(camX - viewWidth / 2);
    const fx1 = px(camX + viewWidth / 2);
    ctx.fillStyle = c.frameFill;
    ctx.fillRect(fx0, 0.5, fx1 - fx0, h - 1);
    ctx.strokeStyle = c.frame;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const rr = Math.min(3, (fx1 - fx0) / 4);
    ctx.roundRect?.(fx0 + 0.75, 0.75, Math.max(2, fx1 - fx0 - 1.5), h - 1.5, rr);
    if (!ctx.roundRect) ctx.rect(fx0 + 0.75, 0.75, Math.max(2, fx1 - fx0 - 1.5), h - 1.5);
    ctx.stroke();
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
    this.element.remove();
  }
}
