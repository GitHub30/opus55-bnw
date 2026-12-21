/**
 * BufferGeometry utilities for model files that build THREE geometries directly (e.g. with three's own
 * generators). All outputs keep exactly position / normal / uv and are indexed (BatchedMesh friendly).
 *
 *   mergeGeometries(list)          concatenate (position/normal/uv only), indexed output
 *   creaseNormals(g, deg)          crease-angle normals: smooth below `deg`, crisp edges above
 *   uvBox / uvPlanar / uvCylinder  regenerate UVs in world units (consistent texel density)
 *   toContract(g)                  strip extra attributes, ensure index + uv
 *   scaleForLod(n, lod)            segment helper
 */
import * as THREE from 'three';

/** Keep only position/normal/uv, add index and uv if missing. */
export function toContract(g: THREE.BufferGeometry): THREE.BufferGeometry {
  for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'uv') g.deleteAttribute(name);
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) uvBox(g);
  if (!g.index) {
    const n = g.attributes.position.count;
    const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    g.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  return g;
}

/** Concatenate geometries into one indexed geometry with position/normal/uv. */
export function mergeGeometries(list: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  let nv = 0;
  let ni = 0;
  for (const g of list) {
    nv += g.attributes.position.count;
    ni += g.index ? g.index.count : g.attributes.position.count;
  }
  const P = new Float32Array(nv * 3);
  const N = new Float32Array(nv * 3);
  const T = new Float32Array(nv * 2);
  const I = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let vo = 0;
  let io = 0;
  for (const g of list) {
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const t = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      P[(vo + i) * 3] = p.getX(i);
      P[(vo + i) * 3 + 1] = p.getY(i);
      P[(vo + i) * 3 + 2] = p.getZ(i);
      if (n) {
        N[(vo + i) * 3] = n.getX(i);
        N[(vo + i) * 3 + 1] = n.getY(i);
        N[(vo + i) * 3 + 2] = n.getZ(i);
      }
      if (t) {
        T[(vo + i) * 2] = t.getX(i);
        T[(vo + i) * 2 + 1] = t.getY(i);
      }
    }
    if (g.index) for (let i = 0; i < g.index.count; i++) I[io + i] = g.index.getX(i) + vo;
    else for (let i = 0; i < p.count; i++) I[io + i] = i + vo;
    vo += p.count;
    io += g.index ? g.index.count : p.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(P, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(T, 2));
  out.setIndex(new THREE.BufferAttribute(I, 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/**
 * Crease-angle normals: vertices at the same position share a normal only with faces whose normals are
 * within `angleDeg`. Output is indexed (vertices are split where creases occur, welded elsewhere).
 */
export function creaseNormals(g: THREE.BufferGeometry, angleDeg = 35): THREE.BufferGeometry {
  const src = g.index ? g.toNonIndexed() : g;
  const pos = src.attributes.position;
  const uv = src.attributes.uv;
  const nf = pos.count / 3;
  const fn = new Float32Array(nf * 3);
  const fa = new Float32Array(nf);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let f = 0; f < nf; f++) {
    a.fromBufferAttribute(pos, f * 3);
    b.fromBufferAttribute(pos, f * 3 + 1);
    c.fromBufferAttribute(pos, f * 3 + 2);
    b.sub(a);
    c.sub(a);
    b.cross(c);
    const l = b.length();
    fa[f] = l;
    if (l > 0) b.divideScalar(l);
    fn[f * 3] = b.x;
    fn[f * 3 + 1] = b.y;
    fn[f * 3 + 2] = b.z;
  }
  // group corners by position
  const key = (i: number) => `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
  const groups = new Map<string, number[]>();
  for (let i = 0; i < pos.count; i++) {
    const k = key(i);
    let arr = groups.get(k);
    if (!arr) groups.set(k, (arr = []));
    arr.push(i);
  }
  const cos = Math.cos((angleDeg * Math.PI) / 180);
  const N = new Float32Array(pos.count * 3);
  for (const corners of groups.values()) {
    for (const i of corners) {
      const f = (i / 3) | 0;
      let x = 0;
      let y = 0;
      let z = 0;
      for (const j of corners) {
        const h = (j / 3) | 0;
        const d = fn[f * 3] * fn[h * 3] + fn[f * 3 + 1] * fn[h * 3 + 1] + fn[f * 3 + 2] * fn[h * 3 + 2];
        if (d >= cos) {
          x += fn[h * 3] * fa[h];
          y += fn[h * 3 + 1] * fa[h];
          z += fn[h * 3 + 2] * fa[h];
        }
      }
      const l = Math.hypot(x, y, z) || 1;
      N[i * 3] = x / l;
      N[i * 3 + 1] = y / l;
      N[i * 3 + 2] = z / l;
    }
  }
  // weld identical (position, normal, uv)
  const map = new Map<string, number>();
  const P2: number[] = [];
  const N2: number[] = [];
  const T2: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    const u = uv ? uv.getX(i) : 0;
    const v = uv ? uv.getY(i) : 0;
    const k = `${key(i)}|${Math.round(N[i * 3] * 1e3)},${Math.round(N[i * 3 + 1] * 1e3)},${Math.round(N[i * 3 + 2] * 1e3)}|${Math.round(u * 1e4)},${Math.round(v * 1e4)}`;
    let id = map.get(k);
    if (id === undefined) {
      id = P2.length / 3;
      map.set(k, id);
      P2.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      N2.push(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]);
      T2.push(u, v);
    }
    idx.push(id);
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(P2, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(N2, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(T2, 2));
  out.setIndex(P2.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  if (!uv) uvBox(out);
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/** Box-projected UVs in world units (projection axis = dominant normal axis). */
export function uvBox(g: THREE.BufferGeometry, scale = 1): THREE.BufferGeometry {
  const p = g.attributes.position;
  const n = g.attributes.normal;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const nx = n ? Math.abs(n.getX(i)) : 0;
    const ny = n ? Math.abs(n.getY(i)) : 1;
    const nz = n ? Math.abs(n.getZ(i)) : 0;
    let u: number;
    let v: number;
    if (ny >= nx && ny >= nz) {
      u = p.getX(i);
      v = p.getZ(i);
    } else if (nx >= nz) {
      u = p.getZ(i);
      v = p.getY(i);
    } else {
      u = p.getX(i);
      v = p.getY(i);
    }
    uv[i * 2] = u * scale;
    uv[i * 2 + 1] = v * scale;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Planar UVs projected along an axis ('x' | 'y' | 'z'), world units. */
export function uvPlanar(g: THREE.BufferGeometry, axis: 'x' | 'y' | 'z' = 'y', scale = 1): THREE.BufferGeometry {
  const p = g.attributes.position;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const [u, v] = axis === 'x' ? [z, y] : axis === 'y' ? [x, z] : [x, y];
    uv[i * 2] = u * scale;
    uv[i * 2 + 1] = v * scale;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Cylindrical UVs around an axis: u = angle · radius (arc length), v = along axis. */
export function uvCylinder(g: THREE.BufferGeometry, axis: 'x' | 'y' | 'z' = 'y', scale = 1): THREE.BufferGeometry {
  const p = g.attributes.position;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const [a, b, h] = axis === 'x' ? [y, z, x] : axis === 'y' ? [x, z, y] : [x, y, z];
    const r = Math.hypot(a, b);
    uv[i * 2] = Math.atan2(a, b) * r * scale;
    uv[i * 2 + 1] = h * scale;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Scale a segment count by LOD (0: n, 1: ~55 %, 2: ~32 %). */
export function scaleForLod(n: number, lod: 0 | 1 | 2, min = 3): number {
  return Math.max(min, Math.round(n * [1, 0.55, 0.32][lod]));
}
