/// <reference types="node" />
/**
 * Micro benchmark: src/gpu math/scene vs three.js r187 on identical inputs.
 * Each implementation runs in its own child process (so JIT feedback from one cannot slow the other), the two are
 * alternated several times, and the best time per case is kept.
 * Run: npx tsx src/gpu/reference/bench.ts
 *
 * three.js is NOT a dependency of this project: this file is an opt-in reference check of the engine
 * against three.js r187. Install it temporarily, run, then restore the lockfile:
 *   npm i --no-save three@0.187.0 @types/three@0.187.0
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { Matrix4, Vector3 } from '../math';
import { Object3D } from '../scene';

const ITER = 200_000;
const N = 4096;
const NODES = 5000;
const FRAMES = 60;
const ROUNDS = 25;
/** Child-process runs per implementation (alternating order); the machine is shared, so best-of-N filters out noise. */
const REPS = Number(process.env.BENCH_REPS ?? 6);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface MatLike {
  elements: number[];
  multiplyMatrices(a: MatLike, b: MatLike): unknown;
}
interface VecLike {
  copy(v: VecLike): VecLike;
  applyMatrix4(m: MatLike): unknown;
}
interface NodeLike {
  add(o: NodeLike): unknown;
  position: { set(x: number, y: number, z: number): unknown };
  rotation: { set(x: number, y: number, z: number): unknown; y: number };
  scale: { set(x: number, y: number, z: number): unknown };
  updateMatrixWorld(): void;
}
interface Impl {
  mat(): MatLike;
  vec(x: number, y: number, z: number): VecLike;
  node(): NodeLike;
}

const IMPLS: Record<string, Impl> = {
  ours: {
    mat: () => new Matrix4() as unknown as MatLike,
    vec: (x, y, z) => new Vector3(x, y, z) as unknown as VecLike,
    node: () => new Object3D() as unknown as NodeLike,
  },
  three: {
    mat: () => new THREE.Matrix4() as unknown as MatLike,
    vec: (x, y, z) => new THREE.Vector3(x, y, z) as unknown as VecLike,
    node: () => new THREE.Object3D() as unknown as NodeLike,
  },
};

function best(fn: () => void): number {
  for (let i = 0; i < 3; i++) fn();
  let t = Infinity;
  for (let i = 0; i < ROUNDS; i++) {
    const t0 = performance.now();
    fn();
    t = Math.min(t, performance.now() - t0);
  }
  return t;
}

/** Child process: time one implementation; prints JSON {mul, apply, graph} in ms per op / per frame. */
function measure(impl: Impl): Record<string, number> {
  const R = rng(7);
  // Same TRS matrices for both implementations (composed with three, copied by value).
  const tmp = new THREE.Matrix4();
  const mats: MatLike[] = [];
  const vecs: VecLike[] = [];
  for (let i = 0; i < N; i++) {
    tmp.compose(
      new THREE.Vector3(R() * 10, R() * 10, R() * 10),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(R() * 3, R() * 3, R() * 3)),
      new THREE.Vector3(0.5 + R(), 0.5 + R(), 0.5 + R()),
    );
    const m = impl.mat();
    for (let k = 0; k < 16; k++) m.elements[k] = tmp.elements[k];
    mats.push(m);
    vecs.push(impl.vec(R() * 10, R() * 10, R() * 10));
  }
  const out = impl.mat();
  const v = impl.vec(0, 0, 0);
  const mul = best(() => {
    for (let i = 0; i < ITER; i++) out.multiplyMatrices(mats[i & (N - 1)], mats[(i * 7 + 3) & (N - 1)]);
  });
  const apply = best(() => {
    for (let i = 0; i < ITER; i++) v.copy(vecs[i & (N - 1)]).applyMatrix4(mats[(i * 5) & (N - 1)]);
  });
  const r = rng(99);
  const nodes: NodeLike[] = [impl.node()];
  for (let i = 1; i < NODES; i++) {
    const n = impl.node();
    n.position.set(r() * 10, r() * 10, r() * 10);
    n.rotation.set(r() * 3, r() * 3, r() * 3);
    n.scale.set(0.5 + r(), 0.5 + r(), 0.5 + r());
    nodes[Math.max(0, i - 1 - Math.floor(r() * 64))].add(n);
    nodes.push(n);
  }
  const root = nodes[0];
  let f = 0;
  const graph = best(() => {
    for (let i = 0; i < FRAMES; i++) {
      root.rotation.y = f++ * 0.01;
      root.updateMatrixWorld();
    }
  });
  return { mul: (mul * 1e6) / ITER, apply: (apply * 1e6) / ITER, graph: graph / FRAMES };
}

const which = process.argv[2];
if (which === 'ours' || which === 'three') {
  process.stdout.write(JSON.stringify(measure(IMPLS[which])));
} else {
  const self = fileURLToPath(import.meta.url);
  const res: Record<string, Record<string, number>> = { ours: {}, three: {} };
  for (let rep = 0; rep < REPS; rep++) {
    for (const impl of rep & 1 ? ['three', 'ours'] : ['ours', 'three']) {
      const r = JSON.parse(execFileSync(process.execPath, [...process.execArgv, self, impl], { encoding: 'utf8' })) as Record<string, number>;
      for (const k of Object.keys(r)) res[impl][k] = Math.min(res[impl][k] ?? Infinity, r[k]);
    }
  }
  const row = (label: string, k: string, unit: string, digits: number): string =>
    `${label}: ours ${res.ours[k].toFixed(digits)} vs three ${res.three[k].toFixed(digits)} ${unit} (${(res.three[k] / res.ours[k]).toFixed(2)}x)`;
  console.log(
    `[bench] ${row('Matrix4.multiplyMatrices', 'mul', 'ns/op', 1)} | ${row('Vector3.applyMatrix4', 'apply', 'ns/op', 1)} | ${row(
      `Object3D.updateMatrixWorld(${NODES} nodes)`,
      'graph',
      'ms/frame',
      3,
    )}`,
  );
}
