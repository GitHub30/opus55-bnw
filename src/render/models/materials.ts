/**
 * Material library for unit models. Every MaterialKey used in a ModelDesc resolves to ONE shared PBR
 * material per team (team-agnostic keys return the same instance for both teams).
 *
 * Built-in keys (see MATERIAL_DOCS for descriptions):
 *   team-variant  hull · super · deck · accent · flag · markings · flightDeck · panel
 *   shared        antifouling · bootTop · gunmetal · steel · darkSteel · glass · rubber · radome · white ·
 *                 bronze · soot · grating · canvas · orange · yellow · arrayFace · navRed · navGreen ·
 *                 navWhite · lamp · wood
 *
 * Other model files can add keys at module load time (before createModelLibrary is called, or any time
 * before the key is first requested):
 *
 *   import { registerMaterial } from '../materials';
 *   registerMaterial({
 *     key: 'canopy', teamVariant: false, desc: 'aircraft canopy glass',
 *     create: (ctx, team) => new THREE.MeshPhysicalMaterial({ color: 0x223344, roughness: 0.05, … }),
 *   });
 *
 * `ctx.tex` gives access to the shared procedural textures (see textures.ts), `ctx.paint(team)` to the
 * livery colours. UV convention for tiled maps: 1 uv = 1 world unit (see geom/builder.ts); use
 * `ctx.tiled(name, team)` to get a texture view with the right repeat for that convention.
 */
import * as THREE from 'three';
import type { MaterialKey, QualitySettings } from '../contracts';
import type { Team } from '../../game/ids';
import { createTextureLibrary, LIVERY, TILE, type Livery, type TexName, type TextureLibrary } from './textures';
import { CARRIER_DECK } from './ships/carrierDeck';

export interface MaterialContext {
  renderer: THREE.WebGLRenderer | null;
  quality: QualitySettings;
  tex: TextureLibrary;
  anisotropy: number;
  paint(team: Team): Livery;
  /** View of a plate texture with repeat for the world-unit UV convention. */
  tiled(name: TexName, team: Team): THREE.Texture;
}

export interface MaterialDef {
  key: MaterialKey;
  /** True if each team gets its own instance (paint schemes). */
  teamVariant: boolean;
  desc: string;
  create(ctx: MaterialContext, team: Team): THREE.Material;
}

const DEFS = new Map<MaterialKey, MaterialDef>();

/** Register (or replace) a material key. Call at module load time from model files. */
export function registerMaterial(def: MaterialDef): void {
  DEFS.set(def.key, def);
}

/** Registered keys with their descriptions. */
export function materialDocs(): { key: string; teamVariant: boolean; desc: string }[] {
  return [...DEFS.values()].map((d) => ({ key: d.key, teamVariant: d.teamVariant, desc: d.desc }));
}

const C = (hex: number) => new THREE.Color(hex);

function std(p: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial(p);
}

const tileOf = (name: TexName): readonly [number, number] =>
  name.startsWith('hull') || name === 'bottomAlbedo' ? TILE.hull : name.startsWith('super') ? TILE.super : TILE.deck;

// ─────────────────────────────────────────────────────────────── built-ins

registerMaterial({
  key: 'hull',
  teamVariant: true,
  desc: 'topside hull paint: strake/butt/frame plating normal map, rust + grime streaks from the deck edge (UV v = −arc from deck edge)',
  create: (ctx, team) =>
    std({
      name: `hull.${team}`,
      color: 0xffffff,
      map: ctx.tiled('hullAlbedo', team),
      normalMap: ctx.tiled('hullNormal', team),
      normalScale: new THREE.Vector2(0.9, 0.9),
      roughnessMap: ctx.tiled('hullORM', team),
      aoMap: ctx.tiled('hullORM', team),
      aoMapIntensity: 0.8,
      roughness: 1,
      metalness: 0.08,
    }),
});
registerMaterial({
  key: 'antifouling',
  teamVariant: false,
  desc: 'red-brown antifouling bottom paint (below the waterline), same plating normals as the hull',
  create: (ctx) =>
    std({
      name: 'antifouling',
      color: 0xffffff,
      map: ctx.tiled('bottomAlbedo', 0),
      normalMap: ctx.tiled('hullNormal', 0),
      normalScale: new THREE.Vector2(0.7, 0.7),
      roughnessMap: ctx.tiled('hullORM', 0),
      roughness: 1.25,
      metalness: 0.0,
    }),
});
registerMaterial({
  key: 'bootTop',
  teamVariant: false,
  desc: 'black boot-top stripe at the waterline',
  create: (ctx) =>
    std({
      name: 'bootTop',
      color: 0x0d0e0f,
      normalMap: ctx.tiled('hullNormal', 0),
      normalScale: new THREE.Vector2(0.7, 0.7),
      roughnessMap: ctx.tiled('hullORM', 0),
      roughness: 1.05,
      metalness: 0.05,
    }),
});
registerMaterial({
  key: 'super',
  teamVariant: true,
  desc: 'superstructure / turret paint with panel seams, stiffener dishing and streaks from top edges',
  create: (ctx, team) =>
    std({
      name: `super.${team}`,
      color: 0xffffff,
      map: ctx.tiled('superAlbedo', team),
      normalMap: ctx.tiled('superNormal', team),
      normalScale: new THREE.Vector2(0.8, 0.8),
      roughnessMap: ctx.tiled('superORM', team),
      aoMap: ctx.tiled('superORM', team),
      aoMapIntensity: 0.7,
      roughness: 1,
      metalness: 0.08,
    }),
});
registerMaterial({
  key: 'panel',
  teamVariant: true,
  desc: 'smooth painted equipment (team paint, no panel seams): masts, radar housings, boats, cranes',
  create: (ctx, team) =>
    std({
      name: `panel.${team}`,
      color: C(ctx.paint(team).superstructure),
      roughness: 0.55,
      metalness: 0.12,
    }),
});
registerMaterial({
  key: 'deck',
  teamVariant: true,
  desc: 'non-skid deck coating (grain, plate seams, wear paths, stains)',
  create: (ctx, team) =>
    std({
      name: `deck.${team}`,
      color: C(ctx.paint(team).deck),
      map: ctx.tiled('deckAlbedo', team),
      normalMap: ctx.tiled('deckNormal', team),
      normalScale: new THREE.Vector2(0.9, 0.9),
      roughnessMap: ctx.tiled('deckORM', team),
      aoMap: ctx.tiled('deckORM', team),
      aoMapIntensity: 0.6,
      roughness: 1,
      metalness: 0.0,
    }),
});
registerMaterial({
  key: 'flightDeck',
  teamVariant: true,
  desc: 'carrier flight deck: non-skid with ORIGINAL markings + faction emblem (UVs 0..1 over CARRIER_DECK rect)',
  create: (ctx, team) => {
    const dx = (CARRIER_DECK.x1 - CARRIER_DECK.x0) / TILE.deck[0];
    const dz = (CARRIER_DECK.z1 - CARRIER_DECK.z0) / TILE.deck[1];
    return std({
      name: `flightDeck.${team}`,
      color: 0xffffff,
      map: ctx.tex.get('flightDeck', team),
      normalMap: ctx.tex.view('deckNormal', team, dx, dz),
      normalScale: new THREE.Vector2(0.8, 0.8),
      roughnessMap: ctx.tex.view('deckORM', team, dx, dz),
      roughness: 1,
      metalness: 0,
    });
  },
});
registerMaterial({
  key: 'accent',
  teamVariant: true,
  desc: 'team accent paint (Azure teal / Ember amber): funnel bands, deck-edge stripes, IFF panels',
  create: (ctx, team) => std({ name: `accent.${team}`, color: C(ctx.paint(team).accent), roughness: 0.45, metalness: 0.05 }),
});
registerMaterial({
  key: 'flag',
  teamVariant: true,
  desc: 'faction flag cloth (atlas cell "flag"/"ensign"); geometry should be double-sided',
  create: (ctx, team) =>
    std({ name: `flag.${team}`, map: ctx.tex.get('markings', team), roughness: 0.85, metalness: 0, side: THREE.FrontSide }),
});
registerMaterial({
  key: 'markings',
  teamVariant: true,
  desc: 'alpha-tested decals from the markings atlas (hull numbers, emblems, draft marks, helideck, hazard)',
  create: (ctx, team) =>
    std({
      name: `markings.${team}`,
      map: ctx.tex.get('markings', team),
      alphaTest: 0.45,
      transparent: false,
      roughness: 0.55,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    }),
});
registerMaterial({
  key: 'gunmetal',
  teamVariant: false,
  desc: 'dark blued gun steel (barrels, mechanisms, CIWS guns)',
  create: () => std({ name: 'gunmetal', color: 0x2e3133, roughness: 0.38, metalness: 0.8 }),
});
registerMaterial({
  key: 'steel',
  teamVariant: false,
  desc: 'painted light-grey steel fittings: railings, ladders, davits, stanchions',
  create: () => std({ name: 'steel', color: 0x9da3a7, roughness: 0.5, metalness: 0.35 }),
});
registerMaterial({
  key: 'darkSteel',
  teamVariant: false,
  desc: 'dark grey metal: antennas, radar backs, grilles, winches',
  create: () => std({ name: 'darkSteel', color: 0x2a2d30, roughness: 0.5, metalness: 0.5 }),
});
registerMaterial({
  key: 'glass',
  teamVariant: false,
  desc: 'dark reflective bridge / window glass',
  create: () => std({ name: 'glass', color: 0x0a1016, roughness: 0.04, metalness: 0.2, envMapIntensity: 1.6 }),
});
registerMaterial({
  key: 'rubber',
  teamVariant: false,
  desc: 'black rubber (RHIB tubes, fenders, tyres)',
  create: () => std({ name: 'rubber', color: 0x141516, roughness: 0.88, metalness: 0 }),
});
registerMaterial({
  key: 'radome',
  teamVariant: false,
  desc: 'off-white fibreglass radomes and satcom domes',
  create: () => std({ name: 'radome', color: 0xe3e1da, roughness: 0.5, metalness: 0 }),
});
registerMaterial({
  key: 'white',
  teamVariant: false,
  desc: 'white paint (life-raft canisters, boat hulls, markings geometry)',
  create: () => std({ name: 'white', color: 0xd9d8d2, roughness: 0.55, metalness: 0 }),
});
registerMaterial({
  key: 'bronze',
  teamVariant: false,
  desc: 'nickel-aluminium bronze propellers',
  create: () => std({ name: 'bronze', color: 0xb58a55, roughness: 0.3, metalness: 1 }),
});
registerMaterial({
  key: 'soot',
  teamVariant: false,
  desc: 'sooty black funnel tops and exhaust outlets',
  create: () => std({ name: 'soot', color: 0x0c0b0a, roughness: 0.95, metalness: 0 }),
});
registerMaterial({
  key: 'grating',
  teamVariant: false,
  desc: 'dark grille / louvre / grating metal',
  create: () => std({ name: 'grating', color: 0x1b1d1f, roughness: 0.7, metalness: 0.4 }),
});
registerMaterial({
  key: 'canvas',
  teamVariant: false,
  desc: 'dark khaki-grey canvas / rubber gun blast boots and covers',
  create: () => std({ name: 'canvas', color: 0x3c3d36, roughness: 0.95, metalness: 0 }),
});
registerMaterial({
  key: 'orange',
  teamVariant: false,
  desc: 'international orange (rescue boats, lifebuoys)',
  create: () => std({ name: 'orange', color: 0xd4501c, roughness: 0.6, metalness: 0 }),
});
registerMaterial({
  key: 'yellow',
  teamVariant: false,
  desc: 'safety yellow (deck tractors, hazard fittings)',
  create: () => std({ name: 'yellow', color: 0xd6a518, roughness: 0.55, metalness: 0 }),
});
registerMaterial({
  key: 'arrayFace',
  teamVariant: false,
  desc: 'phased-array radar faces (slightly darker, smoother composite)',
  create: () => std({ name: 'arrayFace', color: 0x50575d, roughness: 0.42, metalness: 0.15 }),
});
registerMaterial({
  key: 'wood',
  teamVariant: false,
  desc: 'weathered teak planking (ceremonial deck patches)',
  create: () => std({ name: 'wood', color: 0x7b6a55, roughness: 0.8, metalness: 0 }),
});
const nav = (key: string, color: number, desc: string) =>
  registerMaterial({
    key,
    teamVariant: false,
    desc,
    create: () => std({ name: key, color: 0x111111, emissive: color, emissiveIntensity: 3.2, roughness: 0.3, metalness: 0 }),
  });
nav('navRed', 0xff2a1a, 'emissive port navigation light (red)');
nav('navGreen', 0x20ff5a, 'emissive starboard navigation light (green)');
nav('navWhite', 0xfff3dc, 'emissive masthead / stern light (white)');
nav('lamp', 0xfff0c8, 'emissive warm lamp (searchlight lens, deck floodlight)');

// ─────────────────────────────────────────────────────────────── library

export interface MaterialLibrary {
  get(key: MaterialKey, team: Team): THREE.Material;
  all(): THREE.Material[];
  readonly textures: TextureLibrary;
  dispose(): void;
}

export function createMaterialLibrary(renderer: THREE.WebGLRenderer | null, quality: QualitySettings): MaterialLibrary {
  const maxAniso = renderer ? renderer.capabilities.getMaxAnisotropy() : 1;
  const anisotropy = Math.min(maxAniso, quality.level === 'low' ? 1 : quality.level === 'medium' ? 4 : 8);
  const tex = createTextureLibrary(quality, anisotropy);
  const tiledCache = new Map<string, THREE.Texture>();
  const ctx: MaterialContext = {
    renderer,
    quality,
    tex,
    anisotropy,
    paint: (team) => LIVERY[team],
    tiled(name, team) {
      const teamed = name === 'hullAlbedo' || name === 'superAlbedo';
      const key = `${name}:${teamed ? team : 0}`;
      let t = tiledCache.get(key);
      if (!t) {
        const [tu, tv] = tileOf(name);
        t = tex.view(name, teamed ? team : 0, 1 / tu, 1 / tv);
        tiledCache.set(key, t);
      }
      return t;
    },
  };
  const cache = new Map<string, THREE.Material>();
  const fallback = new Map<Team, THREE.Material>();
  return {
    textures: tex,
    get(key, team) {
      const def = DEFS.get(key);
      if (!def) {
        let f = fallback.get(team);
        if (!f) {
          console.warn(`[models] unknown material key "${key}" — using fallback`);
          f = std({ name: `fallback.${team}`, color: 0xff00ff, roughness: 0.6 });
          fallback.set(team, f);
        }
        return f;
      }
      const ck = def.teamVariant ? `${key}:${team}` : key;
      let m = cache.get(ck);
      if (!m) {
        m = def.create(ctx, def.teamVariant ? team : 0);
        if (!m.name) m.name = ck;
        cache.set(ck, m);
      }
      return m;
    },
    all() {
      return [...cache.values(), ...fallback.values()];
    },
    dispose() {
      for (const m of cache.values()) m.dispose();
      for (const m of fallback.values()) m.dispose();
      cache.clear();
      fallback.clear();
      tex.dispose();
    },
  };
}
