/**
 * Gerstner wave set shared by the GPU (ocean vertex shader, height-field pass) and the CPU
 * (waterHeight / waterNormal). Both sides evaluate exactly the same function:
 *
 *   p0 (undisplaced XZ) → P = (x0 + Dx, H, z0 + Dz·edge)
 *
 * with per-wave amplitude fading driven by the ocean grid resolution at the point's view depth
 * (short waves that the projected grid cannot resolve are removed from the geometry and their slope
 * variance is handed to the shading as extra roughness). World queries (x, z) invert the horizontal
 * displacement with Newton iterations (identically on GPU and CPU).
 */
import { Vector3, Vector4 } from '../../gpu';
import type { SeaState } from './presets';
import { WORLD } from '../../game/world';

export const MAX_WAVES = 12;
/** Gravity in world units (1 unit = 10 m). */
export const G = 0.981;
const TAU = Math.PI * 2;

/** Mulberry32 deterministic PRNG. */
export function rng(seed: number): () => number {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface WaveEval {
  dx: number;
  h: number;
  dz: number;
  sxx: number;
  szz: number;
  sxz: number;
  hx: number;
  hz: number;
  edge: number;
}

export class WaveSet {
  count = 0;
  readonly dirX = new Float64Array(MAX_WAVES);
  readonly dirZ = new Float64Array(MAX_WAVES);
  readonly k = new Float64Array(MAX_WAVES);
  readonly amp = new Float64Array(MAX_WAVES);
  readonly omega = new Float64Array(MAX_WAVES);
  readonly phase0 = new Float64Array(MAX_WAVES);
  readonly qa = new Float64Array(MAX_WAVES);
  readonly lambda = new Float64Array(MAX_WAVES);
  /** Current (wrapped) phase offsets φ0 − ωt. */
  readonly phase = new Float64Array(MAX_WAVES);
  /** Largest crest height (for bounds) and RMS slope of the full set. */
  maxAmp = 0;
  slopeVar = 0;

  /** Grid-resolution fade parameters (mirrors the GPU uniforms). */
  camX = 0;
  camZ = 120;
  invDStep = 1e-4;
  colScale = 2 / 256;
  halfTan = 0.6;
  marginX = 4;
  readonly zFront = WORLD.zFront;

  /** GPU uniforms (shared objects; values updated in place) — spread into every material / pass that evaluates the swell. */
  readonly uniforms = {
    waveA: { value: Array.from({ length: MAX_WAVES }, () => new Vector4()) },
    waveB: { value: Array.from({ length: MAX_WAVES }, () => new Vector4()) },
    /** x: wave count */
    waveInfo: { value: new Vector4() },
    /** x: invDStep, y: 2/cols, z: halfTan, w: marginX */
    waveFade: { value: new Vector4() },
    /** x: camera x, y: camera z, z: zFront */
    waveCam: { value: new Vector4() },
  };

  private readonly e: WaveEval = { dx: 0, h: 0, dz: 0, sxx: 0, szz: 0, sxz: 0, hx: 0, hz: 0, edge: 1 };

  build(sea: SeaState, count: number): void {
    const n = Math.max(1, Math.min(MAX_WAVES, count));
    this.count = n;
    const r = rng(sea.seed * 7919 + 17);
    const wind = (sea.windDir * Math.PI) / 180;
    const spread = (sea.spread * Math.PI) / 180;
    // fixed, well distributed offsets around the wind direction (longest waves closest to the wind)
    const pattern = [0.0, 0.55, -0.5, 0.95, -0.85, 0.25, -0.3, 1.0, -1.0, 0.7, -0.65, 0.4];
    // always generate the full 12-wave spectrum, then keep the n longest so that lower quality
    // levels drop only the shortest waves
    const weights: number[] = [];
    const lambdas: number[] = [];
    for (let i = 0; i < MAX_WAVES; i++) {
      const t = i / (MAX_WAVES - 1);
      const lambda = sea.lambdaMax * Math.pow(sea.lambdaMin / sea.lambdaMax, t) * (0.94 + 0.12 * r());
      lambdas.push(lambda);
      weights.push(Math.pow(lambda / sea.lambdaMax, sea.slope ?? 0.85));
    }
    let sumW2 = 0;
    for (const w of weights) sumW2 += w * w;
    // Hs ≈ 4·σ, σ² = Σ A²/2
    const scale = sea.hs / (4 * Math.sqrt(sumW2 / 2));
    let sumKA = 0;
    let maxAmp = 0;
    let slopeVar = 0;
    for (let i = 0; i < n; i++) {
      const lambda = lambdas[i];
      const k = TAU / lambda;
      let a = weights[i] * scale;
      a = Math.min(a, 0.16 / k); // cap steepness
      const ang = wind + pattern[i] * spread * (0.55 + 0.45 * (i / (MAX_WAVES - 1))) + (r() - 0.5) * 0.12;
      this.dirX[i] = Math.cos(ang);
      this.dirZ[i] = Math.sin(ang);
      this.k[i] = k;
      this.amp[i] = a;
      this.lambda[i] = lambda;
      this.omega[i] = Math.sqrt(G * k) * sea.speed;
      this.phase0[i] = r() * TAU;
      sumKA += k * a;
      maxAmp += a;
      slopeVar += (k * a) ** 2 * 0.5;
    }
    // horizontal (trochoidal) displacement proportional to amplitude, normalised so the surface never folds
    const norm = Math.min(1, 1 / Math.max(1e-6, sumKA));
    for (let i = 0; i < n; i++) this.qa[i] = sea.choppy * this.amp[i] * norm * 0.98;
    this.maxAmp = maxAmp;
    this.slopeVar = slopeVar;
    for (let i = n; i < MAX_WAVES; i++) {
      this.amp[i] = 0;
      this.qa[i] = 0;
    }
    this.setTime(0);
  }

  setTime(t: number): void {
    for (let i = 0; i < this.count; i++) {
      let p = (this.phase0[i] - this.omega[i] * t) % TAU;
      if (p < 0) p += TAU;
      this.phase[i] = p;
    }
    this.pack();
  }

  /** Grid-resolution parameters (must match the ocean mesh in use). */
  setGrid(camX: number, camZ: number, invDStep: number, cols: number, halfTan: number, marginX: number): void {
    this.camX = camX;
    this.camZ = camZ;
    this.invDStep = invDStep;
    this.colScale = 2 / cols;
    this.halfTan = halfTan;
    this.marginX = marginX;
    const u = this.uniforms;
    u.waveFade.value.set(invDStep, this.colScale, halfTan, marginX);
    u.waveCam.value.set(camX, camZ, this.zFront, 0);
  }

  private pack(): void {
    const u = this.uniforms;
    u.waveInfo.value.x = this.count;
    for (let i = 0; i < MAX_WAVES; i++) {
      u.waveA.value[i].set(this.dirX[i], this.dirZ[i], this.k[i], this.amp[i]);
      u.waveB.value[i].set(this.qa[i], this.phase[i], this.lambda[i], 0);
    }
  }

  /** Forward Gerstner evaluation at an undisplaced point (identical to GLSL envGerstner). */
  evalAt(x0: number, z0: number): WaveEval {
    const e = this.e;
    const d = Math.max(this.camZ - z0, 1);
    const rowSp = d * d * this.invDStep;
    const colSp = (d * this.halfTan + this.marginX) * this.colScale;
    const edge = Math.min(1, Math.max(0, (this.zFront - z0) * 0.25));
    let dx = 0;
    let h = 0;
    let dz = 0;
    let sxx = 0;
    let szz = 0;
    let sxz = 0;
    let hx = 0;
    let hz = 0;
    for (let i = 0; i < this.count; i++) {
      const ux = this.dirX[i];
      const uz = this.dirZ[i];
      const sx = ux * colSp;
      const sz = uz * rowSp;
      const sp = Math.max(Math.sqrt(sx * sx + sz * sz), 1e-4);
      const f = smoothstep(3, 6, this.lambda[i] / sp);
      if (f <= 0) continue;
      const a = this.amp[i] * f;
      const qa = this.qa[i] * f;
      const k = this.k[i];
      const th = k * (ux * x0 + uz * z0) + this.phase[i];
      const s = Math.sin(th);
      const c = Math.cos(th);
      dx += qa * ux * c;
      dz += qa * uz * c;
      h += a * s;
      const qk = qa * k * s;
      sxx += qk * ux * ux;
      szz += qk * uz * uz;
      sxz += qk * ux * uz;
      const ak = a * k * c;
      hx += ak * ux;
      hz += ak * uz;
    }
    e.dx = dx;
    e.h = h;
    e.dz = dz * edge;
    e.sxx = sxx;
    e.szz = szz;
    e.sxz = sxz;
    e.hx = hx;
    e.hz = hz;
    e.edge = edge;
    return e;
  }

  /** Invert the horizontal displacement: undisplaced point whose displaced XZ is (x, z). */
  private invert(x: number, z: number): WaveEval {
    let x0 = x;
    let z0 = z;
    let e = this.evalAt(x0, z0);
    for (let it = 0; it < 3; it++) {
      const fx = x0 + e.dx - x;
      const fz = z0 + e.dz - z;
      const a = 1 - e.sxx;
      const b = -e.sxz;
      const c = -e.sxz * e.edge;
      const dd = 1 - e.szz * e.edge;
      let det = a * dd - b * c;
      if (det < 0.1) det = 0.1;
      x0 -= (dd * fx - b * fz) / det;
      z0 -= (-c * fx + a * fz) / det;
      e = this.evalAt(x0, z0);
    }
    return e;
  }

  height(x: number, z: number): number {
    return this.invert(x, z).h;
  }

  normal(x: number, z: number, out: Vector3): Vector3 {
    const e = this.invert(x, z);
    return gerstnerNormal(e, out);
  }
}

/** Normal of the displaced surface from the accumulated partial sums (cross(Tz, Tx)). */
export function gerstnerNormal(e: WaveEval, out: Vector3): Vector3 {
  // Tx = (1 - sxx, hx, -sxz·edge), Tz = (-sxz, hz, 1 - szz·edge)
  const txx = 1 - e.sxx;
  const txy = e.hx;
  const txz = -e.sxz * e.edge;
  const tzx = -e.sxz;
  const tzy = e.hz;
  const tzz = 1 - e.szz * e.edge;
  out.set(tzy * txz - tzz * txy, tzz * txx - tzx * txz, tzx * txy - tzy * txx);
  return out.normalize();
}

export function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * WGSL twin of WaveSet.evalAt / invert. `U` is the expression that holds the WaveSet uniforms (`material` in a
 * ShaderMaterial, the params struct of a compute pass). Every evaluation of the swell on the GPU goes through
 * these functions, so the ocean mesh, the height field, the foam injection and the CPU queries agree.
 */
export function gerstnerWGSL(U: string): string {
  return /* wgsl */ `
struct WvEval { D: vec3f, S: vec3f, Hg: vec2f, lost: f32, edge: f32 }

// D = (dx, h, dz·edge); S = (sxx, szz, sxz); Hg = (hx, hz); edge factor; lost = slope variance removed by the fade.
fn wvGerstner(p0: vec2f) -> WvEval {
  var e: WvEval;
  let d = max(${U}.waveCam.y - p0.y, 1.0);
  let rowSp = d * d * ${U}.waveFade.x;
  let colSp = (d * ${U}.waveFade.z + ${U}.waveFade.w) * ${U}.waveFade.y;
  e.edge = clamp((${U}.waveCam.z - p0.y) * 0.25, 0.0, 1.0);
  e.D = vec3f(0.0); e.S = vec3f(0.0); e.Hg = vec2f(0.0); e.lost = 0.0;
  let n = i32(${U}.waveInfo.x + 0.5);
  for (var i = 0; i < ${MAX_WAVES}; i++) {
    if (i >= n) { break; }
    let a = ${U}.waveA[i];
    let b = ${U}.waveB[i];
    let sp = max(length(vec2f(a.x * colSp, a.y * rowSp)), 1e-4);
    let f = smoothstep(3.0, 6.0, b.z / sp);
    let ka0 = a.w * a.z;
    e.lost += (1.0 - f) * ka0 * ka0 * 0.5;
    if (f <= 0.0) { continue; }
    let amp = a.w * f;
    let qa = b.x * f;
    let th = a.z * dot(a.xy, p0) + b.y;
    let s = sin(th);
    let c = cos(th);
    e.D.x += qa * a.x * c;
    e.D.z += qa * a.y * c;
    e.D.y += amp * s;
    let qk = qa * a.z * s;
    e.S += qk * vec3f(a.x * a.x, a.y * a.y, a.x * a.y);
    e.Hg += amp * a.z * c * a.xy;
  }
  e.D.z *= e.edge;
  return e;
}

fn wvNormal(e: WvEval) -> vec3f {
  let Tx = vec3f(1.0 - e.S.x, e.Hg.x, -e.S.z * e.edge);
  let Tz = vec3f(-e.S.z, e.Hg.y, 1.0 - e.S.y * e.edge);
  return normalize(cross(Tz, Tx));
}

fn wvJacobian(e: WvEval) -> f32 {
  return (1.0 - e.S.x) * (1.0 - e.S.y * e.edge) - e.S.z * e.S.z * e.edge;
}

// Swell at displaced world XZ — Newton inversion of the horizontal displacement, identical to the CPU.
fn wvAt(p: vec2f) -> WvEval {
  var p0 = p;
  var e = wvGerstner(p0);
  for (var it = 0; it < 3; it++) {
    let F = p0 + e.D.xz - p;
    let a = 1.0 - e.S.x;
    let b = -e.S.z;
    let c = -e.S.z * e.edge;
    let dd = 1.0 - e.S.y * e.edge;
    let det = max(a * dd - b * c, 0.1);
    p0 -= vec2f(dd * F.x - b * F.y, -c * F.x + a * F.y) / det;
    e = wvGerstner(p0);
  }
  return e;
}
`;
}
