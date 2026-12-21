/**
 * ModelAssembler: builds a ModelDesc (see src/render/contracts.ts) from nodes whose geometry is drawn with
 * one MeshBuilder per material key. All builders of a node share the node's transform stack (`NodeCtx`),
 * so composite helpers can mix materials in one local frame.
 *
 *   const A = new ModelAssembler('destroyer', lod);
 *   const hull = A.node('hull', -1, 'static', [0, 0, 0]);
 *   prism(hull.m('super'), …);                 // draw with material 'super' in hull-local space
 *   const yaw = A.node('gun.yaw', hull.index, 'yaw', [6, 1.2, 0], { mount: 0 });
 *   A.muzzle(0, rec, [1.6, 0, 0], [1, 0, 0]);  // locator in the current frame of `rec`
 *   return A.build();
 */
import * as THREE from 'three';
import type { LocatorDesc, MaterialKey, ModelDesc, ModelNodeDesc } from '../../contracts';
import type { UnitTypeId } from '../../../game/ids';
import { MOUNTS } from '../../../game/mounts';
import { MeshBuilder, Xform } from './builder';
import { Detail, type Lod } from './lod';

export type NodeKind = ModelNodeDesc['kind'];

export interface NodeOptions {
  rotation?: [number, number, number];
  mount?: number;
  axis?: [number, number, number];
  spinSpeed?: number;
}

/** Drawing context of one node: shared transform + one MeshBuilder per material. */
export class NodeCtx {
  readonly xf = new Xform();
  readonly mats = new Map<MaterialKey, MeshBuilder>();
  constructor(
    readonly asm: ModelAssembler,
    readonly index: number,
  ) {}
  /** Builder for a material key (created on first use). */
  m(key: MaterialKey): MeshBuilder {
    let b = this.mats.get(key);
    if (!b) {
      b = new MeshBuilder(this.xf);
      this.mats.set(key, b);
    }
    return b;
  }
  push(): this {
    this.xf.push();
    return this;
  }
  pop(): this {
    this.xf.pop();
    return this;
  }
  translate(x: number, y: number, z: number): this {
    this.xf.translate(x, y, z);
    return this;
  }
  rotX(a: number): this {
    this.xf.rotX(a);
    return this;
  }
  rotY(a: number): this {
    this.xf.rotY(a);
    return this;
  }
  rotZ(a: number): this {
    this.xf.rotZ(a);
    return this;
  }
  scale(x: number, y: number, z: number): this {
    this.xf.scale(x, y, z);
    return this;
  }
  /** Run fn twice: as drawn and mirrored across z = 0 (port/starboard symmetry). */
  mirrorZ(fn: (side: 1 | -1) => void): void {
    fn(1);
    this.xf.push();
    this.xf.scale(1, 1, -1);
    fn(-1);
    this.xf.pop();
  }
  /** Current-frame point → node space. */
  at(x: number, y: number, z: number): [number, number, number] {
    const o = this.xf.point(x, y, z);
    return [o[0], o[1], o[2]];
  }
  dirAt(x: number, y: number, z: number): [number, number, number] {
    const o = this.xf.dir(x, y, z);
    return [o[0], o[1], o[2]];
  }
}

interface NodeRec {
  name: string;
  parent: number;
  kind: NodeKind;
  position: [number, number, number];
  opts: NodeOptions;
  ctx: NodeCtx;
}

export class ModelAssembler {
  readonly D: Detail;
  readonly nodes: NodeRec[] = [];
  readonly muzzles: LocatorDesc[][];
  readonly exhausts: LocatorDesc[] = [];
  readonly fires: LocatorDesc[] = [];
  readonly rotors: { node: number; radius: number }[] = [];
  wake?: LocatorDesc;
  bow?: LocatorDesc;

  constructor(
    readonly id: UnitTypeId,
    readonly lod: Lod,
  ) {
    this.D = new Detail(lod);
    this.muzzles = MOUNTS[id].map(() => []);
  }

  node(name: string, parent: number, kind: NodeKind, position: [number, number, number], opts: NodeOptions = {}): NodeCtx {
    if (parent >= this.nodes.length) throw new Error(`node ${name}: parent ${parent} not created yet`);
    const ctx = new NodeCtx(this, this.nodes.length);
    this.nodes.push({ name, parent, kind, position, opts, ctx });
    return ctx;
  }

  private loc(ctx: NodeCtx, p: number[], d?: number[]): LocatorDesc {
    const L: LocatorDesc = { node: ctx.index, position: ctx.at(p[0], p[1], p[2]) };
    if (d) {
      const v = ctx.dirAt(d[0], d[1], d[2]);
      const l = Math.hypot(v[0], v[1], v[2]) || 1;
      L.direction = [v[0] / l, v[1] / l, v[2] / l];
    }
    return L;
  }
  /** Muzzle locator for weapon mount `mount` (position/direction in the current frame of ctx). */
  muzzle(mount: number, ctx: NodeCtx, p: number[], d: number[]): void {
    const list = this.muzzles[mount];
    if (!list) throw new Error(`${this.id}: mount ${mount} not in MOUNTS`);
    list.push(this.loc(ctx, p, d));
  }
  exhaust(ctx: NodeCtx, p: number[], d: number[] = [0, 1, 0]): void {
    this.exhausts.push(this.loc(ctx, p, d));
  }
  fire(ctx: NodeCtx, p: number[]): void {
    this.fires.push(this.loc(ctx, p));
  }
  setWake(ctx: NodeCtx, p: number[], d: number[] = [-1, 0, 0]): void {
    this.wake = this.loc(ctx, p, d);
  }
  setBow(ctx: NodeCtx, p: number[], d: number[] = [1, 0, 0]): void {
    this.bow = this.loc(ctx, p, d);
  }
  rotor(ctx: NodeCtx, radius: number): void {
    this.rotors.push({ node: ctx.index, radius });
  }

  /** World (model-space) rest matrices of every node. */
  restMatrices(): THREE.Matrix4[] {
    const out: THREE.Matrix4[] = [];
    const e = new THREE.Euler();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3(1, 1, 1);
    const p = new THREE.Vector3();
    for (const n of this.nodes) {
      const r = n.opts.rotation ?? [0, 0, 0];
      e.set(r[0], r[1], r[2], 'XYZ');
      q.setFromEuler(e);
      p.set(n.position[0], n.position[1], n.position[2]);
      const local = new THREE.Matrix4().compose(p, q, s);
      out.push(n.parent >= 0 ? out[n.parent].clone().multiply(local) : local);
    }
    return out;
  }

  build(): ModelDesc {
    const mats = this.restMatrices();
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    let triangles = 0;
    const nodes: ModelNodeDesc[] = this.nodes.map((n, ni) => {
      const parts: ModelNodeDesc['parts'] = [];
      for (const [key, b] of n.ctx.mats) {
        if (b.ic === 0) continue;
        triangles += b.ic / 3;
        const P = b.p;
        const M = mats[ni];
        for (let k = 0; k < b.vc; k++) {
          v.set(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]).applyMatrix4(M);
          box.expandByPoint(v);
        }
        parts.push({ geometry: b.geometry(), material: key });
      }
      const d: ModelNodeDesc = { name: n.name, parent: n.parent, position: n.position, kind: n.kind, parts };
      if (n.opts.rotation) d.rotation = n.opts.rotation;
      if (n.opts.mount !== undefined) d.mount = n.opts.mount;
      if (n.opts.axis) d.axis = n.opts.axis;
      if (n.opts.spinSpeed !== undefined) d.spinSpeed = n.opts.spinSpeed;
      return d;
    });
    if (box.isEmpty()) box.set(new THREE.Vector3(), new THREE.Vector3());
    const desc: ModelDesc = {
      id: this.id,
      lod: this.lod,
      nodes,
      muzzles: this.muzzles,
      exhausts: this.exhausts,
      fires: this.fires,
      bounds: {
        length: box.max.x - box.min.x,
        beam: box.max.z - box.min.z,
        height: Math.max(0, box.max.y),
        draft: Math.max(0, -box.min.y),
      },
      triangles,
    };
    if (this.wake) desc.wake = this.wake;
    if (this.bow) desc.bow = this.bow;
    if (this.rotors.length) desc.rotors = this.rotors;
    return desc;
  }
}

/**
 * Check a descriptor against the contracts (mount muzzle counts, turret nodes, attribute layout).
 * Returns a list of problems (empty = valid). Used by the sandbox and tests.
 */
export function validateModel(desc: ModelDesc): string[] {
  const errs: string[] = [];
  const mounts = MOUNTS[desc.id];
  mounts.forEach((spec, i) => {
    const got = desc.muzzles[i]?.length ?? 0;
    if (got !== spec.muzzles) errs.push(`mount ${i} (${spec.kind}) has ${got} muzzles, expected ${spec.muzzles}`);
    if (spec.kind === 'turret') {
      const yaw = desc.nodes.some((n) => n.kind === 'yaw' && n.mount === i);
      const pitch = desc.nodes.some((n) => n.kind === 'pitch' && n.mount === i);
      if (!yaw || !pitch) errs.push(`turret mount ${i} lacks ${!yaw ? 'yaw' : ''} ${!pitch ? 'pitch' : ''} node`);
    }
  });
  if (desc.muzzles.length !== mounts.length) errs.push(`muzzles has ${desc.muzzles.length} mounts, expected ${mounts.length}`);
  desc.nodes.forEach((n, i) => {
    if (n.parent >= i) errs.push(`node ${n.name}: parent ${n.parent} not before child`);
    for (const p of n.parts) {
      const names = Object.keys(p.geometry.attributes).sort().join(',');
      if (names !== 'normal,position,uv') errs.push(`node ${n.name}: attributes ${names}`);
      if (!p.geometry.index) errs.push(`node ${n.name}: not indexed`);
    }
  });
  const locs = [...desc.muzzles.flat(), ...desc.exhausts, ...desc.fires];
  if (desc.wake) locs.push(desc.wake);
  if (desc.bow) locs.push(desc.bow);
  for (const l of locs) if (l.node < 0 || l.node >= desc.nodes.length) errs.push(`locator on missing node ${l.node}`);
  if (desc.fires.length < 3 || desc.fires.length > 8) errs.push(`fires: ${desc.fires.length} (want 3–8)`);
  return errs;
}
