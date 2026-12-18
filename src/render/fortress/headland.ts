/**
 * "Azure Headland Bastion" terrain (team 0): a natural sedimentary headland, built as a signed distance
 * field and meshed with surface nets (fine near the visible faces, coarse elsewhere).
 *
 *  base   = smax( (y − H(x,z))·gN , w(y) − D(x,z) )      H: land height, D: distance to the coastline
 *  detail = dipping hard/soft strata (ledges + overhangs), vertical joints / gullies, lumps, wave-cut
 *           notch, sea caves; faded out on turret pads / building flats so the concrete sits cleanly.
 * Per-vertex attributes: color (strata tint, streaks), aRock (grass weight, baked SDF ambient occlusion).
 */
import { BufferAttribute, BufferGeometry } from '../../gpu';
import { FORTRESS_TURRET_SLOTS } from '../../game/world';
import { Noise3, clamp01, smax, smin, smoothstep } from './noise';
import { computeNormals, surfaceNets, type SdfField } from './surfaceNets';
import { wasmModule, type HeadlandData } from '../../wasm';

export interface Flat {
  x: number;
  z: number;
  y: number;
  /** Radius of the exactly flat area. */
  r: number;
  /** Blend width to the natural terrain. */
  blend: number;
  /** Optional square footprint (half sizes) instead of a disc. */
  hx?: number;
  hz?: number;
}

export interface CutBox {
  min: [number, number, number];
  max: [number, number, number];
  r: number;
}

// sea-level coastline (x, z): front edge → tip → +X shore receding to the back
const COAST: [number, number][] = [
  [-700, 7.2], [-640, 7.4], [-590, 7.0], [-545, 7.4], [-500, 7.1], [-460, 7.4], [-420, 7.0], [-388, 7.4],
  [-362, 7.2], [-342, 7.6], [-328, 7.6], [-318, 7.4], [-311, 6.6], [-306.2, 4.7], [-303.1, 2.0],
  [-301.4, -1.6], [-300.9, -5.5], [-301.2, -10], [-302.4, -15], [-304.6, -21], [-307.6, -28], [-312, -36],
  [-318, -45], [-326, -55], [-336, -65], [-348, -76], [-362, -87], [-380, -98], [-402, -110],
  [-430, -121], [-470, -132], [-530, -142], [-600, -148], [-700, -152],
];

// crest ramp: height of the hillside behind the coast as a function of x
const RAMP_X = [-292, -300, -304, -309, -312, -318, -331, -340, -352, -362, -378, -400, -430, -480, -560, -700];
const RAMP_Y = [-2, 2.2, 4.4, 9.3, 12.6, 17.2, 24.2, 29.2, 33.4, 36.0, 37.6, 38.6, 40.2, 41.6, 42.6, 43.0];
// extra rise of the spine behind the pad line
const SPINE_X = [-292, -300, -304, -312, -330, -350, -362, -380, -420, -700];
const SPINE_Y = [0, 3, 5.5, 8.5, 10.5, 9.5, 6, 3, 2, 2];
// height of the vertical sea cliff at the waterline
const CLIFF_X = [-292, -300, -306, -312, -322, -334, -346, -354, -362, -372, -700];
const CLIFF_Y = [0.6, 1.6, 2.6, 3.6, 4.4, 5.6, 8.0, 13.0, 24.0, 36.0, 43.0];

function interp(xs: number[], ys: number[], x: number): number {
  // xs descending
  if (x >= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) {
    if (x >= xs[i]) {
      const t = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
      const s = t * t * (3 - 2 * t);
      return ys[i - 1] + (ys[i] - ys[i - 1]) * (0.35 * t + 0.65 * s);
    }
  }
  return ys[ys.length - 1];
}

export interface HeadlandOptions {
  lod: 0 | 1 | 2;
  flats: Flat[];
  cuts: CutBox[];
  seed?: number;
}

export interface HeadlandResult {
  geometry: BufferGeometry;
  /** Ground height of the smooth base surface (pads/flats exact). */
  heightAt(x: number, z: number): number;
  /** Signed distance (approx.) of the final field, for placement tests. */
  sdf(x: number, y: number, z: number): number;
  stats: { ms: number; triangles: number; vertices: number; phases?: Record<string, number> };
}

// ───────────────────────────────────────────────────────────── 2D base fields

const GX0 = -720;
const GX1 = -288;
const GZ0 = -170;
const GZ1 = 16;

class Fields2D {
  readonly step: number;
  readonly nx: number;
  readonly nz: number;
  readonly H: Float32Array;
  readonly G: Float32Array; // 1/sqrt(1+|∇H|²)
  readonly D: Float32Array; // coast distance (+ inland)
  readonly F: Float32Array; // flat/pad mask (1 on flats → detail faded)
  readonly W: Float32Array; // strata warp

  constructor(
    step: number,
    readonly noise: Noise3,
    readonly flats: Flat[],
  ) {
    this.step = step;
    this.nx = Math.ceil((GX1 - GX0) / step) + 1;
    this.nz = Math.ceil((GZ1 - GZ0) / step) + 1;
    const n = this.nx * this.nz;
    this.H = new Float32Array(n);
    this.G = new Float32Array(n);
    this.D = new Float32Array(n);
    this.F = new Float32Array(n);
    this.W = new Float32Array(n);
    this.build();
  }

  private coastDistance(x: number, z: number): number {
    let best = 1e9;
    for (let i = 0; i < COAST.length - 1; i++) {
      const [ax, az] = COAST[i];
      const [bx, bz] = COAST[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const t = clamp01(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz));
      const px = ax + dx * t - x;
      const pz = az + dz * t - z;
      const d = px * px + pz * pz;
      if (d < best) best = d;
    }
    // inside test: polygon closed through the far inland side (x = -760)
    let inside = false;
    const poly = COAST;
    const m = poly.length;
    for (let i = 0, j = m - 1; i <= m; j = i, i++) {
      const pi = i < m ? poly[i] : ([-760, -152] as [number, number]);
      const pj = j < m ? poly[j] : ([-760, -152] as [number, number]);
      if (pi[1] > z !== pj[1] > z && x < ((pj[0] - pi[0]) * (z - pi[1])) / (pj[1] - pi[1]) + pi[0]) inside = !inside;
    }
    // closing edges via (-760, 8.6) → start
    {
      const a: [number, number] = [-760, -152];
      const b: [number, number] = [-760, 8.6];
      if (a[1] > z !== b[1] > z && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
      const c: [number, number] = poly[0];
      if (b[1] > z !== c[1] > z && x < ((c[0] - b[0]) * (z - b[1])) / (c[1] - b[1]) + b[0]) inside = !inside;
    }
    const d = Math.sqrt(best);
    return inside ? d : -d;
  }

  private build(): void {
    const { nx, nz, step, noise } = this;
    for (let k = 0; k < nz; k++) {
      const z = GZ0 + k * step;
      for (let i = 0; i < nx; i++) {
        const x = GX0 + i * step;
        const o = k * nx + i;
        let d = this.coastDistance(x, z);
        // irregular coastline (bays / points), weaker at the tip where the gate complex sits
        const tip = smoothstep(-318, -302, x) * smoothstep(-22, -4, z);
        const cove = noise.fbm2(x * 0.021 + 3.1, z * 0.021 - 1.7, 3) * 4.2;
        d += (cove + noise.fbm2(x * 0.06 + 9.3, z * 0.06, 2) * 1.3 + noise.noise2(x * 0.19, z * 0.19) * 0.35) * (1 - tip * 0.85);
        this.D[o] = d;
        const R = interp(RAMP_X, RAMP_Y, x);
        const c = Math.min(R, interp(CLIFF_X, CLIFF_Y, x));
        const dp = Math.max(1.5, (R - c) * 0.62);
        const dd = Math.max(0, d);
        let h = c + (R - c) * smoothstep(0.15, dp, dd);
        // spine: the hillside keeps rising behind the emplacement line, so the pads read as ledges
        // cut into a mountainside instead of defining a stepped skyline
        const spineA = interp(SPINE_X, SPINE_Y, x);
        h += spineA * smoothstep(-2.5, -26, z) * smoothstep(dp * 0.6, dp + 6, dd);
        // inland undulation and a summit ridge behind the plateau
        const inland = smoothstep(2, 14, dd);
        h += noise.fbm2(x * 0.018 + 7.7, z * 0.018 + 2.2, 4) * 3.2 * inland;
        const sx = x + 408;
        const sz = z + 60;
        h += 19 * Math.exp(-(sx * sx + sz * sz) / (34 * 34)) * inland;
        const rx = x + 470;
        const rz = z + 78;
        h += 12 * Math.exp(-(rx * rx * 0.25 + rz * rz) / (40 * 40)) * inland;
        // shoulder knolls between the emplacements (break the ramp silhouette)
        h += 3.2 * Math.exp(-((x + 326) ** 2 + (z + 14) ** 2) / 30) * inland;
        h += 2.8 * Math.exp(-((x + 346) ** 2 + (z + 16) ** 2) / 40) * inland;
        h += 4.0 * Math.exp(-((x + 314) ** 2 + (z + 22) ** 2) / 28) * inland;
        // flats / pads
        let fm = 0;
        for (const f of this.flats) {
          let q: number;
          if (f.hx !== undefined && f.hz !== undefined) {
            const ex = Math.max(0, Math.abs(x - f.x) - f.hx);
            const ez = Math.max(0, Math.abs(z - f.z) - f.hz);
            q = Math.hypot(ex, ez);
          } else q = Math.max(0, Math.hypot(x - f.x, z - f.z) - f.r);
          const w = 1 - smoothstep(0, f.blend, q);
          if (w > 0) {
            h = h + (f.y - h) * w;
            fm = Math.max(fm, 1 - smoothstep(0, f.blend * 0.6 + 0.8, q));
          }
        }
        this.H[o] = h;
        this.F[o] = fm;
        this.W[o] = noise.fbm2(x * 0.021 - 4.4, z * 0.021 + 9.1, 3) * 1.6;
      }
    }
    // gradient normaliser
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const o = k * nx + i;
        const hx = (this.H[k * nx + Math.min(nx - 1, i + 1)] - this.H[k * nx + Math.max(0, i - 1)]) / (2 * step);
        const hz = (this.H[Math.min(nz - 1, k + 1) * nx + i] - this.H[Math.max(0, k - 1) * nx + i]) / (2 * step);
        this.G[o] = 1 / Math.sqrt(1 + hx * hx + hz * hz);
      }
    }
  }

  /** Bilinear sample of all fields into `out` [H, G, D, F, W]. */
  sample(x: number, z: number, out: Float32Array): void {
    const fx = Math.min(this.nx - 1.001, Math.max(0, (x - GX0) / this.step));
    const fz = Math.min(this.nz - 1.001, Math.max(0, (z - GZ0) / this.step));
    const i = Math.floor(fx);
    const k = Math.floor(fz);
    const tx = fx - i;
    const tz = fz - k;
    const o00 = k * this.nx + i;
    const o10 = o00 + 1;
    const o01 = o00 + this.nx;
    const o11 = o01 + 1;
    const w00 = (1 - tx) * (1 - tz);
    const w10 = tx * (1 - tz);
    const w01 = (1 - tx) * tz;
    const w11 = tx * tz;
    out[0] = this.H[o00] * w00 + this.H[o10] * w10 + this.H[o01] * w01 + this.H[o11] * w11;
    out[1] = this.G[o00] * w00 + this.G[o10] * w10 + this.G[o01] * w01 + this.G[o11] * w11;
    out[2] = this.D[o00] * w00 + this.D[o10] * w10 + this.D[o01] * w01 + this.D[o11] * w11;
    out[3] = this.F[o00] * w00 + this.F[o10] * w10 + this.F[o01] * w01 + this.F[o11] * w11;
    out[4] = this.W[o00] * w00 + this.W[o10] * w10 + this.W[o01] * w01 + this.W[o11] * w11;
  }
}

// ───────────────────────────────────────────────────────────── 3D field

/** Cliff-face inset as a function of height (wave-cut notch, slight underwater flare). */
function wallInset(y: number): number {
  const notch = Math.exp(-((y - 0.9) * (y - 0.9)) / 1.6) * 1.15;
  const flare = -0.55 * smoothstep(-2, -16, y);
  return 0.15 + notch + flare;
}

const CAVES: [number, number, number, number, number, number][] = [
  // x, y, z, rx, ry, rz
  [-366, 1.2, 9.0, 2.6, 2.6, 4.2],
  [-404, 0.8, 9.1, 3.3, 3.1, 5.0],
  [-437, 1.6, 9.0, 2.2, 2.6, 3.8],
  [-339.5, 0.6, 9.0, 1.7, 1.6, 2.8],
];

class HeadlandField implements SdfField {
  private readonly tmp = new Float32Array(5);
  private H = 0;
  private G = 1;
  private D = 0;
  private F = 0;
  private W = 0;
  private x = 0;
  private z = 0;
  private bandLo = 0;
  private bandHi = 0;
  private nearCave = false;
  private nearCut = false;
  private inSkip = false;
  /** Interior of the fine box during the coarse pass: only the cheap base field is needed there. */
  skip: { x0: number; x1: number; y0: number; y1: number; z0: number } | null = null;
  readonly band = 3.1;
  private readonly wcache: Float32Array;
  private readonly wy0: number;
  private readonly wys: number;

  constructor(
    readonly f2: Fields2D,
    readonly n: Noise3,
    readonly cuts: CutBox[],
  ) {
    this.wy0 = -60;
    this.wys = 0.05;
    this.wcache = new Float32Array(Math.ceil(140 / this.wys) + 2);
    for (let i = 0; i < this.wcache.length; i++) this.wcache[i] = wallInset(this.wy0 + i * this.wys);
  }

  private wall(y: number): number {
    const f = (y - this.wy0) / this.wys;
    const i = Math.max(0, Math.min(this.wcache.length - 2, Math.floor(f)));
    const t = f - i;
    return this.wcache[i] + (this.wcache[i + 1] - this.wcache[i]) * t;
  }

  column(x: number, z: number): void {
    this.f2.sample(x, z, this.tmp);
    this.H = this.tmp[0];
    this.G = this.tmp[1];
    this.D = this.tmp[2];
    this.F = this.tmp[3];
    this.W = this.tmp[4];
    this.x = x;
    this.z = z;
    const sk = this.skip;
    this.inSkip = sk !== null && x > sk.x0 && x < sk.x1 && z > sk.z0;
    this.nearCave = false;
    for (const c of CAVES) if (Math.abs(x - c[0]) < c[3] * 1.7 + 1 && Math.abs(z - c[2]) < c[5] * 1.7 + 1) this.nearCave = true;
    this.nearCut = false;
    for (const c of this.cuts) if (x > c.min[0] - 2 && x < c.max[0] + 2 && z > c.min[2] - 2 && z < c.max[2] + 2) this.nearCut = true;
    // y-range where |base| can be within the detail band
    const b = this.band / Math.max(0.2, this.G);
    if (this.D > 2.2 + this.band) {
      this.bandLo = this.H - b;
      this.bandHi = this.H + b;
    } else {
      this.bandLo = -1e9;
      this.bandHi = this.H + b;
    }
  }

  private base(y: number): number {
    const fh = (y - this.H) * this.G;
    const fw = this.wall(y) - this.D;
    let f = smax(fh, fw, 0.9);
    // keep everything behind the cutaway plane (soft cut)
    f = smax(f, this.z - 11.4, 0.35);
    return f;
  }

  value(y: number): number {
    const f = this.base(y);
    if (this.inSkip && y > this.skip!.y0 && y < this.skip!.y1) return f;
    if (y < this.bandLo || y > this.bandHi || f > this.band || f < -this.band) {
      if (this.nearCut || this.nearCave) return this.detailCarveOnly(f, this.x, y, this.z);
      return f;
    }
    return this.detail(f, this.x, y, this.z);
  }

  private detail(f: number, x: number, y: number, z: number): number {
    const n = this.n;
    const fade = 1 - this.F;
    if (fade > 0.001) {
      // strata: dipping layers, alternating hardness → protruding ledges and recessed soft bands
      const yl0 = y + x * 0.045 - z * 0.03 + this.W;
      // irregular layer thickness (monotonic warp of the layer coordinate)
      const yl = yl0 + 1.2 * Math.sin(yl0 * 0.37 + 1.3) + 0.6 * Math.sin(yl0 * 0.83);
      const T = 2.3;
      const t = yl / T;
      const li = Math.floor(t);
      const fr = t - li;
      let hsh = Math.imul(li | 0, 374761393) ^ 0x9e3779b9;
      hsh = Math.imul(hsh ^ (hsh >>> 13), 1274126177);
      const hard = ((hsh ^ (hsh >>> 16)) >>> 0) / 4294967296;
      const bump = smoothstep(0.0, 0.18, fr) * smoothstep(1.0, 0.8, fr);
      let d = -(hard - 0.42) * 1.1 * bump;
      // big lumps / buttresses
      d += n.noise(x * 0.05, y * 0.065 + 4.1, z * 0.05) * 1.7;
      const f1 = f + d * fade;
      if (f1 > 2.1 || f1 < -2.1) f = f1;
      else {
        // vertical joints and gullies, finer lumps
        const j = n.noise(x * 0.11 + 31.7, y * 0.022, z * 0.11 - 12.9);
        const jj = 1 - Math.abs(j);
        d += jj * jj * jj * 1.5 - 0.36;
        d += n.noise(x * 0.17 + 5.5, y * 0.19, z * 0.17 - 3.3) * 0.6;
        if (f1 > -0.9 && f1 < 0.9) d += n.noise(x * 0.45 - 2.1, y * 0.45 + 9.7, z * 0.45 + 1.3) * 0.2;
        f += d * fade;
      }
    }
    if (this.nearCave) {
      for (let i = 0; i < CAVES.length; i++) {
        const c = CAVES[i];
        const dx = (x - c[0]) / c[3];
        const dy = (y - c[1]) / c[4];
        const dz = (z - c[2]) / c[5];
        const q = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (q < 1.6) f = smax(f, (1 - q) * Math.min(c[3], c[4]), 0.6);
      }
    }
    if (this.nearCut) {
      for (let i = 0; i < this.cuts.length; i++) {
        const c = this.cuts[i];
        const cx = (c.min[0] + c.max[0]) / 2;
        const cy = (c.min[1] + c.max[1]) / 2;
        const cz = (c.min[2] + c.max[2]) / 2;
        const qx = Math.abs(x - cx) - (c.max[0] - c.min[0]) / 2 + c.r;
        const qy = Math.abs(y - cy) - (c.max[1] - c.min[1]) / 2 + c.r;
        const qz = Math.abs(z - cz) - (c.max[2] - c.min[2]) / 2 + c.r;
        const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
        const inside = Math.min(Math.max(qx, qy, qz), 0);
        const box = outside + inside - c.r;
        f = smax(f, -box, 0.5);
      }
    }
    return f;
  }

  private detailCarveOnly(f: number, x: number, y: number, z: number): number {
    if (f > 0) return f;
    // carving can open cavities deep inside the base solid
    for (let i = 0; i < this.cuts.length; i++) {
      const c = this.cuts[i];
      if (x < c.min[0] - 1 || x > c.max[0] + 1 || y < c.min[1] - 1 || y > c.max[1] + 1 || z < c.min[2] - 1 || z > c.max[2] + 1) continue;
      const cx = (c.min[0] + c.max[0]) / 2;
      const cy = (c.min[1] + c.max[1]) / 2;
      const cz = (c.min[2] + c.max[2]) / 2;
      const qx = Math.abs(x - cx) - (c.max[0] - c.min[0]) / 2 + c.r;
      const qy = Math.abs(y - cy) - (c.max[1] - c.min[1]) / 2 + c.r;
      const qz = Math.abs(z - cz) - (c.max[2] - c.min[2]) / 2 + c.r;
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
      const inside = Math.min(Math.max(qx, qy, qz), 0);
      f = smax(f, -(outside + inside - c.r), 0.5);
    }
    return f;
  }

  /** Full evaluation at an arbitrary point (for AO / placement). */
  at(x: number, y: number, z: number): number {
    this.column(x, z);
    return this.value(y);
  }
}

// ───────────────────────────────────────────────────────────── build

export function buildHeadland(opts: HeadlandOptions): HeadlandResult {
  const t0 = performance.now();
  const noise = new Noise3(opts.seed ?? 1337);
  const lod = opts.lod;
  const f2 = new Fields2D(lod === 2 ? 2.2 : 1.5, noise, opts.flats);
  const field = new HeadlandField(f2, noise, opts.cuts);

  const fineS = lod === 0 ? 0.55 : lod === 1 ? 0.92 : 1.6;
  const coarseS = lod === 0 ? 1.4 : lod === 1 ? 2.2 : 3.4;
  // fine box: the faces the game camera can see
  const FX0 = -436;
  const FX1 = -292;
  const FY0 = -18;
  const FY1 = 50;
  const FZ0 = -32;
  const FZ1 = 11.8;
  const tA = performance.now();
  const fine = surfaceNets(field, {
    x0: FX0,
    y0: FY0,
    z0: FZ0,
    nx: Math.ceil((FX1 - FX0) / fineS) + 1,
    ny: Math.ceil((FY1 - FY0) / fineS) + 1,
    nz: Math.ceil((FZ1 - FZ0) / fineS) + 1,
    s: fineS,
  });
  const tB = performance.now();
  // coarse box: everything else (skipping the fine region minus a small overlap)
  const ov = coarseS * 0.75;
  const CX0 = -660;
  const CZ0 = -150;
  // corners deeper than one coarse cell inside the skipped box only feed skipped cells
  field.skip = { x0: FX0 + ov + coarseS * 1.5, x1: FX1 + 10, y0: FY0 + ov + coarseS * 1.5, y1: FY1 - ov - coarseS * 1.5, z0: FZ0 + ov + coarseS * 1.5 };
  const coarse = surfaceNets(field, {
    x0: CX0,
    y0: -22,
    z0: CZ0,
    nx: Math.ceil((FX1 - CX0) / coarseS) + 1,
    ny: Math.ceil((66 + 22) / coarseS) + 1,
    nz: Math.ceil((FZ1 - CZ0) / coarseS) + 1,
    s: coarseS,
    skipCell: (x, y, z) => x > FX0 + ov && x < FX1 && y > FY0 + ov && y < FY1 - ov && z > FZ0 + ov,
  });

  field.skip = null;
  const tC = performance.now();
  // merge the two meshes
  const vCount = fine.vertexCount + coarse.vertexCount;
  const pos = new Float32Array(vCount * 3);
  pos.set(fine.positions, 0);
  pos.set(coarse.positions, fine.vertexCount * 3);
  const idx = new Uint32Array(fine.indices.length + coarse.indices.length);
  idx.set(fine.indices, 0);
  for (let i = 0; i < coarse.indices.length; i++) idx[fine.indices.length + i] = coarse.indices[i] + fine.vertexCount;
  const nor = computeNormals(pos, idx, vCount);

  // ── per-vertex shading data: SDF ambient occlusion, strata colour, streaks, grass weight
  const col = new Float32Array(vCount * 3);
  const rock = new Float32Array(vCount * 2);
  const aoD = lod === 0 ? [0.8, 2.2, 5.5] : [1.0, 2.6, 6];
  const aoW = lod === 0 ? [0.38, 0.34, 0.28] : [0.36, 0.36, 0.28];
  const tmp = new Float32Array(5);
  for (let v = 0; v < vCount; v++) {
    const x = pos[v * 3];
    const y = pos[v * 3 + 1];
    const z = pos[v * 3 + 2];
    const nx = nor[v * 3];
    const ny = nor[v * 3 + 1];
    const nz = nor[v * 3 + 2];
    // ambient occlusion along the normal
    let occ = 0;
    for (let s = 0; s < aoD.length; s++) {
      const d = aoD[s];
      const fv = field.at(x + nx * d, y + ny * d, z + nz * d);
      occ += aoW[s] * clamp01((d - fv) / d);
    }
    const ao = clamp01(1 - occ * 1.35);
    // strata colour bands (same layering as the geometry)
    f2.sample(x, z, tmp);
    const yl0 = y + x * 0.045 - z * 0.03 + tmp[4];
    const yl = yl0 + 1.2 * Math.sin(yl0 * 0.37 + 1.3) + 0.6 * Math.sin(yl0 * 0.83);
    const li = Math.floor(yl / 2.3);
    let h = Math.imul(li | 0, 668265263) ^ 0x51ed27;
    h = Math.imul(h ^ (h >>> 15), 2246822519);
    const r1 = ((h ^ (h >>> 13)) >>> 0) / 4294967296;
    const band = noise.noise(x * 0.03, yl * 0.9, z * 0.03) * 0.5 + 0.5;
    // palette: dark shale / grey siltstone / warm sandstone
    let cr: number;
    let cg: number;
    let cb: number;
    if (r1 < 0.42) {
      cr = 0.105;
      cg = 0.1;
      cb = 0.092;
    } else if (r1 < 0.78) {
      cr = 0.17;
      cg = 0.158;
      cb = 0.138;
    } else {
      cr = 0.255;
      cg = 0.21;
      cb = 0.155;
    }
    const varK = 0.82 + band * 0.36;
    cr *= varK;
    cg *= varK;
    cb *= varK;
    // vertical run-off streaks on steep faces (dark) + pale salt / guano streaks high on the cliff
    const steep = 1 - Math.abs(ny);
    const st = noise.noise(x * 0.42 + 3.3, y * 0.035, z * 0.42 - 8.1);
    const dark = smoothstep(0.15, 0.55, st) * steep * 0.45;
    const pale = smoothstep(0.42, 0.7, -st) * steep * smoothstep(6, 18, y) * 0.35;
    cr = cr * (1 - dark) + pale * 0.22;
    cg = cg * (1 - dark) + pale * 0.21;
    cb = cb * (1 - dark) + pale * 0.19;
    // sun-bleached tops, iron staining near the base
    const iron = smoothstep(6, 1.5, y) * smoothstep(-1, 1, y) * 0.35 * steep;
    cr *= 1 + iron * 0.5;
    cg *= 1 + iron * 0.15;
    // grass weight: gentle slopes above the splash zone, not under overhangs
    const flat = smoothstep(0.5, 0.82, ny);
    const gN = noise.noise(x * 0.09 + 1.1, y * 0.09, z * 0.09 + 7.3) * 0.5 + 0.5;
    const grass = flat * smoothstep(2.8, 6.5, y) * smoothstep(0.35, 0.7, ao) * (0.55 + gN * 0.6);
    col[v * 3] = cr;
    col[v * 3 + 1] = cg;
    col[v * 3 + 2] = cb;
    rock[v * 2] = clamp01(grass);
    rock[v * 2 + 1] = 0.25 + 0.75 * ao;
    void nz;
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('normal', new BufferAttribute(nor, 3));
  geo.setAttribute('color', new BufferAttribute(col, 3));
  geo.setAttribute('aRock', new BufferAttribute(rock, 2));
  geo.setAttribute('aShow', new BufferAttribute(new Float32Array(vCount * 2), 2));
  geo.setIndex(new BufferAttribute(idx, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();

  const tmp2 = new Float32Array(5);
  return {
    geometry: geo,
    heightAt(x: number, z: number) {
      f2.sample(x, z, tmp2);
      return tmp2[0];
    },
    sdf: (x, y, z) => field.at(x, y, z),
    stats: {
      ms: performance.now() - t0,
      triangles: idx.length / 3,
      vertices: vCount,
      phases: { prep: tA - t0, fine: tB - tA, coarse: tC - tB, attrs: performance.now() - tC },
    },
  };
}

/** Wraps the WebAssembly generator's output (same arrays as buildHeadland's geometry) as a HeadlandResult. */
export function headlandFromData(d: HeadlandData): HeadlandResult {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(d.positions, 3));
  geo.setAttribute('normal', new BufferAttribute(d.normals, 3));
  geo.setAttribute('color', new BufferAttribute(d.colors, 3));
  geo.setAttribute('aRock', new BufferAttribute(d.rock, 2));
  geo.setAttribute('aShow', new BufferAttribute(new Float32Array(d.vertexCount * 2), 2));
  geo.setIndex(new BufferAttribute(d.indices, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return {
    geometry: geo,
    heightAt: (x, z) => d.heightAt(x, z),
    sdf: (x, y, z) => d.sdf(x, y, z),
    stats: { ms: d.stats.ms, triangles: d.triangleCount, vertices: d.vertexCount, phases: { ...d.stats.phases, wasm: 1 } },
  };
}

/** Which generator built the last headland ('wasm' | 'ts'), for stats / the report. */
export let lastHeadlandBackend: 'wasm' | 'ts' = 'ts';

/**
 * The game's entry point: the Rust/WebAssembly generator (src/wasm) when it has been loaded
 * (prepareFortressAssets / initWasm resolved), else the TypeScript reference buildHeadland() above.
 * heightAt / sdf of a WASM result stay valid only until the next headland build.
 */
export function buildHeadlandAuto(opts: HeadlandOptions): HeadlandResult {
  const w = wasmModule();
  if (w) {
    try {
      const r = headlandFromData(w.buildHeadlandData(opts));
      lastHeadlandBackend = 'wasm';
      return r;
    } catch (e) {
      console.warn('[fortress] WASM headland failed, using the TypeScript generator', e);
    }
  }
  lastHeadlandBackend = 'ts';
  return buildHeadland(opts);
}

/** Flats for the turret pads of team 0 (radius per turret kind). */
export function turretFlats(): Flat[] {
  const R: Record<string, number> = {
    coastalGun: 3.8,
    heavyGun: 5.4,
    aaGun: 2.9,
    ciws: 2.3,
    missileBattery: 3.6,
    torpedoTube: 0,
  };
  const out: Flat[] = [];
  for (const s of FORTRESS_TURRET_SLOTS) {
    if (s.kind === 'torpedoTube') continue;
    out.push({ x: s.x, z: s.z, y: s.y, r: R[s.kind], blend: 3.4 });
  }
  return out;
}

export { smin };
