/**
 * STEELWAKE effects system (FxSystem contract): analytic GPU particles, procedural sprite atlas,
 * one-shot recipes, continuous emitters, pooled flash lights, projectiles, health bars and the
 * special-targeting reticle.
 *
 *   const fx = createFx(deps, env); scene.add(fx.group);
 *   every frame (after the game has issued its fx calls): fx.update(frame)
 *
 * Draw calls (all permanent, no runtime shader compiles): 3 particle pools (underwater / alpha / additive),
 * 1 sprite batch (tracers, motors, engine glows), ≤ 7 projectile body meshes (only when present),
 * 1 health-bar batch, 2 reticle meshes (only while targeting). 6 PointLights always in the scene.
 */
import * as THREE from 'three';
import type {
  Emitter,
  EmitterKind,
  Environment,
  ExplosionSize,
  FrameInfo,
  FxMedium,
  FxSystem,
  HealthBar,
  ProjectileKind,
  QualitySettings,
  RenderDeps,
} from '../contracts';
import type { ProjectileState } from '../../game/types';
import { createSpriteAtlas } from './atlas';
import { HealthBars } from './bars';
import * as FX from './effects';
import type { FxCtx } from './effects';
import { FxEmitter } from './emitters';
import type { AnyEmitterKind, TrailKind } from './emitters';
import { FlashLights } from './lights';
import { SceneLighting, createFxUniforms, createParticleMaterial } from './materials';
import { ParticlePool, Spawn } from './particles';
import { ProjectileRenderer } from './projectiles';
import { Reticle } from './reticle';
import { Rng } from './rng';
import { SpriteBatch } from './sprites';

export { inverseTonemap } from './bars';

/** Share of the particle budget per pool. */
const SHARE = { alpha: 0.63, glow: 0.17, under: 0.2 };
/** Particle count multiplier per quality level (recipes scale their counts with it). */
const DENSITY: Record<QualitySettings['level'], number> = { low: 0.45, medium: 0.7, high: 1, ultra: 1.2 };

export interface FxStats {
  live: { alpha: number; glow: number; under: number };
  capacity: { alpha: number; glow: number; under: number };
  dropped: number;
  spawned: number;
  emitters: number;
  trails: number;
  sprites: number;
}

/** Extra (non-contract) helpers used by the sandbox and diagnostics. */
export interface FxSystemExt extends FxSystem {
  /** Reseed the effect RNG (deterministic replays / captures). */
  seed(n: number): void;
  /** Kill every particle, emitter and trail. */
  clear(): void;
  stats(): FxStats;
  /** All materials (for diagnostics; they are already env-patched / fog-aware). */
  materials(): THREE.Material[];
}

export function createFx(deps: RenderDeps, env: Environment): FxSystemExt {
  const { renderer, scene } = deps;
  let quality: QualitySettings = { ...deps.quality };
  const group = new THREE.Group();
  group.name = 'fx';

  const atlas = createSpriteAtlas(renderer, quality.level === 'low' ? 512 : 1024);
  const lights = new FlashLights();
  group.add(lights.group);
  const u = createFxUniforms(env, lights, atlas.texture);
  const lighting = new SceneLighting(scene, env, u);

  const matAlpha = createParticleMaterial('alpha', u, env);
  const matGlow = createParticleMaterial('additive', u, env);
  const matUnder = createParticleMaterial('under', u, env);
  const budget = (q: QualitySettings) => Math.max(600, q.particleBudget | 0);
  const alpha = new ParticlePool('alpha', matAlpha, Math.floor(budget(quality) * SHARE.alpha));
  const glow = new ParticlePool('glow', matGlow, Math.floor(budget(quality) * SHARE.glow));
  const under = new ParticlePool('under', matUnder, Math.floor(budget(quality) * SHARE.under));
  under.mesh.renderOrder = 4;
  alpha.mesh.renderOrder = 12;
  glow.mesh.renderOrder = 13;
  group.add(under.mesh, alpha.mesh, glow.mesh);
  const pools = [alpha, glow, under];

  const sprites = new SpriteBatch('main', u, env, 1024);
  sprites.mesh.renderOrder = 14;
  group.add(sprites.mesh);

  const rng = new Rng(0x57ee1);
  const S = new Spawn();
  let density = DENSITY[quality.level] ?? 1;

  const thin = (load: number) => (load > 0.55 ? Math.max(0.15, 1 - ((load - 0.55) / 0.45) * 0.85) : 1);
  const ctx: FxCtx = {
    now: 0,
    rng,
    env,
    alpha,
    glow,
    under,
    lights,
    S,
    count(pool: ParticlePool, n: number, min = 0): number {
      const v = n * density * thin(pool.load);
      let c = Math.floor(v);
      if (rng.next() < v - c) c++;
      return Math.max(min, c);
    },
  };

  // ── emitters
  const active: FxEmitter[] = [];
  const spare: FxEmitter[] = [];
  let phaseSeq = 0;
  function spawnEmitter(kind: AnyEmitterKind, x: number, y: number, z: number, scale: number, internal: boolean): FxEmitter {
    const e = internal ? (spare.pop() ?? new FxEmitter()) : new FxEmitter();
    e.init(kind, x, y, z, scale, ctx.now, internal, (phaseSeq++ * 0.618) % 1);
    active.push(e);
    return e;
  }
  const makeTrail = (kind: TrailKind, x: number, y: number, z: number, scale: number) => spawnEmitter(kind, x, y, z, scale, true);

  const projectiles = new ProjectileRenderer(env, sprites, makeTrail);
  group.add(projectiles.group);
  const bars = new HealthBars(renderer, deps.camera);
  group.add(bars.mesh);
  const reticle = new Reticle(env);
  group.add(reticle.group);

  let lastDt = 1 / 60;
  let censusT = 0;
  let disposed = false;

  function valid(v: THREE.Vector3): boolean {
    return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  }

  const fx: FxSystemExt = {
    group,

    update(frame: FrameInfo): void {
      if (disposed) return;
      const now = frame.time;
      const dt = Math.max(0, frame.dt);
      lastDt = dt;
      ctx.now = now;
      u.uTime.value = now;
      lighting.update(now);
      lights.update(now);
      // continuous emitters (positions were set by the game this frame)
      const rateK = density * thin(Math.max(alpha.load, glow.load * 0.8));
      for (let i = active.length - 1; i >= 0; i--) {
        const e = active[i];
        if (!e.update(ctx, dt, sprites, e.kind === 'bubbles' || e.kind === 'torpedoTrail' || e.kind === 'sinkBubbles' ? density * thin(under.load) : rateK)) {
          active[i] = active[active.length - 1];
          active.pop();
          if (e.internal) spare.push(e);
        }
      }
      sprites.end();
      censusT -= dt;
      if (censusT <= 0) {
        censusT = 0.25;
        for (const p of pools) p.census(now);
      }
      for (const p of pools) p.flush();
      reticle.update(now, dt);
    },

    setQuality(q: QualitySettings): void {
      quality = { ...q };
      density = DENSITY[q.level] ?? 1;
      alpha.setSize(Math.floor(budget(q) * SHARE.alpha));
      glow.setSize(Math.floor(budget(q) * SHARE.glow));
      under.setSize(Math.floor(budget(q) * SHARE.under));
      lights.gain = 1;
    },

    muzzleFlash(pos: THREE.Vector3, dir: THREE.Vector3, size: number, kind: ProjectileKind): void {
      if (!valid(pos)) return;
      FX.muzzleFlash(ctx, pos, dir, size, kind);
    },
    explosion(pos: THREE.Vector3, size: ExplosionSize, medium: FxMedium): void {
      if (!valid(pos)) return;
      FX.explosion(ctx, pos, size, medium);
    },
    splash(pos: THREE.Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.splash(ctx, pos.x, pos.z, size);
    },
    impactSparks(pos: THREE.Vector3, normal: THREE.Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.impactSparks(ctx, pos, normal, size);
    },
    underwaterBlast(pos: THREE.Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.underwaterBlast(ctx, pos, size);
    },
    launchPuff(pos: THREE.Vector3, dir: THREE.Vector3): void {
      if (!valid(pos)) return;
      FX.launchPuff(ctx, pos, dir);
    },
    flash(pos: THREE.Vector3, color: THREE.ColorRepresentation, intensity: number, radius: number, duration: number): void {
      if (!valid(pos)) return;
      lights.flash(ctx.now, pos.x, pos.y, pos.z, color, intensity, radius, duration);
    },
    createEmitter(kind: EmitterKind, pos: THREE.Vector3, scale = 1): Emitter {
      const e = spawnEmitter(kind, pos.x, pos.y, pos.z, scale, false);
      if (!valid(pos)) e.kill();
      return e;
    },

    renderProjectiles(list: readonly ProjectileState[], frame: FrameInfo): void {
      if (disposed) return;
      ctx.now = frame.time;
      projectiles.render(list, frame);
    },
    renderBars(list: readonly HealthBar[]): void {
      if (disposed) return;
      bars.render(list, lastDt);
    },
    setReticle(x: number | null, radius: number, ok: boolean): void {
      reticle.set(x, radius, ok);
    },

    seed(n: number): void {
      rng.seed(n);
    },
    clear(): void {
      for (const e of active) {
        e.kill();
        if (e.internal) spare.push(e);
      }
      active.length = 0;
      projectiles.clear();
      for (const p of pools) p.clear();
      lights.clear();
    },
    stats(): FxStats {
      let dropped = 0;
      let spawned = 0;
      for (const p of pools) {
        p.census(ctx.now);
        dropped += p.dropped;
        spawned += p.spawned;
      }
      return {
        live: { alpha: alpha.live, glow: glow.live, under: under.live },
        capacity: { alpha: alpha.size, glow: glow.size, under: under.size },
        dropped,
        spawned,
        emitters: active.length,
        trails: projectiles.trails,
        sprites: sprites.count,
      };
    },
    materials(): THREE.Material[] {
      return [matAlpha, matGlow, matUnder, sprites.mesh.material as THREE.Material, ...projectiles.materials()];
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      fx.clear();
      group.removeFromParent();
      for (const p of pools) p.dispose();
      matAlpha.dispose();
      matGlow.dispose();
      matUnder.dispose();
      sprites.dispose();
      projectiles.dispose();
      bars.dispose();
      reticle.dispose();
      lights.dispose();
      atlas.dispose();
    },
  };
  return fx;
}
