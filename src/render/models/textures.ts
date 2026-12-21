/**
 * Procedural texture library for unit models (created lazily, once, shared by all materials).
 * Consumes off-thread Web Worker buffers / ImageBitmaps produced by textureWorker.ts when ready
 * (0 ms main-thread generation), falling back seamlessly to synchronous ShipTextureGenSession.
 */
import {
  CanvasTexture,
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RGBAFormat,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
  UnsignedByteType,
} from '../../gpu';
import type { QualitySettings } from '../contracts';
import type { Team } from '../../game/ids';
import {
  ATLAS,
  ATLAS_SIZE,
  HULL_NUMBERS,
  LIVERY,
  ShipTextureGenSession,
  TILE,
  atlasUV,
  drawEmblem,
  lin,
  texKey,
  textureScaleFor,
  type Livery,
  type ShipTexturePayload,
  type TexName,
} from './textureGen';
import { takePrebuiltShipTextures } from './textureWorker';

export { ATLAS, ATLAS_SIZE, HULL_NUMBERS, LIVERY, TILE, atlasUV, drawEmblem, lin, type Livery, type TexName };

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

export function createTextureLibrary(quality: QualitySettings, anisotropy: number): TextureLibrary {
  const scale = textureScaleFor(quality.level);
  const prebuilt = takePrebuiltShipTextures(scale)?.map ?? null;
  let session: ShipTextureGenSession | null = null;
  const cache = new Map<string, Texture>();
  const views: Texture[] = [];
  const ownedBitmaps: ImageBitmap[] = [];
  let ms = 0;

  const wrapData = (d: Uint8Array, w: number, h: number, srgb: boolean, wrap: boolean): DataTexture => {
    const t = new DataTexture(d, w, h, RGBAFormat, UnsignedByteType);
    t.wrapS = t.wrapT = wrap ? RepeatWrapping : ClampToEdgeWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
    t.anisotropy = anisotropy;
    t.needsUpdate = true;
    return t;
  };

  const wrapCanvas = (
    src: HTMLCanvasElement | OffscreenCanvas | ImageBitmap,
    srgb: boolean,
    wrap: boolean,
    premultiplyAlpha: boolean,
  ): Texture => {
    const t = new CanvasTexture(src);
    t.wrapS = t.wrapT = wrap ? RepeatWrapping : ClampToEdgeWrapping;
    t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
    t.anisotropy = anisotropy;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.premultiplyAlpha = premultiplyAlpha;
    t.needsUpdate = true;
    return t;
  };

  const fromPayload = (p: ShipTexturePayload): Texture => {
    if (p.kind === 'data') return wrapData(p.data, p.width, p.height, p.srgb, p.wrap);
    ownedBitmaps.push(p.bitmap);
    return wrapCanvas(p.bitmap, p.srgb, p.wrap, p.premultiplyAlpha);
  };

  const timed = <T>(fn: () => T): T => {
    const t0 = performance.now();
    const r = fn();
    ms += performance.now() - t0;
    return r;
  };

  const lib: TextureLibrary = {
    get(name, team = 0) {
      const key = texKey(name, team);
      let t = cache.get(key);
      if (!t) {
        const hit = prebuilt?.get(key);
        if (hit) {
          prebuilt!.delete(key);
          t = fromPayload(hit);
        } else {
          t = timed(() => {
            session ??= new ShipTextureGenSession(scale);
            const r = session.generate(name, team);
            return r.kind === 'data'
              ? wrapData(r.data, r.width, r.height, r.srgb, r.wrap)
              : wrapCanvas(r.canvas, r.srgb, r.wrap, r.premultiplyAlpha);
          });
        }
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
      if (prebuilt) {
        for (const p of prebuilt.values()) {
          if (p.kind === 'bitmap') {
            try {
              p.bitmap.close();
            } catch {
              /* ignore */
            }
          }
        }
        prebuilt.clear();
      }
      for (const bm of ownedBitmaps) {
        try {
          bm.close();
        } catch {
          /* ignore */
        }
      }
      ownedBitmaps.length = 0;
    },
  };
  return lib;
}
