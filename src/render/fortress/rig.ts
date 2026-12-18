/**
 * Skinned rig shared by every moving part of a fortress (turrets, radar antenna, lighthouse optic…).
 * One SkinnedMesh per rig material, all bound to ONE skeleton: a handful of draw calls for all
 * turrets, while every part still moves independently through its bone (yaw, pitch, recoil, spin,
 * hiding = scaling the base bone to ~0). Geometry is authored in each bone's rest frame.
 */
import { Bone, BufferAttribute, BufferGeometry, Material, Matrix4, Skeleton, SkinnedMesh, Uint16BufferAttribute } from '../../gpu';
import { Batch, type AddOpts } from './geom';
import type { MatKey } from './matset';

export type RigKey = 'rigPaint' | 'rigSteel' | 'rigPlain';
export const RIG_KEYS: RigKey[] = ['rigPaint', 'rigSteel', 'rigPlain'];

const _m = new Matrix4();

export class Rig {
  readonly root = new Bone();
  readonly bones: Bone[] = [];
  readonly batches: Record<RigKey, Batch>;
  private dirty = true;

  constructor() {
    this.root.name = 'fortress.rig';
    this.bones.push(this.root);
    const ex = [
      { name: 'skinIndex', size: 4, def: [0, 0, 0, 0] },
      { name: 'skinWeight', size: 4, def: [1, 0, 0, 0] },
    ];
    this.batches = { rigPaint: new Batch(ex), rigSteel: new Batch(ex), rigPlain: new Batch(ex) };
  }

  /** New bone under `parent` (index), local rest position + optional Y rotation. Returns its index. */
  bone(parent: number, x: number, y: number, z: number, ry = 0): number {
    const b = new Bone();
    b.position.set(x, y, z);
    b.rotation.y = ry;
    this.bones[parent].add(b);
    this.bones.push(b);
    this.dirty = true;
    return this.bones.length - 1;
  }

  restWorld(i: number): Matrix4 {
    if (this.dirty) {
      this.root.updateMatrixWorld(true);
      this.dirty = false;
    }
    return this.bones[i].matrixWorld;
  }

  /** Add geometry expressed in bone `bi`'s rest frame (optionally transformed by `local`). */
  add(key: RigKey, bi: number, geo: BufferGeometry, local: Matrix4 | null, o: AddOpts = {}): void {
    _m.copy(this.restWorld(bi));
    if (local) _m.multiply(local);
    this.batches[key].add(geo, _m, { ...o, extra: { skinIndex: [bi, 0, 0, 0], skinWeight: [1, 0, 0, 0] } });
  }

  get triangles(): number {
    let t = 0;
    for (const k of RIG_KEYS) t += this.batches[k].triangleCount;
    return t;
  }

  /**
   * Build the skinned meshes (all sharing one skeleton; 'attached' bind with an identity bind matrix: the
   * geometry is in rest world space and every vertex follows bone.matrixWorld × boneInverse). The renderer
   * writes the bone matrices into the mesh's instance block, so the shadow pass (same material program,
   * SHADOW_PASS variant) poses the parts identically. The root bone must be added to the scene graph by
   * the caller.
   */
  build(get: (k: MatKey) => Material): SkinnedMesh[] {
    this.root.updateMatrixWorld(true);
    const skeleton = new Skeleton(this.bones);
    const out: SkinnedMesh[] = [];
    for (const k of RIG_KEYS) {
      const g = this.batches[k].build();
      if (!g) continue;
      const si = g.getAttribute('skinIndex') as BufferAttribute;
      g.setAttribute('skinIndex', new Uint16BufferAttribute(Uint16Array.from(si.array as Float32Array), 4));
      const mesh = new SkinnedMesh(g, get(k));
      mesh.name = 'fortress.' + k;
      mesh.bind(skeleton, new Matrix4());
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      out.push(mesh);
    }
    return out;
  }
}
