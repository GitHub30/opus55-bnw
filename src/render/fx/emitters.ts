/**
 * Continuous emitters (contract kinds + internal projectile-trail kinds).
 *
 * An emitter is a tiny CPU object (position, direction, velocity, intensity, scale, accumulators); every
 * update it writes a handful of analytic particles into the pools. Rate-based kinds spawn `rate × dt`
 * particles; trail kinds additionally spawn one particle per `spacing` units travelled, interpolated
 * along the segment moved this frame with sub-frame birth times (no gaps or clumps at any speed).
 * stop() ends spawning; the emitter reports alive until its last particle has faded.
 */
import { Vector3 } from '../../gpu';
import type { Emitter, EmitterKind } from '../contracts';
import { FRAME } from './atlas';
import type { FxCtx } from './effects';
import { PF } from './shaders';
import type { SpriteBatch } from './sprites';
import { SF } from './sprites';

export type TrailKind = 'shellSmoke' | 'rocketTrail' | 'samTrail' | 'cruiseTrail' | 'torpedoTrail' | 'sinkBubbles' | 'missileSmoke';
export type AnyEmitterKind = EmitterKind | TrailKind;

interface Recipe {
  /** Particles per second at intensity 1, scale 1. */
  rate: number;
  /** Trail spacing in world units (0 = not distance based). Scaled by emitter scale. */
  spacing: number;
  /** Longest particle life (s) — the emitter stays alive this long after stop(). */
  maxLife: number;
  /** Only spawns below the water surface. */
  under?: boolean;
  /** Only spawns above the water surface. */
  above?: boolean;
}

const RECIPES: Record<AnyEmitterKind, Recipe> = {
  fire: { rate: 24, spacing: 0, maxLife: 11, above: true },
  smoke: { rate: 4.5, spacing: 0, maxLife: 12, above: true },
  blackSmoke: { rate: 5.5, spacing: 0, maxLife: 13, above: true },
  funnel: { rate: 4, spacing: 0, maxLife: 6, above: true },
  steam: { rate: 9, spacing: 0, maxLife: 5, above: true },
  missileTrail: { rate: 0, spacing: 0.32, maxLife: 4.5, above: true },
  contrail: { rate: 0, spacing: 0.55, maxLife: 6.5, above: true },
  bubbles: { rate: 26, spacing: 0, maxLife: 8, under: true },
  engineGlow: { rate: 0, spacing: 0, maxLife: 0.25 },
  spray: { rate: 70, spacing: 0, maxLife: 1.6, above: true },
  shellSmoke: { rate: 0, spacing: 0.9, maxLife: 1.8, above: true },
  rocketTrail: { rate: 0, spacing: 0.28, maxLife: 2.8, above: true },
  samTrail: { rate: 0, spacing: 0.34, maxLife: 2.6, above: true },
  cruiseTrail: { rate: 0, spacing: 0.32, maxLife: 4.5, above: true },
  missileSmoke: { rate: 0, spacing: 0.3, maxLife: 4, above: true },
  torpedoTrail: { rate: 0, spacing: 0.16, maxLife: 4, under: true },
  sinkBubbles: { rate: 34, spacing: 0, maxLife: 6, under: true },
};

const _q = new Vector3();

export class FxEmitter implements Emitter {
  kind: AnyEmitterKind = 'smoke';
  scale = 1;
  intensity = 1;
  x = 0;
  y = 0;
  z = 0;
  /** Position at the previous update (trail interpolation). */
  px = 0;
  py = 0;
  pz = 0;
  dx = 1;
  dy = 0;
  dz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  /** Smoothed velocity estimated from motion (used when setVelocity is never called). */
  ex = 0;
  ey = 0;
  ez = 0;
  hasVel = false;
  acc = 0;
  dist = 0;
  stopped = false;
  /** fx time when the emitter's last particle dies. */
  until = 0;
  started = false;
  internal = false;
  /** Seed for per-emitter variation (flicker phase). */
  phase = 0;
  private _alive = true;

  init(kind: AnyEmitterKind, x: number, y: number, z: number, scale: number, now: number, internal: boolean, phase: number): this {
    this.kind = kind;
    this.scale = scale > 0 ? scale : 1;
    this.intensity = 1;
    this.x = this.px = x;
    this.y = this.py = y;
    this.z = this.pz = z;
    this.dx = 1;
    this.dy = this.dz = 0;
    this.vx = this.vy = this.vz = 0;
    this.ex = this.ey = this.ez = 0;
    this.hasVel = false;
    this.acc = 0;
    this.dist = 0;
    this.stopped = false;
    this.until = now;
    this.started = false;
    this.internal = internal;
    this.phase = phase;
    this._alive = true;
    return this;
  }

  get alive(): boolean {
    return this._alive;
  }

  setPosition(p: Vector3): void {
    this.x = p.x;
    this.y = p.y;
    this.z = p.z;
  }
  setDirection(d: Vector3): void {
    const l = Math.hypot(d.x, d.y, d.z);
    if (l < 1e-6) return;
    this.dx = d.x / l;
    this.dy = d.y / l;
    this.dz = d.z / l;
  }
  setVelocity(v: Vector3): void {
    this.vx = v.x;
    this.vy = v.y;
    this.vz = v.z;
    this.hasVel = true;
  }
  setIntensity(k: number): void {
    this.intensity = Number.isFinite(k) ? Math.max(0, k) : 0;
  }
  stop(): void {
    this.stopped = true;
  }
  kill(): void {
    this._alive = false;
    this.stopped = true;
  }

  /** Spawn this frame's particles / sprites. Returns false once dead. */
  update(ctx: FxCtx, dt: number, sprites: SpriteBatch, rateK: number): boolean {
    if (!this._alive) return false;
    const now = ctx.now;
    const R = RECIPES[this.kind];
    // velocity estimate from motion (teleports ignored)
    if (dt > 0 && this.started) {
      const mx = this.x - this.px;
      const my = this.y - this.py;
      const mz = this.z - this.pz;
      const l2 = mx * mx + my * my + mz * mz;
      if (l2 < 2500) {
        const k = Math.min(1, dt * 8);
        this.ex += (mx / dt - this.ex) * k;
        this.ey += (my / dt - this.ey) * k;
        this.ez += (mz / dt - this.ez) * k;
      } else {
        this.px = this.x;
        this.py = this.y;
        this.pz = this.z;
      }
    }
    if (!this.hasVel) {
      this.vx = this.ex;
      this.vy = this.ey;
      this.vz = this.ez;
    }
    if (!this.stopped && this.intensity > 0) {
      if (this.kind === 'engineGlow') {
        this.glowSprites(ctx, sprites);
        this.until = now + R.maxLife;
      } else {
        // Waves stay within ~±3.5m; skip CPU wave summation when well clear of the surface
        const wy = Math.abs(this.y) > 4.5 ? 0 : ctx.env.waterHeight(this.x, this.z);
        const ok = R.under ? this.y < wy - 0.15 : R.above ? this.y > wy - 0.6 : true;
        if (ok) {
          if (this.kind === 'missileTrail') this.motorSprites(ctx, sprites, 1);
          else if (this.kind === 'fire') {
            // warm light the flames cast into their own smoke (soft halo, flickers)
            const fl = this.flicker(ctx, 13) * Math.min(1.2, this.intensity);
            sprites.add(this.x, this.y + 0.5 * this.scale, this.z, 2.2 * this.scale, 0, 0, 0, 1, 1, 0.45, 0.16, 0, FRAME.glow, SF.EMISSIVE | SF.ABOVE, 0.55 * fl, 0);
          }
        let n = 0;
        if (R.rate > 0) {
          this.acc += R.rate * rateK * this.intensity * (0.55 + 0.45 * this.scale) * dt;
          n = Math.floor(this.acc);
          this.acc -= n;
        }
        let nTrail = 0;
        if (R.spacing > 0 && this.started) {
          const seg = Math.hypot(this.x - this.px, this.y - this.py, this.z - this.pz);
          // low quality thins trails only mildly (beading is worse than a few extra puffs)
          const sp = (R.spacing * Math.max(0.5, this.scale)) / Math.max(0.75, Math.min(1, rateK));
          this.dist += seg;
          nTrail = Math.floor(this.dist / sp);
          this.dist -= nTrail * sp;
          if (nTrail > 64) nTrail = 64;
          // a hovering trail source still leaves a slow trickle
          if (nTrail === 0 && seg < 1e-3) {
            this.acc += 6 * dt;
            if (this.acc >= 1) {
              this.acc -= 1;
              nTrail = 1;
            }
          }
        }
        const total = n + nTrail;
        for (let i = 0; i < total; i++) {
          // jittered sub-frame placement (no periodic beading along fast trails)
          const f = Math.min(1, (i + 1 - 0.85 * ctx.rng.next()) / total);
          const sx = this.px + (this.x - this.px) * f;
          const sy = this.py + (this.y - this.py) * f;
          const sz = this.pz + (this.z - this.pz) * f;
          const life = this.spawn(ctx, sx, sy, sz, now - dt * (1 - f), wy);
          if (now + life > this.until) this.until = now + life;
        }
        }
      }
    }
    this.started = true;
    this.px = this.x;
    this.py = this.y;
    this.pz = this.z;
    if (this.stopped && now >= this.until) this._alive = false;
    return this._alive;
  }

  // ───────────────────────────────────────────────────────────── sprites (per frame, no particles)

  private flicker(ctx: FxCtx, f: number): number {
    const t = ctx.now * f + this.phase * 17.0;
    return 0.82 + 0.1 * Math.sin(t) + 0.08 * Math.sin(t * 2.37 + 1.3);
  }

  private glowSprites(ctx: FxCtx, sb: SpriteBatch): void {
    const s = this.scale * Math.max(0.25, Math.min(1.5, this.intensity));
    const fl = this.flicker(ctx, 41);
    const x = this.x;
    const y = this.y;
    const z = this.z;
    // afterburner plume along −dir (anchored at the nozzle)
    const L = 1.5 * s * fl;
    sb.add(x, y, z, 0.2 * s, -this.dx * L, -this.dy * L, -this.dz * L, 0.9, 1, 1, 1, 0, FRAME.muzzle, SF.FIRE | SF.BASE | SF.ABOVE, 2300 * (0.9 + 0.1 * fl), 0);
    // hot nozzle core + soft halo
    sb.add(x, y, z, 0.24 * s, 0, 0, 0, 1, 1.0, 0.82, 0.62, 0, FRAME.core, SF.EMISSIVE | SF.ABOVE, 9 * fl, this.phase * 6.28);
    sb.add(x, y, z, 0.9 * s, 0, 0, 0, 1, 1.0, 0.52, 0.26, 0, FRAME.glow, SF.EMISSIVE | SF.ABOVE, 1.3 * fl, 0);
  }

  /** Rocket motor: white-hot core, flame tongue, halo (k = size factor). */
  motorSprites(ctx: FxCtx, sb: SpriteBatch, k: number): void {
    const s = this.scale * k;
    const fl = this.flicker(ctx, 53);
    const L = 1.2 * s * fl;
    sb.add(this.x, this.y, this.z, 0.2 * s, -this.dx * L, -this.dy * L, -this.dz * L, 0.85, 1, 1, 1, 0, FRAME.muzzle, SF.FIRE | SF.BASE | SF.ABOVE, 2600, 0);
    sb.add(this.x, this.y, this.z, 0.28 * s, 0, 0, 0, 1, 1, 0.9, 0.75, 0, FRAME.core, SF.EMISSIVE | SF.ABOVE, 14 * fl, this.phase * 6.28);
    sb.add(this.x, this.y, this.z, 1.3 * s, 0, 0, 0, 1, 1, 0.55, 0.25, 0, FRAME.glow, SF.EMISSIVE | SF.ABOVE, 1.6 * fl, 0);
  }

  // ───────────────────────────────────────────────────────────── particles

  /** Spawn one particle (or a small group) of this kind; returns the longest life used. */
  private spawn(ctx: FxCtx, x: number, y: number, z: number, birth: number, wy: number): number {
    const { S, rng } = ctx;
    const s = this.scale;
    switch (this.kind) {
      case 'fire': {
        // flames + occasional embers + sooty smoke, all from one tick
        const r = rng.next();
        if (r < 0.7) {
          S.reset();
          S.pos(x + rng.signed() * 0.5 * s, y + rng.range(-0.1, 0.25) * s, z + rng.signed() * 0.3 * s);
          S.birth = birth;
          S.vel(this.vx * 0.6 + rng.signed() * 0.25, (0.9 + rng.next() * 0.9) * Math.sqrt(s), this.vz * 0.6);
          S.drag = 1.2;
          S.acc(0, 2.4 * Math.sqrt(s), 0);
          S.life = rng.range(0.5, 0.9) * (0.8 + 0.2 * s);
          const w = rng.range(0.7, 1.0) * s;
          S.sizes(w, w * 1.2, 1.2);
          S.aspect = rng.range(1.4, 1.8);
          S.rot = rng.signed() * 0.12;
          S.frame = FRAME.flame + rng.int(FRAME.flameCount);
          S.flags = PF.FIRE | PF.ABOVE;
          S.color(1, 1, 1, 1);
          S.emit = rng.range(2050, 2400);
          S.cool = rng.range(0.4, 0.8);
          S.fadeIn = 0.12;
          S.fadeOut = 0.45;
          S.erode = 0.35;
          ctx.glow.emit(S, ctx.now, 0);
          return S.life;
        }
        if (r < 0.78) {
          S.reset();
          S.pos(x + rng.signed() * 0.4 * s, y + 0.3 * s, z + rng.signed() * 0.3 * s);
          S.birth = birth;
          S.vel(this.vx * 0.6 + rng.signed() * 0.8, rng.range(1.5, 3.5) * Math.sqrt(s), this.vz * 0.6 + rng.signed() * 0.4);
          S.drag = 0.9;
          S.acc(0, 0.6, 0);
          S.life = rng.range(1.0, 2.2);
          S.sizes(rng.range(0.025, 0.05), 0.015, 1);
          S.frame = FRAME.spark;
          S.flags = PF.EMISSIVE | PF.STRETCH | PF.ABOVE;
          S.color(1, 0.42, 0.12, 1);
          S.emit = rng.range(6, 12);
          S.cool = 1.1;
          S.stretch = 0.05;
          S.aspect = 0.6;
          S.wobble = 0.25;
          S.wobbleFreq = rng.range(3, 6);
          S.fadeIn = 0;
          S.fadeOut = 0.6;
          ctx.glow.emit(S, ctx.now, 0);
          return S.life;
        }
        return this.smokePuff(ctx, x, y + 0.7 * s, z, birth, s, rng.range(0.05, 0.085), 0.85, 1.2);
      }
      case 'smoke': {
        const g = rng.range(0.2, 0.3);
        return this.smokePuff(ctx, x, y, z, birth, s, g, 0.7, 1);
      }
      case 'blackSmoke': {
        const g = rng.range(0.035, 0.06);
        return this.smokePuff(ctx, x, y, z, birth, s * 1.15, g, 0.92, 1.25);
      }
      case 'funnel': {
        S.reset();
        S.pos(x + rng.signed() * 0.08 * s, y, z + rng.signed() * 0.08 * s);
        S.birth = birth;
        S.vel(this.vx * 0.55 + rng.signed() * 0.15, rng.range(0.9, 1.5) * s, this.vz * 0.5);
        S.drag = 1.1;
        S.acc(0, 0.25, 0);
        S.life = rng.range(3.2, 5.4);
        S.sizes(0.3 * s, rng.range(1.9, 2.8) * s, 1.8);
        S.rot = rng.next() * 6.283;
        S.spin = rng.signed() * 0.25;
        S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
        S.flags = PF.LIT | PF.ABOVE;
        const g = rng.range(0.32, 0.42);
        S.color(g, g * 0.96, g * 0.92, rng.range(0.22, 0.32));
        S.fadeIn = 0.12;
        S.erode = 0.7;
        S.fadeOut = 0.3;
        ctx.alpha.emit(S, ctx.now, 0);
        return S.life;
      }
      case 'steam': {
        S.reset();
        S.pos(x + rng.signed() * 0.7 * s, y + rng.next() * 0.3, z + rng.signed() * 0.4 * s);
        S.birth = birth;
        S.vel(rng.signed() * 0.3, rng.range(1.6, 2.8) * Math.sqrt(s), rng.signed() * 0.2);
        S.drag = 1.0;
        S.acc(0, 0.6, 0);
        S.life = rng.range(2.4, 4.2);
        S.sizes(0.5 * s, rng.range(2.4, 3.4) * s, 1.8);
        S.rot = rng.next() * 6.283;
        S.spin = rng.signed() * 0.3;
        S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
        S.flags = PF.LIT | PF.ABOVE;
        const g = rng.range(0.82, 0.92);
        S.color(g, g, g, rng.range(0.4, 0.6));
        S.fadeIn = 0.06;
        S.erode = 0.75;
        S.fadeOut = 0.25;
        ctx.alpha.emit(S, ctx.now, 0);
        return S.life;
      }
      case 'missileTrail':
      case 'cruiseTrail':
      case 'missileSmoke': {
        const big = this.kind === 'cruiseTrail' ? 1.25 : 1;
        S.reset();
        S.pos(x - this.dx * 0.25 * s + rng.signed() * 0.04, y - this.dy * 0.25 * s + rng.signed() * 0.04, z - this.dz * 0.25 * s);
        S.birth = birth;
        S.vel(-this.dx * 2.5 + this.vx * 0.04 + rng.signed() * 0.35, -this.dy * 2.5 + this.vy * 0.04 + rng.signed() * 0.35, rng.signed() * 0.25);
        S.drag = 1.6;
        S.acc(0, 0.12, 0);
        S.life = rng.range(2.2, 3.8);
        S.sizes(0.22 * s * big, rng.range(1.2, 1.7) * s * big, 2.6);
        S.rot = rng.next() * 6.283;
        S.spin = rng.signed() * 0.4;
        S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
        S.flags = PF.LIT | PF.ABOVE;
        const g = rng.range(0.78, 0.88);
        S.color(g, g, g * 0.98, rng.range(0.4, 0.6));
        S.fadeIn = 0.02;
        S.erode = 0.72;
        S.fadeOut = 0.25;
        ctx.alpha.emit(S, ctx.now, 0);
        // hot exhaust right behind the motor (lit from inside)
        if (rng.chance(0.35)) {
          S.reset();
          S.pos(x - this.dx * 0.3 * s, y - this.dy * 0.3 * s, z - this.dz * 0.3 * s);
          S.birth = birth;
          S.vel(-this.dx * 4, -this.dy * 4, -this.dz * 4);
          S.drag = 6;
          S.life = rng.range(0.08, 0.16);
          S.sizes(0.2 * s, 0.4 * s, 1);
          S.rot = rng.next() * 6.283;
          S.frame = FRAME.fireball + rng.int(FRAME.fireballCount);
          S.flags = PF.FIRE | PF.ABOVE | PF.NOWIND;
          S.color(1, 1, 1, 1);
          S.emit = 2200;
          S.cool = 4;
          S.fadeIn = 0;
          S.fadeOut = 0.3;
          ctx.glow.emit(S, ctx.now, 0);
        }
        return 4.2;
      }
      case 'contrail': {
        S.reset();
        S.pos(x + rng.signed() * 0.05, y + rng.signed() * 0.05, z);
        S.birth = birth;
        S.vel(this.vx * 0.03 + rng.signed() * 0.08, rng.signed() * 0.08, 0);
        S.drag = 0.6;
        S.acc(0, 0.02, 0);
        S.life = rng.range(3.8, 6.2);
        S.sizes(0.42 * s, rng.range(1.0, 1.4) * s, 1.6);
        S.rot = rng.next() * 6.283;
        S.spin = rng.signed() * 0.12;
        S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
        S.flags = PF.LIT | PF.ABOVE;
        S.color(0.95, 0.96, 0.98, rng.range(0.22, 0.32));
        S.fadeIn = 0.1;
        S.erode = 0.75;
        S.fadeOut = 0.35;
        ctx.alpha.emit(S, ctx.now, 0);
        return S.life;
      }
      case 'bubbles':
      case 'sinkBubbles': {
        const cluster = rng.chance(0.6);
        const sz = (cluster ? rng.range(0.1, 0.24) : rng.range(0.05, 0.12)) * (0.7 + 0.3 * Math.min(3, s));
        const rise = 1.3 + sz * 5;
        const py = y + rng.signed() * 0.2 * s;
        const life = Math.min(8, Math.max(0.25, (wy - 0.05 - py) / rise));
        S.reset();
        S.pos(x + rng.signed() * 0.25 * s, py, z + rng.signed() * 0.2 * s);
        S.birth = birth;
        S.vel(this.vx * 0.3 + rng.signed() * 0.3, rise * 0.3, this.vz * 0.3 + rng.signed() * 0.2);
        S.drag = 2.5;
        S.acc(0, rise * 2.5, 0);
        S.life = life;
        S.sizes(sz * 0.7, sz * 1.25, 1);
        S.rot = rng.next() * 6.283;
        S.frame = cluster ? FRAME.bubbles : FRAME.bubble;
        S.flags = PF.BUBBLE | PF.BELOW | PF.NOWIND;
        S.color(0.78, 0.9, 0.95, 0.9);
        S.wobble = sz * 0.9;
        S.wobbleFreq = rng.range(5, 9);
        S.fadeIn = 0.05;
        S.fadeOut = 0.94;
        ctx.under.emit(S, ctx.now, 0);
        return life;
      }
      case 'torpedoTrail': {
        const cluster = rng.chance(0.55);
        const sz = cluster ? rng.range(0.08, 0.18) : rng.range(0.04, 0.09);
        const rise = 0.9 + sz * 5;
        const py = y + rng.signed() * 0.06;
        const life = Math.min(3.5, Math.max(0.25, (wy - 0.05 - py) / rise));
        S.reset();
        S.pos(x - this.dx * 0.5 * s + rng.signed() * 0.05, py, z + rng.signed() * 0.05);
        S.birth = birth;
        S.vel(-this.dx * 1.2 + rng.signed() * 0.25, rng.signed() * 0.25, rng.signed() * 0.25);
        S.drag = 2.8;
        S.acc(0, rise * 2.8, 0);
        S.life = life * rng.range(0.6, 1);
        S.sizes(sz * 0.6, sz * 1.3, 1);
        S.rot = rng.next() * 6.283;
        S.frame = cluster ? FRAME.bubbles : FRAME.bubble;
        S.flags = PF.BUBBLE | PF.BELOW | PF.NOWIND;
        S.color(0.8, 0.92, 0.96, 0.85);
        S.wobble = sz * 0.8;
        S.wobbleFreq = rng.range(6, 10);
        S.fadeIn = 0.03;
        S.fadeOut = 0.7;
        ctx.under.emit(S, ctx.now, 0);
        return S.life;
      }
      case 'shellSmoke':
      case 'rocketTrail':
      case 'samTrail': {
        const k = this.kind === 'shellSmoke' ? 0 : this.kind === 'rocketTrail' ? 1 : 2;
        S.reset();
        S.pos(x + rng.signed() * 0.03, y + rng.signed() * 0.03, z);
        S.birth = birth;
        S.vel(-this.dx * 1.2 + rng.signed() * 0.25, -this.dy * 1.2 + rng.signed() * 0.25, rng.signed() * 0.15);
        S.drag = 1.4;
        S.acc(0, 0.1, 0);
        S.life = k === 0 ? rng.range(0.9, 1.6) : rng.range(1.6, 2.6);
        const s1 = k === 0 ? 0.5 : k === 1 ? 0.95 : 0.7;
        S.sizes((k === 0 ? 0.14 : 0.3) * s * rng.range(0.8, 1.2), s1 * s * rng.range(0.8, 1.25), 2.2);
        S.rot = rng.next() * 6.283;
        S.spin = rng.signed() * 0.3;
        S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
        S.flags = PF.LIT | PF.ABOVE;
        const g = k === 0 ? rng.range(0.5, 0.6) : k === 1 ? rng.range(0.6, 0.72) : rng.range(0.82, 0.9);
        S.color(g, g * 0.98, g * 0.95, k === 0 ? 0.16 : k === 1 ? 0.55 : 0.45);
        S.fadeIn = 0.02;
        S.erode = 0.72;
        S.fadeOut = 0.25;
        ctx.alpha.emit(S, ctx.now, 0);
        return S.life;
      }
      case 'spray': {
        // bow spray sheets thrown out to both sides, a few droplets
        const side = rng.chance(0.5) ? 1 : -1;
        const fwd = Math.hypot(this.vx, this.vz) > 0.1 ? Math.sign(this.vx) : 1;
        const up = rng.range(2.6, 4.6) * Math.sqrt(s);
        const out = rng.range(1.0, 2.4) * s;
        const drop = rng.chance(0.4);
        S.reset();
        S.pos(x + rng.signed() * 0.25 * s, Math.max(y, wy + 0.05), z + side * 0.3 * s);
        S.birth = birth;
        S.vel(this.vx * 0.55 - fwd * rng.range(0.3, 1.2), up, side * out);
        S.drag = drop ? 0.2 : 0.9;
        S.acc(0, -9, 0);
        S.life = rng.range(0.55, 0.95) * (drop ? 0.9 : 1.2);
        if (drop) {
          S.sizes(rng.range(0.025, 0.05) * s, 0.025 * s, 1);
          S.frame = FRAME.droplet;
          S.flags = PF.WATER | PF.STRETCH | PF.ABOVE | PF.NOWIND;
          S.stretch = 0.05;
          S.aspect = 0.8;
          S.color(0.9, 0.93, 0.95, 0.85);
        } else {
          S.sizes(0.35 * s, rng.range(1.1, 1.6) * s, 1.4);
          S.rot = rng.next() * 6.283;
          S.spin = rng.signed() * 1.2;
          S.frame = rng.chance(0.6) ? FRAME.spray + rng.int(FRAME.sprayCount) : FRAME.mist + rng.int(FRAME.mistCount);
          S.flags = PF.WATER | PF.ABOVE;
          S.color(0.92, 0.95, 0.96, rng.range(0.65, 0.9));
          S.erode = 0.5;
        }
        S.fadeIn = 0.05;
        S.fadeOut = 0.5;
        ctx.alpha.emit(S, ctx.now, 0);
        return S.life;
      }
      default:
        return 0;
    }
  }

  private smokePuff(ctx: FxCtx, x: number, y: number, z: number, birth: number, s: number, g: number, opacity: number, rise: number): number {
    const { S, rng } = ctx;
    S.reset();
    S.pos(x + rng.signed() * 0.3 * s, y + rng.next() * 0.2 * s, z + rng.signed() * 0.25 * s);
    S.birth = birth;
    S.vel(this.vx * 0.5 + rng.signed() * 0.3, rng.range(1.4, 2.4) * Math.sqrt(s) * rise, this.vz * 0.5 + rng.signed() * 0.2);
    S.drag = 0.6;
    S.acc(0, 0.95 * rise * Math.sqrt(Math.min(2.5, s)), 0);
    S.life = rng.range(6.5, 10.5) * (0.8 + 0.2 * Math.min(2.5, s));
    S.sizes(0.7 * s, rng.range(4.8, 6.8) * s, 1.05);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.22;
    const i = rng.int(FRAME.smokeCount + FRAME.smokeExtraCount);
    S.frame = i < FRAME.smokeCount ? FRAME.smoke + i : FRAME.smokeExtra + (i - FRAME.smokeCount);
    S.flags = PF.LIT | PF.ABOVE;
    S.color(g, g * 0.97, g * 0.93, opacity * rng.range(0.85, 1));
    S.fadeIn = 0.08;
    S.erode = 0.72;
    S.fadeOut = 0.4;
    ctx.alpha.emit(S, ctx.now, 0);
    return S.life;
  }
}

/** Position helper for internal callers. */
export function emitterAt(e: FxEmitter, x: number, y: number, z: number): void {
  _q.set(x, y, z);
  e.setPosition(_q);
}
