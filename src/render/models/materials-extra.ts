/**
 * Extra materials for aircraft and submarines (registered through materials.ts → registerMaterial, so they
 * resolve via ModelLibrary.material(key, team) like the built-in keys; no existing key is changed).
 *
 *   airSkin    team   aircraft paint (Azure: light haze grey-blue, Ember: warm dark gunmetal) with a
 *                     procedural panel-line / rivet / fastener normal map, per-panel tone + roughness variation
 *   airDark    shared dark grey composite: radomes, anti-glare panels, walkways, de-icing boots, intake lips
 *   canopy     shared dark reflective clear-coated canopy glass (gold ITO tint, no transmission)
 *   nozzle     shared heat-tinted titanium / inconel exhaust petals and hot sections
 *   subHull    team   submarine anechoic-tile coating (Azure: blue-black, Ember: warm black) with a
 *                     staggered rubber tile normal map, a few missing tiles and per-tile tone variation
 *   blade      shared rotor / propeller blade composite (dark grey, satin)
 *
 * Textures are generated once per resolution (quality-scaled) with a deterministic PRNG and are tiled in the
 * world-unit UV convention of geom/builder.ts (1 uv = 1 world unit).
 */
import { Color, DataTexture, LinearFilter, LinearMipmapLinearFilter, PhysicalMaterial, StandardMaterial, NoColorSpace, RGBAFormat, RepeatWrapping, SRGBColorSpace, UnsignedByteType, Vector2 } from '../../gpu';
import type { Team } from '../../game/ids';
import { registerMaterial, type MaterialContext } from './materials';
import { rng } from './geom/rng';

/** World units covered by one repeat of the aircraft panel texture. */
export const AIR_PANEL_TILE = 0.75;
/** World units covered by one repeat of the anechoic tile texture. */
export const SUB_TILE = 1.0;

export const AIR_PAINT: Record<Team, number> = { 0: 0x93a0a8, 1: 0x57524d };
export const SUB_PAINT: Record<Team, number> = { 0: 0x232a30, 1: 0x2c2723 };

interface TexSet {
  albedo: DataTexture;
  normal: DataTexture;
  orm: DataTexture;
}
const cache = new Map<string, TexSet>();

function texSize(ctx: MaterialContext): number {
  const l = ctx.quality.level;
  return l === 'low' ? 128 : l === 'medium' ? 256 : 512;
}

function dataTex(d: Uint8Array, s: number, srgb: boolean, aniso: number, repeat: number): DataTexture {
  const t = new DataTexture(d, s, s, RGBAFormat, UnsignedByteType);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
  t.anisotropy = aniso;
  t.repeat.set(1 / repeat, 1 / repeat);
  t.needsUpdate = true;
  return t;
}

/** Tileable value noise (period s, cell size c). */
function valueNoise(s: number, cells: number, seed: number): Float32Array {
  const R = rng(seed);
  const g = new Float32Array(cells * cells);
  for (let i = 0; i < g.length; i++) g[i] = R() * 2 - 1;
  const out = new Float32Array(s * s);
  const k = cells / s;
  for (let y = 0; y < s; y++) {
    const fy = y * k;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    const sy = ty * ty * (3 - 2 * ty);
    const ya = y0 % cells;
    const yb = (y0 + 1) % cells;
    for (let x = 0; x < s; x++) {
      const fx = x * k;
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const sx = tx * tx * (3 - 2 * tx);
      const xa = x0 % cells;
      const xb = (x0 + 1) % cells;
      const a = g[ya * cells + xa] + (g[ya * cells + xb] - g[ya * cells + xa]) * sx;
      const b = g[yb * cells + xa] + (g[yb * cells + xb] - g[yb * cells + xa]) * sx;
      out[y * s + x] = a + (b - a) * sy;
    }
  }
  return out;
}

/** Encode height field → tangent-space normal map (RGBA8). */
function heightToNormal(H: Float32Array, s: number, strength: number): Uint8Array {
  const out = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) {
    const yu = ((y + 1) % s) * s;
    const yd = ((y - 1 + s) % s) * s;
    for (let x = 0; x < s; x++) {
      const xr = (x + 1) % s;
      const xl = (x - 1 + s) % s;
      const dx = (H[y * s + xr] - H[y * s + xl]) * strength;
      const dy = (H[yu + x] - H[yd + x]) * strength;
      const l = Math.hypot(dx, dy, 1);
      const o = (y * s + x) * 4;
      out[o] = Math.round((-dx / l) * 127.5 + 127.5);
      out[o + 1] = Math.round((-dy / l) * 127.5 + 127.5);
      out[o + 2] = Math.round((1 / l) * 127.5 + 127.5);
      out[o + 3] = 255;
    }
  }
  return out;
}

const clamp255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** Aircraft skin: kd-split panels with recessed seams, rivet rows, corner fasteners, oil-canning, grime. */
function airPanels(ctx: MaterialContext): TexSet {
  const s = texSize(ctx);
  const key = `air:${s}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const R = rng(7713);
  const H = new Float32Array(s * s);
  const A = new Float32Array(s * s).fill(1);
  const Ro = new Float32Array(s * s).fill(1);
  const Ao = new Float32Array(s * s).fill(1);
  const px = s / 512; // pixel scale relative to the 512 design size
  type Rect = [number, number, number, number];
  const rects: Rect[] = [];
  const split = (r: Rect, depth: number) => {
    const [x0, y0, w, h] = r;
    const minW = 70 * px;
    const minH = 46 * px;
    const canX = w > minW * 2;
    const canY = h > minH * 2;
    if ((!canX && !canY) || (depth > 2 && R() < 0.22)) {
      rects.push(r);
      return;
    }
    // panels are elongated along u (stream-wise)
    const alongX = canX && (!canY || w / minW > (h / minH) * (0.7 + R() * 0.6));
    if (alongX) {
      const c = Math.round(w * (0.3 + R() * 0.4));
      split([x0, y0, c, h], depth + 1);
      split([x0 + c, y0, w - c, h], depth + 1);
    } else {
      const c = Math.round(h * (0.3 + R() * 0.4));
      split([x0, y0, w, c], depth + 1);
      split([x0, y0 + c, w, h - c], depth + 1);
    }
  };
  split([0, 0, s, s], 0);
  const idx = (x: number, y: number) => (((y % s) + s) % s) * s + (((x % s) + s) % s);
  const groove = (x: number, y: number, d: number) => {
    const i = idx(x, y);
    H[i] = Math.min(H[i], -d);
    Ao[i] = Math.min(Ao[i], 1 - d * 0.35);
    A[i] = Math.min(A[i], 1 - d * 0.18);
  };
  const bump = (cx: number, cy: number, r: number, h: number, dark: number) => {
    const rr = Math.ceil(r + 1);
    for (let y = -rr; y <= rr; y++) {
      for (let x = -rr; x <= rr; x++) {
        const d = Math.hypot(x, y) / r;
        if (d > 1) continue;
        const i = idx(Math.round(cx) + x, Math.round(cy) + y);
        H[i] += h * (1 - d * d);
        A[i] *= 1 - dark * (1 - d);
      }
    }
  };
  for (const [x0, y0, w, h] of rects) {
    // panel tone / roughness / slight bulge
    const tone = 0.94 + R() * 0.07;
    const rough = 0.86 + R() * 0.2;
    const bulge = (R() - 0.3) * 0.012;
    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const fx = (x + 0.5) / w;
        const i = idx(x0 + x, y0 + y);
        A[i] *= tone;
        Ro[i] *= rough;
        H[i] += bulge * Math.sin(fx * Math.PI) * Math.sin(fy * Math.PI);
      }
    }
    // seams on the left / bottom edges (every internal edge is some panel's left or bottom edge)
    for (let y = 0; y < h; y++) {
      groove(x0, y0 + y, 1);
      groove(x0 + 1, y0 + y, 0.45);
    }
    for (let x = 0; x < w; x++) {
      groove(x0 + x, y0, 1);
      groove(x0 + x, y0 + 1, 0.45);
    }
    // rivet rows along structural panels
    if (R() < 0.7) {
      const step = 7 * px + 1;
      const off = 4 * px + 1;
      for (let y = off; y < h - off; y += step) {
        bump(x0 + off, y0 + y, 1.1 * px + 0.4, 0.5, 0.05);
        bump(x0 + w - off, y0 + y, 1.1 * px + 0.4, 0.5, 0.05);
      }
      for (let x = off; x < w - off; x += step) {
        bump(x0 + x, y0 + off, 1.1 * px + 0.4, 0.5, 0.05);
        bump(x0 + x, y0 + h - off, 1.1 * px + 0.4, 0.5, 0.05);
      }
    }
    // quick-release fasteners on access panels
    if (R() < 0.35) {
      const off = 6 * px + 1;
      for (const [fx, fy] of [
        [off, off],
        [w - off, off],
        [off, h - off],
        [w - off, h - off],
      ]) {
        bump(x0 + fx, y0 + fy, 2.2 * px + 0.5, -0.6, 0.3);
      }
    }
  }
  // grime + roughness drift
  const n1 = valueNoise(s, 6, 991);
  const n2 = valueNoise(s, 24, 992);
  const alb = new Uint8Array(s * s * 4);
  const orm = new Uint8Array(s * s * 4);
  for (let i = 0; i < s * s; i++) {
    const g = n1[i] * 0.6 + n2[i] * 0.4;
    const a = A[i] * (0.97 - g * 0.035);
    const v = 236 * a;
    alb[i * 4] = clamp255(v);
    alb[i * 4 + 1] = clamp255(v);
    alb[i * 4 + 2] = clamp255(v);
    alb[i * 4 + 3] = 255;
    orm[i * 4] = clamp255(255 * Ao[i]);
    orm[i * 4 + 1] = clamp255(200 * Ro[i] * (1 + g * 0.12));
    orm[i * 4 + 2] = 0;
    orm[i * 4 + 3] = 255;
  }
  const set: TexSet = {
    albedo: dataTex(alb, s, true, ctx.anisotropy, AIR_PANEL_TILE),
    normal: dataTex(heightToNormal(H, s, 1.1 * (512 / s) * 0.5), s, false, ctx.anisotropy, AIR_PANEL_TILE),
    orm: dataTex(orm, s, false, ctx.anisotropy, AIR_PANEL_TILE),
  };
  cache.set(key, set);
  return set;
}

/** Submarine anechoic coating: staggered rubber tiles with gaps, slight domes, rare missing tiles. */
function anechoic(ctx: MaterialContext): TexSet {
  const s = texSize(ctx);
  const key = `sub:${s}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const R = rng(4242);
  const H = new Float32Array(s * s);
  const A = new Float32Array(s * s).fill(1);
  const Ro = new Float32Array(s * s).fill(1);
  const rows = 12;
  const cols = 16;
  const th = s / rows;
  const tw = s / cols;
  const n1 = valueNoise(s, 5, 4243);
  const n2 = valueNoise(s, 40, 4244);
  for (let r = 0; r < rows; r++) {
    const stagger = r % 2 ? tw * 0.5 : 0;
    for (let c = 0; c < cols; c++) {
      const missing = R() < 0.006;
      const tone = 0.982 + R() * 0.03;
      const rough = 0.95 + R() * 0.08;
      const tiltX = (R() - 0.5) * 0.1;
      const tiltY = (R() - 0.5) * 0.1;
      const y0 = r * th;
      const x0 = c * tw + stagger;
      for (let y = 0; y < Math.ceil(th); y++) {
        const fy = (y + 0.5) / th;
        for (let x = 0; x < Math.ceil(tw); x++) {
          const fx = (x + 0.5) / tw;
          const X = Math.floor(x0 + x) % s;
          const Y = Math.floor(y0 + y) % s;
          const i = Y * s + X;
          const ex = Math.min(fx, 1 - fx) * tw;
          const ey = Math.min(fy, 1 - fy) * th;
          const e = Math.min(ex, ey);
          // rounded tile edge → gap
          const edge = e < 1 ? 0 : e < 3 ? (e - 1) / 2 : 1;
          let h = -1.6 + 1.6 * edge;
          h += edge * (0.15 * Math.sin(fx * Math.PI) * Math.sin(fy * Math.PI) + tiltX * (fx - 0.5) + tiltY * (fy - 0.5));
          if (missing) {
            h = -2.4 + n2[i] * 0.2;
            A[i] = 1.4;
            Ro[i] = 0.72;
          } else {
            A[i] = tone * (0.9 + 0.1 * edge);
            Ro[i] = rough;
          }
          H[i] = h;
        }
      }
    }
  }
  const alb = new Uint8Array(s * s * 4);
  const orm = new Uint8Array(s * s * 4);
  for (let i = 0; i < s * s; i++) {
    const g = n1[i] * 0.7 + n2[i] * 0.3;
    const v = 200 * A[i] * (1 + g * 0.08);
    alb[i * 4] = clamp255(v);
    alb[i * 4 + 1] = clamp255(v);
    alb[i * 4 + 2] = clamp255(v);
    alb[i * 4 + 3] = 255;
    orm[i * 4] = clamp255(255 * (0.85 + 0.15 * Math.min(1, (H[i] + 1.6) / 1.6)));
    orm[i * 4 + 1] = clamp255(205 * Ro[i] * (1 - g * 0.1));
    orm[i * 4 + 2] = 0;
    orm[i * 4 + 3] = 255;
  }
  const set: TexSet = {
    albedo: dataTex(alb, s, true, ctx.anisotropy, SUB_TILE / 1),
    normal: dataTex(heightToNormal(H, s, 0.42 * (512 / s) * 0.5), s, false, ctx.anisotropy, SUB_TILE),
    orm: dataTex(orm, s, false, ctx.anisotropy, SUB_TILE),
  };
  cache.set(key, set);
  return set;
}

registerMaterial({
  key: 'airSkin',
  teamVariant: true,
  desc: 'aircraft paint with panel lines, rivets and fasteners (normal map), per-panel tone/roughness (world-unit UVs)',
  create: (ctx, team) => {
    const T = airPanels(ctx);
    return new StandardMaterial({
      name: `airSkin.${team}`,
      color: AIR_PAINT[team],
      map: T.albedo,
      normalMap: T.normal,
      normalScale: new Vector2(0.65, 0.65),
      roughnessMap: T.orm,
      aoMap: T.orm,
      aoMapIntensity: 0.6,
      roughness: team === 0 ? 0.62 : 0.55,
      metalness: 0.12,
    });
  },
});
registerMaterial({
  key: 'airDark',
  teamVariant: false,
  desc: 'dark grey composite (radomes, anti-glare panels, walkways, de-icing boots)',
  create: (ctx) => {
    const T = airPanels(ctx);
    return new StandardMaterial({
      name: 'airDark',
      color: 0x2b2f33,
      normalMap: T.normal,
      normalScale: new Vector2(0.35, 0.35),
      roughnessMap: T.orm,
      roughness: 0.68,
      metalness: 0.05,
    });
  },
});
registerMaterial({
  key: 'canopy',
  teamVariant: false,
  desc: 'dark reflective clear-coated canopy glass with a faint gold coating tint (opaque, no transmission)',
  create: () =>
    new PhysicalMaterial({
      name: 'canopy',
      color: 0x0b1117,
      roughness: 0.12,
      metalness: 0.0,
      clearcoat: 1,
      clearcoatRoughness: 0.07,
      specularIntensity: 1,
      specularColor: new Color(0xf2dcae),
      envMapIntensity: 1.5,
    }),
});
registerMaterial({
  key: 'nozzle',
  teamVariant: false,
  desc: 'heat-tinted titanium exhaust petals / hot sections',
  create: () => new StandardMaterial({ name: 'nozzle', color: 0x8c8379, roughness: 0.36, metalness: 1 }),
});
registerMaterial({
  key: 'subHull',
  teamVariant: true,
  desc: 'submarine anechoic rubber tile coating (staggered tiles, gaps, rare missing tiles)',
  create: (ctx, team) => {
    const T = anechoic(ctx);
    return new StandardMaterial({
      name: `subHull.${team}`,
      color: SUB_PAINT[team],
      map: T.albedo,
      normalMap: T.normal,
      normalScale: new Vector2(0.8, 0.8),
      roughnessMap: T.orm,
      aoMap: T.orm,
      aoMapIntensity: 0.7,
      roughness: 0.82,
      metalness: 0.0,
    });
  },
});
registerMaterial({
  key: 'blade',
  teamVariant: false,
  desc: 'rotor / propeller blade composite (satin dark grey)',
  create: () => new StandardMaterial({ name: 'blade', color: 0x25282b, roughness: 0.42, metalness: 0.25 }),
});
