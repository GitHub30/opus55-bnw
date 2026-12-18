/**
 * STEELWAKE effects system (FxSystem contract): analytic GPU particles, procedural sprite atlas,
 * one-shot recipes, continuous emitters, pooled flash lights, projectiles, health bars and the
 * special-targeting reticle.
 *
 *   const fx = createFx(deps, env); scene.add(fx.group);
 *   every frame (after the game has issued its fx calls): fx.update(frame)
 *
 * Runs on the WebGPU engine (src/gpu): every material is a WGSL ShaderMaterial (or a StandardMaterial for
 * projectile bodies) reading lighting from the engine's Frame uniforms and the environment's WGSL chunk.
 * The sprite atlas is generated on the GPU inside createFx (recorded into renderer.encoder, submitted
 * right away when called outside a frame).
 *
 * Draw calls (all permanent, no runtime shader compiles once warmed up): 3 particle pools (underwater /
 * alpha / additive, only while they hold live particles), 1 sprite batch (tracers, motors, engine glows),
 * ≤ 7 projectile body meshes (only when present), 1 health-bar batch, 2 reticle meshes (only while
 * targeting). MAX_FLASH (8) PointLights live in the scene; only lit ones reach the GPU.
 *
 * Pipeline warm-up: right after createFx every draw holds one invisible instance, so a
 * `await renderer.compile(scene, camera, target)` behind the loading screen builds all FX pipelines
 * (call fx.warmup() first if frames have already run).
 */
import { Group } from '../../gpu';
import type { Material, Vector3 } from '../../gpu';
import type { ColorRepresentation } from '../../gpu';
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
import { createFxUniforms, createParticleMaterial, updateFxUniforms } from './materials';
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
  flashes: number;
}

/** Extra (non-contract) helpers used by the sandbox and diagnostics. */
export interface FxSystemExt extends FxSystem {
  /** Reseed the effect RNG (deterministic replays / captures). */
  seed(n: number): void;
  /** Kill every particle, emitter and trail. */
  clear(): void;
  stats(): FxStats;
  /** All materials (diagnostics / disposal). */
  materials(): Material[];
  /** Make every FX draw hold one invisible instance until the next update (pipeline warm-up via renderer.compile). */
  warmup(): void;
  /**
   * Exposure of the post chain, used to pre-distort the health-bar colours through the inverse ACES curve.
   * Default: env.exposure (what the integration applies). Pass null to return to the default.
   */
  setExposure(exposure: number | null): void;
  /** Health-bar height multiplier (1 ≈ 5 CSS px at 720p). */
  setBarScale(k: number): void;
}

export function createFx(deps: RenderDeps, env: Environment): FxSystemExt {
  const { renderer } = deps;
  let quality: QualitySettings = { ...deps.quality };
  const group = new Group();
  group.name = 'fx';

  const atlas = createSpriteAtlas(renderer, quality.level === 'low' ? 512 : 1024);
  let atlasFresh = true;
  const lights = new FlashLights();
  group.add(lights.group);
  const u = createFxUniforms(atlas.texture);

  const matAlpha = createParticleMaterial('alpha', u);
  const matGlow = createParticleMaterial('additive', u);
  const matUnder = createParticleMaterial('under', u);
  const budget = (q: QualitySettings) => Math.max(600, q.particleBudget | 0);
  const alpha = new ParticlePool('alpha', matAlpha, Math.floor(budget(quality) * SHARE.alpha), renderer);
  const glow = new ParticlePool('glow', matGlow, Math.floor(budget(quality) * SHARE.glow), renderer);
  const under = new ParticlePool('under', matUnder, Math.floor(budget(quality) * SHARE.under), renderer);
  under.mesh.renderOrder = 4;
  alpha.mesh.renderOrder = 12;
  glow.mesh.renderOrder = 13;
  group.add(under.mesh, alpha.mesh, glow.mesh);
  const pools = [alpha, glow, under];

  const sprites = new SpriteBatch('main', u, 1024, renderer);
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

  const projectiles = new ProjectileRenderer(sprites, makeTrail);
  group.add(projectiles.group);
  const bars = new HealthBars(renderer, deps.camera);
  let exposureOverride: number | null = null;
  bars.getExposure = () => exposureOverride ?? env.exposure;
  group.add(bars.mesh);
  const reticle = new Reticle(env);
  group.add(reticle.group);

  let lastDt = 1 / 60;
  let censusT = 0;
  let disposed = false;

  function valid(v: Vector3): boolean {
    return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  }

  projectiles.warmup();

  const fx: FxSystemExt = {
    group,

    update(frame: FrameInfo): void {
      if (disposed) return;
      const now = frame.time;
      const dt = Math.max(0, frame.dt);
      lastDt = dt;
      ctx.now = now;
      if (atlasFresh) {
        // the frame that generated the atlas has been submitted: free the generation scratch
        atlasFresh = false;
        atlas.releaseScratch();
      }
      updateFxUniforms(u, env, now);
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

    muzzleFlash(pos: Vector3, dir: Vector3, size: number, kind: ProjectileKind): void {
      if (!valid(pos)) return;
      FX.muzzleFlash(ctx, pos, dir, size, kind);
    },
    explosion(pos: Vector3, size: ExplosionSize, medium: FxMedium): void {
      if (!valid(pos)) return;
      FX.explosion(ctx, pos, size, medium);
    },
    splash(pos: Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.splash(ctx, pos.x, pos.z, size);
    },
    impactSparks(pos: Vector3, normal: Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.impactSparks(ctx, pos, normal, size);
    },
    underwaterBlast(pos: Vector3, size: number): void {
      if (!valid(pos)) return;
      FX.underwaterBlast(ctx, pos, size);
    },
    launchPuff(pos: Vector3, dir: Vector3): void {
      if (!valid(pos)) return;
      FX.launchPuff(ctx, pos, dir);
    },
    flash(pos: Vector3, color: ColorRepresentation, intensity: number, radius: number, duration: number): void {
      if (!valid(pos)) return;
      lights.flash(ctx.now, pos.x, pos.y, pos.z, color, intensity, radius, duration);
    },
    createEmitter(kind: EmitterKind, pos: Vector3, scale = 1): Emitter {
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
        flashes: lights.active,
      };
    },
    materials(): Material[] {
      return [matAlpha, matGlow, matUnder, sprites.material, ...projectiles.materials(), ...bars.materials(), ...reticle.materials()];
    },
    warmup(): void {
      for (const p of pools) p.warmup();
      sprites.warmup();
      projectiles.warmup();
      bars.warmup();
    },
    setExposure(e: number | null): void {
      exposureOverride = e !== null && Number.isFinite(e) ? e : null;
    },
    setBarScale(k: number): void {
      bars.setHeightScale(k);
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
