/**
 * Projectile visuals: smooth lathe-turned instanced bodies (one InstancedMesh per body type, shared
 * PBR StandardMaterials — the engine applies sun, IBL, point-light flashes and the env fog/underwater optics), HDR tracer / motor sprites in the shared sprite batch, and a trail emitter
 * per projectile id (created on first sight, stopped the first frame the id is missing).
 * No allocations per frame (records are pooled; matrices are written straight into the instance buffers).
 */
import {
  BoxGeometry,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  LatheGeometry,
  Shape,
  StandardMaterial,
  TorusGeometry,
  Vector2,
  Vector3,
  mergeGeometries,
} from '../../gpu';
import type { Material } from '../../gpu';
import type { FrameInfo, ProjectileKind } from '../contracts';
import type { ProjectileState } from '../../game/types';
import { FRAME } from './atlas';
import type { FxEmitter, TrailKind } from './emitters';
import type { SpriteBatch } from './sprites';
import { SF } from './sprites';

type BodyId = 'missile' | 'sam' | 'cruise' | 'rocket' | 'torpedo' | 'bomb' | 'charge';

const BODY_OF: Record<ProjectileKind, BodyId | null> = {
  bullet: null,
  shell: null,
  heavyShell: null,
  rocket: 'rocket',
  missile: 'missile',
  sam: 'sam',
  cruiseMissile: 'cruise',
  torpedo: 'torpedo',
  bomb: 'bomb',
  depthCharge: 'charge',
};

const TRAIL_OF: Record<ProjectileKind, TrailKind | null> = {
  bullet: null,
  shell: null,
  heavyShell: 'shellSmoke',
  rocket: 'rocketTrail',
  missile: 'missileSmoke',
  sam: 'samTrail',
  cruiseMissile: 'cruiseTrail',
  torpedo: 'torpedoTrail',
  bomb: null,
  depthCharge: 'sinkBubbles',
};

const TRAIL_SCALE: Record<ProjectileKind, number> = {
  bullet: 1, shell: 1, heavyShell: 1, rocket: 0.8, missile: 1, sam: 0.75, cruiseMissile: 1.15, torpedo: 1, bomb: 1, depthCharge: 0.5,
};

// ─────────────────────────────────────────────────────────────── geometry (built once)

/** Lathe a radius profile [(x, r)...] (x along the body axis, nose toward +X). */
function lathe(profile: number[], segs = 20): BufferGeometry {
  const pts: Vector2[] = [];
  for (let i = 0; i < profile.length; i += 2) pts.push(new Vector2(Math.max(1e-4, profile[i + 1]), profile[i]));
  const g = new LatheGeometry(pts, segs);
  g.rotateZ(-Math.PI / 2); // lathe axis Y → +X
  return g;
}

/** Cruciform / planar fins: thin bevel-less plates (tiny on screen). */
function fins(x0: number, x1: number, r: number, span: number, thick: number, count: number, roll = Math.PI / 4, sweep = 0.6): BufferGeometry[] {
  const out: BufferGeometry[] = [];
  const len = x1 - x0;
  for (let i = 0; i < count; i++) {
    // trapezoid: root chord len, tip chord len·(1−sweep)
    const shape = new Shape();
    shape.moveTo(0, 0);
    shape.lineTo(len, 0);
    shape.lineTo(len, span * 0.25);
    shape.lineTo(len * sweep, span);
    shape.lineTo(len * (sweep - 0.25), span);
    shape.closePath();
    const g = new ExtrudeGeometry(shape, { depth: thick, bevelEnabled: false, curveSegments: 1 });
    g.translate(x0, r * 0.9, -thick / 2);
    g.rotateX(roll + (i * Math.PI * 2) / count);
    out.push(g);
  }
  return out;
}

function merge(parts: BufferGeometry[]): BufferGeometry {
  const clean = parts.map((g) => {
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
    return g.index ? g.toNonIndexed() : g;
  });
  const m = mergeGeometries(clean, false);
  for (const g of parts) g.dispose();
  for (const g of clean) g.dispose();
  if (!m) throw new Error('fx: projectile geometry merge failed');
  m.computeBoundingSphere();
  return m;
}

function buildBodies(): Record<BodyId, BufferGeometry> {
  // anti-ship missile: 1.25 long, ogive nose, mid wings + tail fins
  const missile = merge([
    lathe([-0.62, 0.0, -0.62, 0.035, -0.6, 0.048, -0.5, 0.052, 0.3, 0.052, 0.42, 0.047, 0.52, 0.033, 0.59, 0.015, 0.62, 0.0]),
    ...fins(-0.58, -0.36, 0.05, 0.11, 0.008, 4),
    ...fins(-0.05, 0.12, 0.05, 0.06, 0.006, 4),
  ]);
  // SAM: slim, long, small strakes
  const sam = merge([
    lathe([-0.5, 0.0, -0.5, 0.026, -0.46, 0.033, 0.34, 0.033, 0.44, 0.024, 0.5, 0.004, 0.51, 0.0], 16),
    ...fins(-0.48, -0.32, 0.032, 0.075, 0.006, 4),
    ...fins(0.12, 0.24, 0.032, 0.035, 0.005, 4),
  ]);
  // cruise missile: bigger body, straight wings, ventral intake bump
  const cruise = merge([
    lathe([-0.82, 0.0, -0.82, 0.05, -0.78, 0.068, -0.6, 0.074, 0.55, 0.074, 0.7, 0.06, 0.79, 0.032, 0.83, 0.0]),
    ...fins(-0.12, 0.08, 0.07, 0.34, 0.01, 2, Math.PI / 2, 0.75),
    ...fins(-0.8, -0.6, 0.07, 0.14, 0.008, 3, 0, 0.6),
  ]);
  // unguided rocket
  const rocket = merge([
    lathe([-0.3, 0.0, -0.3, 0.024, -0.27, 0.028, 0.18, 0.028, 0.25, 0.018, 0.3, 0.0], 14),
    ...fins(-0.29, -0.2, 0.026, 0.05, 0.005, 4),
  ]);
  // torpedo: rounded nose, long parallel body, tapered tail cone, cruciform fins and a 5-blade prop
  const torpedoParts = [
    lathe([-0.66, 0.0, -0.66, 0.012, -0.6, 0.026, -0.42, 0.058, -0.3, 0.066, 0.52, 0.066, 0.6, 0.058, 0.65, 0.04, 0.675, 0.016, 0.68, 0.0], 22),
    ...fins(-0.6, -0.48, 0.04, 0.06, 0.006, 4, 0, 0.7),
  ];
  for (let i = 0; i < 5; i++) {
    const b = new BoxGeometry(0.012, 0.075, 0.022);
    b.translate(-0.69, 0.035, 0);
    b.rotateX((i * Math.PI * 2) / 5);
    torpedoParts.push(b);
  }
  const torpedo = merge(torpedoParts);
  // free-fall bomb: teardrop + box tail with ring
  const bombParts = [
    lathe([-0.42, 0.0, -0.42, 0.03, -0.3, 0.055, -0.1, 0.082, 0.15, 0.085, 0.3, 0.07, 0.38, 0.04, 0.42, 0.0], 20),
    ...fins(-0.44, -0.26, 0.03, 0.09, 0.006, 4, Math.PI / 4, 0.2),
  ];
  const ring = new TorusGeometry(0.1, 0.006, 6, 20);
  ring.rotateY(Math.PI / 2);
  ring.translate(-0.4, 0, 0);
  bombParts.push(ring);
  const bomb = merge(bombParts);
  // depth charge: banded barrel (axis along X so it tumbles end over end)
  const charge = merge([
    lathe([-0.2, 0.0, -0.2, 0.1, -0.19, 0.12, -0.16, 0.122, -0.14, 0.114, 0.14, 0.114, 0.16, 0.122, 0.19, 0.12, 0.2, 0.1, 0.2, 0.0], 20),
  ]);
  return { missile, sam, cruise, rocket, torpedo, bomb, charge };
}

const BODY_COLOR: Record<BodyId, [number, number, number, number, number]> = {
  // rgb (linear-ish sRGB hex components), roughness, metalness
  missile: [0.82, 0.83, 0.82, 0.42, 0.15],
  sam: [0.9, 0.9, 0.88, 0.38, 0.1],
  cruise: [0.6, 0.63, 0.64, 0.45, 0.25],
  rocket: [0.7, 0.68, 0.6, 0.5, 0.2],
  torpedo: [0.16, 0.18, 0.19, 0.45, 0.35],
  bomb: [0.28, 0.3, 0.25, 0.55, 0.2],
  charge: [0.22, 0.24, 0.24, 0.6, 0.4],
};

/** Visual length exaggeration (bodies are ~2× real so they read at game zoom). */
const BODY_SCALE: Record<BodyId, number> = { missile: 1, sam: 1, cruise: 1, rocket: 1.1, torpedo: 1, bomb: 1, charge: 1 };

const BODY_IDS: BodyId[] = ['missile', 'sam', 'cruise', 'rocket', 'torpedo', 'bomb', 'charge'];

interface TrailRec {
  id: number;
  stamp: number;
  em: FxEmitter | null;
  /** Last good direction (unit). */
  dx: number;
  dy: number;
  dz: number;
}

const _v = new Vector3();

export class ProjectileRenderer {
  readonly group = new Group();
  private meshes = new Map<BodyId, InstancedMesh>();
  private meshList: InstancedMesh[] = [];
  private counts: Record<BodyId, number> = { missile: 0, sam: 0, cruise: 0, rocket: 0, torpedo: 0, bomb: 0, charge: 0 };
  private geos: BufferGeometry[] = [];
  private mats: Material[] = [];
  private recs = new Map<number, TrailRec>();
  private recList: TrailRec[] = [];
  private free: TrailRec[] = [];
  private stamp = 0;
  /** Max instances per body type. */
  private cap = 256;

  constructor(
    private readonly sprites: SpriteBatch,
    private readonly makeTrail: (kind: TrailKind, x: number, y: number, z: number, scale: number) => FxEmitter | null,
  ) {
    this.group.name = 'fx.projectiles';
    const geos = buildBodies();
    for (const id of BODY_IDS) {
      const c = BODY_COLOR[id];
      const mat = new StandardMaterial({ name: 'fx.proj.' + id, color: new Color(c[0], c[1], c[2]), roughness: c[3], metalness: c[4], envMapIntensity: 1 });
      const mesh = new InstancedMesh(geos[id], mat, this.cap);
      mesh.name = 'fx.proj.' + id;
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.matrixAutoUpdate = false;
      this.meshes.set(id, mesh);
      this.meshList.push(mesh);
      this.group.add(mesh);
      this.geos.push(geos[id]);
      this.mats.push(mat);
    }
  }

  materials(): Material[] {
    return this.mats;
  }

  /** Live trail records (diagnostics). */
  get trails(): number {
    return this.recList.length;
  }

  render(list: readonly ProjectileState[], frame: FrameInfo): void {
    const stamp = ++this.stamp;
    for (const id of BODY_IDS) this.counts[id] = 0;
    const sb = this.sprites;
    const t = frame.time;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.alive) continue;
      const kind = p.kind;
      // direction (keep the last good one when the projectile is momentarily still)
      let rec = this.recs.get(p.id);
      const sp = Math.hypot(p.vx, p.vy, p.vz);
      let dx: number;
      let dy: number;
      let dz: number;
      if (sp > 1e-3) {
        dx = p.vx / sp;
        dy = p.vy / sp;
        dz = p.vz / sp;
      } else if (rec) {
        dx = rec.dx;
        dy = rec.dy;
        dz = rec.dz;
      } else {
        dx = p.team === 0 ? 1 : -1;
        dy = 0;
        dz = 0;
      }
      if (!rec) {
        rec = this.free.pop() ?? { id: 0, stamp: 0, em: null, dx: 1, dy: 0, dz: 0 };
        rec.id = p.id;
        rec.em = null;
        const tk = TRAIL_OF[kind];
        if (tk) rec.em = this.makeTrail(tk, p.x, p.y, p.z, TRAIL_SCALE[kind]);
        this.recs.set(p.id, rec);
        this.recList.push(rec);
      }
      rec.stamp = stamp;
      rec.dx = dx;
      rec.dy = dy;
      rec.dz = dz;
      if (rec.em) {
        _v.set(p.x, p.y, p.z);
        rec.em.setPosition(_v);
        _v.set(dx, dy, dz);
        rec.em.setDirection(_v);
        _v.set(p.vx, p.vy, p.vz);
        rec.em.setVelocity(_v);
      }

      // bodies
      const body = BODY_OF[kind];
      if (body) {
        let roll = 0;
        let ax = dx;
        let ay = dy;
        let az = dz;
        if (body === 'torpedo') roll = p.age * 22; // prop spin (axisymmetric hull: the blades turn)
        else if (body === 'missile' || body === 'sam' || body === 'rocket') roll = p.age * 3;
        else if (body === 'charge') {
          // tumbling barrel (end over end while airborne, slower once sinking)
          const a = p.age * (p.y > 0 ? 7 : 2.2) + p.id;
          ax = Math.cos(a);
          ay = Math.sin(a);
          az = 0;
        }
        this.writeInstance(body, p.x, p.y, p.z, ax, ay, az, roll, BODY_SCALE[body]);
      }

      // sprites
      const team0 = p.team === 0;
      switch (kind) {
        case 'bullet': {
          const L = Math.min(sp * 0.032, 6.5);
          // core streak + soft halo; slightly different phosphor per side
          sb.add(p.x, p.y, p.z, 0.1, dx * L, dy * L, dz * L, 0.7, 1, team0 ? 0.62 : 0.42, team0 ? 0.28 : 0.16, 0, FRAME.spark, SF.EMISSIVE | SF.HEAD | SF.ABOVE, 9, 0);
          sb.add(p.x, p.y, p.z, 0.32, dx * L * 0.8, dy * L * 0.8, dz * L * 0.8, 0.8, 1, team0 ? 0.5 : 0.35, team0 ? 0.2 : 0.1, 0, FRAME.spark, SF.EMISSIVE | SF.HEAD | SF.ABOVE, 1.2, 0);
          break;
        }
        case 'shell':
        case 'heavyShell': {
          const heavy = kind === 'heavyShell';
          const L = Math.min(sp * (heavy ? 0.04 : 0.035), heavy ? 4 : 2.6);
          const w = heavy ? 0.13 : 0.085;
          sb.add(p.x, p.y, p.z, w, dx * L, dy * L, dz * L, 0.75, 1, 0.72, 0.42, 0, FRAME.spark, SF.EMISSIVE | SF.HEAD | SF.ABOVE, heavy ? 12 : 10, 0);
          sb.add(p.x, p.y, p.z, heavy ? 0.6 : 0.36, 0, 0, 0, 1, 1, 0.55, 0.25, 0, FRAME.glow, SF.EMISSIVE | SF.ABOVE, heavy ? 1.6 : 1.1, 0);
          break;
        }
        case 'rocket':
        case 'missile':
        case 'sam':
        case 'cruiseMissile': {
          const k = kind === 'rocket' ? 0.55 : kind === 'sam' ? 0.6 : kind === 'cruiseMissile' ? 1.0 : 0.8;
          const tailOff = kind === 'rocket' ? 0.33 : kind === 'sam' ? 0.52 : kind === 'cruiseMissile' ? 0.85 : 0.64;
          const tx = p.x - dx * tailOff;
          const ty = p.y - dy * tailOff;
          const tz = p.z - dz * tailOff;
          const fl = 0.85 + 0.15 * Math.sin(t * 61 + p.id * 1.7) * Math.sin(t * 23 + p.id);
          const L = (kind === 'sam' ? 1.5 : 1.1) * k * fl;
          sb.add(tx, ty, tz, 0.16 * k, -dx * L, -dy * L, -dz * L, 0.85, 1, 1, 1, 0, FRAME.muzzle, SF.FIRE | SF.BASE | SF.ABOVE, kind === 'sam' ? 2900 : 2600, 0);
          sb.add(tx, ty, tz, 0.22 * k, 0, 0, 0, 1, 1, 0.9, 0.75, 0, FRAME.core, SF.EMISSIVE | SF.ABOVE, (kind === 'sam' ? 18 : 12) * fl, p.id);
          sb.add(tx, ty, tz, 1.1 * k, 0, 0, 0, 1, 1, 0.55, 0.26, 0, FRAME.glow, SF.EMISSIVE | SF.ABOVE, 1.5 * fl, 0);
          break;
        }
        default:
          break;
      }
    }
    // finalize instance buffers
    for (const id of BODY_IDS) {
      const m = this.meshes.get(id) as InstancedMesh;
      const n = this.counts[id];
      m.count = n;
      if (n > 0) {
        m.instanceMatrix.clearUpdateRanges();
        m.instanceMatrix.addUpdateRange(0, n * 16);
        m.instanceMatrix.needsUpdate = true;
      }
    }
    // stop trails of projectiles that disappeared
    const recs = this.recList;
    for (let i = recs.length - 1; i >= 0; i--) {
      const r = recs[i];
      if (r.stamp === stamp) continue;
      r.em?.stop();
      r.em = null;
      this.recs.delete(r.id);
      recs[i] = recs[recs.length - 1];
      recs.pop();
      this.free.push(r);
    }
  }

  private writeInstance(body: BodyId, x: number, y: number, z: number, dx: number, dy: number, dz: number, roll: number, s: number): void {
    const n = this.counts[body];
    if (n >= this.cap) return;
    this.counts[body] = n + 1;
    const m = this.meshes.get(body) as InstancedMesh;
    const a = m.instanceMatrix.array as Float32Array;
    // basis: X = dir, Y = up projected ⟂ X, Z = X × Y, then roll about X
    let ux = 0;
    let uy = 1;
    let uz = 0;
    if (Math.abs(dy) > 0.98) {
      uy = 0;
      uz = 1;
    }
    const d = ux * dx + uy * dy + uz * dz;
    let yx = ux - dx * d;
    let yy = uy - dy * d;
    let yz = uz - dz * d;
    const yl = Math.hypot(yx, yy, yz) || 1;
    yx /= yl;
    yy /= yl;
    yz /= yl;
    let zx = dy * yz - dz * yy;
    let zy = dz * yx - dx * yz;
    let zz = dx * yy - dy * yx;
    if (roll !== 0) {
      const c = Math.cos(roll);
      const sn = Math.sin(roll);
      const ryx = yx * c + zx * sn;
      const ryy = yy * c + zy * sn;
      const ryz = yz * c + zz * sn;
      zx = zx * c - yx * sn;
      zy = zy * c - yy * sn;
      zz = zz * c - yz * sn;
      yx = ryx;
      yy = ryy;
      yz = ryz;
    }
    const o = n * 16;
    a[o] = dx * s;
    a[o + 1] = dy * s;
    a[o + 2] = dz * s;
    a[o + 3] = 0;
    a[o + 4] = yx * s;
    a[o + 5] = yy * s;
    a[o + 6] = yz * s;
    a[o + 7] = 0;
    a[o + 8] = zx * s;
    a[o + 9] = zy * s;
    a[o + 10] = zz * s;
    a[o + 11] = 0;
    a[o + 12] = x;
    a[o + 13] = y;
    a[o + 14] = z;
    a[o + 15] = 1;
  }

  /** Draw one zero-scale instance per body until the next render() (pipeline warm-up via renderer.compile). */
  warmup(): void {
    for (const m of this.meshList) {
      if (m.count > 0) continue;
      (m.instanceMatrix.array as Float32Array).fill(0, 0, 16);
      m.count = 1;
    }
  }

  /** Stop every trail (world reset). */
  clear(): void {
    for (const r of this.recList) {
      r.em?.stop();
      r.em = null;
      this.recs.delete(r.id);
      this.free.push(r);
    }
    this.recList.length = 0;
    for (const m of this.meshList) m.count = 0;
  }

  dispose(): void {
    this.clear();
    for (const g of this.geos) g.dispose();
    for (const m of this.mats) m.dispose();
    for (const m of this.meshList) m.dispose();
    this.group.removeFromParent();
  }
}
