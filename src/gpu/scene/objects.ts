import { DynamicDrawUsage } from '../constants';
import { generateUUID } from '../math/MathUtils';
import { Box3 } from '../math/Box3';
import { Sphere } from '../math/Sphere';
import { Vector3 } from '../math/Vector3';
import { Vector4 } from '../math/Vector4';
import { Matrix4 } from '../math/Matrix4';
import type { Color } from '../math/Color';
import { EventDispatcher } from '../core/EventDispatcher';
import type { Material } from '../materials/Material';
import { InstancedBufferAttribute, type BufferAttribute } from '../geometry/BufferAttribute';
import { BufferGeometry } from '../geometry/BufferGeometry';
import { Object3D } from './Object3D';

/** Plain grouping node. */
export class Group extends Object3D {
  declare readonly isGroup: true;
  constructor() {
    super();
    this.type = 'Group';
  }
}
(Group.prototype as { isGroup: boolean }).isGroup = true;

let _defaultMaterialFactory: (() => Material) | null = null;
/**
 * Material given to meshes constructed without one (three uses MeshBasicMaterial). The scene layer does not
 * depend on concrete materials, so the materials module registers this; until then such meshes get `null`.
 */
export function setDefaultMeshMaterialFactory(factory: (() => Material) | null): void {
  _defaultMaterialFactory = factory;
}

/** Triangle mesh. With a material array, `geometry.groups` select the material per index range. */
export class Mesh<
  TGeometry extends BufferGeometry = BufferGeometry,
  TMaterial extends Material | Material[] = Material | Material[],
> extends Object3D {
  declare readonly isMesh: true;
  geometry: TGeometry;
  material: TMaterial;
  /** Instance count drawn (1 for plain meshes; InstancedMesh overrides). */
  count = 1;

  constructor(geometry?: TGeometry, material?: TMaterial) {
    super();
    this.type = 'Mesh';
    this.geometry = geometry ?? (new BufferGeometry() as TGeometry);
    this.material = material ?? ((_defaultMaterialFactory ? _defaultMaterialFactory() : null) as unknown as TMaterial);
  }
  /** Object-space position of vertex `index` (no morph targets). */
  getVertexPosition(index: number, target: Vector3): Vector3 {
    return target.fromBufferAttribute(this.geometry.attributes.position, index);
  }
  override copy(source: Mesh, recursive?: boolean): this {
    super.copy(source, recursive);
    this.material = (Array.isArray(source.material) ? source.material.slice() : source.material) as TMaterial;
    this.geometry = source.geometry as TGeometry;
    return this;
  }
}
(Mesh.prototype as { isMesh: boolean }).isMesh = true;

/**
 * One draw of `count` instances. `instanceMatrix` (16 floats per instance, DynamicDrawUsage) and the lazily
 * created `instanceColor` (3 floats, linear) are per-instance vertex buffers; set `needsUpdate` (optionally
 * with addUpdateRange) after writing. `boundingSphere` (instance-aware) is used for culling once computed.
 */
export class InstancedMesh<
  TGeometry extends BufferGeometry = BufferGeometry,
  TMaterial extends Material | Material[] = Material | Material[],
> extends Mesh<TGeometry, TMaterial> {
  declare readonly isInstancedMesh: true;
  instanceMatrix: InstancedBufferAttribute;
  instanceColor: InstancedBufferAttribute | null = null;
  boundingBox: Box3 | null = null;
  boundingSphere: Sphere | null = null;

  constructor(geometry: TGeometry | undefined, material: TMaterial | undefined, count: number) {
    super(geometry, material);
    this.type = 'InstancedMesh';
    const array = new Float32Array(count * 16);
    for (let i = 0; i < count; i++) {
      const o = i * 16;
      array[o] = array[o + 5] = array[o + 10] = array[o + 15] = 1;
    }
    this.instanceMatrix = new InstancedBufferAttribute(array, 16);
    this.instanceMatrix.setUsage(DynamicDrawUsage);
    this.count = count;
  }
  getMatrixAt(index: number, matrix: Matrix4): void {
    matrix.fromArray(this.instanceMatrix.array, index * 16);
  }
  setMatrixAt(index: number, matrix: Matrix4): this {
    matrix.toArray(this.instanceMatrix.array, index * 16);
    return this;
  }
  getColorAt(index: number, color: Color): void {
    color.fromArray(this.instanceColor!.array, index * 3);
  }
  /** Creates `instanceColor` (all white) on first use. */
  setColorAt(index: number, color: Color): this {
    if (this.instanceColor === null) {
      this.instanceColor = new InstancedBufferAttribute(new Float32Array(this.instanceMatrix.count * 3).fill(1), 3);
    }
    color.toArray(this.instanceColor.array, index * 3);
    return this;
  }
  /** Union of the geometry box transformed by each of the first `count` instance matrices. */
  computeBoundingBox(): void {
    const geometry = this.geometry;
    if (this.boundingBox === null) this.boundingBox = new Box3();
    if (geometry.boundingBox === null) geometry.computeBoundingBox();
    this.boundingBox.makeEmpty();
    for (let i = 0; i < this.count; i++) {
      this.getMatrixAt(i, _instanceMatrix);
      _box.copy(geometry.boundingBox!).applyMatrix4(_instanceMatrix);
      this.boundingBox.union(_box);
    }
  }
  computeBoundingSphere(): void {
    const geometry = this.geometry;
    if (this.boundingSphere === null) this.boundingSphere = new Sphere();
    if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
    this.boundingSphere.makeEmpty();
    for (let i = 0; i < this.count; i++) {
      this.getMatrixAt(i, _instanceMatrix);
      _sphere.copy(geometry.boundingSphere!).applyMatrix4(_instanceMatrix);
      this.boundingSphere.union(_sphere);
    }
  }
  override copy(source: InstancedMesh, recursive?: boolean): this {
    super.copy(source, recursive);
    this.instanceMatrix.copy(source.instanceMatrix);
    this.instanceColor = source.instanceColor !== null ? source.instanceColor.clone() : null;
    this.count = source.count;
    this.boundingBox = source.boundingBox !== null ? source.boundingBox.clone() : null;
    this.boundingSphere = source.boundingSphere !== null ? source.boundingSphere.clone() : null;
    return this;
  }
  /** Tells the renderer to free per-instance GPU buffers. */
  dispose(): this {
    this.dispatchEvent({ type: 'dispose' });
    return this;
  }
}
(InstancedMesh.prototype as { isInstancedMesh: boolean }).isInstancedMesh = true;

/** Point cloud (compiles; the renderer draws no point primitives — see PORTING.md). */
export class Points<
  TGeometry extends BufferGeometry = BufferGeometry,
  TMaterial extends Material | Material[] = Material | Material[],
> extends Object3D {
  declare readonly isPoints: true;
  geometry: TGeometry;
  material: TMaterial;

  constructor(geometry?: TGeometry, material?: TMaterial) {
    super();
    this.type = 'Points';
    this.geometry = geometry ?? (new BufferGeometry() as TGeometry);
    this.material = material ?? ((_defaultMaterialFactory ? _defaultMaterialFactory() : null) as unknown as TMaterial);
  }
  override copy(source: Points, recursive?: boolean): this {
    super.copy(source, recursive);
    this.material = (Array.isArray(source.material) ? source.material.slice() : source.material) as TMaterial;
    this.geometry = source.geometry as TGeometry;
    return this;
  }
}
(Points.prototype as { isPoints: boolean }).isPoints = true;

// --- skinning --------------------------------------------------------------------------------------------------

export class Bone extends Object3D {
  declare readonly isBone: true;
  constructor() {
    super();
    this.type = 'Bone';
  }
}
(Bone.prototype as { isBone: boolean }).isBone = true;

/**
 * Bones + inverse bind matrices. `update()` writes bone.matrixWorld * boneInverse for every bone into
 * `boneMatrices` (16 floats each, uploaded by the renderer as a storage buffer) and bumps `version`.
 */
export class Skeleton extends EventDispatcher {
  bones: Bone[];
  boneInverses: Matrix4[];
  boneMatrices: Float32Array;
  /** Incremented by update(); the renderer re-uploads boneMatrices when it changes. */
  version = 0;
  private _uuid: string | undefined;

  constructor(bones: Bone[] = [], boneInverses: Matrix4[] = []) {
    super();
    this.bones = bones.slice(0);
    this.boneInverses = boneInverses;
    this.boneMatrices = new Float32Array(this.bones.length * 16);
    if (boneInverses.length === 0) {
      this.calculateInverses();
    } else if (this.bones.length !== boneInverses.length) {
      console.warn('Skeleton: number of inverse bone matrices does not match the amount of bones.');
      this.boneInverses = this.bones.map(() => new Matrix4());
    }
  }
  get uuid(): string {
    return (this._uuid ??= generateUUID());
  }
  set uuid(v: string) {
    this._uuid = v;
  }
  /** Inverse bind matrices from the bones' current world matrices. */
  calculateInverses(): void {
    this.boneInverses.length = 0;
    for (const bone of this.bones) {
      const inverse = new Matrix4();
      if (bone) inverse.copy(bone.matrixWorld).invert();
      this.boneInverses.push(inverse);
    }
  }
  /** Puts the bones back in bind pose. */
  pose(): void {
    const bones = this.bones;
    for (let i = 0; i < bones.length; i++) if (bones[i]) bones[i].matrixWorld.copy(this.boneInverses[i]).invert();
    for (const bone of bones) {
      if (!bone) continue;
      const parent = bone.parent as Bone | null;
      if (parent && parent.isBone) {
        bone.matrix.copy(parent.matrixWorld).invert();
        bone.matrix.multiply(bone.matrixWorld);
      } else {
        bone.matrix.copy(bone.matrixWorld);
      }
      bone.matrix.decompose(bone.position, bone.quaternion, bone.scale);
    }
  }
  /** Recomputes boneMatrices from the bones' world matrices (call after scene.updateMatrixWorld). */
  update(): void {
    const bones = this.bones;
    const inverses = this.boneInverses;
    const out = this.boneMatrices;
    for (let i = 0, l = bones.length; i < l; i++) {
      const m = bones[i] ? bones[i].matrixWorld : _identity;
      _offset.multiplyMatrices(m, inverses[i]);
      _offset.toArray(out, i * 16);
    }
    this.version++;
  }
  clone(): Skeleton {
    return new Skeleton(this.bones, this.boneInverses);
  }
  getBoneByName(name: string): Bone | undefined {
    return this.bones.find((b) => b.name === name);
  }
  /** Tells the renderer to free the bone buffer. */
  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}

export type BindMode = 'attached' | 'detached';
export const AttachedBindMode = 'attached';
export const DetachedBindMode = 'detached';

/**
 * Mesh deformed by a Skeleton (skinIndex / skinWeight attributes, 4 influences). In 'attached' mode the bind
 * matrix inverse follows the mesh's world matrix.
 */
export class SkinnedMesh<
  TGeometry extends BufferGeometry = BufferGeometry,
  TMaterial extends Material | Material[] = Material | Material[],
> extends Mesh<TGeometry, TMaterial> {
  declare readonly isSkinnedMesh: true;
  bindMode: BindMode = AttachedBindMode;
  bindMatrix = new Matrix4();
  bindMatrixInverse = new Matrix4();
  boundingBox: Box3 | null = null;
  boundingSphere: Sphere | null = null;
  skeleton!: Skeleton;

  constructor(geometry?: TGeometry, material?: TMaterial) {
    super(geometry, material);
    this.type = 'SkinnedMesh';
  }
  /** Without `bindMatrix`, binds at the current pose: inverses recomputed and bindMatrix = matrixWorld. */
  bind(skeleton: Skeleton, bindMatrix?: Matrix4): void {
    this.skeleton = skeleton;
    if (bindMatrix === undefined) {
      this.updateMatrixWorld(true);
      this.skeleton.calculateInverses();
      bindMatrix = this.matrixWorld;
    }
    this.bindMatrix.copy(bindMatrix);
    this.bindMatrixInverse.copy(bindMatrix).invert();
  }
  pose(): void {
    this.skeleton.pose();
  }
  /** Rescales each vertex's 4 skin weights to sum to 1. */
  normalizeSkinWeights(): void {
    const sw = this.geometry.attributes.skinWeight;
    if (!sw) return;
    for (let i = 0, l = sw.count; i < l; i++) {
      _w4.fromBufferAttribute(sw, i);
      const scale = 1.0 / _w4.manhattanLength();
      if (scale !== Infinity) _w4.multiplyScalar(scale);
      else _w4.set(1, 0, 0, 0);
      sw.setXYZW(i, _w4.x, _w4.y, _w4.z, _w4.w);
    }
  }
  override updateMatrixWorld(force?: boolean): void {
    super.updateMatrixWorld(force);
    if (this.bindMode === AttachedBindMode) this.bindMatrixInverse.copy(this.matrixWorld).invert();
    else if (this.bindMode === DetachedBindMode) this.bindMatrixInverse.copy(this.bindMatrix).invert();
  }
  /** Skins an object-space vertex position (CPU reference of the GPU skinning). */
  applyBoneTransform(index: number, vector: Vector3): Vector3 {
    const skeleton = this.skeleton;
    const geometry = this.geometry;
    const skinIndex = geometry.attributes.skinIndex as BufferAttribute;
    const skinWeight = geometry.attributes.skinWeight as BufferAttribute;
    _base.copy(vector).applyMatrix4(this.bindMatrix);
    vector.set(0, 0, 0);
    for (let i = 0; i < 4; i++) {
      const weight = skinWeight.getComponent(index, i);
      if (weight === 0) continue;
      const bi = skinIndex.getComponent(index, i);
      _skin.multiplyMatrices(skeleton.bones[bi].matrixWorld, skeleton.boneInverses[bi]);
      vector.addScaledVector(_tmp.copy(_base).applyMatrix4(_skin), weight);
    }
    return vector.applyMatrix4(this.bindMatrixInverse);
  }
  override getVertexPosition(index: number, target: Vector3): Vector3 {
    super.getVertexPosition(index, target);
    return this.applyBoneTransform(index, target);
  }
  /** Bounds of the currently skinned vertices (object space). */
  computeBoundingBox(): void {
    if (this.boundingBox === null) this.boundingBox = new Box3();
    this.boundingBox.makeEmpty();
    const position = this.geometry.attributes.position;
    for (let i = 0; i < position.count; i++) this.boundingBox.expandByPoint(this.getVertexPosition(i, _vertex));
  }
  computeBoundingSphere(): void {
    if (this.boundingSphere === null) this.boundingSphere = new Sphere();
    this.boundingSphere.makeEmpty();
    const position = this.geometry.attributes.position;
    for (let i = 0; i < position.count; i++) this.boundingSphere.expandByPoint(this.getVertexPosition(i, _vertex));
  }
  override copy(source: SkinnedMesh, recursive?: boolean): this {
    super.copy(source, recursive);
    this.bindMode = source.bindMode;
    this.bindMatrix.copy(source.bindMatrix);
    this.bindMatrixInverse.copy(source.bindMatrixInverse);
    this.skeleton = source.skeleton;
    if (source.boundingBox !== null) this.boundingBox = source.boundingBox.clone();
    if (source.boundingSphere !== null) this.boundingSphere = source.boundingSphere.clone();
    return this;
  }
}
(SkinnedMesh.prototype as { isSkinnedMesh: boolean }).isSkinnedMesh = true;

const _identity = /*@__PURE__*/ new Matrix4();
const _offset = /*@__PURE__*/ new Matrix4();
const _instanceMatrix = /*@__PURE__*/ new Matrix4();
const _skin = /*@__PURE__*/ new Matrix4();
const _box = /*@__PURE__*/ new Box3();
const _sphere = /*@__PURE__*/ new Sphere();
const _base = /*@__PURE__*/ new Vector3();
const _tmp = /*@__PURE__*/ new Vector3();
const _vertex = /*@__PURE__*/ new Vector3();
const _w4 = /*@__PURE__*/ new Vector4();
