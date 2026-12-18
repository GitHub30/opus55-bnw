/**
 * Procedural seabed: deep sandy basin mid-lane (≈ -34) rising to rocky coastal shelves toward x = ±300,
 * extending from the cutaway plane back ~1.6 km so that every view ray below the front edge ends on it.
 * The height function is plain TypeScript, shared by the mesh and Environment.seabedHeight().
 * Boulders are smooth, high-resolution displaced spheres (instanced), denser near the coasts.
 * Materials are StandardMaterials; the environment chunk (envModulateLighting / envFog) applies the water optics
 * (depth absorption, caustics, in-scatter) to them like to every other lit material.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Euler,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  Quaternion,
  StandardMaterial,
  Vector2,
  Vector3,
  mergeVertices,
  type Texture,
} from '../../gpu';
import { WORLD } from '../../game/world';
import { rng, smoothstep } from './waves';

// ─────────────────────────────────────────────────────────────── deterministic noise

function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iz | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz) * 2 - 1;
}
function fbm(x: number, z: number, oct: number): number {
  let s = 0;
  let a = 0.5;
  let n = 0;
  for (let i = 0; i < oct; i++) {
    s += a * vnoise(x, z);
    n += a;
    x = x * 2.03 + 17.1;
    z = z * 2.03 - 5.3;
    a *= 0.5;
  }
  return s / n;
}
function ridged(x: number, z: number, oct: number): number {
  let s = 0;
  let a = 0.5;
  let n = 0;
  for (let i = 0; i < oct; i++) {
    const v = 1 - Math.abs(vnoise(x, z));
    s += a * v * v;
    n += a;
    x = x * 2.1 + 3.7;
    z = z * 2.1 + 9.2;
    a *= 0.5;
  }
  return s / n;
}

/** Seabed height (world units, negative) at (x, z). */
export function seabedHeightAt(x: number, z: number): number {
  const ax = Math.abs(x);
  const coast = smoothstep(140, 300, ax);
  let h = WORLD.seabedY + Math.cos(x / 97) * 1.2 + Math.cos(x / 41 + 1.3) * 0.6;
  h += coast * 19.5; // ≈ -14 at the fortress fronts
  h += smoothstep(298, 352, ax) * 8.5; // coastal shelf ≈ -5.5 under the fortresses
  // the basin deepens a little toward the back
  h -= smoothstep(-40, -700, z) * 9;
  // sand dunes / swales
  h += fbm(x / 70 + 3.1, z / 55 - 1.7, 4) * (2.6 + coast * 1.5);
  // rocky outcrops toward the coasts and along a few reefs
  const reef = smoothstep(0.55, 0.85, fbm(x / 180 + 9.0, z / 140 + 2.0, 3) * 0.5 + 0.5);
  const rock = ridged(x / 24 + 1.3, z / 21 - 4.2, 4);
  h += rock * (coast * 5.5 + reef * 3.5) - (coast * 2.2 + reef * 1.2);
  // never break the surface (waves can trough to ≈ -1.5 in storms)
  h = Math.min(h, -3.2 - fbm(x / 13, z / 13, 2) * 0.4);
  // far back the floor rises to just below the (flat, distant) surface so that even near-horizontal
  // underwater view rays terminate on geometry (seen through > 1 km of water it is pure water colour)
  const back = smoothstep(-1150, -1690, z);
  return h + (-0.25 - h) * back;
}

/** Rockiness 0..1 (vertex colour / boulder density). */
function rockinessAt(x: number, z: number): number {
  const ax = Math.abs(x);
  const coast = smoothstep(170, 320, ax);
  const reef = smoothstep(0.55, 0.85, fbm(x / 180 + 9.0, z / 140 + 2.0, 3) * 0.5 + 0.5);
  return Math.min(1, coast * 0.85 + reef * 0.7);
}

function axisSamples(from: number, to: number, dense: number, denseHalf: number, growth: number, center = 0): number[] {
  // symmetric around `center`: dense spacing inside ±denseHalf, then geometric growth
  const out: number[] = [];
  const pos: number[] = [];
  let x = 0;
  while (x < denseHalf) {
    pos.push(x);
    x += dense;
  }
  let step = dense;
  while (x < Math.max(Math.abs(to - center), Math.abs(from - center))) {
    pos.push(x);
    step *= growth;
    x += step;
  }
  pos.push(x);
  for (let i = pos.length - 1; i > 0; i--) out.push(center - pos[i]);
  for (const p of pos) out.push(center + p);
  return out.filter((v, i, a) => (i === 0 || v > a[i - 1]) && v >= from - step && v <= to + step);
}

export interface SeabedOptions {
  lowSpec: boolean;
  sand: Texture;
  sandNormal: Texture;
}

export class Seabed {
  readonly group = new Group();
  readonly materials: StandardMaterial[] = [];
  private readonly geos: BufferGeometry[] = [];

  constructor(opts: SeabedOptions) {
    this.group.name = 'env.seabed';
    const low = opts.lowSpec;
    const xs = axisSamples(-2600, 2600, low ? 4 : 2, 540, low ? 1.16 : 1.1);
    // z: dense right behind the cutaway, geometric toward the back
    const zs: number[] = [];
    // first row exactly on the cutaway plane (a hair behind it, so it counts as submerged)
    let z = WORLD.zFront - 0.01;
    let step = low ? 2.2 : 1.25;
    while (z > -1700) {
      zs.push(z);
      z -= step;
      if (z < WORLD.zFront - 40) step *= low ? 1.06 : 1.032;
    }
    zs.push(-1700);
    const nx = xs.length;
    const nz = zs.length;
    const pos = new Float32Array(nx * nz * 3);
    const nor = new Float32Array(nx * nz * 3);
    const uv = new Float32Array(nx * nz * 2);
    const col = new Float32Array(nx * nz * 3);
    let k = 0;
    const e = 0.6;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const x = xs[i];
        const zz = zs[j];
        const h = seabedHeightAt(x, zz);
        const hx = seabedHeightAt(x + e, zz) - seabedHeightAt(x - e, zz);
        const hz = seabedHeightAt(x, zz + e) - seabedHeightAt(x, zz - e);
        const n = new Vector3(-hx / (2 * e), 1, -hz / (2 * e)).normalize();
        pos[k * 3] = x;
        pos[k * 3 + 1] = h;
        pos[k * 3 + 2] = zz;
        nor[k * 3] = n.x;
        nor[k * 3 + 1] = n.y;
        nor[k * 3 + 2] = n.z;
        uv[k * 2] = x / 13;
        uv[k * 2 + 1] = zz / 13;
        const r = rockinessAt(x, zz);
        const steep = 1 - n.y;
        const rocky = Math.min(1, r * 0.6 + smoothstep(0.08, 0.35, steep));
        const shallow = smoothstep(-20, -6, h);
        const silt = smoothstep(0.2, 0.7, fbm(x / 40 + 2, zz / 40 - 7, 3) * 0.5 + 0.5) * (1 - rocky);
        // sand → silt → rock (grey-brown) with greenish algae in shallow water
        let cr = 1.0 - silt * 0.22 - rocky * 0.5;
        let cg = 0.98 - silt * 0.2 - rocky * 0.5;
        let cb = 0.92 - silt * 0.16 - rocky * 0.5;
        const algae = shallow * rocky * 0.7;
        cr *= 1 - algae * 0.45;
        cg *= 1 - algae * 0.15;
        cb *= 1 - algae * 0.5;
        col[k * 3] = cr;
        col[k * 3 + 1] = cg;
        col[k * 3 + 2] = cb;
        k++;
      }
    }
    const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
    k = 0;
    for (let j = 0; j < nz - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i;
        const b = a + 1;
        const c = a + nx;
        const d = c + 1;
        // counter-clockwise seen from above (rows run away from the camera)
        idx[k++] = a;
        idx[k++] = b;
        idx[k++] = c;
        idx[k++] = b;
        idx[k++] = d;
        idx[k++] = c;
      }
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('normal', new BufferAttribute(nor, 3));
    geo.setAttribute('uv', new BufferAttribute(uv, 2));
    geo.setAttribute('color', new BufferAttribute(col, 3));
    geo.setIndex(new BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    this.geos.push(geo);
    const sandMat = new StandardMaterial({
      name: 'env.seabed',
      map: opts.sand,
      normalMap: opts.sandNormal,
      normalScale: new Vector2(0.9, 0.9),
      roughness: 0.95,
      metalness: 0,
      vertexColors: true,
      envMapIntensity: 0.6,
    });
    this.materials.push(sandMat);
    const mesh = new Mesh(geo, sandMat);
    mesh.name = 'env.seabedMesh';
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = false;
    this.group.add(mesh);

    // ── cut face: the cross-section of the sea floor on the cutaway plane (sediment strata over rock)
    {
      const depths = [0, 0.35, 0.9, 1.7, 2.8, 4.2, 6, 8.5, 12, 17, 24, 34, 50, 80, 130, 230];
      const nd = depths.length;
      const cpos = new Float32Array(nx * nd * 3);
      const cnor = new Float32Array(nx * nd * 3);
      const ccol = new Float32Array(nx * nd * 3);
      const zc = WORLD.zFront - 0.01;
      let q = 0;
      for (let j = 0; j < nd; j++) {
        for (let i = 0; i < nx; i++) {
          const x = xs[i];
          const top = seabedHeightAt(x, zc);
          const d = depths[j];
          const y = top - d;
          cpos[q * 3] = x;
          cpos[q * 3 + 1] = y;
          cpos[q * 3 + 2] = zc;
          cnor[q * 3 + 2] = 1;
          // strata: wavy sediment bands, darker and greyer with depth, sandy at the top
          const warp = fbm(x / 60 + 4.2, y / 9, 3) * 2.2;
          const band = 0.5 + 0.5 * Math.sin(y * 0.85 + warp * 2.4 + x * 0.006);
          const fine = fbm(x / 7 + 1.1, y / 2.3 - 3.3, 2) * 0.5 + 0.5;
          const sand = smoothstep(2.2, 0.0, d);
          const deep = smoothstep(6, 60, d);
          let r = 0.5 + band * 0.12 + fine * 0.08;
          let g = 0.45 + band * 0.1 + fine * 0.07;
          let b = 0.38 + band * 0.07 + fine * 0.06;
          r = r * (1 - deep * 0.45) + sand * 0.32;
          g = g * (1 - deep * 0.42) + sand * 0.3;
          b = b * (1 - deep * 0.36) + sand * 0.24;
          ccol[q * 3] = r;
          ccol[q * 3 + 1] = g;
          ccol[q * 3 + 2] = b;
          q++;
        }
      }
      const cidx = new Uint32Array((nx - 1) * (nd - 1) * 6);
      q = 0;
      for (let j = 0; j < nd - 1; j++) {
        for (let i = 0; i < nx - 1; i++) {
          const a = j * nx + i;
          const b = a + 1;
          const c = a + nx;
          const d = c + 1;
          cidx[q++] = a;
          cidx[q++] = c;
          cidx[q++] = b;
          cidx[q++] = b;
          cidx[q++] = c;
          cidx[q++] = d;
        }
      }
      const cgeo = new BufferGeometry();
      cgeo.setAttribute('position', new BufferAttribute(cpos, 3));
      cgeo.setAttribute('normal', new BufferAttribute(cnor, 3));
      cgeo.setAttribute('color', new BufferAttribute(ccol, 3));
      cgeo.setIndex(new BufferAttribute(cidx, 1));
      cgeo.computeBoundingSphere();
      this.geos.push(cgeo);
      const cutMat = new StandardMaterial({
        name: 'env.seabedCut',
        color: 0x9a8c78,
        roughness: 1,
        metalness: 0,
        vertexColors: true,
        envMapIntensity: 0.5,
      });
      this.materials.push(cutMat);
      const cut = new Mesh(cgeo, cutMat);
      cut.name = 'env.seabedCut';
      cut.matrixAutoUpdate = false;
      this.group.add(cut);
    }

    // ── boulders
    const rockMat = new StandardMaterial({
      name: 'env.rock',
      color: 0x8a8378,
      roughness: 0.88,
      metalness: 0,
      vertexColors: true,
      envMapIntensity: 0.6,
    });
    this.materials.push(rockMat);
    const variants = low ? 2 : 3;
    const perVariant = low ? 60 : 150;
    const r = rng(4242);
    const m4 = new Matrix4();
    const q = new Quaternion();
    const s = new Vector3();
    const p = new Vector3();
    const eul = new Euler();
    for (let v = 0; v < variants; v++) {
      const g = makeRock(v * 31 + 7, low ? 3 : 5);
      this.geos.push(g);
      const inst = new InstancedMesh(g, rockMat, perVariant);
      inst.name = `env.rocks${v}`;
      let n = 0;
      let guard = 0;
      while (n < perVariant && guard++ < perVariant * 40) {
        // candidates: biased toward the visible near band and the coasts
        const side = r() < 0.5 ? -1 : 1;
        const x = r() < 0.55 ? side * (180 + r() * 260) : (r() * 2 - 1) * 420;
        const zz = WORLD.zFront - 2 - Math.pow(r(), 1.6) * 260;
        const rk = rockinessAt(x, zz);
        if (r() > 0.12 + rk * 0.88) continue;
        const sc = (0.5 + Math.pow(r(), 2.2) * 3.8) * (0.7 + rk * 0.6);
        const h = seabedHeightAt(x, zz);
        p.set(x, h - sc * 0.28, zz);
        eul.set(r() * 0.5 - 0.25, r() * Math.PI * 2, r() * 0.5 - 0.25);
        q.setFromEuler(eul);
        s.set(sc * (0.8 + r() * 0.5), sc * (0.55 + r() * 0.35), sc * (0.8 + r() * 0.5));
        m4.compose(p, q, s);
        inst.setMatrixAt(n++, m4);
      }
      inst.count = n;
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      this.group.add(inst);
    }
  }

  dispose(): void {
    for (const g of this.geos) g.dispose();
    for (const m of this.materials) m.dispose();
  }
}

function makeRock(seed: number, detail: number): BufferGeometry {
  let g: BufferGeometry = new IcosahedronGeometry(1, detail);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g);
  const pos = g.getAttribute('position') as BufferAttribute;
  const r = rng(seed);
  const ox = r() * 100;
  const oz = r() * 100;
  const v = new Vector3();
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const n1 = fbm(v.x * 1.3 + ox, v.z * 1.3 + v.y * 0.7 + oz, 4);
    const n2 = ridged(v.x * 2.8 + oz, v.y * 2.8 - v.z * 0.5 + ox, 3);
    let rad = 1 + n1 * 0.32 + n2 * 0.16;
    // flatter base, slightly faceted (fractured) top
    if (v.y < -0.2) rad *= 1 - (Math.min(0.5, -v.y - 0.2)) * 0.6;
    v.multiplyScalar(rad);
    pos.setXYZ(i, v.x, v.y, v.z);
    const top = smoothstep(0.1, 0.8, v.y / rad);
    const stain = fbm(v.x * 3 + 5, v.z * 3 - 2, 3) * 0.5 + 0.5;
    const base = 0.72 + stain * 0.4;
    colors[i * 3] = base * (1 - top * 0.35);
    colors[i * 3 + 1] = base * (1 - top * 0.08);
    colors[i * 3 + 2] = base * (1 - top * 0.42);
  }
  g.setAttribute('color', new BufferAttribute(colors, 3));
  g.computeVertexNormals();
  return g;
}
