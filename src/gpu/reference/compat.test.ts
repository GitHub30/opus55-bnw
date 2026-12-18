/// <reference types="node" />
/**
 * Numerical compatibility of src/gpu math / geometry / scene against three.js r187.
 * Run: npx tsx --test src/gpu/reference/compat.test.ts
 *
 * Projection-dependent checks configure the three.js camera for WebGPU clip space with reversed depth
 * (coordinateSystem = WebGPUCoordinateSystem, _reversedDepth = true), which is this engine's convention.
 *
 * three.js is NOT a dependency of this project: this file is an opt-in reference check of the engine
 * against three.js r187. Install it temporarily, run, then restore the lockfile:
 *   npm i --no-save three@0.187.0 @types/three@0.187.0
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { RoundedBoxGeometry as ThreeRoundedBox } from 'three/addons/geometries/RoundedBoxGeometry.js';
import * as ThreeBGU from 'three/addons/utils/BufferGeometryUtils.js';
import {
  Box3,
  Color,
  DataUtils,
  Euler,
  Frustum,
  MathUtils,
  Matrix3,
  Matrix4,
  Plane,
  Quaternion,
  ShapeUtils,
  Sphere,
  Vector2,
  Vector3,
  Vector4,
  type EulerOrder,
} from '../math';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CapsuleGeometry,
  CatmullRomCurve3,
  CircleGeometry,
  ConeGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Float32BufferAttribute,
  IcosahedronGeometry,
  InstancedBufferGeometry,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  LatheGeometry,
  Path,
  PlaneGeometry,
  RoundedBoxGeometry,
  Shape,
  SphereGeometry,
  TorusGeometry,
  TubeGeometry,
  Uint16BufferAttribute,
  mergeGeometries,
  mergeVertices,
} from '../geometry';
import {
  Bone,
  DirectionalLight,
  Group,
  InstancedMesh,
  Layers,
  Mesh,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Raycaster,
  Scene,
  Skeleton,
  SkinnedMesh,
} from '../scene';

// ---------------------------------------------------------------------------------------------------------------
// helpers

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = rng(12345);
const rand = (lo = -1, hi = 1): number => lo + (hi - lo) * R();
const randInt = (lo: number, hi: number): number => Math.min(hi, Math.floor(rand(lo, hi + 1)));
const ORDERS: EulerOrder[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];
type T3 = [number, number, number];

const TOL = 1e-5;
function near(a: number, b: number, tol = TOL): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === b) return true;
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}
function closeNum(a: number, b: number, msg = '', tol = TOL): void {
  if (!near(a, b, tol)) assert.fail(`${msg}: ${a} !== ${b}`);
}
function closeArr(a: ArrayLike<number>, b: ArrayLike<number>, msg = '', tol = TOL): void {
  assert.equal(a.length, b.length, `${msg}: length ${a.length} !== ${b.length}`);
  for (let i = 0; i < a.length; i++) {
    if (!near(a[i], b[i], tol)) assert.fail(`${msg}[${i}]: ${a[i]} !== ${b[i]}`);
  }
}
type V3 = { x: number; y: number; z: number };
type Q4 = { x: number; y: number; z: number; w: number };
const v3 = (v: V3): number[] => [v.x, v.y, v.z];
const q4 = (q: Q4): number[] => [q.x, q.y, q.z, q.w];
function closeV(a: V3, b: V3, msg = '', tol = TOL): void {
  closeArr(v3(a), v3(b), msg, tol);
}
/** q and -q are the same rotation. */
function closeQ(a: Q4, b: Q4, msg = '', tol = TOL): void {
  const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  const s = dot < 0 ? -1 : 1;
  closeArr(q4(a), q4(b).map((v) => v * s), msg, tol);
}
const closeM = (a: { elements: ArrayLike<number> }, b: { elements: ArrayLike<number> }, msg = '', tol = TOL): void =>
  closeArr(a.elements, b.elements, msg, tol);

const randV3 = (): T3 => [rand(-10, 10), rand(-10, 10), rand(-10, 10)];
function randQuatPair(): [Quaternion, THREE.Quaternion] {
  const e: T3 = [rand(-3, 3), rand(-3, 3), rand(-3, 3)];
  const order = ORDERS[randInt(0, 5)];
  return [
    new Quaternion().setFromEuler(new Euler(...e, order)),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...e, order)),
  ];
}
function randTRS(): { p: T3; e: T3; o: EulerOrder; s: T3 } {
  return {
    p: randV3(),
    e: [rand(-3, 3), rand(-3, 3), rand(-3, 3)],
    o: ORDERS[randInt(0, 5)],
    s: [rand(0.2, 3) * (R() < 0.15 ? -1 : 1), rand(0.2, 3), rand(0.2, 3)],
  };
}
function randMatrixPair(): [Matrix4, THREE.Matrix4] {
  const t = randTRS();
  const a = new Matrix4().compose(new Vector3(...t.p), new Quaternion().setFromEuler(new Euler(...t.e, t.o)), new Vector3(...t.s));
  const b = new THREE.Matrix4().compose(
    new THREE.Vector3(...t.p),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...t.e, t.o)),
    new THREE.Vector3(...t.s),
  );
  return [a, b];
}

function threeReversedPerspective(fov: number, aspect: number, n: number, f: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(fov, aspect, n, f);
  c.coordinateSystem = THREE.WebGPUCoordinateSystem;
  (c as unknown as { _reversedDepth: boolean })._reversedDepth = true;
  c.updateProjectionMatrix();
  return c;
}
function threeReversedOrtho(l: number, r: number, t: number, b: number, n: number, f: number): THREE.OrthographicCamera {
  const c = new THREE.OrthographicCamera(l, r, t, b, n, f);
  c.coordinateSystem = THREE.WebGPUCoordinateSystem;
  (c as unknown as { _reversedDepth: boolean })._reversedDepth = true;
  c.updateProjectionMatrix();
  return c;
}

type AnyGeom = {
  index: { array: ArrayLike<number> } | null;
  attributes: Record<string, { array: ArrayLike<number>; itemSize: number; count: number; normalized: boolean }>;
  groups: { start: number; count: number; materialIndex?: number }[];
};
/** Same index (values and Uint16/Uint32 type), same attribute set and order, values within tolerance, same groups. */
function compareGeometry(name: string, ours: AnyGeom, theirs: AnyGeom, tol = TOL): void {
  if (theirs.index === null) {
    assert.equal(ours.index, null, `${name}: expected non-indexed`);
  } else {
    assert.ok(ours.index, `${name}: expected indexed`);
    assert.equal(ours.index.array.constructor.name, theirs.index.array.constructor.name, `${name}: index type`);
    assert.deepEqual(Array.from(ours.index.array), Array.from(theirs.index.array), `${name}: index`);
  }
  assert.deepEqual(Object.keys(ours.attributes), Object.keys(theirs.attributes), `${name}: attribute names/order`);
  for (const k of Object.keys(theirs.attributes)) {
    const a = ours.attributes[k];
    const b = theirs.attributes[k];
    assert.equal(a.itemSize, b.itemSize, `${name}.${k}: itemSize`);
    assert.equal(a.count, b.count, `${name}.${k}: count`);
    assert.equal(a.normalized, b.normalized, `${name}.${k}: normalized`);
    closeArr(a.array, b.array, `${name}.${k}`, tol);
  }
  assert.deepEqual(
    ours.groups.map((g) => [g.start, g.count, g.materialIndex]),
    theirs.groups.map((g) => [g.start, g.count, g.materialIndex]),
    `${name}: groups`,
  );
}

// ---------------------------------------------------------------------------------------------------------------

describe('vectors', () => {
  test('Vector3 ops match three', () => {
    for (let i = 0; i < 300; i++) {
      const a = randV3();
      const b = randV3();
      const s = rand(-4, 4);
      const [m, tm] = randMatrixPair();
      const [q, tq] = randQuatPair();
      const e: T3 = [rand(-3, 3), rand(-3, 3), rand(-3, 3)];
      const ord = ORDERS[i % 6];
      const ours = new Vector3(...a);
      const theirs = new THREE.Vector3(...a);
      const ob = new Vector3(...b);
      const tb = new THREE.Vector3(...b);
      closeV(ours.clone().add(ob), theirs.clone().add(tb), 'add');
      closeV(ours.clone().sub(ob).multiplyScalar(s), theirs.clone().sub(tb).multiplyScalar(s), 'sub*s');
      closeV(ours.clone().cross(ob), theirs.clone().cross(tb), 'cross');
      closeNum(ours.dot(ob), theirs.dot(tb), 'dot');
      closeNum(ours.length(), theirs.length(), 'length');
      closeNum(ours.distanceTo(ob), theirs.distanceTo(tb), 'distanceTo');
      closeNum(ours.angleTo(ob), theirs.angleTo(tb), 'angleTo');
      closeV(ours.clone().normalize(), theirs.clone().normalize(), 'normalize');
      closeV(ours.clone().lerp(ob, s), theirs.clone().lerp(tb, s), 'lerp');
      closeV(ours.clone().applyMatrix4(m), theirs.clone().applyMatrix4(tm), 'applyMatrix4');
      closeV(ours.clone().transformDirection(m), theirs.clone().transformDirection(tm), 'transformDirection');
      closeV(
        ours.clone().applyMatrix3(new Matrix3().setFromMatrix4(m)),
        theirs.clone().applyMatrix3(new THREE.Matrix3().setFromMatrix4(tm)),
        'applyMatrix3',
      );
      closeV(
        ours.clone().applyNormalMatrix(new Matrix3().getNormalMatrix(m)),
        theirs.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(tm)),
        'applyNormalMatrix',
      );
      closeV(ours.clone().applyQuaternion(q), theirs.clone().applyQuaternion(tq), 'applyQuaternion');
      closeV(ours.clone().applyEuler(new Euler(...e, ord)), theirs.clone().applyEuler(new THREE.Euler(...e, ord)), 'applyEuler');
      closeV(
        ours.clone().applyAxisAngle(ob.clone().normalize(), s),
        theirs.clone().applyAxisAngle(tb.clone().normalize(), s),
        'applyAxisAngle',
      );
      closeV(ours.clone().projectOnVector(ob), theirs.clone().projectOnVector(tb), 'projectOnVector');
      closeV(
        ours.clone().projectOnPlane(ob.clone().normalize()),
        theirs.clone().projectOnPlane(tb.clone().normalize()),
        'projectOnPlane',
      );
      closeV(ours.clone().reflect(ob.clone().normalize()), theirs.clone().reflect(tb.clone().normalize()), 'reflect');
      closeV(new Vector3().setFromMatrixPosition(m), new THREE.Vector3().setFromMatrixPosition(tm), 'fromMatrixPosition');
      closeV(new Vector3().setFromMatrixScale(m), new THREE.Vector3().setFromMatrixScale(tm), 'fromMatrixScale');
      closeV(new Vector3().setFromMatrixColumn(m, i % 4), new THREE.Vector3().setFromMatrixColumn(tm, i % 4), 'column');
      closeV(ours.clone().clampLength(1, 3), theirs.clone().clampLength(1, 3), 'clampLength');
    }
  });

  test('Vector2 / Vector4 ops match three', () => {
    for (let i = 0; i < 200; i++) {
      const [x, y, z, w] = [rand(-9, 9), rand(-9, 9), rand(-9, 9), rand(-9, 9)];
      const m3 = new Matrix3().setUvTransform(rand(), rand(), rand(0.5, 2), rand(0.5, 2), rand(-3, 3), rand(), rand());
      const tm3 = new THREE.Matrix3().fromArray(m3.elements);
      const a = new Vector2(x, y);
      const ta = new THREE.Vector2(x, y);
      closeArr(a.clone().applyMatrix3(m3).toArray(), ta.clone().applyMatrix3(tm3).toArray(), 'v2 applyMatrix3');
      closeNum(a.angle(), ta.angle(), 'v2 angle');
      closeArr(
        a.clone().rotateAround(new Vector2(z, w), x).toArray(),
        ta.clone().rotateAround(new THREE.Vector2(z, w), x).toArray(),
        'rotateAround',
      );
      closeNum(a.cross(new Vector2(z, w)), ta.cross(new THREE.Vector2(z, w)), 'v2 cross');
      const [m, tm] = randMatrixPair();
      m.elements[3] = tm.elements[3] = rand();
      const b = new Vector4(x, y, z, w);
      const tb = new THREE.Vector4(x, y, z, w);
      closeArr(b.clone().applyMatrix4(m).toArray(), tb.clone().applyMatrix4(tm).toArray(), 'v4 applyMatrix4');
      closeArr(b.clone().normalize().toArray(), tb.clone().normalize().toArray(), 'v4 normalize');
      const [q, tq] = randQuatPair();
      closeArr(
        new Vector4().setAxisAngleFromQuaternion(q).toArray(),
        new THREE.Vector4().setAxisAngleFromQuaternion(tq).toArray(),
        'axisAngleFromQuaternion',
      );
      closeArr(
        new Vector4().setAxisAngleFromRotationMatrix(new Matrix4().makeRotationFromQuaternion(q)).toArray(),
        new THREE.Vector4().setAxisAngleFromRotationMatrix(new THREE.Matrix4().makeRotationFromQuaternion(tq)).toArray(),
        'axisAngleFromRotationMatrix',
        1e-4,
      );
    }
  });
});

describe('rotations', () => {
  test('Quaternion matches three', () => {
    for (let i = 0; i < 300; i++) {
      const [a, ta] = randQuatPair();
      const [b, tb] = randQuatPair();
      const t = rand(0, 1);
      closeQ(a.clone().multiply(b), ta.clone().multiply(tb), 'multiply');
      closeQ(a.clone().premultiply(b), ta.clone().premultiply(tb), 'premultiply');
      closeQ(a.clone().slerp(b, t), ta.clone().slerp(tb, t), 'slerp');
      closeQ(a.clone().invert(), ta.clone().invert(), 'invert');
      closeNum(a.angleTo(b), ta.angleTo(tb), 'angleTo');
      closeQ(a.clone().rotateTowards(b, t), ta.clone().rotateTowards(tb, t), 'rotateTowards');
      const axis = randV3();
      const ang = rand(-6, 6);
      closeQ(
        new Quaternion().setFromAxisAngle(new Vector3(...axis).normalize(), ang),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...axis).normalize(), ang),
        'axisAngle',
      );
      const [m, tm] = randMatrixPair();
      closeQ(
        new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(m)),
        new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(tm)),
        'fromRotationMatrix',
      );
      const u = randV3();
      const v: T3 = i % 50 === 0 ? [-u[0], -u[1], -u[2]] : randV3();
      closeQ(
        new Quaternion().setFromUnitVectors(new Vector3(...u).normalize(), new Vector3(...v).normalize()),
        new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...u).normalize(), new THREE.Vector3(...v).normalize()),
        'fromUnitVectors',
      );
      const flatA = [0, 0, 0, 0];
      const flatB = [0, 0, 0, 0];
      Quaternion.slerpFlat(flatA, 0, a.toArray(), 0, b.toArray(), 0, t);
      THREE.Quaternion.slerpFlat(flatB, 0, ta.toArray(), 0, tb.toArray(), 0, t);
      closeArr(flatA, flatB, 'slerpFlat');
    }
  });

  test('Euler <-> quaternion / matrix match three for all orders (incl. gimbal lock)', () => {
    for (let i = 0; i < 600; i++) {
      const order = ORDERS[i % 6];
      const [q, tq] = randQuatPair();
      const e = new Euler().setFromQuaternion(q, order);
      const te = new THREE.Euler().setFromQuaternion(tq, order);
      closeArr([e.x, e.y, e.z], [te.x, te.y, te.z], `fromQuaternion ${order}`, 1e-4);
      const m = new Matrix4().makeRotationFromEuler(e);
      const tm = new THREE.Matrix4().makeRotationFromEuler(te);
      closeM(m, tm, `makeRotationFromEuler ${order}`);
      const e2 = new Euler().setFromRotationMatrix(m, order);
      const te2 = new THREE.Euler().setFromRotationMatrix(tm, order);
      closeArr([e2.x, e2.y, e2.z], [te2.x, te2.y, te2.z], `fromRotationMatrix ${order}`, 1e-4);
      const to = ORDERS[(i + 3) % 6];
      const r = e.clone().reorder(to);
      const tr = te.clone().reorder(to);
      closeArr([r.x, r.y, r.z], [tr.x, tr.y, tr.z], 'reorder', 1e-4);
    }
    for (const order of ORDERS) {
      const m = new Matrix4().makeRotationFromEuler(new Euler(Math.PI / 2, Math.PI / 2, 0.3, order));
      const tm = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(Math.PI / 2, Math.PI / 2, 0.3, order));
      const a = new Euler().setFromRotationMatrix(m, order);
      const b = new THREE.Euler().setFromRotationMatrix(tm, order);
      closeArr([a.x, a.y, a.z], [b.x, b.y, b.z], `lock ${order}`, 1e-4);
    }
  });

  test('Object3D rotation <-> quaternion stay in sync', () => {
    const o = new Object3D();
    const t = new THREE.Object3D();
    o.rotation.set(0.3, -0.7, 1.1, 'ZYX');
    t.rotation.set(0.3, -0.7, 1.1, 'ZYX');
    closeQ(o.quaternion, t.quaternion, 'rotation->quaternion');
    o.quaternion.set(0.1, 0.2, 0.3, 0.9).normalize();
    t.quaternion.set(0.1, 0.2, 0.3, 0.9).normalize();
    closeArr([o.rotation.x, o.rotation.y, o.rotation.z], [t.rotation.x, t.rotation.y, t.rotation.z], 'quaternion->rotation');
    o.rotation.y = 0.25;
    t.rotation.y = 0.25;
    closeQ(o.quaternion, t.quaternion, 'component setter');
  });
});

describe('matrices', () => {
  test('Matrix4 compose/decompose/invert/lookAt/ops match three', () => {
    for (let i = 0; i < 300; i++) {
      const [m, tm] = randMatrixPair();
      const [n, tn] = randMatrixPair();
      closeM(m.clone().multiply(n), tm.clone().multiply(tn), 'multiply');
      closeM(m.clone().premultiply(n), tm.clone().premultiply(tn), 'premultiply');
      closeM(new Matrix4().multiplyAffine(m, n), new THREE.Matrix4().multiplyMatrices(tm, tn), 'multiplyAffine');
      closeM(m.clone().invert(), tm.clone().invert(), 'invert affine', 1e-4);
      closeNum(m.determinant(), tm.determinant(), 'determinant', 1e-4);
      closeM(m.clone().transpose(), tm.clone().transpose(), 'transpose');
      closeNum(m.getMaxScaleOnAxis(), tm.getMaxScaleOnAxis(), 'maxScale');
      const [p, q, s] = [new Vector3(), new Quaternion(), new Vector3()];
      const [tp, tq, ts] = [new THREE.Vector3(), new THREE.Quaternion(), new THREE.Vector3()];
      m.decompose(p, q, s);
      tm.decompose(tp, tq, ts);
      closeV(p, tp, 'decompose p');
      closeQ(q, tq, 'decompose q');
      closeV(s, ts, 'decompose s');
      const g = Array.from({ length: 16 }, () => rand(-5, 5));
      const gm = new Matrix4().fromArray(g);
      const tgm = new THREE.Matrix4().fromArray(g);
      closeM(gm.clone().invert(), tgm.clone().invert(), 'invert general', 1e-4);
      closeNum(gm.determinant(), tgm.determinant(), 'det general', 1e-4);
      closeM(gm.clone().multiply(m), tgm.clone().multiply(tm), 'multiply general');
      const [eye, target, up] = [randV3(), randV3(), randV3()];
      closeM(
        new Matrix4().lookAt(new Vector3(...eye), new Vector3(...target), new Vector3(...up)),
        new THREE.Matrix4().lookAt(new THREE.Vector3(...eye), new THREE.Vector3(...target), new THREE.Vector3(...up)),
        'lookAt',
      );
      const ang = rand(-4, 4);
      closeM(
        new Matrix4().makeRotationAxis(new Vector3(...up).normalize(), ang),
        new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(...up).normalize(), ang),
        'rotationAxis',
      );
      closeM(new Matrix4().makeRotationX(ang), new THREE.Matrix4().makeRotationX(ang), 'rotX');
      closeM(new Matrix4().makeRotationY(ang), new THREE.Matrix4().makeRotationY(ang), 'rotY');
      closeM(new Matrix4().makeRotationZ(ang), new THREE.Matrix4().makeRotationZ(ang), 'rotZ');
      const sh = [rand(), rand(), rand(), rand(), rand(), rand()] as const;
      closeM(new Matrix4().makeShear(...sh), new THREE.Matrix4().makeShear(...sh), 'shear');
      closeM(m.clone().scale(new Vector3(...up)), tm.clone().scale(new THREE.Vector3(...up)), 'scale');
      closeM(m.clone().setPosition(...eye), tm.clone().setPosition(...eye), 'setPosition');
      closeM(m.clone().multiplyScalar(ang), tm.clone().multiplyScalar(ang), 'multiplyScalar');
      closeM(
        new Matrix4().setFromMatrix3(new Matrix3().setFromMatrix4(m)),
        new THREE.Matrix4().setFromMatrix3(new THREE.Matrix3().setFromMatrix4(tm)),
        'fromMatrix3',
      );
      closeM(new Matrix4().copyPosition(m), new THREE.Matrix4().copyPosition(tm), 'copyPosition');
      const xs = [new Vector3(), new Vector3(), new Vector3()];
      const txs = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
      m.extractBasis(xs[0], xs[1], xs[2]);
      tm.extractBasis(txs[0], txs[1], txs[2]);
      for (let k = 0; k < 3; k++) closeV(xs[k], txs[k], 'extractBasis');
      closeM(new Matrix4().makeBasis(xs[0], xs[1], xs[2]), new THREE.Matrix4().makeBasis(txs[0], txs[1], txs[2]), 'makeBasis');
    }
    closeM(new Matrix4().makeScale(0, 1, 1).invert(), new THREE.Matrix4().makeScale(0, 1, 1).invert(), 'singular invert');
  });

  test('Matrix3 matches three', () => {
    type N9 = [number, number, number, number, number, number, number, number, number];
    for (let i = 0; i < 300; i++) {
      const g = Array.from({ length: 9 }, () => rand(-5, 5)) as N9;
      const h = Array.from({ length: 9 }, () => rand(-5, 5)) as N9;
      const a = new Matrix3().set(...g);
      const ta = new THREE.Matrix3().set(...g);
      const b = new Matrix3().set(...h);
      const tb = new THREE.Matrix3().set(...h);
      closeM(a, ta, 'set (row-major)');
      closeM(a.clone().multiply(b), ta.clone().multiply(tb), 'multiply');
      closeM(a.clone().premultiply(b), ta.clone().premultiply(tb), 'premultiply');
      closeM(a.clone().invert(), ta.clone().invert(), 'invert', 1e-4);
      closeNum(a.determinant(), ta.determinant(), 'det');
      closeM(a.clone().transpose(), ta.clone().transpose(), 'transpose');
      const [m, tm] = randMatrixPair();
      closeM(new Matrix3().getNormalMatrix(m), new THREE.Matrix3().getNormalMatrix(tm), 'normalMatrix', 1e-4);
      const uv = [rand(), rand(), rand(0.2, 3), rand(0.2, 3), rand(-3, 3), rand(), rand()] as const;
      closeM(new Matrix3().setUvTransform(...uv), new THREE.Matrix3().setUvTransform(...uv), 'setUvTransform');
      closeM(a.clone().scale(uv[2], uv[3]), ta.clone().scale(uv[2], uv[3]), 'scale');
      closeM(a.clone().rotate(uv[4]), ta.clone().rotate(uv[4]), 'rotate');
      closeM(a.clone().translate(uv[0], uv[1]), ta.clone().translate(uv[0], uv[1]), 'translate');
    }
  });
});

describe('projection (reversed-Z WebGPU)', () => {
  test('PerspectiveCamera equals three (WebGPU, reversed depth) incl. zoom, view offset, film offset', () => {
    for (let i = 0; i < 50; i++) {
      const fov = rand(10, 120);
      const aspect = rand(0.3, 3);
      const n = rand(0.01, 2);
      const f = n + rand(10, 5000);
      const c = new PerspectiveCamera(fov, aspect, n, f);
      const tc = threeReversedPerspective(fov, aspect, n, f);
      closeM(c.projectionMatrix, tc.projectionMatrix, 'perspective');
      c.zoom = tc.zoom = rand(0.5, 3);
      c.filmOffset = tc.filmOffset = rand(-5, 5);
      c.setViewOffset(1920, 1080, 100, 50, 640, 480);
      tc.setViewOffset(1920, 1080, 100, 50, 640, 480);
      closeM(c.projectionMatrix, tc.projectionMatrix, 'perspective view offset');
      closeM(c.projectionMatrixInverse, tc.projectionMatrixInverse, 'perspective inverse', 1e-4);
      closeNum(c.getEffectiveFOV(), tc.getEffectiveFOV(), 'effective fov');
      closeNum(c.getFocalLength(), tc.getFocalLength(), 'focal length');
      c.clearViewOffset();
      tc.clearViewOffset();
      const s = new Vector2();
      const ts = new THREE.Vector2();
      c.getViewSize(10, s);
      tc.getViewSize(10, ts);
      closeArr(s.toArray(), ts.toArray(), 'view size');
    }
  });

  test('OrthographicCamera equals three (WebGPU, reversed depth)', () => {
    for (let i = 0; i < 50; i++) {
      const [l, r, t, b] = [rand(-50, -1), rand(1, 50), rand(1, 50), rand(-50, -1)];
      const n = rand(-10, 1);
      const f = n + rand(1, 1000);
      const c = new OrthographicCamera(l, r, t, b, n, f);
      const tc = threeReversedOrtho(l, r, t, b, n, f);
      closeM(c.projectionMatrix, tc.projectionMatrix, 'ortho');
      c.zoom = tc.zoom = rand(0.5, 2);
      c.setViewOffset(800, 600, 10, 20, 300, 200);
      tc.setViewOffset(800, 600, 10, 20, 300, 200);
      closeM(c.projectionMatrix, tc.projectionMatrix, 'ortho view offset');
    }
  });

  test('project/unproject round trip: x/y equal three, z = 1 at near and 0 at far', () => {
    const c = new PerspectiveCamera(55, 1.7, 0.5, 800);
    const tc = new THREE.PerspectiveCamera(55, 1.7, 0.5, 800);
    for (const cam of [c, tc]) {
      cam.position.set(3, 4, 5);
      cam.lookAt(0, 0.5, -2);
      cam.updateMatrixWorld();
    }
    for (let i = 0; i < 300; i++) {
      const p = randV3();
      const a = new Vector3(...p).project(c);
      const b = new THREE.Vector3(...p).project(tc);
      closeNum(a.x, b.x, 'ndc x', 1e-4);
      closeNum(a.y, b.y, 'ndc y', 1e-4);
      closeV(a.clone().unproject(c), new Vector3(...p), 'round trip', 1e-4);
    }
    const fwd = c.getWorldDirection(new Vector3());
    closeNum(c.position.clone().addScaledVector(fwd, 0.5).project(c).z, 1, 'near depth');
    const farZ = c.position.clone().addScaledVector(fwd, 800).project(c).z;
    assert.ok(Math.abs(farZ) < 1e-9, `far depth ${farZ}`);
    const o = new OrthographicCamera(-10, 10, 10, -10, 1, 101);
    o.updateMatrixWorld();
    closeNum(new Vector3(0, 0, -1).project(o).z, 1, 'ortho near');
    closeNum(new Vector3(0, 0, -101).project(o).z, 0, 'ortho far');
    closeV(new Vector3(3, -2, -40).project(o).unproject(o), new Vector3(3, -2, -40), 'ortho round trip');
  });

  test('Frustum culling equals three (WebGPU, reversed depth)', () => {
    const c = new PerspectiveCamera(60, 1.5, 0.3, 300);
    const tc = threeReversedPerspective(60, 1.5, 0.3, 300);
    for (const cam of [c, tc]) {
      cam.position.set(-4, 7, 12);
      cam.lookAt(5, 0, -10);
      cam.updateMatrixWorld();
    }
    const fr = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse));
    const tfr = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(tc.projectionMatrix, tc.matrixWorldInverse),
      THREE.WebGPUCoordinateSystem,
      true,
    );
    let inside = 0;
    for (let i = 0; i < 3000; i++) {
      const p: T3 = [rand(-300, 300), rand(-300, 300), rand(-300, 300)];
      const r = rand(0.1, 30);
      const a = fr.intersectsSphere(new Sphere(new Vector3(...p), r));
      assert.equal(a, tfr.intersectsSphere(new THREE.Sphere(new THREE.Vector3(...p), r)), `sphere ${p} r=${r}`);
      if (a) inside++;
      assert.equal(fr.containsPoint(new Vector3(...p)), tfr.containsPoint(new THREE.Vector3(...p)), 'containsPoint');
      const box = new Box3().setFromCenterAndSize(new Vector3(...p), new Vector3(r, r * 2, r / 2));
      const tbox = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...p), new THREE.Vector3(r, r * 2, r / 2));
      assert.equal(fr.intersectsBox(box), tfr.intersectsBox(tbox), 'box');
    }
    assert.ok(inside > 50, `some spheres visible (${inside})`);
  });
});

describe('Color', () => {
  test('hex / style / HSL / color spaces match three', () => {
    for (let i = 0; i < 300; i++) {
      const hex = Math.floor(R() * 0xffffff);
      const a = new Color(hex);
      const b = new THREE.Color(hex);
      closeArr(a.toArray(), b.toArray(), 'setHex');
      assert.equal(a.getHex(), b.getHex(), 'getHex');
      assert.equal(a.getHexString(), b.getHexString(), 'getHexString');
      assert.equal(a.getStyle(), b.getStyle(), 'getStyle');
      const hsl = a.getHSL({ h: 0, s: 0, l: 0 });
      const thsl = b.getHSL({ h: 0, s: 0, l: 0 });
      closeArr([hsl.h, hsl.s, hsl.l], [thsl.h, thsl.s, thsl.l], 'getHSL');
      const [h, s, l] = [R(), R(), R()];
      a.setHSL(h, s, l);
      b.setHSL(h, s, l);
      closeArr(a.toArray(), b.toArray(), 'setHSL');
      a.offsetHSL(0.1, -0.2, 0.05);
      b.offsetHSL(0.1, -0.2, 0.05);
      closeArr(a.toArray(), b.toArray(), 'offsetHSL');
      const [r, g, bb] = [R(), R(), R()];
      a.setRGB(r, g, bb, 'srgb');
      b.setRGB(r, g, bb, THREE.SRGBColorSpace);
      closeArr(a.toArray(), b.toArray(), 'setRGB srgb');
      a.setRGB(r, g, bb);
      b.setRGB(r, g, bb);
      const c2 = new Color(0x336699);
      const tc2 = new THREE.Color(0x336699);
      closeArr(a.clone().lerpHSL(c2, 0.3).toArray(), b.clone().lerpHSL(tc2, 0.3).toArray(), 'lerpHSL');
      closeArr(a.clone().lerp(c2, 0.3).toArray(), b.clone().lerp(tc2, 0.3).toArray(), 'lerp');
      closeArr(a.clone().multiply(c2).toArray(), b.clone().multiply(tc2).toArray(), 'multiply');
      closeArr(a.clone().convertSRGBToLinear().toArray(), b.clone().convertSRGBToLinear().toArray(), 'toLinear');
      closeArr(a.clone().convertLinearToSRGB().toArray(), b.clone().convertLinearToSRGB().toArray(), 'toSRGB');
      const rgb = a.getRGB({ r: 0, g: 0, b: 0 }, 'srgb');
      const trgb = b.getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace);
      closeArr([rgb.r, rgb.g, rgb.b], [trgb.r, trgb.g, trgb.b], 'getRGB srgb');
    }
    const styles = [
      'rgb(255,0,0)',
      'rgb(10%, 50%, 100%)',
      'rgba(12, 200, 30, 0.5)',
      'hsl(120, 50%, 40%)',
      'hsla(300, 100%, 25%, 0.2)',
      '#abc',
      '#a1b2c3',
      'skyblue',
      'DarkOliveGreen',
      'rebeccapurple',
    ];
    for (const s of styles) closeArr(new Color().setStyle(s).toArray(), new THREE.Color().setStyle(s).toArray(), s);
    const a = new Color(0.2, 0.4, 0.6);
    const b = new THREE.Color(0.2, 0.4, 0.6);
    closeArr(a.toArray(), b.toArray(), 'rgb ctor (linear)');
    assert.equal(a.getHex(), b.getHex(), 'rgb ctor hex');
  });
});

describe('bounds', () => {
  test('Box3 / Sphere / Plane match three', () => {
    for (let i = 0; i < 200; i++) {
      const pts = Array.from({ length: 12 }, randV3);
      const box = new Box3().setFromPoints(pts.map((p) => new Vector3(...p)));
      const tbox = new THREE.Box3().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
      closeV(box.min, tbox.min, 'box min');
      closeV(box.max, tbox.max, 'box max');
      const [m, tm] = randMatrixPair();
      const bm = box.clone().applyMatrix4(m);
      const tbm = tbox.clone().applyMatrix4(tm);
      closeV(bm.min, tbm.min, 'box applyMatrix4 min', 1e-4);
      closeV(bm.max, tbm.max, 'box applyMatrix4 max', 1e-4);
      const bs = box.getBoundingSphere(new Sphere());
      const tbs = tbox.getBoundingSphere(new THREE.Sphere());
      closeV(bs.center, tbs.center, 'box sphere center');
      closeNum(bs.radius, tbs.radius, 'box sphere radius');
      const sph = new Sphere().setFromPoints(pts.map((p) => new Vector3(...p)));
      const tsph = new THREE.Sphere().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
      closeV(sph.center, tsph.center, 'sphere center');
      closeNum(sph.radius, tsph.radius, 'sphere radius');
      const sm = sph.clone().applyMatrix4(m);
      const tsm = tsph.clone().applyMatrix4(tm);
      closeV(sm.center, tsm.center, 'sphere applyMatrix4 center');
      closeNum(sm.radius, tsm.radius, 'sphere applyMatrix4 radius');
      const q = randV3();
      closeNum(box.distanceToPoint(new Vector3(...q)), tbox.distanceToPoint(new THREE.Vector3(...q)), 'box dist');
      const eb = sph.clone().expandByPoint(new Vector3(...q).multiplyScalar(3));
      const teb = tsph.clone().expandByPoint(new THREE.Vector3(...q).multiplyScalar(3));
      closeV(eb.center, teb.center, 'expandByPoint center');
      closeNum(eb.radius, teb.radius, 'expandByPoint radius');
      const other = new Sphere(new Vector3(...q), rand(0, 5));
      const tother = new THREE.Sphere(new THREE.Vector3(...q), other.radius);
      const un = sph.clone().union(other);
      const tun = tsph.clone().union(tother);
      closeV(un.center, tun.center, 'union center');
      closeNum(un.radius, tun.radius, 'union radius');
      assert.equal(box.intersectsSphere(other), tbox.intersectsSphere(tother), 'box-sphere');
      const n = new Vector3(...randV3()).normalize();
      const pl = new Plane().setFromNormalAndCoplanarPoint(n, new Vector3(...q));
      const tpl = new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(n.x, n.y, n.z), new THREE.Vector3(...q));
      closeNum(pl.constant, tpl.constant, 'plane constant');
      assert.equal(pl.intersectsBox(box), tpl.intersectsBox(tbox), 'plane-box');
      assert.equal(pl.intersectsSphere(sph), tpl.intersectsSphere(tsph), 'plane-sphere');
      const pa = pl.clone().applyMatrix4(m);
      const tpa = tpl.clone().applyMatrix4(tm);
      closeV(pa.normal, tpa.normal, 'plane applyMatrix4 normal', 1e-4);
      closeNum(pa.constant, tpa.constant, 'plane applyMatrix4 constant', 1e-4);
      const [p0, p1, p2] = [randV3(), randV3(), randV3()];
      const cp = new Plane().setFromCoplanarPoints(new Vector3(...p0), new Vector3(...p1), new Vector3(...p2));
      const tcp = new THREE.Plane().setFromCoplanarPoints(new THREE.Vector3(...p0), new THREE.Vector3(...p1), new THREE.Vector3(...p2));
      closeV(cp.normal, tcp.normal, 'coplanar normal');
      closeNum(cp.constant, tcp.constant, 'coplanar constant');
    }
  });

  test('Box3.setFromObject (meshes, nested, precise) matches three', () => {
    const ours = new Group();
    const theirs = new THREE.Group();
    let lastO: Object3D = ours;
    let lastT: THREE.Object3D = theirs;
    for (let i = 0; i < 8; i++) {
      const t = randTRS();
      const dims: T3 = [rand(0.5, 3), rand(0.5, 3), rand(0.5, 3)];
      const m = new Mesh(new BoxGeometry(...dims));
      const tm = new THREE.Mesh(new THREE.BoxGeometry(...dims));
      m.position.set(...t.p);
      tm.position.set(...t.p);
      m.rotation.set(...t.e, t.o);
      tm.rotation.set(...t.e, t.o);
      (i % 2 ? lastO : ours).add(m);
      (i % 2 ? lastT : theirs).add(tm);
      lastO = m;
      lastT = tm;
    }
    ours.updateMatrixWorld(true);
    theirs.updateMatrixWorld(true);
    for (const precise of [false, true]) {
      const a = new Box3().setFromObject(ours, precise);
      const b = new THREE.Box3().setFromObject(theirs, precise);
      closeV(a.min, b.min, `setFromObject min ${precise}`, 1e-4);
      closeV(a.max, b.max, `setFromObject max ${precise}`, 1e-4);
    }
  });
});

describe('DataUtils / ShapeUtils', () => {
  test('toHalfFloat / fromHalfFloat equal three', () => {
    const special = [0, -0, 1, -1, 65504, 65519, 65520, 1e9, -1e9, Infinity, -Infinity, NaN, 6.1e-5, 5.96e-8, 2.98e-8, 1e-10, 0.1, 1 / 3];
    const vals = special.concat(Array.from({ length: 20000 }, () => (R() - 0.5) * Math.pow(10, rand(-9, 6))));
    const isHalfNaN = (h: number): boolean => (h & 0x7c00) === 0x7c00 && (h & 0x3ff) !== 0;
    for (const v of vals) {
      const a = DataUtils.toHalfFloat(v);
      const b = THREE.DataUtils.toHalfFloat(v);
      // NaN: three's sign bit depends on the engine's NaN bit pattern after Math.min; ours is always 0x7e00.
      if (Number.isNaN(v)) assert.ok(isHalfNaN(a) && isHalfNaN(b) && a === 0x7e00, 'NaN half');
      else assert.equal(a, b, `toHalfFloat(${v})`);
    }
    for (let h = 0; h < 65536; h++) {
      const fa = DataUtils.fromHalfFloat(h);
      const fb = THREE.DataUtils.fromHalfFloat(h);
      assert.ok(Object.is(fa, fb) || (Number.isNaN(fa) && Number.isNaN(fb)), `fromHalfFloat(${h}) ${fa} vs ${fb}`);
    }
  });

  test('triangulateShape: same triangles as three (count, area, orientation), with holes', () => {
    for (let iter = 0; iter < 60; iter++) {
      const n = randInt(5, 40);
      const contour: [number, number][] = [];
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const r = rand(6, 10);
        contour.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
      const holes: [number, number][][] = [];
      for (let h = 0, nh = randInt(0, 3); h < nh; h++) {
        const m = randInt(3, 8);
        const hole: [number, number][] = [];
        for (let i = 0; i < m; i++) {
          const a = -(i / m) * Math.PI * 2;
          hole.push([(h - 1) * 3 + Math.cos(a) * 1.2, Math.sin(a) * 1.2]);
        }
        holes.push(hole);
      }
      const ours = ShapeUtils.triangulateShape(
        contour.map((p) => new Vector2(...p)),
        holes.map((h) => h.map((p) => new Vector2(...p))),
      );
      const theirs = THREE.ShapeUtils.triangulateShape(
        contour.map((p) => new THREE.Vector2(...p)),
        holes.map((h) => h.map((p) => new THREE.Vector2(...p))),
      );
      assert.equal(ours.length, theirs.length, 'triangle count');
      const all = contour.concat(...holes);
      const triArea = (t: number[]): number => {
        const [a, b, c] = t.map((k) => all[k]);
        return ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
      };
      const areaOf = (pts: [number, number][]): number => Math.abs(ShapeUtils.area(pts.map((p) => new Vector2(...p))));
      const expected = areaOf(contour) - holes.reduce((s, h) => s + areaOf(h), 0);
      const total = ours.reduce((s, t) => s + Math.abs(triArea(t)), 0);
      closeNum(total, expected, 'area', 1e-9);
      closeNum(total, theirs.reduce((s, t) => s + Math.abs(triArea(t)), 0), 'area vs three', 1e-9);
      const sign = Math.sign(triArea(theirs[0]));
      for (const t of ours) assert.ok(Math.sign(triArea(t)) === sign || Math.abs(triArea(t)) < 1e-12, 'orientation');
      assert.deepEqual(ours, theirs, 'identical triangulation');
      closeNum(
        ShapeUtils.area(contour.map((p) => new Vector2(...p))),
        THREE.ShapeUtils.area(contour.map((p) => new THREE.Vector2(...p))),
        'ShapeUtils.area',
      );
    }
  });
});

describe('geometry primitives', () => {
  test('Plane / Box / Circle / Cylinder / Cone / Sphere / Torus / Capsule / Icosahedron equal three', () => {
    const cases: [string, () => AnyGeom, () => AnyGeom][] = [
      ['plane', () => new PlaneGeometry(), () => new THREE.PlaneGeometry()],
      ['plane 3x5', () => new PlaneGeometry(4, 2, 3, 5), () => new THREE.PlaneGeometry(4, 2, 3, 5)],
      ['box', () => new BoxGeometry(), () => new THREE.BoxGeometry()],
      ['box segs', () => new BoxGeometry(2, 3, 4, 2, 3, 4), () => new THREE.BoxGeometry(2, 3, 4, 2, 3, 4)],
      ['circle', () => new CircleGeometry(2, 24), () => new THREE.CircleGeometry(2, 24)],
      ['half circle', () => new CircleGeometry(3, 17, 0, Math.PI), () => new THREE.CircleGeometry(3, 17, 0, Math.PI)],
      ['cylinder', () => new CylinderGeometry(), () => new THREE.CylinderGeometry()],
      ['cylinder open', () => new CylinderGeometry(0.5, 1.5, 3, 9, 4, true, 0.3, 4), () => new THREE.CylinderGeometry(0.5, 1.5, 3, 9, 4, true, 0.3, 4)],
      ['cylinder segs', () => new CylinderGeometry(1, 2, 3, 7, 3), () => new THREE.CylinderGeometry(1, 2, 3, 7, 3)],
      ['cone', () => new ConeGeometry(1.5, 4, 12, 3), () => new THREE.ConeGeometry(1.5, 4, 12, 3)],
      ['sphere', () => new SphereGeometry(), () => new THREE.SphereGeometry()],
      ['sphere partial', () => new SphereGeometry(2, 9, 7, 0.4, 4, 0.3, 2), () => new THREE.SphereGeometry(2, 9, 7, 0.4, 4, 0.3, 2)],
      ['torus', () => new TorusGeometry(), () => new THREE.TorusGeometry()],
      ['torus arc', () => new TorusGeometry(2, 0.3, 8, 30, 3), () => new THREE.TorusGeometry(2, 0.3, 8, 30, 3)],
      ['capsule', () => new CapsuleGeometry(), () => new THREE.CapsuleGeometry()],
      ['capsule segs', () => new CapsuleGeometry(0.5, 2, 6, 12, 3), () => new THREE.CapsuleGeometry(0.5, 2, 6, 12, 3)],
      ['icosahedron', () => new IcosahedronGeometry(), () => new THREE.IcosahedronGeometry()],
      ['icosahedron d1', () => new IcosahedronGeometry(2, 1), () => new THREE.IcosahedronGeometry(2, 1)],
      ['icosahedron d3', () => new IcosahedronGeometry(1.5, 3), () => new THREE.IcosahedronGeometry(1.5, 3)],
      ['big plane (Uint32 index)', () => new PlaneGeometry(1, 1, 300, 300), () => new THREE.PlaneGeometry(1, 1, 300, 300)],
    ];
    for (const [name, a, b] of cases) compareGeometry(name, a(), b());
  });

  test('Lathe / RoundedBox equal three', () => {
    const pts = Array.from({ length: 9 }, (_, i) => [Math.sin(i * 0.3) * 2 + 0.5, (i - 4) * 0.5] as [number, number]);
    compareGeometry('lathe default', new LatheGeometry(), new THREE.LatheGeometry());
    compareGeometry(
      'lathe',
      new LatheGeometry(pts.map((p) => new Vector2(...p)), 16, 0.2, 5),
      new THREE.LatheGeometry(pts.map((p) => new THREE.Vector2(...p)), 16, 0.2, 5),
    );
    compareGeometry('rounded box default', new RoundedBoxGeometry(), new ThreeRoundedBox());
    compareGeometry('rounded box', new RoundedBoxGeometry(2, 1, 3, 4, 0.3), new ThreeRoundedBox(2, 1, 3, 4, 0.3));
    compareGeometry('rounded box s1', new RoundedBoxGeometry(1, 2, 1, 1, 0.5), new ThreeRoundedBox(1, 2, 1, 1, 0.5));
  });

  test('Extrude (bevel, holes, curves, negative bevelOffset, extrudePath) equals three', () => {
    type PathLike = {
      moveTo(x: number, y: number): unknown;
      lineTo(x: number, y: number): unknown;
      quadraticCurveTo(a: number, b: number, c: number, d: number): unknown;
      bezierCurveTo(a: number, b: number, c: number, d: number, e: number, f: number): unknown;
      absarc(x: number, y: number, r: number, a0: number, a1: number, cw: boolean): unknown;
      absellipse(x: number, y: number, rx: number, ry: number, a0: number, a1: number, cw: boolean, rot: number): unknown;
      closePath(): unknown;
    };
    const build = <S extends PathLike & { holes: P[] }, P extends PathLike>(SC: new () => S, PC: new () => P): S[] => {
      const s = new SC();
      s.moveTo(0, 0);
      s.lineTo(4, 0);
      s.quadraticCurveTo(5, 1, 4, 2);
      s.bezierCurveTo(3, 3, 2, 4, 1, 3);
      s.absarc(0.5, 2, 0.5, 0, Math.PI, false);
      s.lineTo(0, 0);
      const h = new PC();
      h.moveTo(1, 0.5);
      h.lineTo(1.5, 0.5);
      h.lineTo(1.5, 1.2);
      h.lineTo(1, 1.2);
      h.closePath();
      s.holes.push(h);
      const h2 = new PC();
      h2.absellipse(3, 1, 0.4, 0.3, 0, Math.PI * 2, false, 0.2);
      s.holes.push(h2);
      const s2 = new SC();
      s2.moveTo(10, 10);
      s2.lineTo(12, 10);
      s2.lineTo(11, 12);
      return [s, s2];
    };
    const ours = build(Shape, Path);
    const theirs = build(THREE.Shape, THREE.Path);
    const optsList = [
      {},
      { depth: 2, bevelEnabled: false, curveSegments: 4 },
      { depth: 0.5, bevelEnabled: true, bevelThickness: 0.1, bevelSize: 0.05, bevelOffset: -0.02, bevelSegments: 4, steps: 3 },
      { depth: 1, bevelEnabled: true, bevelThickness: 0.3, bevelSize: 0.2, bevelSegments: 1, curveSegments: 1 },
    ];
    for (const o of optsList) {
      compareGeometry(`extrude ${JSON.stringify(o)}`, new ExtrudeGeometry(ours, o), new THREE.ExtrudeGeometry(theirs, o), 1e-4);
    }
    const poly: [number, number][] = [[0, 0], [2, 0], [2.5, 1], [1, 2], [-0.5, 1]];
    const sp = new Shape(poly.map((p) => new Vector2(...p)));
    const tsp = new THREE.Shape(poly.map((p) => new THREE.Vector2(...p)));
    const opts = { depth: 0.3, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.05, bevelSegments: 2 };
    compareGeometry('extrude shape(points)', new ExtrudeGeometry(sp, opts), new THREE.ExtrudeGeometry(tsp, opts), 1e-4);
    const pathPts: T3[] = [[0, 0, 0], [1, 2, 0], [3, 2, 1], [5, 0, 2]];
    compareGeometry(
      'extrude path',
      new ExtrudeGeometry(sp, { steps: 12, extrudePath: new CatmullRomCurve3(pathPts.map((p) => new Vector3(...p))) }),
      new THREE.ExtrudeGeometry(tsp, { steps: 12, extrudePath: new THREE.CatmullRomCurve3(pathPts.map((p) => new THREE.Vector3(...p))) }),
      1e-4,
    );
  });

  test('CatmullRomCurve3 / Tube equal three', () => {
    for (const type of ['centripetal', 'chordal', 'catmullrom'] as const) {
      for (const closed of [false, true]) {
        const pts = Array.from({ length: 7 }, randV3);
        const c = new CatmullRomCurve3(pts.map((p) => new Vector3(...p)), closed, type, 0.5);
        const tc = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)), closed, type, 0.5);
        closeNum(c.getLength(), tc.getLength(), 'curve length');
        for (let i = 0; i <= 20; i++) {
          closeV(c.getPointAt(i / 20), tc.getPointAt(i / 20), 'getPointAt');
          closeV(c.getTangentAt(i / 20), tc.getTangentAt(i / 20), 'getTangentAt', 1e-4);
        }
        compareGeometry(`tube ${type} ${closed}`, new TubeGeometry(c, 40, 0.3, 6, closed), new THREE.TubeGeometry(tc, 40, 0.3, 6, closed), 1e-4);
      }
    }
    compareGeometry('tube default', new TubeGeometry(), new THREE.TubeGeometry(), 1e-4);
  });
});

describe('BufferGeometry', () => {
  test('computeVertexNormals / toNonIndexed / applyMatrix4 / center / lookAt / bounds equal three', () => {
    const ours = new SphereGeometry(1, 12, 8);
    const theirs = new THREE.SphereGeometry(1, 12, 8);
    const pos = ours.attributes.position as BufferAttribute;
    const tpos = theirs.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const d = [rand(-0.2, 0.2), rand(-0.2, 0.2), rand(-0.2, 0.2)];
      pos.setXYZ(i, pos.getX(i) + d[0], pos.getY(i) + d[1], pos.getZ(i) + d[2]);
      tpos.setXYZ(i, tpos.getX(i) + d[0], tpos.getY(i) + d[1], tpos.getZ(i) + d[2]);
    }
    ours.computeVertexNormals();
    theirs.computeVertexNormals();
    compareGeometry('computeVertexNormals indexed', ours, theirs);
    const flat = ours.toNonIndexed();
    const tflat = theirs.toNonIndexed();
    flat.computeVertexNormals();
    tflat.computeVertexNormals();
    compareGeometry('toNonIndexed + flat normals', flat, tflat);
    const [m, tm] = randMatrixPair();
    ours.applyMatrix4(m);
    theirs.applyMatrix4(tm);
    compareGeometry('applyMatrix4 (normals via normal matrix)', ours, theirs, 1e-4);
    ours.center();
    theirs.center();
    compareGeometry('center', ours, theirs, 1e-4);
    ours.lookAt(new Vector3(1, 2, 3));
    theirs.lookAt(new THREE.Vector3(1, 2, 3));
    compareGeometry('lookAt', ours, theirs, 1e-4);
    ours.rotateX(0.3).rotateY(-0.5).rotateZ(1).translate(1, 2, 3).scale(2, 0.5, -1);
    theirs.rotateX(0.3).rotateY(-0.5).rotateZ(1).translate(1, 2, 3).scale(2, 0.5, -1);
    compareGeometry('rotate/translate/scale', ours, theirs, 1e-4);
    ours.computeBoundingBox();
    theirs.computeBoundingBox();
    ours.computeBoundingSphere();
    theirs.computeBoundingSphere();
    closeV(ours.boundingBox!.min, theirs.boundingBox!.min, 'bbox min');
    closeV(ours.boundingBox!.max, theirs.boundingBox!.max, 'bbox max');
    closeV(ours.boundingSphere!.center, theirs.boundingSphere!.center, 'bsphere c');
    closeNum(ours.boundingSphere!.radius, theirs.boundingSphere!.radius, 'bsphere r');
    const c = ours.clone();
    compareGeometry('clone', c, ours);
    assert.notEqual(c.attributes.position.array, ours.attributes.position.array, 'clone copies arrays');
    let disposed = 0;
    c.addEventListener('dispose', () => disposed++);
    c.dispose();
    assert.equal(disposed, 1, 'dispose event');
  });

  test('setIndex picks Uint16/Uint32 like three; setFromPoints; drawRange; groups', () => {
    const g = new BufferGeometry().setIndex([0, 1, 65534]);
    const tg = new THREE.BufferGeometry().setIndex([0, 1, 65534]);
    assert.equal(g.index!.array.constructor, tg.index!.array.constructor);
    g.setIndex([0, 1, 65535]);
    tg.setIndex([0, 1, 65535]);
    assert.equal(g.index!.array.constructor, Uint32Array);
    assert.equal(tg.index!.array.constructor, Uint32Array);
    const pts = Array.from({ length: 10 }, () => new Vector3(...randV3()));
    const a = new BufferGeometry().setFromPoints(pts);
    const b = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(p.x, p.y, p.z)));
    compareGeometry('setFromPoints', a, b);
    a.setDrawRange(2, Infinity);
    assert.deepEqual(a.drawRange, { start: 2, count: Infinity });
    a.addGroup(0, 3, 1);
    assert.deepEqual(a.groups, [{ start: 0, count: 3, materialIndex: 1 }]);
    a.clearGroups();
    assert.equal(a.groups.length, 0);
    assert.equal(new InstancedBufferGeometry().instanceCount, Infinity);
  });

  test('interleaved attributes: accessors, bounds, toNonIndexed, applyMatrix4, needsUpdate', () => {
    const data = new Float32Array(8 * 6);
    for (let i = 0; i < data.length; i++) data[i] = rand(-3, 3);
    const ib = new InterleavedBuffer(data.slice(), 6);
    const tib = new THREE.InterleavedBuffer(data.slice(), 6);
    const g = new BufferGeometry();
    const tg = new THREE.BufferGeometry();
    g.setAttribute('position', new InterleavedBufferAttribute(ib, 3, 0));
    g.setAttribute('normal', new InterleavedBufferAttribute(ib, 3, 3));
    tg.setAttribute('position', new THREE.InterleavedBufferAttribute(tib, 3, 0));
    tg.setAttribute('normal', new THREE.InterleavedBufferAttribute(tib, 3, 3));
    g.setIndex([0, 1, 2, 2, 3, 4, 5, 6, 7]);
    tg.setIndex([0, 1, 2, 2, 3, 4, 5, 6, 7]);
    g.computeBoundingSphere();
    tg.computeBoundingSphere();
    closeV(g.boundingSphere!.center, tg.boundingSphere!.center, 'interleaved sphere center');
    closeNum(g.boundingSphere!.radius, tg.boundingSphere!.radius, 'interleaved sphere radius');
    compareGeometry('interleaved toNonIndexed', g.toNonIndexed(), tg.toNonIndexed());
    const [m, tm] = randMatrixPair();
    g.applyMatrix4(m);
    tg.applyMatrix4(tm);
    closeArr(ib.array, tib.array, 'interleaved applyMatrix4', 1e-4);
    const pa = g.attributes.position as InterleavedBufferAttribute;
    assert.equal(pa.count, 8);
    assert.equal(pa.data, (g.attributes.normal as InterleavedBufferAttribute).data, 'shared data');
    assert.equal(pa.isInterleavedBufferAttribute, true);
    const v0 = ib.version;
    pa.needsUpdate = true;
    assert.equal(ib.version, v0 + 1, 'needsUpdate bumps buffer version');
  });

  test('normalized integer attributes match three', () => {
    const a = new Uint16BufferAttribute([0, 0, 0, 0], 2, true);
    const b = new THREE.Uint16BufferAttribute([0, 0, 0, 0], 2, true);
    a.setXY(1, 0.25, 0.75);
    b.setXY(1, 0.25, 0.75);
    closeArr(a.array, b.array, 'normalized set');
    closeNum(a.getY(1), b.getY(1), 'normalized get');
  });

  test('mergeGeometries / mergeVertices equal three', () => {
    const geoms = [new BoxGeometry(1, 2, 3, 2, 1, 1), new SphereGeometry(1, 6, 4), new CylinderGeometry(1, 1, 2, 5)];
    const tgeoms = [new THREE.BoxGeometry(1, 2, 3, 2, 1, 1), new THREE.SphereGeometry(1, 6, 4), new THREE.CylinderGeometry(1, 1, 2, 5)];
    for (const useGroups of [false, true]) {
      compareGeometry(`mergeGeometries ${useGroups}`, mergeGeometries(geoms, useGroups)!, ThreeBGU.mergeGeometries(tgeoms, useGroups)!);
    }
    const flat = geoms.map((g) => g.toNonIndexed());
    const tflat = tgeoms.map((g) => g.toNonIndexed());
    compareGeometry('mergeGeometries non-indexed', mergeGeometries(flat)!, ThreeBGU.mergeGeometries(tflat)!);
    const origError = console.error;
    console.error = () => {};
    try {
      assert.equal(mergeGeometries([geoms[0], flat[1]]), null, 'mixed indexing -> null');
    } finally {
      console.error = origError;
    }
    for (const tol of [1e-4, 1e-5, 1e-2]) {
      for (let k = 0; k < geoms.length; k++) {
        const nn = flat[k].clone().deleteAttribute('normal').deleteAttribute('uv');
        const tnn = tflat[k].clone().deleteAttribute('normal').deleteAttribute('uv');
        compareGeometry(`mergeVertices pos-only ${k} ${tol}`, mergeVertices(nn, tol), ThreeBGU.mergeVertices(tnn, tol));
        compareGeometry(`mergeVertices ${k} ${tol}`, mergeVertices(flat[k], tol), ThreeBGU.mergeVertices(tflat[k], tol));
        compareGeometry(`mergeVertices indexed ${k} ${tol}`, mergeVertices(geoms[k], tol), ThreeBGU.mergeVertices(tgeoms[k], tol));
      }
    }
  });
});

describe('scene graph', () => {
  function buildPair(count: number): [Object3D[], THREE.Object3D[]] {
    const ours: Object3D[] = [new Object3D()];
    const theirs: THREE.Object3D[] = [new THREE.Object3D()];
    for (let i = 1; i < count; i++) {
      const p = randInt(0, i - 1);
      const t = randTRS();
      const a = new Object3D();
      const b = new THREE.Object3D();
      a.position.set(...t.p);
      b.position.set(...t.p);
      a.rotation.set(...t.e, t.o);
      b.rotation.set(...t.e, t.o);
      a.scale.set(...t.s);
      b.scale.set(...t.s);
      ours[p].add(a);
      theirs[p].add(b);
      ours.push(a);
      theirs.push(b);
    }
    return [ours, theirs];
  }

  test('hierarchy world matrices, world position/quaternion/scale/direction equal three', () => {
    const [ours, theirs] = buildPair(120);
    ours[0].updateMatrixWorld();
    theirs[0].updateMatrixWorld();
    for (let i = 0; i < ours.length; i++) {
      closeM(ours[i].matrixWorld, theirs[i].matrixWorld, `matrixWorld ${i}`, 1e-4);
      closeV(ours[i].getWorldPosition(new Vector3()), theirs[i].getWorldPosition(new THREE.Vector3()), 'worldPos', 1e-4);
      closeV(ours[i].getWorldDirection(new Vector3()), theirs[i].getWorldDirection(new THREE.Vector3()), 'worldDir', 1e-4);
    }
    const a = new Object3D();
    const b = new THREE.Object3D();
    const ca = new Object3D();
    const cb = new THREE.Object3D();
    a.add(ca);
    b.add(cb);
    a.rotation.set(0.3, 0.2, -0.4);
    b.rotation.set(0.3, 0.2, -0.4);
    a.scale.set(2, 2, 2);
    b.scale.set(2, 2, 2);
    ca.rotation.set(-1, 0.5, 0.1);
    cb.rotation.set(-1, 0.5, 0.1);
    ca.position.set(1, 2, 3);
    cb.position.set(1, 2, 3);
    closeQ(ca.getWorldQuaternion(new Quaternion()), cb.getWorldQuaternion(new THREE.Quaternion()), 'worldQuat');
    closeV(ca.getWorldScale(new Vector3()), cb.getWorldScale(new THREE.Vector3()), 'worldScale');
    const lp = new Vector3(4, 5, 6);
    closeV(ca.worldToLocal(ca.localToWorld(lp.clone())), lp, 'local<->world');
    closeV(ca.localToWorld(lp.clone()), cb.localToWorld(new THREE.Vector3(4, 5, 6)), 'localToWorld');
  });

  test('lookAt (objects, cameras, lights, rotated parents), attach, rotate/translate', () => {
    const [ours, theirs] = buildPair(30);
    for (let k = 0; k < 30; k++) {
      const i = randInt(1, ours.length - 1);
      const t = randV3();
      ours[i].lookAt(new Vector3(...t));
      theirs[i].lookAt(new THREE.Vector3(...t));
      closeQ(ours[i].quaternion, theirs[i].quaternion, 'lookAt', 1e-4);
    }
    const cam = new PerspectiveCamera();
    const tcam = new THREE.PerspectiveCamera();
    const light = new DirectionalLight();
    const tlight = new THREE.DirectionalLight();
    ours[3].add(cam, light);
    theirs[3].add(tcam, tlight);
    cam.lookAt(1, 2, 3);
    tcam.lookAt(1, 2, 3);
    light.lookAt(-1, 2, 0);
    tlight.lookAt(-1, 2, 0);
    closeQ(cam.quaternion, tcam.quaternion, 'camera lookAt', 1e-4);
    closeQ(light.quaternion, tlight.quaternion, 'light lookAt', 1e-4);
    closeV(cam.getWorldDirection(new Vector3()), tcam.getWorldDirection(new THREE.Vector3()), 'camera dir', 1e-4);
    ours[0].updateMatrixWorld();
    theirs[0].updateMatrixWorld();
    closeM(cam.matrixWorldInverse, tcam.matrixWorldInverse, 'view matrix (scale removed)', 1e-4);
    ours[5].attach(ours[9]);
    theirs[5].attach(theirs[9]);
    ours[0].updateMatrixWorld();
    theirs[0].updateMatrixWorld();
    closeM(ours[9].matrixWorld, theirs[9].matrixWorld, 'attach keeps world', 1e-3);
    ours[4].rotateX(0.3).rotateOnWorldAxis(new Vector3(0, 1, 0), 0.7).translateZ(2).translateOnAxis(new Vector3(1, 0, 0), -1);
    theirs[4].rotateX(0.3).rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), 0.7).translateZ(2).translateOnAxis(new THREE.Vector3(1, 0, 0), -1);
    closeQ(ours[4].quaternion, theirs[4].quaternion, 'rotate');
    closeV(ours[4].position, theirs[4].position, 'translate');
  });

  test('add/remove events, traverse, getObjectByName, layers, clone', () => {
    const root = new Group();
    const a = new Object3D();
    a.name = 'a';
    const b = new Mesh(new BoxGeometry());
    const events: string[] = [];
    a.addEventListener('added', () => events.push('added'));
    a.addEventListener('removed', () => events.push('removed'));
    root.addEventListener('childadded', () => events.push('childadded'));
    root.add(a, b);
    root.remove(a);
    root.add(a);
    assert.deepEqual(events, ['added', 'childadded', 'childadded', 'removed', 'added', 'childadded']);
    a.visible = false;
    a.add(new Object3D());
    let n = 0;
    root.traverse(() => n++);
    let v = 0;
    root.traverseVisible(() => v++);
    assert.equal(n, 4);
    assert.equal(v, 2);
    assert.equal(root.getObjectByName('a'), a);
    const l = new Layers();
    const tl = new THREE.Layers();
    const ops: [('set' | 'enable' | 'disable' | 'toggle'), number][] = [['set', 3], ['enable', 5], ['disable', 0], ['toggle', 31], ['set', 7], ['enable', 0]];
    for (const [fn, ch] of ops) {
      l[fn](ch);
      tl[fn](ch);
      assert.equal(l.mask, tl.mask, `layers ${fn}`);
    }
    l.enableAll();
    tl.enableAll();
    assert.equal(l.mask, tl.mask, 'enableAll');
    const c = root.clone();
    assert.equal(c.children.length, 2);
    assert.equal((c.children[0] as Mesh).geometry, b.geometry, 'clone shares geometry');
    assert.equal(new Scene().background, null);
  });

  test('InstancedMesh round trip and bounds equal three', () => {
    const im = new InstancedMesh(new BoxGeometry(1, 2, 3), undefined, 50);
    const tim = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 2, 3), undefined, 50);
    assert.equal(im.instanceMatrix.usage, 35048, 'DynamicDrawUsage');
    closeArr(im.instanceMatrix.array, tim.instanceMatrix.array, 'identity init');
    for (let i = 0; i < 50; i++) {
      const [m, tm] = randMatrixPair();
      im.setMatrixAt(i, m);
      tim.setMatrixAt(i, tm);
      if (i % 3) {
        const c = new Color(Math.floor(R() * 0xffffff));
        im.setColorAt(i, c);
        tim.setColorAt(i, new THREE.Color(c.r, c.g, c.b));
      }
    }
    closeArr(im.instanceMatrix.array, tim.instanceMatrix.array, 'matrices');
    closeArr(im.instanceColor!.array, tim.instanceColor!.array, 'colors');
    const out = new Matrix4();
    const tout = new THREE.Matrix4();
    im.getMatrixAt(7, out);
    tim.getMatrixAt(7, tout);
    closeM(out, tout, 'getMatrixAt');
    const col = new Color();
    const tcol = new THREE.Color();
    im.getColorAt(4, col);
    tim.getColorAt(4, tcol);
    closeArr(col.toArray(), tcol.toArray(), 'getColorAt');
    im.count = tim.count = 40;
    im.computeBoundingSphere();
    tim.computeBoundingSphere();
    im.computeBoundingBox();
    tim.computeBoundingBox();
    closeV(im.boundingSphere!.center, tim.boundingSphere!.center, 'instanced sphere center', 1e-4);
    closeNum(im.boundingSphere!.radius, tim.boundingSphere!.radius, 'instanced sphere radius', 1e-4);
    closeV(im.boundingBox!.min, tim.boundingBox!.min, 'instanced box min', 1e-4);
    closeV(im.boundingBox!.max, tim.boundingBox!.max, 'instanced box max', 1e-4);
  });

  test('Skeleton boneMatrices and SkinnedMesh bind / skinned bounds equal three', () => {
    const bones: Bone[] = [];
    const tbones: THREE.Bone[] = [];
    for (let i = 0; i < 6; i++) {
      const b = new Bone();
      const tb = new THREE.Bone();
      b.position.set(0, i ? 1 : 0, 0);
      tb.position.set(0, i ? 1 : 0, 0);
      if (i) {
        bones[i - 1].add(b);
        tbones[i - 1].add(tb);
      }
      bones.push(b);
      tbones.push(tb);
    }
    const geo = new CylinderGeometry(0.3, 0.3, 5, 6, 10);
    const tgeo = new THREE.CylinderGeometry(0.3, 0.3, 5, 6, 10);
    const pos = geo.attributes.position;
    const si: number[] = [];
    const sw: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i) + 2.5;
      const k = Math.min(4, Math.floor(y));
      const f = y - k;
      si.push(k, k + 1, 0, 0);
      sw.push(1 - f, f, 0, 0);
    }
    geo.setAttribute('skinIndex', new Uint16BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new Float32BufferAttribute(sw, 4));
    tgeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    tgeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const mesh = new SkinnedMesh(geo);
    const tmesh = new THREE.SkinnedMesh(tgeo);
    mesh.position.set(1, -2, 0.5);
    tmesh.position.set(1, -2, 0.5);
    mesh.add(bones[0]);
    tmesh.add(tbones[0]);
    const sk = new Skeleton(bones);
    const tsk = new THREE.Skeleton(tbones);
    mesh.bind(sk);
    tmesh.bind(tsk);
    closeM(mesh.bindMatrix, tmesh.bindMatrix, 'bindMatrix');
    for (let i = 0; i < 6; i++) closeM(sk.boneInverses[i], tsk.boneInverses[i], `boneInverse ${i}`, 1e-4);
    for (let i = 1; i < 6; i++) {
      const ang = rand(-0.6, 0.6);
      bones[i].rotation.z = ang;
      tbones[i].rotation.z = ang;
      bones[i].scale.setScalar(i === 3 ? 1e-4 : 1);
      tbones[i].scale.setScalar(i === 3 ? 1e-4 : 1);
    }
    mesh.updateMatrixWorld(true);
    tmesh.updateMatrixWorld(true);
    sk.update();
    tsk.update();
    closeArr(sk.boneMatrices, tsk.boneMatrices!, 'boneMatrices', 1e-4);
    closeM(mesh.bindMatrixInverse, tmesh.bindMatrixInverse, 'bindMatrixInverse', 1e-4);
    mesh.computeBoundingBox();
    tmesh.computeBoundingBox();
    closeV(mesh.boundingBox!.min, tmesh.boundingBox!.min, 'skinned box min', 1e-4);
    closeV(mesh.boundingBox!.max, tmesh.boundingBox!.max, 'skinned box max', 1e-4);
    const m2 = new SkinnedMesh(geo);
    m2.bind(new Skeleton(bones), new Matrix4());
    closeM(m2.bindMatrix, new Matrix4(), 'explicit bindMatrix');
    let disposed = 0;
    sk.addEventListener('dispose', () => disposed++);
    sk.dispose();
    assert.equal(disposed, 1);
  });

  test('Raycaster.setFromCamera equals three (perspective, orthographic) and ray.intersectPlane', () => {
    const c = new PerspectiveCamera(50, 1.6, 0.5, 1000);
    const tc = new THREE.PerspectiveCamera(50, 1.6, 0.5, 1000);
    const o = new OrthographicCamera(-20, 20, 12, -12, 0.5, 500);
    const to = new THREE.OrthographicCamera(-20, 20, 12, -12, 0.5, 500);
    for (const cam of [c, tc, o, to]) {
      cam.position.set(10, 30, 40);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld();
    }
    const r = new Raycaster();
    const tr = new THREE.Raycaster();
    const plane = new Plane(new Vector3(0, 1, 0), 0);
    const tplane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    for (let i = 0; i < 200; i++) {
      const p = new Vector2(rand(), rand());
      const tp = new THREE.Vector2(p.x, p.y);
      r.setFromCamera(p, c);
      tr.setFromCamera(tp, tc);
      closeV(r.ray.origin, tr.ray.origin, 'persp origin');
      closeV(r.ray.direction, tr.ray.direction, 'persp direction', 1e-4);
      const hit = r.ray.intersectPlane(plane, new Vector3());
      const thit = tr.ray.intersectPlane(tplane, new THREE.Vector3());
      if (hit && thit) closeV(hit, thit, 'intersectPlane', 1e-3);
      else assert.equal(hit, thit);
      r.setFromCamera(p, o);
      tr.setFromCamera(tp, to);
      closeV(r.ray.origin, tr.ray.origin, 'ortho origin', 1e-4);
      closeV(r.ray.direction, tr.ray.direction, 'ortho direction');
    }
  });

  test('lights: defaults and shadow settings', () => {
    const d = new DirectionalLight(0xffeedd, 2);
    const td = new THREE.DirectionalLight(0xffeedd, 2);
    closeArr(d.color.toArray(), td.color.toArray(), 'light color');
    closeV(d.position, td.position, 'light position');
    assert.equal(d.shadow.camera.left, td.shadow.camera.left);
    assert.equal(d.shadow.camera.far, td.shadow.camera.far);
    assert.equal(d.shadow.mapSize.x, 2048);
    const p = new PointLight(0xffffff, 0, 10, 2);
    const tp = new THREE.PointLight(0xffffff, 0, 10, 2);
    assert.equal(p.distance, tp.distance);
    assert.equal(p.decay, tp.decay);
    p.power = 100;
    tp.power = 100;
    closeNum(p.intensity, tp.intensity, 'power');
  });

  test('MathUtils matches three', () => {
    for (let i = 0; i < 200; i++) {
      const [a, b, t] = [rand(-10, 10), rand(-10, 10), rand(-1, 2)];
      closeNum(MathUtils.clamp(t, 0, 1), THREE.MathUtils.clamp(t, 0, 1));
      closeNum(MathUtils.damp(a, b, 3, 0.016), THREE.MathUtils.damp(a, b, 3, 0.016));
      closeNum(MathUtils.smoothstep(t, 0, 1), THREE.MathUtils.smoothstep(t, 0, 1));
      closeNum(MathUtils.smootherstep(t, 0, 1), THREE.MathUtils.smootherstep(t, 0, 1));
      closeNum(MathUtils.degToRad(a), THREE.MathUtils.degToRad(a));
      closeNum(MathUtils.euclideanModulo(a, 3), THREE.MathUtils.euclideanModulo(a, 3));
      closeNum(MathUtils.pingpong(a, 2), THREE.MathUtils.pingpong(a, 2));
      closeNum(MathUtils.mapLinear(t, 0, 1, a, b), THREE.MathUtils.mapLinear(t, 0, 1, a, b));
      closeNum(MathUtils.inverseLerp(a, b, t), THREE.MathUtils.inverseLerp(a, b, t));
    }
    assert.match(MathUtils.generateUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
