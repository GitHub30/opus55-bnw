/**
 * WorldView: turns the simulation state + events into visuals and sound.
 *   units  → UnitRenderer (wave riding, sinking, crashing), per-unit emitters (funnels, wakes, fires…)
 *   events → muzzle flashes, explosions, splashes, audio, camera shake
 *   teams  → fortress turrets, fortress damage + fires
 */
import { Vector3 } from '../gpu';
import type { Domain, ProjectileKind, Team, UnitTypeId } from '../game/ids';
import { MOUNTS } from '../game/mounts';
import type { ProjectileState, SimEvent, SimulationView, UnitState } from '../game/types';
import { WORLD } from '../game/world';
import type {
  Emitter,
  Environment,
  ExplosionSize,
  FortressVisual,
  FrameInfo,
  FxSystem,
  HealthBar,
  UnitRenderer,
  UnitVisualState,
} from '../render/contracts';
import type { AudioEngine, Settings } from './contracts';
import type { CameraRig } from './camera';

type SoundName = Parameters<AudioEngine['play']>[0];

interface UnitFx {
  funnels: Emitter[];
  glow: Emitter[];
  trail: Emitter | null;
  bubbles: Emitter | null;
  smoke: Emitter | null;
  fire: Emitter | null;
  dyingFx: Emitter[];
  splashed: boolean;
  /** Dying aircraft: `dying` when it hit the water. */
  splashedAt?: number;
  lastY: number;
  sinkSide: number;
}

/** Visual size class of each unit (explosions, bars, wakes). */
const SIZE: Record<UnitTypeId, { len: number; bar: number; boom: ExplosionSize; sound: SoundName; height: number; beam: number }> = {
  patrol: { len: 6, bar: 4, boom: 'medium', sound: 'explosionMedium', height: 3.2, beam: 1.4 },
  corvette: { len: 10, bar: 5, boom: 'medium', sound: 'explosionMedium', height: 5, beam: 1.8 },
  destroyer: { len: 15, bar: 6.5, boom: 'large', sound: 'explosionLarge', height: 6.5, beam: 2.2 },
  cruiser: { len: 19, bar: 7.5, boom: 'large', sound: 'explosionLarge', height: 7.5, beam: 2.6 },
  battleship: { len: 27, bar: 10, boom: 'huge', sound: 'explosionHuge', height: 9.5, beam: 3.8 },
  carrier: { len: 32, bar: 11, boom: 'huge', sound: 'explosionHuge', height: 9, beam: 4.5 },
  attackSub: { len: 11, bar: 5, boom: 'large', sound: 'underwaterBoom', height: 2.6, beam: 1.2 },
  missileSub: { len: 16, bar: 6.5, boom: 'huge', sound: 'underwaterBoom', height: 3.2, beam: 1.5 },
  helicopter: { len: 3.6, bar: 3, boom: 'medium', sound: 'explosionMedium', height: 2.4, beam: 1 },
  fighter: { len: 3.6, bar: 3, boom: 'medium', sound: 'explosionMedium', height: 1.6, beam: 1.6 },
  patrolPlane: { len: 5.5, bar: 3.8, boom: 'large', sound: 'explosionLarge', height: 2, beam: 2 },
  bomber: { len: 7, bar: 4.5, boom: 'large', sound: 'explosionLarge', height: 2.2, beam: 2.4 },
  drone: { len: 2.4, bar: 2.4, boom: 'small', sound: 'explosionSmall', height: 0.8, beam: 1.2 },
};

const JET: ReadonlySet<UnitTypeId> = new Set(['fighter', 'bomber', 'drone']);

const FIRE_SOUND: Record<ProjectileKind, SoundName> = {
  bullet: 'autocannon',
  shell: 'gunMedium',
  heavyShell: 'gunHeavy',
  rocket: 'missileLaunch',
  missile: 'missileLaunch',
  sam: 'samLaunch',
  cruiseMissile: 'missileLaunch',
  torpedo: 'torpedoLaunch',
  bomb: 'bombDrop',
  depthCharge: 'splash',
};
const FLASH_SIZE: Record<ProjectileKind, number> = {
  bullet: 0.6,
  shell: 1.4,
  heavyShell: 3.2,
  rocket: 0.9,
  missile: 1.2,
  sam: 1,
  cruiseMissile: 1.6,
  torpedo: 0.8,
  bomb: 0,
  depthCharge: 0,
};
const IMPACT_SIZE: Record<ProjectileKind, ExplosionSize> = {
  bullet: 'small',
  shell: 'small',
  heavyShell: 'large',
  rocket: 'small',
  missile: 'medium',
  sam: 'small',
  cruiseMissile: 'large',
  torpedo: 'large',
  bomb: 'large',
  depthCharge: 'medium',
};
const BOOM_SCALE: Record<ExplosionSize, number> = { small: 1, medium: 2.2, large: 4, huge: 7 };

const _p = new Vector3();
const _d = new Vector3();
const _n = new Vector3();
const _v = new Vector3();
const _up = new Vector3(0, 1, 0);

/** Visual offset that blends a projectile from its model muzzle into its simulated path. */
interface ProjOffset {
  ox: number;
  oy: number;
  oz: number;
  t: number;
}

export interface WorldDeps {
  env: Environment;
  units: UnitRenderer;
  fx: FxSystem;
  forts: readonly [FortressVisual, FortressVisual];
  audio: AudioEngine;
  rig: CameraRig;
  settings: () => Readonly<Settings>;
}

export class WorldView {
  private visuals = new Map<number, UnitVisualState>();
  private list: UnitVisualState[] = [];
  private unitFx = new Map<number, UnitFx>();
  private bars: HealthBar[] = [];
  private barPool: HealthBar[] = [];
  private projOffsets = new Map<number, ProjOffset>();
  private projProxy: ProjectileState[] = [];
  private projPool: ProjectileState[] = [];
  private fortFires: [Emitter[], Emitter[]] = [[], []];
  private fortDamage: [number, number] = [0, 0];
  private turretActive: [boolean[], boolean[]] = [[], []];
  private collapse: { team: Team; t: number; i: number }[] = [];
  private smoothed = new Map<number, { roll: number; pitch: number; y: number }>();
  /** Recent combat intensity 0..1 (music). */
  intensity = 0;
  private soundGate = new Map<string, number>();
  private frameSounds = 0;
  private time = 0;
  /** Attract mode: quieter, no bars. */
  attract = false;

  constructor(private readonly d: WorldDeps) {}

  reset(): void {
    for (const fx of this.unitFx.values()) this.stopUnitFx(fx);
    this.unitFx.clear();
    this.visuals.clear();
    this.list.length = 0;
    this.smoothed.clear();
    this.projOffsets.clear();
    for (const t of [0, 1] as const) {
      for (const e of this.fortFires[t]) e.stop();
      this.fortFires[t] = [];
      this.fortDamage[t] = 0;
      this.turretActive[t] = [];
      this.d.forts[t].setDamage(0);
    }
    this.collapse.length = 0;
    this.d.fx.renderBars([]);
    this.d.fx.renderProjectiles([], { time: this.time, dt: 0, camera: this.d.rig.camera });
    this.d.units.sync([], { time: this.time, dt: 0, camera: this.d.rig.camera });
  }

  /** Main per-frame update. `events` were drained from the sim this frame. */
  update(sim: SimulationView, events: readonly SimEvent[], frame: FrameInfo): void {
    this.time = frame.time;
    this.frameSounds = 0;
    const { env, units, fx } = this.d;
    const st = this.d.settings();

    // ── units → visual states
    this.list.length = 0;
    for (const u of sim.units) {
      let v = this.visuals.get(u.id);
      if (!v) {
        v = {
          id: u.id,
          type: u.type,
          team: u.team,
          position: new Vector3(u.x, u.y, u.z),
          facing: u.facing,
          roll: 0,
          pitch: 0,
          aim: u.aim,
          fired: u.fired,
          hpFrac: 1,
          hurtT: Infinity,
          throttle: 1,
          visible: true,
        };
        this.visuals.set(u.id, v);
      }
      this.pose(u, v, frame.dt);
      this.list.push(v);
    }
    units.sync(this.list, frame);

    // ── per-unit emitters (after sync so locators are valid)
    for (const u of sim.units) this.unitEffects(u, frame);

    // ── events
    for (const e of events) this.event(sim, e);

    // ── projectiles (with muzzle blend offsets)
    fx.renderProjectiles(this.projectiles(sim.projectiles, frame.dt), frame);

    // ── fortresses
    for (const team of [0, 1] as const) this.fortress(sim, team, frame);
    this.runCollapse(frame.dt);

    // ── health bars
    this.healthBars(sim, st.healthBars);

    // ── intensity for music
    let near = 0;
    const cx = this.d.rig.x;
    const half = this.d.rig.viewWidth * 0.6;
    for (const u of sim.units) if (u.alive && Math.abs(u.x - cx) < half) near++;
    const target = Math.min(1, near / 22 + (sim.projectiles.length > 40 ? 0.25 : 0));
    this.intensity += (target - this.intensity) * Math.min(1, frame.dt * 0.5);

    // keep foam / env in sync with the moving lane
    void env;
  }

  // ───────────────────────────────────────────────────────────── poses

  private pose(u: UnitState, v: UnitVisualState, dt: number): void {
    const env = this.d.env;
    const size = SIZE[u.type];
    let s = this.smoothed.get(u.id);
    if (!s) {
      s = { roll: 0, pitch: 0, y: u.y };
      this.smoothed.set(u.id, s);
    }
    v.facing = u.facing;
    v.aim = u.aim;
    v.fired = u.fired;
    v.hpFrac = u.maxHp > 0 ? Math.max(0, u.hp / u.maxHp) : 0;
    v.hurtT = u.hurtT;
    v.visible = true;
    v.throttle = u.alive ? 1 : Math.max(0, 1 - u.dying * 0.6);

    if (u.domain === 'surface') {
      const rig = this.d.rig;
      const inView = Math.abs(u.x - rig.x) <= rig.viewWidth * 0.65 + size.len;
      let y: number;
      let pitch = 0;
      let roll = 0;
      if (!inView) {
        y = env.waterHeight(u.x, u.z);
      } else {
        // ride the waves: 3-point triangle (bow, stern, starboard beam) damped by hull length
        const half = size.len * 0.42;
        const hb = env.waterHeight(u.x + half * u.facing, u.z);
        const hs = env.waterHeight(u.x - half * u.facing, u.z);
        const hst = env.waterHeight(u.x, u.z + size.beam);
        const hm = (hb + hs) * 0.5;
        const inertia = Math.min(1, 6 / size.len);
        y = hm;
        pitch = Math.atan2(hb - hs, size.len * 0.84) * (0.6 + inertia * 0.4);
        roll = Math.atan2(hst - hm, size.beam) * (0.35 + inertia * 0.35);
      }
      if (!u.alive) {
        // sinking: the sim carries the hull down to the seabed; the waves let go of it as it floods
        const k = u.dying;
        const side = this.unitFx.get(u.id)?.sinkSide ?? 1;
        const ride = Math.max(0, 1 - k / 2.5);
        y = y * ride + u.y;
        pitch = pitch * ride + side * Math.min(0.45, 0.03 * k * k) * (size.len > 20 ? 0.6 : 1);
        roll = roll * ride - side * Math.min(0.55, 0.06 * k);
        if (u.restT >= 0) {
          // on the bottom: the hull settles back toward an even keel
          const e = Math.min(1, u.restT / 2) * 0.6;
          pitch *= 1 - e;
          roll *= 1 - e;
        }
      }
      const a = 1 - Math.exp(-dt * 4);
      s.y += (y - s.y) * a;
      s.pitch += (pitch - s.pitch) * a;
      s.roll += (roll - s.roll) * a;
      v.position.set(u.x, s.y, u.z);
      v.pitch = s.pitch;
      v.roll = s.roll;
    } else if (u.domain === 'sub') {
      const t = this.time + u.id * 1.7;
      let y = u.y + Math.sin(t * 0.6) * 0.15;
      let pitch = u.pitch + Math.sin(t * 0.43) * 0.01;
      let roll = Math.sin(t * 0.37) * 0.015;
      if (!u.alive) {
        // the sim sinks the hull to the seabed (and noses it down); add a slow roll as it floods
        y = u.y;
        roll += Math.min(0.6, 0.1 * u.dying);
      }
      v.position.set(u.x, y, u.z);
      v.pitch = pitch;
      v.roll = roll;
    } else {
      // air: sim provides bank/pitch; add gentle turbulence
      const t = this.time + u.id * 2.3;
      v.position.set(u.x, u.y + Math.sin(t * 1.1) * 0.12, u.z);
      v.pitch = u.pitch + Math.sin(t * 0.9) * 0.015;
      v.roll = u.bank + Math.sin(t * 0.7) * 0.03;
      // spinning down; the spin stops once the wreck is in the water
      if (!u.alive) v.roll += Math.min(u.dying, this.unitFx.get(u.id)?.splashedAt ?? u.dying) * 1.8 * (u.id % 2 ? 1 : -1);
    }
  }

  // ───────────────────────────────────────────────────────────── per-unit effects

  private fxFor(u: UnitState): UnitFx {
    let f = this.unitFx.get(u.id);
    if (!f) {
      f = { funnels: [], glow: [], trail: null, bubbles: null, smoke: null, fire: null, dyingFx: [], splashed: false, lastY: u.y, sinkSide: u.id % 2 ? 1 : -1 };
      this.unitFx.set(u.id, f);
    }
    return f;
  }

  private stopUnitFx(f: UnitFx): void {
    for (const e of f.funnels) e.stop();
    for (const e of f.glow) e.stop();
    for (const e of f.dyingFx) e.stop();
    f.trail?.stop();
    f.bubbles?.stop();
    f.smoke?.stop();
    f.fire?.stop();
    f.funnels = [];
    f.glow = [];
    f.dyingFx = [];
    f.trail = f.bubbles = f.smoke = f.fire = null;
  }

  private unitEffects(u: UnitState, frame: FrameInfo): void {
    const { units, fx, env, rig } = this.d;
    const f = this.fxFor(u);
    const size = SIZE[u.type];
    const hpFrac = u.maxHp > 0 ? u.hp / u.maxHp : 0;
    const speed = Math.abs(u.vx);
    const inView = Math.abs(u.x - rig.x) <= rig.viewWidth * 0.65 + 40;

    if (u.domain === 'surface') {
      // funnel exhaust
      const n = Math.min(2, units.locatorCount(u.id, 'exhaust'));
      if (u.alive) {
        if (inView) {
          while (f.funnels.length < n) f.funnels.push(fx.createEmitter('funnel', _p.set(u.x, u.y + size.height, u.z), size.len / 15));
          for (let i = 0; i < f.funnels.length; i++) {
            if (units.exhaustWorld(u.id, i, _p, _d)) f.funnels[i].setPosition(_p);
            f.funnels[i].setIntensity(0.4 + Math.min(1, speed / 4) * 0.6);
          }
          // wake + bow wave foam (plus subtle persistent hull waterline wash when slow/stationary)
          if (speed > 0.3) {
            const k = Math.min(1, speed / 6);
            env.addFoam(u.x - u.facing * size.len * 0.45, u.z, size.beam * 1.4, 0.22 * k);
            env.addFoam(u.x + u.facing * size.len * 0.48, u.z, size.beam * 0.9, 0.16 * k);
            if (u.type === 'patrol') {
              if (!f.trail) f.trail = fx.createEmitter('spray', _p.set(u.x, 0.3, u.z), 0.8);
              f.trail.setPosition(_p.set(u.x + u.facing * size.len * 0.3, 0.4, u.z));
              _v.set(u.vx, 0, 0);
              f.trail.setVelocity(_v);
              f.trail.setIntensity(k);
            }
          } else {
            env.addFoam(u.x, u.z, size.beam * 1.15, 0.045);
            f.trail?.setIntensity(0);
          }
        } else {
          for (let i = 0; i < f.funnels.length; i++) f.funnels[i].setIntensity(0);
          f.trail?.setIntensity(0);
        }
      } else {
        for (const e of f.funnels) e.stop();
        f.funnels.length = 0;
        f.trail?.stop();
        f.trail = null;
      }
    } else if (u.domain === 'sub') {
      if (u.alive) {
        if (inView) {
          if (!f.bubbles) f.bubbles = fx.createEmitter('bubbles', _p.set(u.x, u.y, u.z), 0.35);
          if (units.exhaustWorld(u.id, 0, _p, _d)) f.bubbles.setPosition(_p);
          f.bubbles.setIntensity(0.15 + Math.min(1, speed / 5) * 0.35);
        } else {
          f.bubbles?.setIntensity(0);
        }
      }
    } else {
      // aircraft
      if (u.alive && JET.has(u.type)) {
        if (inView) {
          const n = Math.min(4, units.locatorCount(u.id, 'exhaust'));
          while (f.glow.length < n) f.glow.push(fx.createEmitter('engineGlow', _p.set(u.x, u.y, u.z), u.type === 'drone' ? 0.5 : 0.8));
          for (let i = 0; i < f.glow.length; i++) {
            if (units.exhaustWorld(u.id, i, _p, _d)) {
              f.glow[i].setPosition(_p);
              f.glow[i].setDirection(_d);
            }
            f.glow[i].setIntensity(1);
          }
          if (u.type === 'bomber' && u.y > 28) {
            if (!f.trail) f.trail = fx.createEmitter('contrail', _p.set(u.x, u.y, u.z), 1);
            f.trail.setPosition(_p.set(u.x - u.facing * size.len * 0.5, u.y, u.z));
            _v.set(u.vx, u.vy, 0);
            f.trail.setVelocity(_v);
            f.trail.setIntensity(1);
          }
        } else {
          for (let i = 0; i < f.glow.length; i++) f.glow[i].setIntensity(0);
          f.trail?.setIntensity(0);
        }
      } else if (!u.alive) {
        for (const e of f.glow) e.stop();
        f.glow.length = 0;
      }
    }

    // damage smoke / fire
    if (u.alive && u.domain !== 'sub') {
      if (inView) {
        if (hpFrac < 0.6 && !f.smoke) f.smoke = fx.createEmitter('smoke', _p.set(u.x, u.y, u.z), size.len / 14);
        if (hpFrac < 0.33 && !f.fire) f.fire = fx.createEmitter('fire', _p.set(u.x, u.y, u.z), Math.max(0.5, size.len / 16));
        if (f.smoke && units.fireWorld(u.id, 0, _p)) f.smoke.setPosition(_p);
        if (f.fire && units.fireWorld(u.id, Math.min(1, units.locatorCount(u.id, 'fire') - 1), _p)) f.fire.setPosition(_p);
        if (f.smoke) f.smoke.setIntensity(1 - hpFrac);
        if (f.fire) f.fire.setIntensity(1);
      } else {
        f.smoke?.setIntensity(0);
        f.fire?.setIntensity(0);
      }
    }

    // dying
    if (!u.alive) {
      if (u.domain === 'surface') {
        if (f.dyingFx.length === 0) {
          const nf = Math.max(1, Math.min(3, units.locatorCount(u.id, 'fire')));
          for (let i = 0; i < nf; i++) {
            units.fireWorld(u.id, i * 2, _p);
            f.dyingFx.push(fx.createEmitter(i === 0 ? 'blackSmoke' : 'fire', _p, size.len / 12));
          }
          f.dyingFx.push(fx.createEmitter('steam', _p.set(u.x, 0.5, u.z), size.len / 14));
          f.dyingFx.push(fx.createEmitter('bubbles', _p.set(u.x, -2, u.z), size.len / 10));
        }
        const n = f.dyingFx.length;
        // fire and smoke ride the deck until it floods; the steam stays at the surface
        for (let i = 0; i < n - 2; i++) {
          if (units.fireWorld(u.id, i * 2, _p) && _p.y > 0.2) f.dyingFx[i].setPosition(_p);
          else f.dyingFx[i].stop();
        }
        const k = Math.max(0, 1 - u.dying / 7);
        for (let i = 0; i < n - 1; i++) f.dyingFx[i].setIntensity(k);
        // air escaping from the hull follows it down to the bottom and dwindles once it lies there
        const b = f.dyingFx[n - 1];
        b.setPosition(_p.set(u.x, Math.min(-1, u.y + size.height * 0.4), u.z));
        b.setIntensity(u.restT >= 0 ? Math.max(0, 1 - u.restT / 1.5) : 1);
        f.smoke?.stop();
        f.fire?.stop();
        f.smoke = f.fire = null;
      } else if (u.domain === 'air') {
        if (f.dyingFx.length === 0) {
          f.dyingFx.push(fx.createEmitter('fire', _p.set(u.x, u.y, u.z), 0.7));
          f.dyingFx.push(fx.createEmitter('blackSmoke', _p.set(u.x, u.y, u.z), 0.7));
        }
        for (const e of f.dyingFx) {
          e.setPosition(_p.set(u.x, u.y, u.z));
          _v.set(u.vx, u.vy, 0);
          e.setVelocity(_v);
        }
        if (f.splashed) {
          // under water: a thin bubble trail follows the wreck down
          if (f.dyingFx.length < 3) f.dyingFx.push(fx.createEmitter('bubbles', _p.set(u.x, u.y, u.z), size.len / 6));
          const b = f.dyingFx[2];
          b.setPosition(_p.set(u.x, Math.min(-0.5, u.y + 0.5), u.z));
          b.setIntensity(u.restT >= 0 ? Math.max(0, 1 - u.restT / 1.5) : 1);
        } else if (u.y <= 0.6) {
          f.splashed = true;
          f.splashedAt = u.dying;
          fx.splash(_p.set(u.x, 0, u.z), size.len * 0.9);
          fx.explosion(_p.set(u.x, 0.3, u.z), 'small', 'surface');
          env.addFoam(u.x, u.z, size.len, 0.9);
          this.sound('splash', u.x, 0, 0.8);
          for (const e of f.dyingFx) e.stop();
        }
        f.smoke?.stop();
        f.fire?.stop();
        f.smoke = f.fire = null;
      } else {
        if (f.dyingFx.length === 0) f.dyingFx.push(fx.createEmitter('bubbles', _p.set(u.x, u.y, u.z), size.len / 6));
        f.dyingFx[0].setPosition(_p.set(u.x, u.y + 1, u.z));
        f.dyingFx[0].setIntensity(u.restT >= 0 ? Math.max(0, 1 - u.restT / 1.5) : 1);
        f.bubbles?.stop();
        f.bubbles = null;
      }
    }
    f.lastY = u.y;
    void frame;
  }

  // ───────────────────────────────────────────────────────────── events

  private gate(key: string, interval: number): boolean {
    const last = this.soundGate.get(key) ?? -1;
    if (this.time - last < interval) return false;
    this.soundGate.set(key, this.time);
    return true;
  }

  private sound(name: SoundName, x: number, y: number, gain = 1, priority = false): void {
    // Cap non-priority world sounds per render frame so catch-up frames after a hitch never dump a
    // 20-voice explosion cluster onto the exact same audio sample.
    if (!priority && this.frameSounds >= 5) return;
    if (this.frameSounds >= 8) return;
    this.frameSounds++;
    const g = this.attract ? gain * 0.45 : gain;
    this.d.audio.play(name, x, y, g);
  }

  private inView(x: number, margin = 0.7): boolean {
    return Math.abs(x - this.d.rig.x) < this.d.rig.viewWidth * margin;
  }

  private event(sim: SimulationView, e: SimEvent): void {
    const { fx, units, env, rig } = this.d;
    switch (e.t) {
      case 'fire': {
        _d.set(e.dx, e.dy, 0).normalize();
        let found = false;
        if (e.unitId >= 0) {
          const u = sim.getUnit(e.unitId);
          if (u) {
            const mounts = MOUNTS[u.type];
            const count = mounts[e.mount]?.muzzles ?? 1;
            found = units.muzzleWorld(e.unitId, e.mount, e.projectileId % Math.max(1, count), _p, _n);
            if (found && _n.lengthSq() > 0.5) _d.copy(_n);
          }
        } else if (e.slot !== undefined) {
          found = this.d.forts[e.team].turretMuzzle(e.slot, e.projectileId % 3, _p, _n);
          if (found && _n.lengthSq() > 0.5) _d.copy(_n);
        }
        if (!found) _p.set(e.x, e.y, e.z);
        else this.projOffsets.set(e.projectileId, { ox: _p.x - e.x, oy: _p.y - e.y, oz: _p.z - e.z, t: 0 });
        if (!this.inView(_p.x, 0.9)) break;
        const fs = FLASH_SIZE[e.kind];
        if (fs > 0) fx.muzzleFlash(_p, _d, fs, e.kind);
        if (e.kind === 'missile' || e.kind === 'cruiseMissile' || e.kind === 'rocket' || e.kind === 'sam') fx.launchPuff(_p, _d);
        if (e.kind === 'torpedo' && _p.y > -1) fx.splash(_p, 0.8);
        const interval = e.kind === 'bullet' ? 0.09 : e.kind === 'shell' ? 0.05 : 0.03;
        if (this.gate('f' + e.kind, interval)) this.sound(FIRE_SOUND[e.kind], _p.x, _p.y, e.kind === 'heavyShell' ? 1 : 0.7);
        break;
      }
      case 'impact': {
        this.projOffsets.delete(e.projectileId);
        _p.set(e.x, e.y, e.z);
        if (!this.inView(e.x, 0.9)) break;
        const size = IMPACT_SIZE[e.kind];
        const big = size === 'large' || size === 'huge';
        if (e.medium === 'air') {
          if (e.kind === 'bullet') fx.impactSparks(_p, _up, 0.6);
          else fx.explosion(_p, size, 'air');
          if (this.gate('ia', 0.04)) this.sound(big ? 'explosionMedium' : 'explosionSmall', e.x, e.y, 0.7);
        } else if (e.medium === 'surface') {
          if (e.hit) {
            if (e.kind === 'bullet') fx.impactSparks(_p, _up, 0.8);
            else {
              fx.explosion(_p, size, 'surface');
              fx.impactSparks(_p, _up, 1);
            }
            if (e.kind === 'torpedo') fx.splash(_p, 6);
            if (this.gate('is', 0.04)) this.sound(e.kind === 'bullet' ? 'hitMetal' : big ? 'explosionLarge' : 'explosionMedium', e.x, e.y, 0.8);
          } else {
            const s = e.kind === 'heavyShell' || e.kind === 'bomb' ? 5 : e.kind === 'bullet' ? 0.6 : 2.2;
            fx.splash(_p.set(e.x, 0, e.z), s);
            env.addFoam(e.x, e.z, s * 0.8, 0.6);
            if (this.gate('sp', 0.06)) this.sound('splash', e.x, 0, s > 3 ? 0.9 : 0.5);
          }
          if (big) rig.addShake(0.25 * this.viewFalloff(e.x));
        } else if (e.medium === 'underwater') {
          fx.underwaterBlast(_p, big ? 3 : 1.8);
          env.addFoam(e.x, e.z, big ? 8 : 4, 0.7);
          if (this.gate('iu', 0.08)) this.sound('underwaterBoom', e.x, e.y, 0.9);
          if (big) rig.addShake(0.15 * this.viewFalloff(e.x));
        } else {
          fx.explosion(_p, size === 'small' ? 'medium' : size, 'ground');
          fx.impactSparks(_p, _n.set(-Math.sign(e.x), 0.3, 0.2).normalize(), 1.2);
          if (this.gate('if', 0.05)) this.sound(big ? 'explosionLarge' : 'explosionMedium', e.x, e.y, 0.9);
          if (big) rig.addShake(0.3 * this.viewFalloff(e.x));
        }
        break;
      }
      case 'destroyed': {
        const size = SIZE[e.type];
        _p.set(e.x, e.y + (e.domain === 'surface' ? size.height * 0.35 : 0), e.z);
        const medium = e.domain === 'sub' ? 'underwater' : e.domain === 'air' ? 'air' : 'surface';
        if (this.inView(e.x, 1)) {
          if (medium === 'underwater') {
            fx.underwaterBlast(_p, size.len / 3);
            env.addFoam(e.x, e.z, size.len, 1);
          } else {
            fx.explosion(_p, size.boom, medium);
            fx.flash(_p, 0xffb070, 40 * BOOM_SCALE[size.boom], 18 + size.len * 2, 0.5);
            if (medium === 'surface') {
              fx.splash(_p.set(e.x, 0, e.z), size.len * 0.6);
              env.addFoam(e.x, e.z, size.len * 0.8, 1);
            }
          }
          if (this.gate('d' + size.sound, 0.035)) this.sound(size.sound, e.x, e.y, 1, true);
          rig.addShake((size.boom === 'huge' ? 0.8 : size.boom === 'large' ? 0.45 : 0.2) * this.viewFalloff(e.x));
        }
        break;
      }
      case 'removed': {
        const f = this.unitFx.get(e.unitId);
        if (f) this.stopUnitFx(f);
        this.unitFx.delete(e.unitId);
        this.visuals.delete(e.unitId);
        this.smoothed.delete(e.unitId);
        break;
      }
      case 'fortressHit': {
        if (this.inView(e.x, 1) && this.gate('fh' + e.team, 0.15)) rig.addShake(0.12 * this.viewFalloff(e.x));
        break;
      }
      case 'fortressDestroyed': {
        const anchors = this.d.forts[e.team].collapseAnchors;
        for (let i = 0; i < anchors.length; i++) this.collapse.push({ team: e.team, t: i * 0.35 + Math.random() * 0.2, i });
        rig.panTo(e.team === 0 ? -WORLD.fortressFrontX - 30 : WORLD.fortressFrontX + 30);
        break;
      }
      case 'special': {
        if (e.special === 'sonar') {
          this.sound('sonarPing', e.x, -8, 1, true);
          fx.underwaterBlast(_p.set(e.x, -10, 0), 0.6);
          fx.flash(_p, 0x7ff0ff, 30, 60, 0.6);
        } else if (e.special === 'repair') {
          this.sound('uiUpgrade', rig.x, 0, 0.8, true);
        }
        break;
      }
      case 'warning': {
        if (e.team === 0 && (e.key === 'fortressCritical' || e.key === 'enemyCapital' || e.key === 'overtime' || e.key === 'enemyLastStand') && !this.attract) this.sound('alarm', rig.x, 10, 0.7, true);
        break;
      }
      default:
        break;
    }
  }

  private viewFalloff(x: number): number {
    const d = Math.abs(x - this.d.rig.x) / Math.max(1, this.d.rig.viewWidth);
    return Math.max(0, 1 - d);
  }

  // ───────────────────────────────────────────────────────────── projectiles

  private projectiles(list: readonly ProjectileState[], dt: number): readonly ProjectileState[] {
    if (this.projOffsets.size === 0) return list;
    this.projProxy.length = 0;
    let pi = 0;
    for (const p of list) {
      const off = this.projOffsets.get(p.id);
      if (!off) {
        this.projProxy.push(p);
        continue;
      }
      off.t += dt;
      const k = Math.max(0, 1 - off.t / 0.25);
      if (k <= 0) {
        this.projOffsets.delete(p.id);
        this.projProxy.push(p);
        continue;
      }
      let q = this.projPool[pi];
      if (!q) {
        q = { id: 0, kind: 'bullet', team: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 0, alive: true, targetId: -1 } as ProjectileState;
        this.projPool[pi] = q;
      }
      pi++;
      const w = q as { -readonly [K in keyof ProjectileState]: ProjectileState[K] };
      w.id = p.id;
      w.kind = p.kind;
      w.team = p.team;
      w.vx = p.vx;
      w.vy = p.vy;
      w.vz = p.vz;
      w.age = p.age;
      w.alive = p.alive;
      w.targetId = p.targetId;
      const e = k * k * (3 - 2 * k);
      w.x = p.x + off.ox * e;
      w.y = p.y + off.oy * e;
      w.z = p.z + off.oz * e;
      this.projProxy.push(q);
    }
    // prune offsets of projectiles that no longer exist
    if (this.projOffsets.size > 512) this.projOffsets.clear();
    return this.projProxy;
  }

  // ───────────────────────────────────────────────────────────── fortresses

  private fortress(sim: SimulationView, team: Team, frame: FrameInfo): void {
    const fort = this.d.forts[team];
    const ts = sim.teams[team];
    for (const tur of ts.turrets) {
      if (this.turretActive[team][tur.slot] !== tur.active) {
        this.turretActive[team][tur.slot] = tur.active;
        fort.setTurretActive(tur.slot, tur.active);
      }
      if (tur.active) fort.setTurretAim(tur.slot, tur.aim, tur.fired);
    }
    const dmg = ts.fortressMaxHp > 0 ? 1 - Math.max(0, ts.fortressHp) / ts.fortressMaxHp : 0;
    if (Math.abs(dmg - this.fortDamage[team]) > 0.004) {
      this.fortDamage[team] = dmg;
      fort.setDamage(dmg);
    }
    // fires grow with damage
    const anchors = fort.damageAnchors;
    const want = Math.min(anchors.length, Math.floor(dmg * anchors.length * 0.9));
    const fires = this.fortFires[team];
    while (fires.length < want) {
      const a = anchors[fires.length];
      fires.push(this.d.fx.createEmitter(fires.length % 3 === 2 ? 'blackSmoke' : 'fire', a, 1.4));
    }
    fort.update(frame);
  }

  private runCollapse(dt: number): void {
    for (let i = this.collapse.length - 1; i >= 0; i--) {
      const c = this.collapse[i];
      c.t -= dt;
      if (c.t > 0) continue;
      const a = this.d.forts[c.team].collapseAnchors[c.i];
      if (a) {
        this.d.fx.explosion(a, c.i % 3 === 0 ? 'huge' : 'large', 'ground');
        this.d.fx.flash(a, 0xffa060, 220, 90, 0.8);
        this.sound(c.i % 2 ? 'explosionHuge' : 'explosionLarge', a.x, a.y, 1);
        this.d.rig.addShake(0.6);
        if (c.i % 2 === 0) this.fortFires[c.team].push(this.d.fx.createEmitter('blackSmoke', a, 2.2));
      }
      this.collapse.splice(i, 1);
    }
  }

  // ───────────────────────────────────────────────────────────── bars

  private healthBars(sim: SimulationView, mode: Settings['healthBars']): void {
    this.bars.length = 0;
    if (mode !== 'never' && !this.attract) {
      let bi = 0;
      for (const u of sim.units) {
        if (!u.alive) continue;
        if (mode === 'damaged' && u.hp >= u.maxHp - 0.01) continue;
        const v = this.visuals.get(u.id);
        if (!v) continue;
        const size = SIZE[u.type];
        let b = this.barPool[bi];
        if (!b) {
          b = { x: 0, y: 0, z: 0, frac: 1, team: 0, width: 4 };
          this.barPool[bi] = b;
        }
        bi++;
        b.x = v.position.x;
        b.y = v.position.y + (u.domain === 'sub' ? size.height + 1.2 : size.height + 1.6);
        b.z = v.position.z;
        b.frac = Math.max(0, u.hp / u.maxHp);
        b.team = u.team;
        b.width = size.bar;
        this.bars.push(b);
      }
    }
    this.d.fx.renderBars(this.bars);
  }
}

export function domainOf(type: UnitTypeId): Domain {
  return type === 'attackSub' || type === 'missileSub'
    ? 'sub'
    : type === 'helicopter' || type === 'fighter' || type === 'patrolPlane' || type === 'bomber' || type === 'drone'
      ? 'air'
      : 'surface';
}
