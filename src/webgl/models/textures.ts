/**
 * Procedural texture library for WebGL2 fallback unit models.
 * Shares textureGen.ts and consumes off-thread Web Worker buffers / ImageBitmaps produced by
 * textureWorker.ts when ready (0 ms main-thread generation), falling back to ShipTextureGenSession.
 */
import * as THREE from 'three';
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
} from '../../render/models/textureGen';
import { takePrebuiltShipTextures } from '../../render/models/textureWorker';

export { ATLAS, ATLAS_SIZE, HULL_NUMBERS, LIVERY, TILE, atlasUV, drawEmblem, lin, type Livery, type TexName };

export interface TextureLibrary {
  /** Texture by name (team-specific for hullAlbedo / superAlbedo / markings / flightDeck). Cached. */
  get(name: TexName, team?: Team): THREE.Texture;
  /** A clone sharing the image (own repeat/offset). */
  view(name: TexName, team: Team, repeatU: number, repeatV: number): THREE.Texture;
  /** Milliseconds spent generating so far (diagnostics). */
  readonly ms: number;
  all(): THREE.Texture[];
  dispose(): void;
}

export function createTextureLibrary(quality: QualitySettings, anisotropy: number): TextureLibrary {
  const scale = textureScaleFor(quality.level);
  const prebuilt = takePrebuiltShipTextures(scale)?.map ?? null;
  let session: ShipTextureGenSession | null = null;
  const cache = new Map<string, THREE.Texture>();
  const views: THREE.Texture[] = [];
  const ownedBitmaps: ImageBitmap[] = [];
  let ms = 0;

  const wrapData = (d: Uint8Array, w: number, h: number, srgb: boolean, wrap: boolean): THREE.DataTexture => {
    const t = new THREE.DataTexture(d, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.wrapS = t.wrapT = wrap ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = anisotropy;
    t.needsUpdate = true;
    return t;
  };

  const wrapImage = (
    src: HTMLCanvasElement | OffscreenCanvas | ImageBitmap,
    srgb: boolean,
    wrap: boolean,
    premultiplyAlpha: boolean,
  ): THREE.Texture => {
    const t =
      typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap
        ? new THREE.Texture(src)
        : new THREE.CanvasTexture(src as HTMLCanvasElement);
    t.wrapS = t.wrapT = wrap ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = anisotropy;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.premultiplyAlpha = premultiplyAlpha;
    t.needsUpdate = true;
    return t;
  };

  const fromPayload = (p: ShipTexturePayload): THREE.Texture => {
    if (p.kind === 'data') return wrapData(p.data, p.width, p.height, p.srgb, p.wrap);
    ownedBitmaps.push(p.bitmap);
    return wrapImage(p.bitmap, p.srgb, p.wrap, p.premultiplyAlpha);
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
              : wrapImage(r.canvas, r.srgb, r.wrap, r.premultiplyAlpha);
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
