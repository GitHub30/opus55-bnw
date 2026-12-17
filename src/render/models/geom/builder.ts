/**
 * Low-level mesh accumulation for procedural models.
 *
 * `Xform`       – affine transform stack (canvas-like: translate/rotate/scale post-multiply, push/pop).
 * `MeshBuilder` – growable typed arrays (position / normal / uv / index) that transforms every vertex by a
 *                 shared `Xform`. Several builders (one per material) of the same model node share one
 *                 Xform so composite helpers can draw with several materials in the same local frame.
 *
 * Conventions
 *  - Triangles are counter-clockwise seen from the outside. A transform with negative determinant
 *    (mirroring) automatically flips the winding.
 *  - UVs are in WORLD UNITS measured along the surface (1 uv = 1 world unit = 10 m). Materials decide the
 *    texture tiling with `texture.repeat`. Wall faces use v = y − yTop (≤ 0, measured down from the top
 *    edge) so weathering streaks run down from roof and deck edges. Atlas decals use explicit 0..1 UVs.
 *  - Output geometries are indexed and contain exactly position / normal / uv (BatchedMesh friendly).
 */
import * as THREE from 'three';

export class Xform {
  /** Row-major affine 3×4: [a b c tx | d e f ty | g h i tz]. */
  readonly m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  /** Normal matrix (inverse transpose of the 3×3), row-major. */
  readonly n = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  flip = false;
  dirty = false;
  private readonly stack: Float64Array[] = [];

  push(): this {
    this.stack.push(Float64Array.from(this.m));
    return this;
  }
  pop(): this {
    const s = this.stack.pop();
    if (s) {
      this.m.set(s);
      this.dirty = true;
    }
    return this;
  }
  reset(): this {
    this.m.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    this.stack.length = 0;
    this.dirty = true;
    return this;
  }
  translate(x: number, y: number, z: number): this {
    const m = this.m;
    m[3] += m[0] * x + m[1] * y + m[2] * z;
    m[7] += m[4] * x + m[5] * y + m[6] * z;
    m[11] += m[8] * x + m[9] * y + m[10] * z;
    return this;
  }
  rotX(a: number): this {
    if (!a) return this;
    const m = this.m;
    const c = Math.cos(a);
    const s = Math.sin(a);
    for (let r = 0; r < 12; r += 4) {
      const c1 = m[r + 1];
      const c2 = m[r + 2];
      m[r + 1] = c1 * c + c2 * s;
      m[r + 2] = -c1 * s + c2 * c;
    }
    this.dirty = true;
    return this;
  }
  rotY(a: number): this {
    if (!a) return this;
    const m = this.m;
    const c = Math.cos(a);
    const s = Math.sin(a);
    for (let r = 0; r < 12; r += 4) {
      const c0 = m[r];
      const c2 = m[r + 2];
      m[r] = c0 * c - c2 * s;
      m[r + 2] = c0 * s + c2 * c;
    }
    this.dirty = true;
    return this;
  }
  rotZ(a: number): this {
    if (!a) return this;
    const m = this.m;
    const c = Math.cos(a);
    const s = Math.sin(a);
    for (let r = 0; r < 12; r += 4) {
      const c0 = m[r];
      const c1 = m[r + 1];
      m[r] = c0 * c + c1 * s;
      m[r + 1] = -c0 * s + c1 * c;
    }
    this.dirty = true;
    return this;
  }
  scale(x: number, y: number, z: number): this {
    const m = this.m;
    for (let r = 0; r < 12; r += 4) {
      m[r] *= x;
      m[r + 1] *= y;
      m[r + 2] *= z;
    }
    this.dirty = true;
    return this;
  }
  /** Post-multiply by a frame whose columns are the axes u, v, w and origin o (all in current local space). */
  frame(ux: number, uy: number, uz: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, ox = 0, oy = 0, oz = 0): this {
    const m = this.m;
    for (let r = 0; r < 12; r += 4) {
      const a = m[r];
      const b = m[r + 1];
      const c = m[r + 2];
      m[r] = a * ux + b * uy + c * uz;
      m[r + 1] = a * vx + b * vy + c * vz;
      m[r + 2] = a * wx + b * wy + c * wz;
      m[r + 3] += a * ox + b * oy + c * oz;
    }
    this.dirty = true;
    return this;
  }
  /** Frame whose local +Y runs along `dir` (any perpendicular basis), origin at o. */
  alignY(dx: number, dy: number, dz: number, ox = 0, oy = 0, oz = 0): this {
    const l = Math.hypot(dx, dy, dz) || 1;
    dx /= l;
    dy /= l;
    dz /= l;
    // pick a helper axis not parallel to dir
    let hx = 0;
    let hy = 0;
    let hz = 1;
    if (Math.abs(dz) > 0.9) {
      hx = 1;
      hz = 0;
    }
    // u = normalize(h × d)
    let ux = hy * dz - hz * dy;
    let uy = hz * dx - hx * dz;
    let uz = hx * dy - hy * dx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul;
    uy /= ul;
    uz /= ul;
    // w = u × d  (so that u, d, w is right-handed: u × d = w)
    const wx = uy * dz - uz * dy;
    const wy = uz * dx - ux * dz;
    const wz = ux * dy - uy * dx;
    return this.frame(ux, uy, uz, dx, dy, dz, wx, wy, wz, ox, oy, oz);
  }
  update(): void {
    const m = this.m;
    const a = m[0], b = m[1], c = m[2];
    const d = m[4], e = m[5], f = m[6];
    const g = m[8], h = m[9], i = m[10];
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    const inv = det !== 0 ? 1 / det : 0;
    const n = this.n;
    // inverse transpose = cofactor matrix / det
    n[0] = A * inv;
    n[1] = B * inv;
    n[2] = C * inv;
    n[3] = -(b * i - c * h) * inv;
    n[4] = (a * i - c * g) * inv;
    n[5] = -(a * h - b * g) * inv;
    n[6] = (b * f - c * e) * inv;
    n[7] = -(a * f - c * d) * inv;
    n[8] = (a * e - b * d) * inv;
    this.flip = det < 0;
    this.dirty = false;
  }
  /** Transform a point into the parent (node) space. */
  point(x: number, y: number, z: number, out: number[] = [0, 0, 0]): number[] {
    const m = this.m;
    out[0] = m[0] * x + m[1] * y + m[2] * z + m[3];
    out[1] = m[4] * x + m[5] * y + m[6] * z + m[7];
    out[2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    return out;
  }
  /** Transform a direction (linear part only, normalized). */
  dir(x: number, y: number, z: number, out: number[] = [0, 0, 0]): number[] {
    const m = this.m;
    const ox = m[0] * x + m[1] * y + m[2] * z;
    const oy = m[4] * x + m[5] * y + m[6] * z;
    const oz = m[8] * x + m[9] * y + m[10] * z;
    const l = Math.hypot(ox, oy, oz) || 1;
    out[0] = ox / l;
    out[1] = oy / l;
    out[2] = oz / l;
    return out;
  }
}

export class MeshBuilder {
  p: Float32Array;
  n: Float32Array;
  t: Float32Array;
  i: Uint32Array;
  vc = 0;
  ic = 0;

  constructor(
    readonly xf: Xform = new Xform(),
    cap = 1024,
  ) {
    this.p = new Float32Array(cap * 3);
    this.n = new Float32Array(cap * 3);
    this.t = new Float32Array(cap * 2);
    this.i = new Uint32Array(cap * 3);
  }

  get triangles(): number {
    return this.ic / 3;
  }

  private growV(): void {
    const cap = Math.max(1024, (this.p.length / 3) * 2);
    const p = new Float32Array(cap * 3);
    p.set(this.p);
    const n = new Float32Array(cap * 3);
    n.set(this.n);
    const t = new Float32Array(cap * 2);
    t.set(this.t);
    this.p = p;
    this.n = n;
    this.t = t;
  }
  private growI(): void {
    const i = new Uint32Array(Math.max(3072, this.i.length * 2));
    i.set(this.i);
    this.i = i;
  }

  /** Add a vertex in the current local frame. Returns its index. */
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, w: number): number {
    const xf = this.xf;
    if (xf.dirty) xf.update();
    const k = this.vc;
    if ((k + 1) * 3 > this.p.length) this.growV();
    const m = xf.m;
    const q = xf.n;
    const o = k * 3;
    const P = this.p;
    P[o] = m[0] * x + m[1] * y + m[2] * z + m[3];
    P[o + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
    P[o + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    let ax = q[0] * nx + q[1] * ny + q[2] * nz;
    let ay = q[3] * nx + q[4] * ny + q[5] * nz;
    let az = q[6] * nx + q[7] * ny + q[8] * nz;
    const l = Math.sqrt(ax * ax + ay * ay + az * az);
    if (l > 1e-12) {
      ax /= l;
      ay /= l;
      az /= l;
    } else {
      ax = 0;
      ay = 1;
      az = 0;
    }
    const N = this.n;
    N[o] = ax;
    N[o + 1] = ay;
    N[o + 2] = az;
    const T = this.t;
    T[k * 2] = u;
    T[k * 2 + 1] = w;
    this.vc = k + 1;
    return k;
  }

  tri(a: number, b: number, c: number): void {
    if (this.xf.dirty) this.xf.update();
    if (this.ic + 3 > this.i.length) this.growI();
    const I = this.i;
    const o = this.ic;
    I[o] = a;
    if (this.xf.flip) {
      I[o + 1] = c;
      I[o + 2] = b;
    } else {
      I[o + 1] = b;
      I[o + 2] = c;
    }
    this.ic = o + 3;
  }

  /** Quad a-b-c-d counter-clockwise. */
  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /** Triangle in builder (node) space whose positions are already stored: skip if degenerate. */
  triChecked(a: number, b: number, c: number, eps = 1e-12): boolean {
    const P = this.p;
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz <= eps) return false;
    this.tri(a, b, c);
    return true;
  }

  /** Append another builder's data (already in node space). */
  append(o: MeshBuilder): void {
    const base = this.vc;
    while ((this.vc + o.vc) * 3 > this.p.length) this.growV();
    while (this.ic + o.ic > this.i.length) this.growI();
    this.p.set(o.p.subarray(0, o.vc * 3), base * 3);
    this.n.set(o.n.subarray(0, o.vc * 3), base * 3);
    this.t.set(o.t.subarray(0, o.vc * 2), base * 2);
    for (let k = 0; k < o.ic; k++) this.i[this.ic + k] = o.i[k] + base;
    this.vc += o.vc;
    this.ic += o.ic;
  }

  /** Indexed BufferGeometry with exactly position / normal / uv. */
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.p.slice(0, this.vc * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.n.slice(0, this.vc * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(this.t.slice(0, this.vc * 2), 2));
    const idx = this.vc > 65535 ? this.i.slice(0, this.ic) : Uint16Array.from(this.i.subarray(0, this.ic));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}
