/**
 * Procedural texture library for unit models (created lazily, once, shared by all materials).
 *
 * Plate textures are generated from height / weathering fields in typed arrays (deterministic, no assets):
 *   hull*    tile 8 × 4 world units: strakes (2.5 m), staggered butts, frame dishing ("hungry horse"),
 *            weld beads, rust streaks and grime running down from the deck edge (tile top = deck edge).
 *   super*   tile 4 × 2 units: panel seams, stiffener dishing, streaks from roof edges (tile top = top edge).
 *   deck*    tile 4 × 4 units: non-skid grain, plate seams, wear paths, stains (neutral albedo, tinted by colour).
 *   bottom   antifouling albedo (red-brown, faded/mottled), uses the hull normal map.
 * Canvas2D is used for decals: markings atlas (hull numbers, emblems, flag, helideck, draft marks…) and the
 * carrier flight deck (original markings). Texture resolution scales with the quality level.
 *
 * Convention: in generator fields y = 0 is the TOP of the tile (deck / roof edge) and grows downward; rows are
 * flipped when packed so that texture v = 1 is the top edge (UV v = y − yTop ≤ 0 on walls, see builder.ts).
 */
import { CanvasTexture, ClampToEdgeWrapping, DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RGBAFormat, RepeatWrapping, SRGBColorSpace, Texture, UnsignedByteType } from '../../gpu';
import type { QualitySettings } from '../contracts';
import type { Team } from '../../game/ids';
import { rng } from './geom/rng';
import { CARRIER_DECK } from './ships/carrierDeck';

// ─────────────────────────────────────────────────────────────── helpers

const SRGB = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  const c = i / 4095;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  SRGB[i] = Math.round(Math.min(1, Math.max(0, s)) * 255);
}
const toSRGB = (lin: number): number => SRGB[lin <= 0 ? 0 : lin >= 1 ? 4095 : (lin * 4095) | 0];
/** sRGB hex → linear rgb triple. */
export function lin(hex: number): [number, number, number] {
  const f = (c: number) => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return [f((hex >> 16) & 255), f((hex >> 8) & 255), f(hex & 255)];
}

/** Periodic value-noise fBm tile (values ≈ −1..1). */
function noiseTile(S: number, seed: number, base: number, octaves: number, gain = 0.5): Float32Array {
  const out = new Float32Array(S * S);
  const R = rng(seed);
  let amp = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    const L = base << o;
    if (L > S) break;
    const lat = new Float32Array(L * L);
    for (let i = 0; i < lat.length; i++) lat[i] = R() * 2 - 1;
    const cell = S / L;
    for (let y = 0; y < S; y++) {
      const fy = y / cell;
      const y0 = Math.floor(fy);
      let ty = fy - y0;
      ty = ty * ty * (3 - 2 * ty);
      const r0 = (y0 % L) * L;
      const r1 = ((y0 + 1) % L) * L;
      for (let x = 0; x < S; x++) {
        const fx = x / cell;
        const x0 = Math.floor(fx);
        let tx = fx - x0;
        tx = tx * tx * (3 - 2 * tx);
        const c0 = x0 % L;
        const c1 = (x0 + 1) % L;
        const a = lat[r0 + c0] + (lat[r0 + c1] - lat[r0 + c0]) * tx;
        const b = lat[r1 + c0] + (lat[r1 + c1] - lat[r1 + c0]) * tx;
        out[y * S + x] += (a + (b - a) * ty) * amp;
      }
    }
    norm += amp;
    amp *= gain;
  }
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

/** Sample a periodic tile bilinearly; u, v in tile periods. */
function samp(t: Float32Array, S: number, u: number, v: number): number {
  let fx = (u - Math.floor(u)) * S;
  let fy = (v - Math.floor(v)) * S;
  const x0 = fx | 0;
  const y0 = fy | 0;
  fx -= x0;
  fy -= y0;
  const x1 = (x0 + 1) & (S - 1);
  const y1 = (y0 + 1) & (S - 1);
  const r0 = y0 * S;
  const r1 = y1 * S;
  const a = t[r0 + x0] + (t[r0 + x1] - t[r0 + x0]) * fx;
  const b = t[r1 + x0] + (t[r1 + x1] - t[r1 + x0]) * fx;
  return a + (b - a) * fy;
}

/** Fill a W×H field with periodic noise repeated kx × ky times. */
function noiseField(W: number, H: number, tile: Float32Array, S: number, kx: number, ky: number, ox = 0, oy = 0): Float32Array {
  const f = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const v = (y / H) * ky + oy;
    for (let x = 0; x < W; x++) f[y * W + x] = samp(tile, S, (x / W) * kx + ox, v);
  }
  return f;
}

interface Streak {
  x: number;
  y: number;
  len: number;
  w: number;
  a: number;
}
/** Paint downward streaks (max blend) into a field, wrapping horizontally. */
function paintStreaks(f: Float32Array, W: number, H: number, list: readonly Streak[], wob: Float32Array, S: number): void {
  for (const s of list) {
    const y1 = Math.min(H - 1, Math.floor(s.y + s.len));
    for (let y = Math.max(0, Math.floor(s.y)); y <= y1; y++) {
      const t = (y - s.y) / s.len;
      const fall = Math.pow(1 - t, 1.4) * (0.55 + 0.45 * samp(wob, S, s.x * 0.013, y * 0.011 + s.x * 0.37));
      const w = s.w * (1 + t * 0.8);
      const cx = s.x + samp(wob, S, y * 0.004 + s.x * 0.21, s.x * 0.05) * s.w * 0.9;
      const ri = Math.ceil(w * 2);
      for (let dx = -ri; dx <= ri; dx++) {
        const xx = Math.round(cx) + dx;
        const d = (xx - cx) / w;
        const a = s.a * fall * Math.exp(-d * d * 1.6);
        if (a < 0.004) continue;
        const k = y * W + (((xx % W) + W) % W);
        if (a > f[k]) f[k] = a;
      }
    }
  }
}

/** Pack a height field into a tangent-space normal map (OpenGL convention; field y grows downward). */
function heightToNormal(h: Float32Array, W: number, H: number, strength: number): Uint8Array {
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const ym = ((y - 1 + H) % H) * W;
    const yp = ((y + 1) % H) * W;
    const row = (H - 1 - y) * W * 4;
    for (let x = 0; x < W; x++) {
      const xm = (x - 1 + W) % W;
      const xp = (x + 1) % W;
      const dx = (h[y * W + xp] - h[y * W + xm]) * strength;
      const dy = (h[ym + x] - h[yp + x]) * strength; // v up = field y down
      const l = Math.sqrt(dx * dx + dy * dy + 1);
      const o = row + x * 4;
      out[o] = Math.round((-dx / l) * 127.5 + 127.5);
      out[o + 1] = Math.round((-dy / l) * 127.5 + 127.5);
      out[o + 2] = Math.round((1 / l) * 127.5 + 127.5);
      out[o + 3] = 255;
    }
  }
  return out;
}

function canvas2d(w: number, h: number): { c: HTMLCanvasElement | OffscreenCanvas; g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D } {
  let c: HTMLCanvasElement | OffscreenCanvas;
  if (typeof OffscreenCanvas !== 'undefined') c = new OffscreenCanvas(w, h);
  else {
    c = document.createElement('canvas');
    c.width = w;
    c.height = h;
  }
  const g = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  return { c, g };
}

// ─────────────────────────────────────────────────────────────── plate textures

interface PlateParams {
  /** Tile size in world units. */
  uw: number;
  uh: number;
  /** Horizontal seam spacing, vertical seam (butt) spacing, frame spacing (units). */
  strake: number;
  butt: number;
  frame: number;
  dish: number;
  weld: number;
  stagger: boolean;
  /** Streak density (per unit of tile width) from the top edge and from seams. */
  topStreaks: number;
  seamStreaks: number;
  grimeStreaks: number;
  seed: number;
}

interface PlateFields {
  W: number;
  H: number;
  height: Float32Array;
  rust: Float32Array;
  grime: Float32Array;
  mottle: Float32Array;
  patch: Float32Array;
  cavity: Float32Array;
  fine: Float32Array;
}

function plateFields(W: number, H: number, p: PlateParams): PlateFields {
  const R = rng(p.seed);
  const pxu = W / p.uw;
  const S = 256;
  const nA = noiseTile(S, p.seed + 1, 4, 5);
  const nB = noiseTile(S, p.seed + 2, 16, 3);
  const nW = noiseTile(S, p.seed + 3, 8, 3);
  const kx = Math.round(p.uw);
  const ky = Math.round(p.uh);
  const mottle = noiseField(W, H, nA, S, kx * 2, ky * 2);
  const fine = noiseField(W, H, nB, S, kx * 6, ky * 6);
  const height = new Float32Array(W * H);
  const cavity = new Float32Array(W * H);
  const patch = new Float32Array(W * H);
  const sp = p.strake * pxu;
  const bl = p.butt * pxu;
  const fs = p.frame * pxu;
  const nStr = Math.max(1, Math.round(H / sp));
  const spr = H / nStr;
  const nPl = Math.max(1, Math.round(W / bl));
  const blr = W / nPl;
  const nFr = Math.max(1, Math.round(W / fs));
  const fsr = W / nFr;
  const ww = Math.max(0.7, p.weld * pxu);
  // per strake butt offsets and per plate random values
  const offs: number[] = [];
  const plateRnd: number[] = [];
  for (let k = 0; k < nStr; k++) {
    offs.push(p.stagger ? (k % 2) * blr * 0.5 + (R() - 0.5) * blr * 0.3 : 0);
    for (let m = 0; m < nPl; m++) plateRnd.push(R());
  }
  // touch-up patches (rectangles of slightly different paint)
  const patches: number[][] = [];
  const nPatch = Math.round(p.uw * p.uh * 0.9);
  for (let i = 0; i < nPatch; i++) {
    const w = (0.08 + R() * 0.35) * pxu;
    const h = (0.05 + R() * 0.25) * pxu;
    patches.push([R() * W, R() * H, w, h, (R() - 0.5) * 2]);
  }
  for (const [px, py, w, h, val] of patches) {
    for (let y = Math.max(0, py | 0); y < Math.min(H, py + h); y++) {
      for (let x = px | 0; x < px + w; x++) {
        const k = y * W + (((x % W) + W) % W);
        patch[k] = val;
      }
    }
  }
  for (let y = 0; y < H; y++) {
    const k = Math.min(nStr - 1, Math.floor(y / spr));
    const sy = y - k * spr;
    const dyS = Math.min(sy, spr - sy);
    const env = Math.sin((Math.PI * sy) / spr);
    const beadY = Math.exp(-(dyS / ww) * (dyS / ww));
    const off = offs[k];
    for (let x = 0; x < W; x++) {
      const xx = (((x - off) % W) + W) % W;
      const m = Math.floor(xx / blr) % nPl;
      const sx = xx - m * blr;
      const dxB = Math.min(sx, blr - sx);
      const beadX = Math.exp(-(dxB / ww) * (dxB / ww));
      const fxx = (x % fsr) / fsr;
      const s = Math.sin(Math.PI * fxx);
      const dish = -p.dish * s * s * (0.35 + 0.65 * env);
      const pr = plateRnd[k * nPl + m] - 0.5;
      const i = y * W + x;
      const bead = Math.max(beadX, beadY);
      height[i] = bead * 0.3 + dish + pr * 0.18 * env + fine[i] * 0.05 + mottle[i] * 0.08;
      cavity[i] = Math.max(Math.exp(-((dxB - ww * 1.8) ** 2) / (ww * ww)), Math.exp(-((dyS - ww * 1.8) ** 2) / (ww * ww))) * 0.5;
    }
  }
  // streaks
  const rust = new Float32Array(W * H);
  const grime = new Float32Array(W * H);
  const list: Streak[] = [];
  const nTop = Math.round(p.topStreaks * p.uw);
  for (let i = 0; i < nTop; i++) {
    list.push({ x: R() * W, y: R() * 0.02 * pxu, len: (0.15 + R() * R() * 1.2) * pxu, w: (0.004 + R() * 0.008) * pxu, a: 0.35 + R() * 0.6 });
  }
  const nSeam = Math.round(p.seamStreaks * p.uw);
  for (let i = 0; i < nSeam; i++) {
    const k = Math.floor(R() * nStr);
    list.push({ x: R() * W, y: k * spr + R() * 2, len: (0.05 + R() * R() * 0.5) * pxu, w: (0.003 + R() * 0.005) * pxu, a: 0.25 + R() * 0.5 });
  }
  paintStreaks(rust, W, H, list, nW, S);
  const glist: Streak[] = [];
  const nG = Math.round(p.grimeStreaks * p.uw);
  for (let i = 0; i < nG; i++) {
    glist.push({ x: R() * W, y: R() * 0.3 * pxu * (R() < 0.6 ? 0 : 3), len: (0.3 + R() * 1.6) * pxu, w: (0.015 + R() * 0.05) * pxu, a: 0.2 + R() * 0.45 });
  }
  paintStreaks(grime, W, H, glist, nW, S);
  return { W, H, height, rust, grime, mottle, patch, cavity, fine };
}

function plateORM(F: PlateFields, rough: number): Uint8Array {
  const { W, H } = F;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const row = (H - 1 - y) * W * 4;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const ao = 1 - F.cavity[i] * 0.18 - F.grime[i] * 0.15;
      const r = rough + F.fine[i] * 0.06 + F.mottle[i] * 0.08 + F.rust[i] * 0.3 + F.grime[i] * 0.12 + F.patch[i] * 0.04;
      const o = row + x * 4;
      out[o] = Math.round(Math.min(1, Math.max(0, ao)) * 255);
      out[o + 1] = Math.round(Math.min(1, Math.max(0.04, r)) * 255);
      out[o + 2] = 0;
      out[o + 3] = 255;
    }
  }
  return out;
}

const RUST_A = lin(0x6e3a1c);
const RUST_B = lin(0x9a5426);
const GRIME = lin(0x3a3a34);

function plateAlbedo(F: PlateFields, paint: number, rustAmt: number, grimeAmt: number, patchAmt: number): Uint8Array {
  const { W, H } = F;
  const out = new Uint8Array(W * H * 4);
  const [pr, pg, pb] = lin(paint);
  for (let y = 0; y < H; y++) {
    const row = (H - 1 - y) * W * 4;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const m = 1 + F.mottle[i] * 0.07 + F.fine[i] * 0.025 + F.patch[i] * patchAmt;
      let r = pr * m;
      let g = pg * m;
      let b = pb * m;
      const gr = Math.min(1, F.grime[i] * grimeAmt);
      r += (GRIME[0] * 0.6 + r * 0.4 - r) * gr;
      g += (GRIME[1] * 0.6 + g * 0.4 - g) * gr;
      b += (GRIME[2] * 0.6 + b * 0.4 - b) * gr;
      const ru = Math.min(1, F.rust[i] * rustAmt);
      const t = 0.5 + F.fine[i] * 0.5;
      r += (RUST_A[0] + (RUST_B[0] - RUST_A[0]) * t - r) * ru;
      g += (RUST_A[1] + (RUST_B[1] - RUST_A[1]) * t - g) * ru;
      b += (RUST_A[2] + (RUST_B[2] - RUST_A[2]) * t - b) * ru;
      const ao = 1 - F.cavity[i] * 0.07;
      const o = row + x * 4;
      out[o] = toSRGB(r * ao);
      out[o + 1] = toSRGB(g * ao);
      out[o + 2] = toSRGB(b * ao);
      out[o + 3] = 255;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────── team paint

export interface Livery {
  hull: number;
  superstructure: number;
  deck: number;
  accent: number;
  accentBright: number;
  dark: number;
  numeral: string;
  numeralShadow: string;
  prefix: string;
}

/** Team liveries: Azure = cool light haze grey + teal; Ember = warm dark gunmetal + amber. */
export const LIVERY: Record<Team, Livery> = {
  0: {
    hull: 0x8c979e,
    superstructure: 0x9ba5ab,
    deck: 0x4a5055,
    accent: 0x1c9c8c,
    accentBright: 0x2dd4bf,
    dark: 0x0f2a33,
    numeral: '#f4f7f8',
    numeralShadow: '#14262e',
    prefix: 'AF',
  },
  1: {
    hull: 0x4b4744,
    superstructure: 0x55504c,
    deck: 0x37332f,
    accent: 0xc77a0c,
    accentBright: 0xf59e0b,
    dark: 0x140f0a,
    numeral: '#f3ead9',
    numeralShadow: '#8a4a05',
    prefix: 'EA',
  },
};

/** Hull numbers per ship class (fictional, combined with the faction prefix). */
export const HULL_NUMBERS: Record<string, string> = {
  patrol: '61',
  corvette: '118',
  destroyer: '224',
  cruiser: '357',
  battleship: '501',
  carrier: '703',
};

// ─────────────────────────────────────────────────────────────── markings atlas

/** Atlas cells (pixel rects in a 1024×1024 canvas, y down). Use atlasUV() to get texture UVs. */
export const ATLAS: Record<string, [number, number, number, number]> = {
  'num.patrol': [0, 0, 512, 128],
  'num.corvette': [512, 0, 512, 128],
  'num.destroyer': [0, 128, 512, 128],
  'num.cruiser': [512, 128, 512, 128],
  'num.battleship': [0, 256, 512, 128],
  'num.carrier': [512, 256, 512, 128],
  emblem: [0, 384, 256, 256],
  flag: [256, 384, 320, 200],
  helo: [576, 384, 256, 256],
  draft: [832, 384, 64, 256],
  hazard: [0, 640, 512, 48],
  rust: [896, 384, 64, 256],
  stripe: [512, 640, 512, 48],
  ensign: [0, 704, 320, 200],
  roundel: [320, 704, 192, 192],
  warn: [512, 704, 256, 96],
};
export const ATLAS_SIZE = 1024;

/** UV rect [u0, v0, u1, v1] of an atlas cell (v up, CanvasTexture flipY). */
export function atlasUV(name: string): [number, number, number, number] {
  const c = ATLAS[name];
  if (!c) return [0, 0, 1, 1];
  const S = ATLAS_SIZE;
  return [c[0] / S, 1 - (c[1] + c[3]) / S, (c[0] + c[2]) / S, 1 - c[1] / S];
}

type G2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
const hexCss = (h: number) => '#' + h.toString(16).padStart(6, '0');

/** Faction emblem path (in a 0..1 box). Azure: wave chevron. Ember: flame-crowned anchor. */
export function drawEmblem(g: G2D, team: Team, x: number, y: number, s: number, fg: string, bg: string | null): void {
  g.save();
  g.translate(x, y);
  g.scale(s, s);
  if (bg) {
    g.fillStyle = bg;
    g.beginPath();
    g.arc(0.5, 0.5, 0.48, 0, Math.PI * 2);
    g.fill();
  }
  g.fillStyle = fg;
  g.strokeStyle = fg;
  if (team === 0) {
    // chevron made of two swept wave crests
    g.beginPath();
    g.moveTo(0.16, 0.62);
    g.quadraticCurveTo(0.33, 0.5, 0.5, 0.22);
    g.quadraticCurveTo(0.67, 0.5, 0.84, 0.62);
    g.lineTo(0.75, 0.68);
    g.quadraticCurveTo(0.62, 0.55, 0.5, 0.38);
    g.quadraticCurveTo(0.38, 0.55, 0.25, 0.68);
    g.closePath();
    g.fill();
    g.lineWidth = 0.055;
    g.lineCap = 'round';
    for (let i = 0; i < 2; i++) {
      const yy = 0.72 + i * 0.09;
      g.beginPath();
      g.moveTo(0.22, yy);
      g.bezierCurveTo(0.33, yy - 0.06, 0.4, yy + 0.06, 0.5, yy);
      g.bezierCurveTo(0.6, yy - 0.06, 0.67, yy + 0.06, 0.78, yy);
      g.stroke();
    }
  } else {
    // anchor
    g.lineWidth = 0.06;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(0.5, 0.36);
    g.lineTo(0.5, 0.8);
    g.stroke();
    g.beginPath();
    g.arc(0.5, 0.58, 0.24, 0.2 * Math.PI, 0.8 * Math.PI);
    g.stroke();
    g.beginPath();
    g.moveTo(0.36, 0.44);
    g.lineTo(0.64, 0.44);
    g.stroke();
    // flame crown
    g.beginPath();
    g.moveTo(0.5, 0.06);
    g.bezierCurveTo(0.6, 0.16, 0.66, 0.24, 0.6, 0.33);
    g.bezierCurveTo(0.58, 0.27, 0.55, 0.25, 0.53, 0.24);
    g.bezierCurveTo(0.56, 0.3, 0.54, 0.34, 0.5, 0.36);
    g.bezierCurveTo(0.46, 0.34, 0.44, 0.3, 0.47, 0.24);
    g.bezierCurveTo(0.45, 0.25, 0.42, 0.27, 0.4, 0.33);
    g.bezierCurveTo(0.34, 0.24, 0.4, 0.16, 0.5, 0.06);
    g.fill();
  }
  g.restore();
}

function drawFlag(g: G2D, team: Team, x: number, y: number, w: number, h: number): void {
  const L = LIVERY[team];
  g.save();
  g.translate(x, y);
  if (team === 0) {
    g.fillStyle = hexCss(L.accentBright);
    g.fillRect(0, 0, w, h);
    // white diagonal wave band
    g.fillStyle = '#f5fbfb';
    g.beginPath();
    g.moveTo(0, h * 0.62);
    g.bezierCurveTo(w * 0.3, h * 0.45, w * 0.55, h * 0.8, w, h * 0.55);
    g.lineTo(w, h * 0.72);
    g.bezierCurveTo(w * 0.55, h * 0.97, w * 0.3, h * 0.62, 0, h * 0.8);
    g.closePath();
    g.fill();
    drawEmblem(g, 0, w * 0.06, h * 0.06, h * 0.55, '#f5fbfb', null);
  } else {
    g.fillStyle = '#121010';
    g.fillRect(0, 0, w, h);
    g.fillStyle = hexCss(L.accentBright);
    g.fillRect(0, h * 0.78, w, h * 0.1);
    g.beginPath();
    g.moveTo(w * 0.72, 0);
    g.lineTo(w, 0);
    g.lineTo(w, h * 0.78);
    g.lineTo(w * 0.95, h * 0.78);
    g.closePath();
    g.fill();
    drawEmblem(g, 1, w * 0.2, h * 0.06, h * 0.68, hexCss(L.accentBright), null);
  }
  g.restore();
}

function drawNumber(g: G2D, team: Team, text: string, x: number, y: number, w: number, h: number): void {
  const L = LIVERY[team];
  const font = (px: number) => `900 ${px}px "DejaVu Sans", "Arial Black", Arial, Helvetica, sans-serif`;
  g.save();
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  const big = h * 0.86;
  const small = h * 0.34;
  g.font = font(big);
  const wb = g.measureText(text).width;
  g.font = font(small);
  const wp = g.measureText(L.prefix).width;
  const total = wp + h * 0.12 + wb;
  const sx = Math.min(1, (w * 0.94) / total);
  g.translate(x + (w - total * sx) / 2, y + h * 0.92);
  g.scale(sx, 1);
  const draw = (dx: number, dy: number, color: string) => {
    g.fillStyle = color;
    g.font = font(small);
    g.fillText(L.prefix, dx, dy - big + small * 1.05);
    g.font = font(big);
    g.fillText(text, dx + wp + h * 0.12, dy);
  };
  draw(h * 0.07, h * 0.0, L.numeralShadow);
  draw(0, -h * 0.05, L.numeral);
  g.restore();
}

function markingsCanvas(team: Team): HTMLCanvasElement | OffscreenCanvas {
  const S = ATLAS_SIZE;
  const { c, g } = canvas2d(S, S);
  g.clearRect(0, 0, S, S);
  const L = LIVERY[team];
  for (const [id, num] of Object.entries(HULL_NUMBERS)) {
    const r = ATLAS['num.' + id];
    drawNumber(g, team, num, r[0], r[1], r[2], r[3]);
  }
  let r = ATLAS.emblem;
  drawEmblem(g, team, r[0] + 8, r[1] + 8, r[2] - 16, team === 0 ? '#f2fbfa' : hexCss(L.accentBright), team === 0 ? hexCss(L.accent) : '#141010');
  r = ATLAS.flag;
  drawFlag(g, team, r[0], r[1], r[2], r[3]);
  r = ATLAS.ensign;
  drawFlag(g, team, r[0], r[1], r[2], r[3]);
  // helideck: original landing circle with alignment bars
  r = ATLAS.helo;
  {
    const cx = r[0] + r[2] / 2;
    const cy = r[1] + r[3] / 2;
    const R0 = r[2] * 0.42;
    g.strokeStyle = '#f1e9c8';
    g.lineWidth = r[2] * 0.035;
    g.beginPath();
    g.arc(cx, cy, R0, 0, Math.PI * 2);
    g.stroke();
    g.strokeStyle = hexCss(L.accentBright);
    g.lineWidth = r[2] * 0.02;
    g.setLineDash([r[2] * 0.06, r[2] * 0.04]);
    g.beginPath();
    g.arc(cx, cy, R0 * 0.62, 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#f1e9c8';
    g.fillRect(cx - r[2] * 0.012, r[1] + 6, r[2] * 0.024, r[3] - 12);
    g.fillRect(cx - r[2] * 0.15, cy - r[2] * 0.012, r[2] * 0.3, r[2] * 0.024);
  }
  // draft marks: stacked numerals (white, small)
  r = ATLAS.draft;
  g.fillStyle = '#f2f2ee';
  g.font = `700 ${Math.round(r[2] * 0.62)}px "DejaVu Sans", Arial, sans-serif`;
  g.textAlign = 'center';
  for (let i = 0; i < 4; i++) {
    const yy = r[1] + r[3] - (i * r[3]) / 4 - 6;
    g.fillText(String(2 + i * 2), r[0] + r[2] / 2, yy);
    g.fillRect(r[0] + r[2] * 0.2, yy - r[3] / 8, r[2] * 0.6, 3);
  }
  // hazard stripes
  r = ATLAS.hazard;
  g.save();
  g.beginPath();
  g.rect(r[0], r[1], r[2], r[3]);
  g.clip();
  g.fillStyle = '#1a1a1a';
  g.fillRect(r[0], r[1], r[2], r[3]);
  g.fillStyle = '#e8b414';
  for (let x = r[0] - r[3]; x < r[0] + r[2] + r[3]; x += r[3]) {
    g.beginPath();
    g.moveTo(x, r[1] + r[3]);
    g.lineTo(x + r[3] * 0.5, r[1] + r[3]);
    g.lineTo(x + r[3], r[1]);
    g.lineTo(x + r[3] * 0.5, r[1]);
    g.closePath();
    g.fill();
  }
  g.restore();
  // accent stripe (team colour band with a thin light edge)
  r = ATLAS.stripe;
  g.fillStyle = hexCss(L.accentBright);
  g.fillRect(r[0], r[1] + r[3] * 0.25, r[2], r[3] * 0.5);
  g.fillStyle = team === 0 ? '#e9f7f5' : '#1a1410';
  g.fillRect(r[0], r[1] + r[3] * 0.2, r[2], r[3] * 0.05);
  g.fillRect(r[0], r[1] + r[3] * 0.75, r[2], r[3] * 0.05);
  // rust streak decal (alpha gradient)
  r = ATLAS.rust;
  {
    const gr = g.createLinearGradient(0, r[1], 0, r[1] + r[3]);
    gr.addColorStop(0, 'rgba(96,48,22,0.95)');
    gr.addColorStop(0.35, 'rgba(110,58,28,0.6)');
    gr.addColorStop(1, 'rgba(110,58,28,0)');
    g.fillStyle = gr;
    const R = rng(77 + team);
    for (let i = 0; i < 7; i++) {
      const w = 3 + R() * 7;
      const x = r[0] + 10 + R() * (r[2] - 20);
      g.fillRect(x - w / 2, r[1], w, r[3] * (0.4 + R() * 0.6));
    }
  }
  // roundel (small team chevron in a ring, for aircraft / funnel)
  r = ATLAS.roundel;
  drawEmblem(g, team, r[0] + 6, r[1] + 6, r[2] - 12, team === 0 ? '#ffffff' : hexCss(L.accentBright), team === 0 ? hexCss(L.accentBright) : '#1a1410');
  // warning panel text-free: yellow/black border box
  r = ATLAS.warn;
  g.fillStyle = '#d9a514';
  g.fillRect(r[0], r[1], r[2], r[3]);
  g.fillStyle = '#1a1a1a';
  g.fillRect(r[0] + 10, r[1] + 10, r[2] - 20, r[3] - 20);
  return c;
}

// ─────────────────────────────────────────────────────────────── flight deck

function flightDeckCanvas(team: Team, W: number, H: number, nonskid: Float32Array, S: number): HTMLCanvasElement | OffscreenCanvas {
  const { c, g } = canvas2d(W, H);
  const L = LIVERY[team];
  const Dk = CARRIER_DECK;
  // world → canvas (u along x, v along z; canvas y = (z1 − z)/(z1 − z0)·H so +Z (starboard) is at the top)
  const sx = W / (Dk.x1 - Dk.x0);
  const sy = H / (Dk.z1 - Dk.z0);
  const X = (x: number) => (x - Dk.x0) * sx;
  const Y = (z: number) => (Dk.z1 - z) * sy;
  // base non-skid: dark grey with tonal noise and tyre / exhaust marks
  const img = g.createImageData(W, H);
  const d = img.data;
  const base = team === 0 ? [58, 61, 64] : [52, 50, 48];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const n = samp(nonskid, S, (x / W) * 16, (y / H) * 4);
      const n2 = samp(nonskid, S, (x / W) * 96 + 0.3, (y / H) * 24 + 0.7);
      const v = 1 + n * 0.12 + n2 * 0.06;
      const o = (y * W + x) * 4;
      d[o] = base[0] * v;
      d[o + 1] = base[1] * v;
      d[o + 2] = base[2] * v;
      d[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  // plate seams
  g.strokeStyle = 'rgba(20,20,22,0.35)';
  g.lineWidth = 1;
  for (let x = Dk.x0; x < Dk.x1; x += 1.2) {
    g.beginPath();
    g.moveTo(X(x), 0);
    g.lineTo(X(x), H);
    g.stroke();
  }
  for (let z = Dk.z0; z < Dk.z1; z += 0.6) {
    g.beginPath();
    g.moveTo(0, Y(z));
    g.lineTo(W, Y(z));
    g.stroke();
  }
  // landing area: tyre rubber smears along the angled centreline
  const a = Dk.angle;
  const ax = Dk.landing.x0;
  const az = Dk.landing.z0;
  const along = (t: number) => [ax + Math.cos(a) * t, az + Math.sin(a) * t];
  const R = rng(5 + team);
  for (let i = 0; i < 220; i++) {
    const t = Dk.landing.len * (0.12 + R() * 0.55);
    const off = (R() - 0.5) * 1.1;
    const [px, pz] = along(t);
    const qx = px - Math.sin(a) * off;
    const qz = pz + Math.cos(a) * off;
    const len = 0.6 + R() * 2.2;
    g.strokeStyle = `rgba(12,12,12,${0.05 + R() * 0.12})`;
    g.lineWidth = Math.max(1, 0.05 * sy);
    g.beginPath();
    g.moveTo(X(qx), Y(qz));
    g.lineTo(X(qx + Math.cos(a) * len), Y(qz + Math.sin(a) * len));
    g.stroke();
  }
  const line = (pts: number[], color: string, width: number, dash?: number[]) => {
    g.strokeStyle = color;
    g.lineWidth = Math.max(1, width * sy);
    g.setLineDash(dash ? dash.map((v) => v * sx) : []);
    g.beginPath();
    for (let i = 0; i < pts.length; i += 2) {
      if (i === 0) g.moveTo(X(pts[i]), Y(pts[i + 1]));
      else g.lineTo(X(pts[i]), Y(pts[i + 1]));
    }
    g.stroke();
  };
  // deck edge lines
  const E = Dk.outline;
  const edge: number[] = [];
  for (let i = 0; i < E.length; i += 2) edge.push(E[i], E[i + 1]);
  edge.push(E[0], E[1]);
  line(edge, 'rgba(235,235,228,0.9)', 0.05);
  // angled landing area: centreline dashed, edge lines, foul line
  const [ex, ez] = along(Dk.landing.len);
  line([ax, az, ex, ez], 'rgba(240,240,232,0.95)', 0.06, [0.7, 0.45]);
  for (const s of [-1, 1]) {
    const o = (Dk.landing.width / 2) * s;
    const ox = -Math.sin(a) * o;
    const oz = Math.cos(a) * o;
    line([ax + ox, az + oz, ex + ox, ez + oz], 'rgba(236,236,226,0.92)', 0.07);
  }
  // foul line (red/white dashes) across the deck at the landing area forward end
  {
    const [fx, fz] = along(Dk.landing.len * 0.9);
    const o = Dk.landing.width * 0.75;
    line([fx + Math.sin(a) * o, fz - Math.cos(a) * o, fx - Math.sin(a) * o, fz + Math.cos(a) * o], '#d23b2a', 0.07, [0.25, 0.25]);
  }
  // touchdown target: three short bars
  for (let k = 0; k < 3; k++) {
    const [tx, tz] = along(Dk.landing.len * (0.22 + k * 0.05));
    const o = Dk.landing.width * 0.18;
    line([tx + Math.sin(a) * o, tz - Math.cos(a) * o, tx - Math.sin(a) * o, tz + Math.cos(a) * o], 'rgba(240,240,232,0.9)', 0.08);
  }
  // catapult tracks (yellow/white lines)
  for (const cat of Dk.catapults) {
    line([cat.x0, cat.z, cat.x1, cat.z], hexCss(0xe3b51b), 0.05);
    line([cat.x0, cat.z - 0.16, cat.x1, cat.z - 0.16], 'rgba(235,235,228,0.75)', 0.025, [0.3, 0.2]);
    line([cat.x0, cat.z + 0.16, cat.x1, cat.z + 0.16], 'rgba(235,235,228,0.75)', 0.025, [0.3, 0.2]);
  }
  // elevator outlines (hazard yellow)
  for (const e of Dk.elevators) {
    g.strokeStyle = '#e0ad16';
    g.lineWidth = Math.max(1, 0.05 * sy);
    g.setLineDash([0.2 * sx, 0.14 * sx]);
    g.strokeRect(X(e.x0), Y(e.z1), (e.x1 - e.x0) * sx, (e.z1 - e.z0) * sy);
  }
  g.setLineDash([]);
  // parking safety line (yellow) along the starboard side
  line([Dk.x0 + 2, Dk.z1 - 0.6, Dk.x1 - 6, Dk.z1 - 0.6], 'rgba(226,178,26,0.85)', 0.04);
  // faction emblem near the bow and a chevron row at the stern (original markings, no numbers)
  {
    const s = 2.6 * sy;
    const ex2 = X(Dk.x1 - 4.3);
    const ey2 = Y(0.2);
    g.save();
    g.translate(ex2, ey2);
    g.rotate(Math.PI / 2);
    drawEmblem(g, team, -s / 2, -s / 2, s, team === 0 ? hexCss(L.accentBright) : hexCss(L.accentBright), null);
    g.restore();
    g.fillStyle = team === 0 ? 'rgba(45,212,191,0.75)' : 'rgba(245,158,11,0.8)';
    for (let k = 0; k < 3; k++) {
      const cx = X(Dk.x0 + 1.2 + k * 0.9);
      const cy = Y(0);
      const w = 0.6 * sx;
      const h = 1.4 * sy;
      g.beginPath();
      g.moveTo(cx, cy - h);
      g.lineTo(cx + w, cy);
      g.lineTo(cx, cy + h);
      g.lineTo(cx + w * 0.45, cy);
      g.closePath();
      g.fill();
    }
  }
  return c;
}

// ─────────────────────────────────────────────────────────────── library

export type TexName =
  | 'hullNormal'
  | 'hullORM'
  | 'hullAlbedo'
  | 'bottomAlbedo'
  | 'superNormal'
  | 'superORM'
  | 'superAlbedo'
  | 'deckNormal'
  | 'deckORM'
  | 'deckAlbedo'
  | 'markings'
  | 'flightDeck';

export interface TextureLibrary {
  /** Texture by name (team-specific for hullAlbedo / superAlbedo / markings / flightDeck). Cached. */
  get(name: TexName, team?: Team): Texture;
  /** A clone sharing the image (own repeat/offset). */
  view(name: TexName, team: Team, repeatU: number, repeatV: number): Texture;
  /** Milliseconds spent generating so far (diagnostics). */
  readonly ms: number;
  all(): Texture[];
  dispose(): void;
}

export const TILE = {
  hull: [8, 4] as const,
  super: [4, 2] as const,
  deck: [4, 4] as const,
};

export function createTextureLibrary(quality: QualitySettings, anisotropy: number): TextureLibrary {
  const scale = quality.level === 'low' ? 0.25 : quality.level === 'medium' ? 0.5 : 1;
  const sz = (n: number) => Math.max(64, Math.round(n * scale));
  const cache = new Map<string, Texture>();
  const views: Texture[] = [];
  let ms = 0;
  let hullF: PlateFields | null = null;
  let superF: PlateFields | null = null;
  let deckF: PlateFields | null = null;
  let nsTile: Float32Array | null = null;

  const data = (d: Uint8Array, w: number, h: number, srgb: boolean): DataTexture => {
    const t = new DataTexture(d, w, h, RGBAFormat, UnsignedByteType);
    t.wrapS = t.wrapT = RepeatWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
    t.anisotropy = anisotropy;
    t.needsUpdate = true;
    return t;
  };
  const canvasTex = (c: HTMLCanvasElement | OffscreenCanvas, srgb: boolean, wrap: boolean): Texture => {
    const t = new CanvasTexture(c as HTMLCanvasElement);
    t.wrapS = t.wrapT = wrap ? RepeatWrapping : ClampToEdgeWrapping;
    t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
    t.anisotropy = anisotropy;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
    return t;
  };
  const hull = () =>
    (hullF ??= plateFields(sz(2048), sz(1024), {
      uw: TILE.hull[0],
      uh: TILE.hull[1],
      strake: 0.25,
      butt: 1,
      frame: 0.0625,
      dish: 0.2,
      weld: 0.006,
      stagger: true,
      topStreaks: 7,
      seamStreaks: 5,
      grimeStreaks: 2.2,
      seed: 1101,
    }));
  const sup = () =>
    (superF ??= plateFields(sz(1024), sz(512), {
      uw: TILE.super[0],
      uh: TILE.super[1],
      strake: 0.333,
      butt: 0.5,
      frame: 0.0625,
      dish: 0.12,
      weld: 0.005,
      stagger: false,
      topStreaks: 9,
      seamStreaks: 3,
      grimeStreaks: 3,
      seed: 2202,
    }));
  const deck = () => {
    if (deckF) return deckF;
    const F = plateFields(sz(1024), sz(1024), {
      uw: TILE.deck[0],
      uh: TILE.deck[1],
      strake: 0.5,
      butt: 2,
      frame: 0.25,
      dish: 0.06,
      weld: 0.006,
      stagger: true,
      topStreaks: 0,
      seamStreaks: 1.5,
      grimeStreaks: 0,
      seed: 3303,
    });
    // non-skid grain: strong high-frequency height + scuffed wear (lighter) via mottle
    const S = 256;
    const g = noiseTile(S, 3310, 64, 2, 0.6);
    for (let y = 0; y < F.H; y++) {
      for (let x = 0; x < F.W; x++) {
        const i = y * F.W + x;
        const gr = samp(g, S, (x / F.W) * 8, (y / F.H) * 8);
        F.height[i] += gr * 0.35;
        F.fine[i] = gr;
      }
    }
    deckF = F;
    return F;
  };
  const timed = <T>(fn: () => T): T => {
    const t0 = performance.now();
    const r = fn();
    ms += performance.now() - t0;
    return r;
  };

  const make = (name: TexName, team: Team): Texture => {
    switch (name) {
      case 'hullNormal': {
        const F = hull();
        return data(heightToNormal(F.height, F.W, F.H, 1.6 * scale + 0.35), F.W, F.H, false);
      }
      case 'hullORM': {
        const F = hull();
        return data(plateORM(F, 0.62), F.W, F.H, false);
      }
      case 'hullAlbedo': {
        const F = hull();
        return data(plateAlbedo(F, LIVERY[team].hull, team === 0 ? 0.85 : 0.75, team === 0 ? 0.9 : 0.6, 0.035), F.W, F.H, true);
      }
      case 'bottomAlbedo': {
        const F = hull();
        const W = F.W;
        const H = F.H;
        const out = new Uint8Array(W * H * 4);
        const [r0, g0, b0] = lin(0x6b2a22);
        for (let y = 0; y < H; y++) {
          const row = (H - 1 - y) * W * 4;
          for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const m = 1 + F.mottle[i] * 0.16 + F.fine[i] * 0.05 + F.patch[i] * 0.05;
            const gr = F.grime[i] * 0.45;
            const o = row + x * 4;
            out[o] = toSRGB(r0 * m * (1 - gr) + 0.02 * gr);
            out[o + 1] = toSRGB(g0 * m * (1 - gr * 0.7) + 0.015 * gr);
            out[o + 2] = toSRGB(b0 * m * (1 - gr * 0.7) + 0.01 * gr);
            out[o + 3] = 255;
          }
        }
        return data(out, W, H, true);
      }
      case 'superNormal': {
        const F = sup();
        return data(heightToNormal(F.height, F.W, F.H, 1.4 * scale + 0.35), F.W, F.H, false);
      }
      case 'superORM': {
        const F = sup();
        return data(plateORM(F, 0.55), F.W, F.H, false);
      }
      case 'superAlbedo': {
        const F = sup();
        return data(plateAlbedo(F, LIVERY[team].superstructure, team === 0 ? 0.8 : 0.7, team === 0 ? 0.8 : 0.55, 0.03), F.W, F.H, true);
      }
      case 'deckNormal': {
        const F = deck();
        return data(heightToNormal(F.height, F.W, F.H, 2.6 * scale + 0.5), F.W, F.H, false);
      }
      case 'deckORM': {
        const F = deck();
        const W = F.W;
        const H = F.H;
        const out = new Uint8Array(W * H * 4);
        for (let y = 0; y < H; y++) {
          const row = (H - 1 - y) * W * 4;
          for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const wear = Math.max(0, F.mottle[i] * 1.6 - 0.25);
            const o = row + x * 4;
            out[o] = Math.round(Math.min(1, 1 - F.cavity[i] * 0.4) * 255);
            out[o + 1] = Math.round(Math.min(1, Math.max(0.3, 0.88 + F.fine[i] * 0.1 - wear * 0.25 + F.rust[i] * 0.1)) * 255);
            out[o + 2] = 0;
            out[o + 3] = 255;
          }
        }
        return data(out, W, H, false);
      }
      case 'deckAlbedo': {
        // neutral (≈1) tone map, tinted by the material colour per team
        const F = deck();
        const W = F.W;
        const H = F.H;
        const out = new Uint8Array(W * H * 4);
        const [rr, rg, rb] = lin(0x8a5a3a);
        for (let y = 0; y < H; y++) {
          const row = (H - 1 - y) * W * 4;
          for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const wear = Math.max(0, F.mottle[i] * 1.6 - 0.2);
            const stain = Math.max(0, -F.mottle[i] * 1.4 - 0.35);
            const m = 0.82 + F.fine[i] * 0.08 + wear * 0.35 - stain * 0.3 + F.patch[i] * 0.03;
            const ru = F.rust[i] * 0.6;
            const o = row + x * 4;
            out[o] = toSRGB(m * (1 - ru) + rr * 2.2 * ru);
            out[o + 1] = toSRGB(m * (1 - ru) + rg * 2.2 * ru);
            out[o + 2] = toSRGB(m * (1 - ru) + rb * 2.2 * ru);
            out[o + 3] = 255;
          }
        }
        return data(out, W, H, true);
      }
      case 'markings': {
        const t = canvasTex(markingsCanvas(team), true, false);
        t.premultiplyAlpha = false;
        return t;
      }
      case 'flightDeck': {
        nsTile ??= noiseTile(256, 4404, 8, 5);
        const W = sz(2048);
        return canvasTex(flightDeckCanvas(team, W, Math.round(W / 4), nsTile, 256), true, false);
      }
    }
  };
  const teamed = new Set<TexName>(['hullAlbedo', 'superAlbedo', 'markings', 'flightDeck']);
  const lib: TextureLibrary = {
    get(name, team = 0) {
      const key = teamed.has(name) ? `${name}:${team}` : name;
      let t = cache.get(key);
      if (!t) {
        t = timed(() => make(name, team));
        t.name = key;
        cache.set(key, t);
      }
      return t;
    },
    view(name, team, ru, rv) {
      const src = lib.get(name, team);
      const t = src.clone();
      t.repeat.set(ru, rv);
      t.needsUpdate = true;
      views.push(t);
      return t;
    },
    get ms() {
      return ms;
    },
    all() {
      return [...cache.values(), ...views];
    },
    dispose() {
      for (const t of cache.values()) t.dispose();
      for (const t of views) t.dispose();
      cache.clear();
      views.length = 0;
    },
  };
  return lib;
}
