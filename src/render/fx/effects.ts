/**
 * One-shot effect recipes. Each recipe writes a burst of analytic particles (some with births in the
 * future for delayed sub-effects such as debris smoke trails or a collapsing water column) and may fire
 * a pooled flash light. All randomness comes from ctx.rng (deterministic after reseed).
 *
 * Scale conventions (world units, 1 u ≈ 10 m): explosion radius R = 1 / 1.8 / 3 / 5 for
 * small / medium / large / huge. Water columns: splash(size) rises ≈ 1.6·size^0.85 + 0.5 units.
 */
import * as THREE from 'three';
import type { Environment, ExplosionSize, FxMedium, ProjectileKind } from '../contracts';
import type { FlashLights } from './lights';
import { FRAME } from './atlas';
import type { ParticlePool, Spawn } from './particles';
import { PF } from './shaders';
import type { Rng } from './rng';

export interface FxCtx {
  /** Current fx time (s). */
  now: number;
  rng: Rng;
  env: Environment;
  /** Above-water alpha-blended (lit smoke, spray, fireballs). */
  alpha: ParticlePool;
  /** Above-water additive (flames, sparks, glows). */
  glow: ParticlePool;
  /** Underwater (bubbles, murk, underwater glows) — drawn before the ocean surface. */
  under: ParticlePool;
  lights: FlashLights;
  S: Spawn;
  /** Particle-count multiplier for a pool (quality × saturation thinning). */
  count(pool: ParticlePool, n: number, min?: number): number;
}

export const RADIUS: Record<ExplosionSize, number> = { small: 1, medium: 1.8, large: 3, huge: 5 };

const G_WATER = 9;
const G_DEBRIS = 14;

const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

function randDir(rng: Rng, out: THREE.Vector3, upBias = 0): THREE.Vector3 {
  // uniform on the sphere, optionally pushed upward
  const z = rng.signed();
  const t = rng.next() * Math.PI * 2;
  const r = Math.sqrt(Math.max(0, 1 - z * z));
  out.set(r * Math.cos(t), z, r * Math.sin(t));
  if (upBias !== 0) {
    out.y += upBias;
    out.normalize();
  }
  return out;
}

function smokeFrame(rng: Rng): number {
  const i = rng.int(FRAME.smokeCount + FRAME.smokeExtraCount);
  return i < FRAME.smokeCount ? FRAME.smoke + i : FRAME.smokeExtra + (i - FRAME.smokeCount);
}

/** Water surface height (CPU twin of the GPU waves). */
function waterY(ctx: FxCtx, x: number, z: number): number {
  return ctx.env.waterHeight(x, z);
}

// ─────────────────────────────────────────────────────────────────────────────── building blocks

/** Bright core flash: glow + hot core sprite + optional light. */
export function flashBurst(ctx: FxCtx, x: number, y: number, z: number, R: number, tint: number, light: boolean, under = false): void {
  const { S, rng } = ctx;
  const pool = under ? ctx.under : ctx.glow;
  S.reset().pos(x, y, z);
  S.birth = ctx.now;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.frame = FRAME.glow;
  S.life = 0.18 + 0.04 * R;
  S.sizes(R * 1.2, R * 2.2, 2);
  S.color(1.0, 0.62 * tint + 0.2, 0.32 * tint + 0.1, 1);
  S.emit = under ? 7 : 10;
  S.cool = 9 / Math.sqrt(R);
  S.fadeIn = 0;
  S.fadeOut = 0.2;
  pool.emit(S, ctx.now, 1);
  S.frame = FRAME.core;
  S.life = 0.12 + 0.03 * R;
  S.sizes(R * 0.9, R * 1.5, 2);
  S.rot = rng.next() * 6.28;
  S.color(1.0, 0.85, 0.6, 1);
  S.emit = under ? 14 : 30;
  S.cool = 14 / Math.sqrt(R);
  pool.emit(S, ctx.now, 1);
  if (light) {
    ctx.lights.flash(ctx.now, x, y + R * 0.3, z, under ? 0x9fd8ff : 0xffa75a, 45 * R * R, 10 + 9 * R, 0.28 + 0.1 * R);
  }
}

/** Rolling fireball puffs that cool into dark smoke (lit + blackbody, alpha pool). */
function fireball(ctx: FxCtx, x: number, y: number, z: number, R: number, upBias: number, delay = 0, hemisphere = false): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.alpha, 8 + 5 * R, 5);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d, upBias);
    if (hemisphere && _d.y < 0) _d.y = -_d.y * 0.35;
    const sp = rng.range(1.0, 2.8) * R;
    S.reset();
    S.pos(x + _d.x * R * 0.15, y + _d.y * R * 0.15, z + _d.z * R * 0.15);
    S.birth = ctx.now + delay + rng.next() * 0.05 * R;
    S.vel(_d.x * sp, _d.y * sp + R * 0.5, _d.z * sp);
    S.drag = 2.4;
    S.acc(0, 1.1 + 0.3 * R, 0);
    S.life = rng.range(1.9, 2.9) * (0.75 + 0.25 * Math.sqrt(R));
    S.sizes(R * rng.range(0.4, 0.52), R * rng.range(1.05, 1.45), 2.4);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.7;
    S.frame = FRAME.fireball + rng.int(FRAME.fireballCount);
    S.flags = PF.LIT | PF.FIRE | PF.ABOVE;
    const soot = rng.range(0.05, 0.09);
    S.color(soot, soot * 0.92, soot * 0.85, 1);
    // the slow core stays hot longest; fast outer puffs cool first (sooty shell around a glowing heart)
    const hot = Math.max(0, Math.min(1, 1 - (sp / R - 1.0) / 1.8));
    S.emit = 2350 + 650 * hot + rng.range(-100, 100);
    S.cool = (0.65 + 0.9 * (1 - hot) + rng.next() * 0.2) / Math.sqrt(R);
    S.fadeIn = 0.02;
    S.erode = 0.5;
    S.fadeOut = 0.45;
    ctx.alpha.emit(S, ctx.now, 1);
  }
  // white-hot initial ball (additive, short) gives the first frames a defined incandescent shape
  const nc = ctx.count(ctx.glow, 4 + 1.5 * R, 3);
  for (let i = 0; i < nc; i++) {
    randDir(rng, _d, upBias * 0.5);
    const sp = rng.range(0.6, 1.8) * R;
    S.reset();
    S.pos(x + _d.x * R * 0.1, y + _d.y * R * 0.1, z + _d.z * R * 0.1);
    S.birth = ctx.now + delay;
    S.vel(_d.x * sp, _d.y * sp, _d.z * sp);
    S.drag = 4;
    S.life = rng.range(0.2, 0.3) * (0.85 + 0.1 * R);
    S.sizes(R * 0.4, R * rng.range(0.85, 1.05), 2.5);
    S.rot = rng.next() * 6.283;
    S.frame = FRAME.fireball + rng.int(FRAME.fireballCount);
    S.flags = PF.FIRE | PF.ABOVE | PF.NOWIND;
    S.color(1, 1, 1, 1);
    S.emit = rng.range(2900, 3300);
    S.cool = 3.6 / Math.sqrt(R);
    S.fadeIn = 0;
    S.fadeOut = 0.35;
    S.erode = 0.3;
    ctx.glow.emit(S, ctx.now, 1);
  }
}

/** Lingering dark smoke column. */
function smokeCloud(ctx: FxCtx, x: number, y: number, z: number, R: number, shade: number, n0: number, delay: number, rise: number, lifeK = 1): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.alpha, n0, 3);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d, 0.6);
    const sp = rng.range(0.5, 1.6) * Math.sqrt(R);
    S.reset();
    S.pos(x + _d.x * R * 0.45, y + Math.abs(_d.y) * R * 0.35, z + _d.z * R * 0.45);
    S.birth = ctx.now + delay + rng.next() * 0.35;
    S.vel(_d.x * sp, Math.abs(_d.y) * sp + rise * 0.6, _d.z * sp);
    S.drag = 0.9;
    S.acc(0, rise * rng.range(0.7, 1.2), 0);
    S.life = rng.range(5, 9) * (0.7 + 0.3 * Math.sqrt(R)) * lifeK;
    S.sizes(R * rng.range(0.55, 0.85), R * rng.range(2.2, 3.2), 1.7);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.25;
    S.frame = smokeFrame(rng);
    S.flags = PF.LIT | PF.ABOVE;
    const g = shade * rng.range(0.75, 1.25);
    S.color(g, g * 0.97, g * 0.94, rng.range(0.75, 0.95));
    S.fadeIn = 0.06;
    S.erode = 0.75;
    S.fadeOut = 0.35;
    ctx.alpha.emit(S, ctx.now, 0);
  }
}

/** Hot streak sparks with gravity. */
function sparks(ctx: FxCtx, x: number, y: number, z: number, n0: number, speed: number, nx: number, ny: number, nz: number, cone: number, life: number, under = false): void {
  const { S, rng } = ctx;
  const pool = under ? ctx.under : ctx.glow;
  const n = ctx.count(pool, n0, 2);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d);
    // bias around the normal: lerp toward the normal by (1 - cone)
    _d.x = _d.x * cone + nx * (1 - cone);
    _d.y = _d.y * cone + ny * (1 - cone);
    _d.z = _d.z * cone + nz * (1 - cone);
    _d.normalize();
    const sp = speed * rng.range(0.35, 1.0);
    S.reset();
    S.pos(x, y, z);
    S.birth = ctx.now + rng.next() * 0.04;
    S.vel(_d.x * sp, _d.y * sp, _d.z * sp);
    S.drag = under ? 6 : 1.1;
    S.acc(0, under ? 0 : -G_DEBRIS, 0);
    S.life = life * rng.range(0.45, 1.0);
    S.sizes(rng.range(0.035, 0.07), 0.02, 1);
    S.frame = FRAME.spark;
    S.flags = PF.EMISSIVE | PF.STRETCH | PF.NOWIND | (under ? 0 : PF.ABOVE);
    const hot = rng.next();
    S.color(1, 0.45 + 0.35 * hot, 0.12 + 0.25 * hot, 1);
    S.emit = rng.range(9, 22);
    S.cool = rng.range(1.5, 3.5);
    S.stretch = 0.045;
    S.aspect = 0.55;
    S.fadeIn = 0;
    S.fadeOut = 0.7;
    pool.emit(S, ctx.now, 0);
  }
}

/** Tumbling debris chunks with a glowing ember and a smoke trail along their analytic arc. */
function debris(ctx: FxCtx, x: number, y: number, z: number, R: number, n0: number, shade: number, burning: boolean, trail: boolean): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.alpha, n0, 1);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d, 0.7);
    const sp = rng.range(5, 13) * Math.pow(R, 0.4);
    const vx = _d.x * sp;
    const vy = Math.abs(_d.y) * sp + 2;
    const vz = _d.z * sp * 0.6;
    const life = rng.range(1.4, 2.6);
    const drag = 0.25;
    const sz = rng.range(0.07, 0.16) * Math.sqrt(R);
    S.reset();
    S.pos(x, y, z);
    S.birth = ctx.now;
    S.vel(vx, vy, vz);
    S.drag = drag;
    S.acc(0, -G_DEBRIS, 0);
    S.life = life;
    S.sizes(sz, sz, 1);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 9;
    S.frame = FRAME.debris + rng.int(FRAME.debrisCount);
    S.flags = PF.LIT | PF.NOWIND | PF.ABOVE;
    S.color(shade, shade * 0.95, shade * 0.9, 1);
    S.fadeIn = 0;
    S.fadeOut = 0.9;
    ctx.alpha.emit(S, ctx.now, 0);
    if (burning) {
      // identical kinematics in the glow pool: the ember rides exactly on the chunk
      S.frame = FRAME.glow;
      S.flags = PF.EMISSIVE | PF.NOWIND | PF.ABOVE;
      S.sizes(sz * 2.6, sz * 1.4, 1);
      S.color(1, 0.5, 0.18, 1);
      S.emit = 6;
      S.cool = 1.2;
      S.spin = 0;
      ctx.glow.emit(S, ctx.now, 0);
    }
    if (trail) {
      // smoke puffs placed along the future arc (no per-frame CPU work)
      const k = ctx.count(ctx.alpha, 12, 3);
      for (let j = 1; j <= k; j++) {
        const t = (j / (k + 1)) * life * 0.9;
        const e = Math.exp(-drag * t);
        const gk = (1 - e) / drag;
        const term = -G_DEBRIS / drag;
        const px = x + vx * gk;
        const py = y + (vy - term) * gk + term * t;
        const pz = z + vz * gk;
        S.reset();
        S.pos(px, py, pz);
        S.birth = ctx.now + t;
        S.vel(vx * e * 0.08, (vy * e) * 0.05 + 0.3, vz * e * 0.08);
        S.drag = 1;
        S.acc(0, 0.5, 0);
        S.life = rng.range(1.6, 2.8);
        S.sizes(sz * 1.3, sz * 3.6 + 0.15, 1.6);
        S.rot = rng.next() * 6.283;
        S.frame = FRAME.wisp + rng.int(FRAME.wispCount);
        S.flags = PF.LIT | PF.ABOVE;
        const g = rng.range(0.05, 0.09);
        S.color(g, g, g, 0.5);
        S.erode = 0.7;
        S.fadeIn = 0.05;
        S.fadeOut = 0.3;
        ctx.alpha.emit(S, ctx.now, 0);
      }
    }
  }
}

/** Expanding ring sprite (billboard shock / horizontal pressure ring on the water). */
function ring(ctx: FxCtx, x: number, y: number, z: number, r0: number, r1: number, life: number, horizontal: boolean, opacity: number, water: boolean): void {
  const { S, rng } = ctx;
  S.reset().pos(x, y, z);
  S.birth = ctx.now;
  S.life = life;
  S.sizes(r0, r1, 3);
  S.rot = rng.next() * 6.283;
  S.frame = horizontal ? FRAME.shock : FRAME.ring;
  S.flags = (horizontal ? PF.HORIZONTAL : 0) | (water ? PF.WATER : PF.LIT) | PF.NOWIND;
  S.color(0.92, 0.94, 0.96, opacity);
  S.fadeIn = 0;
  S.fadeOut = 0.25;
  S.erode = 0.5;
  ctx.alpha.emit(S, ctx.now, 0);
}

// ─────────────────────────────────────────────────────────────────────────────── water

/** Column of white water + crown spray + falling droplets + mist + foam. */
export function splash(ctx: FxCtx, x: number, z: number, size: number, delay = 0): void {
  const { S, rng } = ctx;
  const s = Math.max(0.2, size);
  const wy = waterY(ctx, x, z);
  const H = 1.6 * Math.pow(s, 0.85) + 0.5;
  const v0 = Math.sqrt(2 * G_WATER * H);
  const rise = v0 / G_WATER;
  const w = 0.5 * Math.pow(s, 0.75) + 0.12;
  const t0 = ctx.now + delay;

  // column sheets
  const nc = ctx.count(ctx.alpha, Math.min(34, 6 + 2.6 * s), 3);
  for (let i = 0; i < nc; i++) {
    const u = rng.next();
    const vi = v0 * (0.3 + 0.7 * Math.sqrt(u));
    const ang = rng.next() * 6.283;
    const off = rng.next() * w * 0.4;
    // faster sheets lean outward a little more: the column flares into a crown as it rises
    const flare = 0.05 + 0.1 * u;
    S.reset();
    S.pos(x + Math.cos(ang) * off, wy + 0.05, z + Math.sin(ang) * off * 0.6);
    S.birth = t0 + rng.next() * 0.05;
    S.vel(Math.cos(ang) * vi * flare, vi, Math.sin(ang) * vi * flare * 0.7);
    S.drag = 0.3;
    S.acc(0, -G_WATER, 0);
    S.life = Math.max(0.3, ((2 * vi) / G_WATER) * 0.95);
    S.sizes(w * rng.range(0.5, 0.7), w * rng.range(1.3, 1.9), 1.5);
    S.aspect = rng.range(1.5, 2.1);
    S.rot = rng.signed() * 0.08;
    S.frame = FRAME.column + rng.int(FRAME.columnCount);
    S.flags = PF.WATER | PF.ABOVE | PF.NOWIND;
    S.color(0.86, 0.9, 0.92, rng.range(0.75, 0.95));
    S.fadeIn = 0.03;
    S.erode = 0.6;
    S.fadeOut = 0.55;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  // crown / spray clusters thrown up and out
  const ns = ctx.count(ctx.alpha, Math.min(64, 6 + 6 * s), 3);
  for (let i = 0; i < ns; i++) {
    const ang = rng.next() * 6.283;
    const out = v0 * rng.range(0.14, 0.4);
    const up = v0 * rng.range(0.4, 1.0);
    S.reset();
    S.pos(x + Math.cos(ang) * w * 0.4, wy + 0.1, z + Math.sin(ang) * w * 0.3);
    S.birth = t0 + rng.next() * 0.08;
    S.vel(Math.cos(ang) * out, up, Math.sin(ang) * out * 0.7);
    S.drag = 0.6;
    S.acc(0, -G_WATER, 0);
    S.life = Math.max(0.3, ((2 * up) / G_WATER) * 0.9);
    const sz = 0.2 * Math.pow(s, 0.7) + 0.06;
    S.sizes(sz, sz * 3, 1.4);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.6;
    S.frame = FRAME.spray + rng.int(FRAME.sprayCount);
    S.flags = PF.WATER | PF.ABOVE;
    S.color(0.88, 0.91, 0.93, rng.range(0.7, 0.95));
    S.fadeIn = 0.04;
    S.erode = 0.55;
    S.fadeOut = 0.55;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  // falling droplets (streaks)
  const nd = ctx.count(ctx.alpha, Math.min(110, 6 + 9 * s), 2);
  for (let i = 0; i < nd; i++) {
    const ang = rng.next() * 6.283;
    const up = v0 * rng.range(0.5, 1.08);
    const out = v0 * rng.range(0.03, 0.22);
    S.reset();
    S.pos(x + Math.cos(ang) * w * 0.3, wy + 0.1, z + Math.sin(ang) * w * 0.2);
    S.birth = t0 + rng.next() * 0.1;
    S.vel(Math.cos(ang) * out, up, Math.sin(ang) * out * 0.6);
    S.drag = 0.12;
    S.acc(0, -G_WATER, 0);
    S.life = Math.max(0.25, (2 * up) / G_WATER);
    S.sizes(rng.range(0.03, 0.06) * Math.pow(s, 0.35), 0.03, 1);
    S.frame = FRAME.droplet;
    S.flags = PF.WATER | PF.STRETCH | PF.ABOVE | PF.NOWIND;
    S.color(0.9, 0.93, 0.95, 0.9);
    S.stretch = 0.06;
    S.aspect = 0.8;
    S.fadeIn = 0;
    S.fadeOut = 0.8;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  // drifting mist from the collapsing column
  const nm = ctx.count(ctx.alpha, Math.min(18, 2 + 1.6 * s), 1);
  for (let i = 0; i < nm; i++) {
    S.reset();
    S.pos(x + rng.signed() * w, wy + rng.range(0.15, 0.85) * H, z + rng.signed() * w * 0.5);
    S.birth = t0 + rise * rng.range(0.5, 1.4);
    S.vel(rng.signed() * 0.3, rng.range(-0.2, 0.3), rng.signed() * 0.2);
    S.drag = 0.8;
    S.acc(0, 0.12, 0);
    S.life = rng.range(2.5, 4.5) * (0.8 + 0.1 * s);
    S.sizes(w * 1.1, w * 3.4 + 0.4, 1.5);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.15;
    S.frame = FRAME.mist + rng.int(FRAME.mistCount);
    S.flags = PF.WATER | PF.ABOVE;
    S.color(0.9, 0.92, 0.94, rng.range(0.25, 0.45));
    S.fadeIn = 0.15;
    S.erode = 0.7;
    S.fadeOut = 0.3;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  // base surge: spray running outward along the surface when the column falls back
  if (s > 1.2) {
    const nb = ctx.count(ctx.alpha, Math.min(30, 4 + 2.5 * s), 2);
    for (let i = 0; i < nb; i++) {
      const ang = rng.next() * 6.283;
      const sp = rng.range(1.2, 2.6) * Math.sqrt(s);
      S.reset();
      S.pos(x + Math.cos(ang) * w * 0.6, wy + 0.15, z + Math.sin(ang) * w * 0.45);
      S.birth = t0 + rise * rng.range(1.2, 1.9);
      S.vel(Math.cos(ang) * sp, rng.range(0.4, 1.2), Math.sin(ang) * sp * 0.6);
      S.drag = 1.4;
      S.acc(0, -3, 0);
      S.life = rng.range(1.2, 2.2);
      S.sizes(w * 0.7, w * 2.2, 1.6);
      S.rot = rng.next() * 6.283;
      S.frame = FRAME.mist + rng.int(FRAME.mistCount);
      S.flags = PF.WATER | PF.ABOVE;
      S.color(0.9, 0.93, 0.95, 0.55);
      S.fadeIn = 0.1;
      S.erode = 0.6;
      S.fadeOut = 0.35;
      ctx.alpha.emit(S, ctx.now, 0);
    }
  }
  // boiling white water at the base (the column's foot), lingers after the collapse
  const nf = ctx.count(ctx.alpha, Math.min(14, 3 + 1.2 * s), 2);
  for (let i = 0; i < nf; i++) {
    const ang = rng.next() * 6.283;
    const r = rng.next() * w * 0.6;
    S.reset();
    S.pos(x + Math.cos(ang) * r, wy + 0.1 + rng.next() * w * 0.3, z + Math.sin(ang) * r * 0.6);
    S.birth = t0 + rng.next() * 0.1;
    S.vel(Math.cos(ang) * rng.range(0.5, 1.5) * Math.sqrt(s), rng.range(0.2, 1.2) * Math.sqrt(s), Math.sin(ang) * 0.4);
    S.drag = 1.6;
    S.acc(0, -1.2, 0);
    S.life = rng.range(1.6, 2.8) * (0.8 + 0.1 * s);
    S.sizes(w * 0.7, w * rng.range(1.6, 2.3), 1.8);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.3;
    S.frame = rng.chance(0.5) ? FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount) : FRAME.mist + rng.int(FRAME.mistCount);
    S.flags = PF.WATER | PF.ABOVE;
    S.color(0.92, 0.95, 0.96, rng.range(0.4, 0.62));
    S.fadeIn = 0.04;
    S.erode = 0.7;
    S.fadeOut = 0.35;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  // pressure ring + foam on the surface
  ring(ctx, x, wy + 0.04, z, w * 0.6, w * 3.2 + 0.5, 0.9 + 0.12 * s, true, 0.3, true);
  ctx.env.addFoam(x, z, w * 2.5 + 0.4, Math.min(1, 0.35 + 0.12 * s));
  // entry cavity bubbles
  if (s > 1.5) bubbleBurst(ctx, x, wy - 0.6, z, w * 0.5, Math.min(40, 4 * s), 0.6, delay);
}

/** Expanding then rising bubble cloud (under pool). */
function bubbleBurst(ctx: FxCtx, x: number, y: number, z: number, R: number, n0: number, speed: number, delay = 0): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.under, n0, 2);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d);
    const sp = speed * rng.range(0.3, 1.0) * (1 + R);
    const sz = rng.range(0.04, 0.15) * (0.6 + 0.4 * Math.sqrt(R));
    const py = y + _d.y * R * 0.3;
    const surf = waterY(ctx, x, z);
    const rise = 2.2 + sz * 9;
    const life = Math.min(7, Math.max(0.4, (surf - py) / rise + 0.4));
    S.reset();
    S.pos(x + _d.x * R * 0.3, py, z + _d.z * R * 0.3);
    S.birth = ctx.now + delay + rng.next() * 0.1;
    S.vel(_d.x * sp, _d.y * sp, _d.z * sp);
    S.drag = 2.2;
    S.acc(0, rise * 2.2, 0);
    S.life = life;
    S.sizes(sz * 0.6, sz * 1.25, 1.2);
    S.rot = rng.next() * 6.283;
    S.frame = rng.chance(0.35) ? FRAME.bubbles : FRAME.bubble;
    S.flags = PF.BUBBLE | PF.BELOW | PF.NOWIND;
    S.color(0.75, 0.88, 0.92, 0.85);
    S.wobble = sz * 0.8;
    S.wobbleFreq = rng.range(5, 9);
    S.fadeIn = 0.05;
    S.fadeOut = 0.9;
    ctx.under.emit(S, ctx.now, 0);
  }
}

// ─────────────────────────────────────────────────────────────────────────────── explosions

export function explosion(ctx: FxCtx, pos: THREE.Vector3, size: ExplosionSize, medium: FxMedium): void {
  const R = RADIUS[size];
  if (medium === 'underwater') {
    underwaterBlast(ctx, pos, R * 1.1);
    return;
  }
  const { rng } = ctx;
  const x = pos.x;
  const z = pos.z;
  let y = pos.y;
  const wy = waterY(ctx, x, z);
  const nearWater = medium === 'surface' && y - wy < 0.6 * R + 0.4;
  if (medium === 'surface') y = Math.max(y, wy + 0.1);

  flashBurst(ctx, x, y + R * 0.2, z, R, 1, true);
  if (medium === 'air') {
    fireball(ctx, x, y, z, R, 0.15, 0, false);
    smokeCloud(ctx, x, y, z, R * 0.8, 0.09, 4 + 3.5 * R, 0.25, 0.9);
    sparks(ctx, x, y, z, 10 + 16 * R, 16 * Math.pow(R, 0.4), 0, 1, 0, 1, 1.2);
    if (R > 1.2) debris(ctx, x, y, z, R, 2 + 2 * R, 0.06, true, true);
    ring(ctx, x, y, z, R * 0.4, R * 3.5, 0.32, false, 0.22, false);
  } else if (medium === 'surface') {
    fireball(ctx, x, y, z, R, 0.9, 0, true);
    smokeCloud(ctx, x, y + R * 0.4, z, R, 0.07, 5 + 5 * R, 0.25, 1.4, 1.15);
    sparks(ctx, x, y, z, 10 + 18 * R, 17 * Math.pow(R, 0.4), 0, 1, 0, 0.75, 1.3);
    debris(ctx, x, y, z, R, 1 + 2.5 * R, 0.05, true, R > 1.2);
    if (nearWater) {
      splash(ctx, x, z, R * 1.6, 0.02);
      ring(ctx, x, wy + 0.05, z, R * 0.5, R * 4.5, 1.1, true, 0.3, true);
      ctx.env.addFoam(x, z, R * 2.2, 1);
    } else {
      // spray skirt from the hull / deck
      splash(ctx, x, z, R * 0.45, 0.05);
    }
    if (size === 'huge') {
      // secondary detonation (magazine / fuel) and a towering column
      fireball(ctx, x + rng.signed() * R * 0.4, y + R * 0.6, z, R * 0.8, 1.2, 0.35 + rng.next() * 0.2, true);
      flashBurstDelayed(ctx, x, y + R * 0.6, z, R * 0.8, 0.4);
      smokeCloud(ctx, x, y + R, z, R * 1.2, 0.05, 10, 0.9, 2.4, 1.4);
    }
  } else {
    // ground (fortress): fireball + dust + rock debris + smoke
    fireball(ctx, x, y, z, R, 0.7, 0, false);
    dust(ctx, x, y, z, R);
    smokeCloud(ctx, x, y + R * 0.3, z, R, 0.08, 4 + 4 * R, 0.3, 1.2);
    sparks(ctx, x, y, z, 12 + 18 * R, 17 * Math.pow(R, 0.4), 0, 0.6, 0, 0.85, 1.2);
    debris(ctx, x, y, z, R, 3 + 3 * R, 0.16, false, R > 1.2);
    debris(ctx, x, y, z, R * 0.7, 1 + R, 0.05, true, false);
  }
}

function flashBurstDelayed(ctx: FxCtx, x: number, y: number, z: number, R: number, delay: number): void {
  const { S, rng } = ctx;
  S.reset().pos(x, y, z);
  S.birth = ctx.now + delay;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.frame = FRAME.glow;
  S.life = 0.3;
  S.sizes(R * 1.5, R * 2.6, 2);
  S.color(1, 0.7, 0.4, 1);
  S.emit = 14;
  S.cool = 7;
  S.fadeIn = 0;
  S.fadeOut = 0.2;
  S.rot = rng.next() * 6;
  ctx.glow.emit(S, ctx.now, 1);
}

/** Brown-grey dust (ground hits). */
function dust(ctx: FxCtx, x: number, y: number, z: number, R: number): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.alpha, 5 + 4 * R, 3);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d, 0.8);
    const sp = rng.range(2, 6) * Math.sqrt(R);
    S.reset();
    S.pos(x, y, z);
    S.birth = ctx.now + rng.next() * 0.1;
    S.vel(_d.x * sp, Math.abs(_d.y) * sp, _d.z * sp * 0.6);
    S.drag = 2;
    S.acc(0, -0.6, 0);
    S.life = rng.range(2.5, 4.5) * (0.8 + 0.2 * R);
    S.sizes(R * 0.5, R * 1.9, 2);
    S.rot = rng.next() * 6.283;
    S.frame = FRAME.dust + rng.int(FRAME.dustCount);
    S.flags = PF.LIT | PF.ABOVE;
    const g = rng.range(0.26, 0.36);
    S.color(g, g * 0.9, g * 0.78, 0.85);
    S.fadeIn = 0.04;
    S.erode = 0.7;
    S.fadeOut = 0.4;
    ctx.alpha.emit(S, ctx.now, 0);
  }
}

// ─────────────────────────────────────────────────────────────────────────────── underwater

export function underwaterBlast(ctx: FxCtx, pos: THREE.Vector3, size: number): void {
  const { S, rng } = ctx;
  const s = Math.max(0.3, size);
  const x = pos.x;
  const y = pos.y;
  const z = pos.z;
  const wy = waterY(ctx, x, z);
  const depth = Math.max(0, wy - y);
  // flash + light inside the water
  flashBurst(ctx, x, y, z, s * 0.9, 0.5, false, true);
  ctx.lights.flash(ctx.now, x, y, z, 0x9fe3ff, 30 * s * s, 8 + 7 * s, 0.35);
  // gas globe: a churning silvery cloud of bubbles that balloons out, then rises toward the surface
  const nb = ctx.count(ctx.under, 7 + 3 * s, 4);
  for (let i = 0; i < nb; i++) {
    randDir(rng, _d);
    const sp = rng.range(0.8, 1.8) * s;
    S.reset();
    S.pos(x + _d.x * s * 0.15, y + _d.y * s * 0.15, z + _d.z * s * 0.15);
    S.birth = ctx.now + rng.next() * 0.04;
    S.vel(_d.x * sp, _d.y * sp, _d.z * sp * 0.5);
    S.drag = 3.2;
    S.acc(0, 2.2 + 0.4 * s, 0);
    S.life = Math.min(4.5, rng.range(1.2, 1.9) + depth / 12);
    S.sizes(s * 0.3, s * rng.range(0.75, 1.05), 3);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.6;
    S.frame = rng.chance(0.4) ? FRAME.bubbles : FRAME.smoke + rng.int(FRAME.smokeCount);
    S.flags = PF.WATER | PF.BELOW | PF.NOWIND;
    S.color(0.7, 0.86, 0.92, rng.range(0.2, 0.32));
    S.fadeIn = 0.02;
    S.fadeOut = 0.35;
    S.erode = 0.65;
    ctx.under.emit(S, ctx.now, 1);
  }
  // a few large wobbling bubbles breaking off the globe
  const nB = ctx.count(ctx.under, 2 + s, 1);
  for (let i = 0; i < nB; i++) {
    randDir(rng, _d);
    S.reset();
    S.pos(x + _d.x * s * 0.4, y + Math.abs(_d.y) * s * 0.3, z + _d.z * s * 0.2);
    S.birth = ctx.now + rng.range(0.15, 0.4);
    S.vel(_d.x * s * 0.8, s * 0.5, 0);
    S.drag = 1.5;
    S.acc(0, 4, 0);
    S.life = Math.min(4, 0.5 + depth / 6);
    S.sizes(s * 0.12, s * rng.range(0.22, 0.32), 1.5);
    S.rot = rng.next() * 6.283;
    S.frame = FRAME.bubble;
    S.flags = PF.BUBBLE | PF.BELOW | PF.NOWIND;
    S.color(0.8, 0.9, 0.95, 0.55);
    S.wobble = s * 0.06;
    S.wobbleFreq = 4;
    S.fadeIn = 0.05;
    S.fadeOut = 0.85;
    ctx.under.emit(S, ctx.now, 0);
  }
  // swarm of small bubbles
  bubbleBurst(ctx, x, y, z, s * 0.7, Math.min(180, 30 + 40 * s), 2.0);
  // murky churned water
  const nm = ctx.count(ctx.under, 3 + 2 * s, 1);
  for (let i = 0; i < nm; i++) {
    randDir(rng, _d);
    S.reset();
    S.pos(x + _d.x * s * 0.4, y + _d.y * s * 0.3, z + _d.z * s * 0.4);
    S.birth = ctx.now + 0.05;
    S.vel(_d.x * s, _d.y * s * 0.6 + 0.3, _d.z * s);
    S.drag = 1.6;
    S.acc(0, 0.5, 0);
    S.life = rng.range(3, 5);
    S.sizes(s * 0.6, s * 2.0, 1.6);
    S.rot = rng.next() * 6.283;
    S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
    S.flags = PF.LIT | PF.BELOW | PF.NOWIND;
    S.color(0.55, 0.7, 0.72, 0.28);
    S.fadeIn = 0.1;
    S.erode = 0.7;
    S.fadeOut = 0.3;
    ctx.under.emit(S, ctx.now, 0);
  }
  // shock ring
  S.reset().pos(x, y, z);
  S.birth = ctx.now;
  S.life = 0.4;
  S.sizes(s * 0.3, s * 3.5, 3);
  S.frame = FRAME.ring;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.color(0.7, 0.9, 1.0, 0.6);
  S.emit = 1.6;
  S.cool = 4;
  S.fadeIn = 0;
  S.fadeOut = 0.3;
  ctx.under.emit(S, ctx.now, 0);

  // surface response: dome of white water, then a plume for shallow detonations
  const reach = 6 + 5 * s;
  if (depth < reach) {
    const k = 1 - depth / reach;
    const delay = 0.05 + depth * 0.012;
    dome(ctx, x, z, s * (0.6 + 0.6 * k), delay);
    if (k > 0.25) splash(ctx, x, z, s * 1.7 * k, delay + 0.18);
    ctx.env.addFoam(x, z, s * 2.5 * (0.5 + k), 0.9);
  }
}

/** Surface dome: white water heaved up by the gas bubble. */
function dome(ctx: FxCtx, x: number, z: number, s: number, delay: number): void {
  const { S, rng } = ctx;
  const wy = waterY(ctx, x, z);
  const n = ctx.count(ctx.alpha, Math.min(40, 8 + 6 * s), 4);
  const Rd = 0.8 + 0.9 * s;
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt(rng.next()) * Rd;
    const ang = rng.next() * 6.283;
    const h = 1 - (r * r) / (Rd * Rd);
    const up = Math.sqrt(2 * G_WATER * (0.5 + 1.4 * s) * h) + 0.3;
    S.reset();
    S.pos(x + Math.cos(ang) * r, wy + 0.05, z + Math.sin(ang) * r * 0.6);
    S.birth = ctx.now + delay + rng.next() * 0.05;
    S.vel(Math.cos(ang) * r * 0.6, up, Math.sin(ang) * r * 0.3);
    S.drag = 0.8;
    S.acc(0, -G_WATER, 0);
    S.life = Math.max(0.4, (2 * up) / G_WATER) * 1.1;
    S.sizes(0.35 * Rd, 0.8 * Rd, 1.4);
    S.rot = rng.next() * 6.283;
    S.frame = rng.chance(0.5) ? FRAME.mist + rng.int(FRAME.mistCount) : FRAME.spray + rng.int(FRAME.sprayCount);
    S.flags = PF.WATER | PF.ABOVE;
    S.color(0.9, 0.93, 0.94, 0.85);
    S.fadeIn = 0.05;
    S.erode = 0.6;
    S.fadeOut = 0.5;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  ring(ctx, x, wy + 0.05, z, Rd * 0.5, Rd * 3, 1.4, true, 0.35, true);
}

// ─────────────────────────────────────────────────────────────────────────────── small one-shots

export function impactSparks(ctx: FxCtx, pos: THREE.Vector3, normal: THREE.Vector3, size: number): void {
  const s = Math.max(0.2, size);
  _a.copy(normal);
  if (_a.lengthSq() < 1e-6) _a.set(0, 1, 0);
  _a.normalize();
  const under = pos.y < waterY(ctx, pos.x, pos.z) - 0.2;
  sparks(ctx, pos.x, pos.y, pos.z, 8 + 14 * s, 14 * Math.sqrt(s), _a.x, _a.y, _a.z, 0.55, 0.7, under);
  const { S, rng } = ctx;
  // white-hot contact flash
  S.reset().pos(pos.x + _a.x * 0.05, pos.y + _a.y * 0.05, pos.z + _a.z * 0.05);
  S.birth = ctx.now;
  S.life = 0.09 + 0.03 * s;
  S.sizes(0.35 * s, 0.6 * s, 2);
  S.rot = rng.next() * 6.283;
  S.frame = FRAME.core;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.color(1, 0.8, 0.55, 1);
  S.emit = 24;
  S.cool = 20;
  S.fadeIn = 0;
  (under ? ctx.under : ctx.glow).emit(S, ctx.now, 0);
  if (!under) {
    // puff of grey smoke off the plating
    S.reset().pos(pos.x, pos.y, pos.z);
    S.birth = ctx.now + 0.03;
    S.vel(_a.x * 1.2, _a.y * 1.2 + 0.4, _a.z * 1.2);
    S.drag = 2;
    S.acc(0, 0.6, 0);
    S.life = rng.range(1.2, 2);
    S.sizes(0.2 * s, 0.9 * s + 0.2, 2);
    S.rot = rng.next() * 6.283;
    S.frame = smokeFrame(rng);
    S.flags = PF.LIT | PF.ABOVE;
    S.color(0.22, 0.21, 0.2, 0.6);
    S.erode = 0.6;
    S.fadeOut = 0.3;
    ctx.alpha.emit(S, ctx.now, 0);
  }
  if (s > 0.9) ctx.lights.flash(ctx.now, pos.x, pos.y, pos.z, 0xffc080, 6 * s, 6 * s, 0.12);
}

export function launchPuff(ctx: FxCtx, pos: THREE.Vector3, dir: THREE.Vector3): void {
  const { S, rng } = ctx;
  _a.copy(dir);
  if (_a.lengthSq() < 1e-6) _a.set(0, 1, 0);
  _a.normalize();
  const under = pos.y < waterY(ctx, pos.x, pos.z) - 0.3;
  if (under) {
    bubbleBurst(ctx, pos.x, pos.y, pos.z, 0.4, 24, 1.6);
    return;
  }
  // backblast flash
  S.reset().pos(pos.x, pos.y, pos.z);
  S.birth = ctx.now;
  S.life = 0.14;
  S.sizes(0.5, 0.9, 2);
  S.frame = FRAME.glow;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.color(1, 0.7, 0.4, 1);
  S.emit = 10;
  S.cool = 12;
  S.fadeIn = 0;
  ctx.glow.emit(S, ctx.now, 0);
  // billowing exhaust cloud: mostly backwards + sideways, rolling along the deck
  const n = ctx.count(ctx.alpha, 12, 4);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d);
    const back = rng.range(1.5, 5.5);
    S.reset();
    S.pos(pos.x, pos.y, pos.z);
    S.birth = ctx.now + rng.next() * 0.15;
    S.vel(-_a.x * back + _d.x * 2.4, -_a.y * back * 0.5 + Math.abs(_d.y) * 1.4, -_a.z * back + _d.z * 2.4);
    S.drag = 2.2;
    S.acc(0, 0.5, 0);
    S.life = rng.range(2.2, 3.8);
    S.sizes(rng.range(0.35, 0.55), rng.range(1.6, 2.4), 2.2);
    S.rot = rng.next() * 6.283;
    S.spin = rng.signed() * 0.3;
    S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
    S.flags = PF.LIT | PF.ABOVE;
    const g = rng.range(0.62, 0.78);
    S.color(g, g, g * 0.98, rng.range(0.55, 0.8));
    S.fadeIn = 0.04;
    S.erode = 0.7;
    S.fadeOut = 0.35;
    ctx.alpha.emit(S, ctx.now, 0);
  }
}

/** Muzzle flash sized by calibre: cone + core + smoke; heavy guns add a fireball and a smoke ring. */
export function muzzleFlash(ctx: FxCtx, pos: THREE.Vector3, dir: THREE.Vector3, size: number, kind: ProjectileKind): void {
  const { S, rng } = ctx;
  const s = Math.max(0.2, size);
  _a.copy(dir);
  if (_a.lengthSq() < 1e-6) _a.set(1, 0, 0);
  _a.normalize();
  const under = pos.y < waterY(ctx, pos.x, pos.z) - 0.3;
  if (under || kind === 'torpedo') {
    if (under) {
      bubbleBurst(ctx, pos.x, pos.y, pos.z, 0.3 * s, 10 + 10 * s, 1.4);
      return;
    }
  }
  const heavy = kind === 'heavyShell';
  const pool = ctx.glow;
  // side cone, aligned with the barrel
  S.reset().pos(pos.x, pos.y, pos.z);
  S.birth = ctx.now;
  S.vel(_a.x * 0.01, _a.y * 0.01, _a.z * 0.01);
  S.life = heavy ? 0.16 : 0.08 + 0.02 * s;
  S.sizes(0.8 * s, 1.1 * s, 2);
  S.aspect = 0.7;
  S.frame = FRAME.muzzle + rng.int(FRAME.muzzleCount);
  S.flags = PF.FIRE | PF.ALIGN | PF.NOWIND;
  S.color(1, 1, 1, 1);
  S.emit = heavy ? 3000 : 2800;
  S.cool = heavy ? 2.5 : 4;
  S.fadeIn = 0;
  S.fadeOut = 0.3;
  pool.emit(S, ctx.now, 1);
  // front core + glow
  S.reset().pos(pos.x + _a.x * 0.2 * s, pos.y + _a.y * 0.2 * s, pos.z + _a.z * 0.2 * s);
  S.birth = ctx.now;
  S.life = heavy ? 0.12 : 0.06;
  S.sizes(0.35 * s, 0.5 * s, 2);
  S.rot = rng.next() * 6.283;
  S.frame = FRAME.core;
  S.flags = PF.EMISSIVE | PF.NOWIND;
  S.color(1, 0.8, 0.5, 1);
  S.emit = 22;
  S.cool = 12;
  S.fadeIn = 0;
  pool.emit(S, ctx.now, 1);
  S.frame = FRAME.glow;
  S.sizes(0.8 * s, 1.2 * s, 2);
  S.color(1, 0.6, 0.3, 1);
  S.emit = 1.6;
  S.life = heavy ? 0.2 : 0.09;
  pool.emit(S, ctx.now, 0);
  ctx.lights.flash(ctx.now, pos.x + _a.x * s, pos.y + _a.y * s, pos.z, 0xffb060, (heavy ? 60 : 8) * s * s, (heavy ? 14 : 5) * s, heavy ? 0.22 : 0.08);

  if (heavy) {
    // big muzzle fireball blown forward, then a rolling brown-grey cloud and a smoke ring
    fireballDirected(ctx, pos, _a, s);
    const n = ctx.count(ctx.alpha, 14, 5);
    // ring axis = barrel; build a perpendicular basis
    _b.set(0, 1, 0);
    if (Math.abs(_a.y) > 0.9) _b.set(1, 0, 0);
    const px = _a.y * _b.z - _a.z * _b.y;
    const py = _a.z * _b.x - _a.x * _b.z;
    const pz = _a.x * _b.y - _a.y * _b.x;
    const pl = Math.hypot(px, py, pz) || 1;
    const ux = px / pl;
    const uy = py / pl;
    const uz = pz / pl;
    const wx = _a.y * uz - _a.z * uy;
    const wy2 = _a.z * ux - _a.x * uz;
    const wz = _a.x * uy - _a.y * ux;
    for (let i = 0; i < n; i++) {
      const th = (i / n) * 6.283 + rng.next() * 0.3;
      const c = Math.cos(th);
      const sn = Math.sin(th);
      const rx = ux * c + wx * sn;
      const ry = uy * c + wy2 * sn;
      const rz = uz * c + wz * sn;
      const fwd = rng.range(2, 5) * s;
      const out = rng.range(2.5, 4) * s;
      S.reset();
      S.pos(pos.x + _a.x * s * 0.8, pos.y + _a.y * s * 0.8, pos.z + _a.z * s * 0.8);
      S.birth = ctx.now + 0.02 + rng.next() * 0.05;
      S.vel(_a.x * fwd + rx * out, _a.y * fwd + ry * out, _a.z * fwd + rz * out * 0.6);
      S.drag = 2.6;
      S.acc(0, 0.35, 0);
      S.life = rng.range(3.5, 6);
      S.sizes(0.35 * s, 1.15 * s, 2.2);
      S.rot = rng.next() * 6.283;
      S.spin = rng.signed() * 0.3;
      S.frame = smokeFrame(rng);
      S.flags = PF.LIT | PF.ABOVE;
      const g = rng.range(0.36, 0.48);
      S.color(g, g * 0.92, g * 0.82, rng.range(0.6, 0.85));
      S.fadeIn = 0.03;
      S.erode = 0.7;
      S.fadeOut = 0.3;
      ctx.alpha.emit(S, ctx.now, 0);
    }
    // the blast flattens the sea below the muzzle
    const wy = waterY(ctx, pos.x, pos.z);
    if (pos.y - wy < 4 * s) ctx.env.addFoam(pos.x + _a.x * s * 1.5, pos.z, s * 1.6, 0.5);
  } else {
    // propellant smoke puff drifting off the muzzle
    const n = kind === 'bullet' ? 1 : ctx.count(ctx.alpha, 2 + s * 2, 1);
    for (let i = 0; i < n; i++) {
      const fwd = rng.range(0.8, 2.2) * s;
      S.reset();
      S.pos(pos.x + _a.x * 0.3 * s, pos.y + _a.y * 0.3 * s, pos.z + _a.z * 0.3 * s);
      S.birth = ctx.now + 0.02;
      S.vel(_a.x * fwd + rng.signed() * 0.3, _a.y * fwd + 0.25, _a.z * fwd + rng.signed() * 0.3);
      S.drag = 2.4;
      S.acc(0, 0.3, 0);
      S.life = rng.range(1.2, 2.2) * (0.7 + 0.3 * s);
      S.sizes(0.18 * s, 0.75 * s + 0.15, 2);
      S.rot = rng.next() * 6.283;
      S.frame = FRAME.smokeSoft + rng.int(FRAME.smokeSoftCount);
      S.flags = PF.LIT | PF.ABOVE;
      const g = rng.range(0.5, 0.65);
      S.color(g, g * 0.96, g * 0.9, kind === 'bullet' ? 0.25 : 0.5);
      S.erode = 0.7;
      S.fadeOut = 0.3;
      ctx.alpha.emit(S, ctx.now, 0);
    }
  }
}

function fireballDirected(ctx: FxCtx, pos: THREE.Vector3, dir: THREE.Vector3, s: number): void {
  const { S, rng } = ctx;
  const n = ctx.count(ctx.alpha, 12, 5);
  for (let i = 0; i < n; i++) {
    randDir(rng, _d);
    const fwd = rng.range(6, 14) * s;
    const side = rng.range(1.0, 2.6) * s;
    S.reset();
    S.pos(pos.x + dir.x * 0.3 * s, pos.y + dir.y * 0.3 * s, pos.z + dir.z * 0.3 * s);
    S.birth = ctx.now;
    S.vel(dir.x * fwd + _d.x * side, dir.y * fwd + _d.y * side, dir.z * fwd + _d.z * side * 0.5);
    S.drag = 3.6;
    S.acc(0, 0.6, 0);
    S.life = rng.range(0.8, 1.3);
    S.sizes(0.45 * s, 1.15 * s, 2.5);
    S.rot = rng.next() * 6.283;
    S.frame = FRAME.fireball + rng.int(FRAME.fireballCount);
    S.flags = PF.LIT | PF.FIRE | PF.ABOVE;
    S.color(0.12, 0.1, 0.08, 1);
    S.emit = rng.range(2500, 3000);
    S.cool = 2.4;
    S.fadeIn = 0;
    S.erode = 0.6;
    S.fadeOut = 0.4;
    ctx.alpha.emit(S, ctx.now, 1);
  }
}
