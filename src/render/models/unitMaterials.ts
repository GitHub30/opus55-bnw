/**
 * Instanced unit materials (used by unitRenderer.ts; the ModelLibrary keeps handing out the plain materials).
 *
 * The unit renderer merges every part of a model (type, LOD) into ONE geometry whose vertices carry a
 * `unitNode` attribute (u16×4: node index, node count of the model, palette slot, 0). A batch draws N units
 * of that model with one instanced draw per material slot; the instance block holds N × nodeCount entries
 * (unit-major: entry = unit · nodeCount + node) and the vertex hook below picks the node's matrix:
 *
 *   model = instances[instance_index · nodeCount + node].model
 *
 * The instance colour of every entry carries per-unit effects instead of a tint:
 *   r = scorch (0..1, battle damage)  g = hit flash (0..1)  b = per-unit random seed (0..1)
 *
 * Variants derived here (cached per base material):
 *   unitVariant(base)    base.clone() + the unit extension (node lookup, scorch, flash, waterline wetness)
 *   paletteMaterial(...)  ONE material per team for every untextured opaque key (gunmetal, steel, glass,
 *                         nav lights …): albedo / roughness / metalness / clear coat / emissive come from a
 *                         uniform table indexed by the vertex's palette slot → one draw instead of ~20
 *   thumbVariant(mat)    + analytic studio reflections/fill, no fog (thumbnails render with IBL off)
 *
 * Effects (all in the fragment hook, skipped in the shadow pass):
 *   - scorch: patchy soot from object-space fBm (threshold falls with damage) → black, rough, non-metallic;
 *     heat-browned rims; heavily damaged units get smouldering embers (emissive, time-varying) in the char
 *   - hit flash: warm brightening + emissive glow
 *   - waterline: the splash zone just above the sea (world y ≈ 0) is wet → darker porous paint, glossier film
 */
import { StandardMaterial, type Color, type Material, type ShaderExtension, type SurfaceMaterial } from '../../gpu';

/** Max palette slots (keys) — table size is fixed so all palette materials share one program. */
export const PALETTE_SLOTS = 64;
const PAL_VEC4 = 3;

const UNIT_FUNCTIONS = /* wgsl */ `
fn unitHash3(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn unitNoise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(unitHash3(i), unitHash3(i + vec3f(1.0, 0.0, 0.0)), u.x), mix(unitHash3(i + vec3f(0.0, 1.0, 0.0)), unitHash3(i + vec3f(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(unitHash3(i + vec3f(0.0, 0.0, 1.0)), unitHash3(i + vec3f(1.0, 0.0, 1.0)), u.x), mix(unitHash3(i + vec3f(0.0, 1.0, 1.0)), unitHash3(i + vec3f(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
fn unitFbm(p: vec3f) -> f32 {
  return unitNoise3(p) * 0.55 + unitNoise3(p * 2.17 + 1.7) * 0.3 + unitNoise3(p * 4.63 + 3.1) * 0.15;
}

/** Battle damage, hit flash and waterline wetness on a lit surface. lp = node-local position (stable on the model). */
fn unitWeather(s: ptr<function, Surface>, wp: vec3f, lp: vec3f, fx: vec4f) {
  let scorch = fx.r;
  let flash = fx.g;
  let seed = fx.b * 97.0;
  // ── waterline splash zone (1 world unit = 10 m): live wave tracking + wet film + dried salt spray crust
  if (wp.y < 0.6 && wp.y > -2.5) {
    let wn = unitNoise3(lp * 7.0 + seed) - 0.5;
#ifdef UNIT_STUDIO
    let wh = 0.0;
#else
    let wh = envWaterHeight(wp.xz);
#endif
    let h = wp.y - wh + wn * 0.06;
    let wet = 1.0 - smoothstep(0.02, 0.18, h);
    if (wet > 0.001) {
      let porous = saturate(((*s).roughness - 0.25) * 1.6) * (1.0 - (*s).metalness);
      (*s).albedo *= 1.0 - 0.38 * wet * porous;
      (*s).roughness = mix((*s).roughness, min((*s).roughness, 0.18), wet * 0.85);
      // Thin seawater film adds a glossy dielectric clearcoat glint on wet steel hulls
      (*s).clearcoat = max((*s).clearcoat, wet * 0.52);
      (*s).clearcoatRoughness = mix((*s).clearcoatRoughness, 0.075, wet * 0.85);
    }
    // Pale dried salt-spray crust band just above the wet splash zone
    let salt = smoothstep(0.15, 0.24, h) * smoothstep(0.46, 0.27, h) * saturate(0.55 + wn * 1.35) * (1.0 - (*s).metalness * 0.5);
    if (salt > 0.002) {
      (*s).albedo = mix((*s).albedo, vec3f(0.58, 0.59, 0.56), salt * 0.14);
      (*s).roughness = mix((*s).roughness, max((*s).roughness, 0.78), salt * 0.25);
    }
  }
#ifndef UNIT_STUDIO
  // ── storm/rain wetness on upward-facing exposed decks & hulls
  let rainW = envWetness() * smoothstep(-0.2, 0.65, (*s).geomNormal.y) * smoothstep(-0.3, 0.2, wp.y);
  if (rainW > 0.01) {
    let rPorous = saturate(((*s).roughness - 0.22) * 1.5) * (1.0 - (*s).metalness);
    (*s).albedo *= 1.0 - 0.26 * rainW * rPorous;
    (*s).roughness = mix((*s).roughness, min((*s).roughness, 0.2), rainW * 0.72);
    (*s).clearcoat = max((*s).clearcoat, rainW * 0.45);
    (*s).clearcoatRoughness = mix((*s).clearcoatRoughness, 0.09, rainW * 0.8);
  }
#endif
  // a wreck (scorch = 0.95 exactly at 0 hp, see unitRenderer) has lost power: navigation lights and lamps out
  if (scorch > 0.949) { (*s).emissive = vec3f(0.0); }
  // ── scorch: soot patches grow with damage (≈ half the surface at 25 % hp, most of it when nearly dead)
  if (scorch > 0.002) {
    let n = unitFbm(lp * 1.7 + vec3f(seed, seed * 0.37, seed * 0.61));
    let edge = 0.98 - scorch * 0.62;
    let soot = smoothstep(edge, edge + 0.12, n);
    let k = soot * (0.55 + 0.4 * scorch);
    (*s).albedo = mix((*s).albedo * (1.0 - 0.25 * scorch), vec3f(0.03, 0.027, 0.024), k);
    // heat-browned halo around each patch
    let rim = smoothstep(edge - 0.1, edge, n) * (1.0 - soot) * scorch;
    (*s).albedo = mix((*s).albedo, (*s).albedo * vec3f(0.55, 0.42, 0.3), rim * 0.6);
    (*s).roughness = mix((*s).roughness, 0.9, k);
    (*s).metalness *= 1.0 - k;
    (*s).clearcoat *= 1.0 - k;
    // smouldering cracks deep inside the char of badly damaged units (thin ridged veins, slow flicker);
    // quenched where the hull is under water (a sinking wreck goes dark as it floods)
    let deep = smoothstep(edge + 0.16, edge + 0.3, n) * smoothstep(0.6, 0.9, scorch) * smoothstep(-1.2, 0.3, wp.y);
    if (deep > 0.001) {
      let vein = 1.0 - abs(unitNoise3(lp * 5.0 + vec3f(seed * 1.3, 0.0, seed)) * 2.0 - 1.0);
      let fl = 0.55 + 0.45 * unitNoise3(lp * 1.3 + vec3f(seed, frame.cameraPos.w * 0.7, 0.0));
      (*s).emissive += vec3f(2.2, 0.62, 0.14) * deep * pow(vein, 14.0) * fl;
    }
  }
  // ── hit flash: warm brightening + glow
  if (flash > 0.002) {
    (*s).albedo *= 1.0 + flash * vec3f(0.6, 0.45, 0.3);
    (*s).emissive += ((*s).albedo + vec3f(0.03)) * vec3f(0.6, 0.4, 0.2) * flash;
  }
}

#ifdef UNIT_STUDIO
/** Soft studio surroundings for thumbnails: overhead softbox, bright horizon band, dark floor. */
fn unitStudioEnv(d: vec3f, rough: f32) -> vec3f {
  let w = 0.12 + rough * 0.9;
  let box = smoothstep(0.55 - w, 0.92, d.y) * (0.75 + 0.25 * smoothstep(-0.4, 0.6, d.z));
  let band = exp(-abs(d.y - 0.05) / (0.07 + rough * 0.5));
  let side = smoothstep(0.2 - w * 0.5, 0.9, -d.x * 0.7 + d.z * 0.7) * smoothstep(-0.3, 0.2, d.y);
  let floorC = vec3f(0.035, 0.034, 0.033) * smoothstep(0.1, -0.5, d.y);
  return vec3f(1.0, 0.98, 0.95) * box * 1.9 + vec3f(0.7, 0.78, 0.9) * band * 0.65 + vec3f(1.0, 0.95, 0.88) * side * 0.6 + floorC;
}
fn unitStudioLight(s: Surface, wp: vec3f) -> vec3f {
  let V = normalize(frame.cameraPos.xyz - wp);
  let N = s.normal;
  let dotNV = saturate(dot(N, V));
  let f0 = mix(min(vec3f(0.04) * s.specularColor, vec3f(1.0)) * s.specularIntensity, s.albedo, s.metalness);
  let fab = envDFG(dotNV, s.roughness);
  let R = normalize(mix(reflect(-V, N), N, s.roughness * s.roughness));
  let spec = (f0 * fab.x + vec3f(fab.y)) * unitStudioEnv(R, s.roughness) * specularOcclusion(dotNV, s.ao, s.roughness);
  let irr = mix(vec3f(0.1, 0.095, 0.09), vec3f(0.55, 0.58, 0.63), 0.5 + 0.5 * N.y);
  let diff = s.albedo * (1.0 - s.metalness) * irr * s.ao;
  var c = (spec + diff) * s.envIntensity;
  if (s.clearcoat > 0.0) {
    let cn = s.geomNormal;
    let cv = saturate(dot(cn, V));
    let ccfab = envDFG(cv, s.clearcoatRoughness);
    c += unitStudioEnv(reflect(-V, cn), s.clearcoatRoughness) * (vec3f(0.04) * ccfab.x + vec3f(ccfab.y)) * s.clearcoat;
  }
  return c;
}
#endif
`;

const UNIT_VERTEX = /* wgsl */ `
  let unitRow = in.instance * in.unitNode.y + in.unitNode.x;
  let unitInst = instances[unitRow];
  model = unitInst.model;
  out.instColor = vec4f(1.0);
  out.unitFx = unitInst.color;
  out.unitLocal = p;
#ifdef UNIT_PALETTE
  out.unitPal = in.unitNode.z;
#endif
`;

const UNIT_FRAGMENT = /* wgsl */ `
#ifndef SHADOW_PASS
#ifdef UNIT_PALETTE
  {
    let pe = in.unitPal * ${PAL_VEC4}u;
    let p0 = material.unitPalette[pe];
    let p1 = material.unitPalette[pe + 1u];
    let p2 = material.unitPalette[pe + 2u];
    // Specular AA is applied once in surface.ts after EXT_FRAGMENT; add subtle PBR micro-weathering here
    let upT = saturate(s.geomNormal.y * 0.5 + 0.5);
    var alb = p0.rgb;
    var rgh = max(p0.a, 0.045);
    let isGlassOrLamp = p1.z > 0.3 || dot(p2.rgb, vec3f(1.0)) > 0.05;
    if (!isGlassOrLamp) {
      let mw = unitNoise3(in.unitLocal * 3.1 + in.unitFx.b * 43.0) - 0.5;
      alb *= mix(0.89, 1.04, upT) * (1.0 + mw * 0.08);
      rgh = clamp(rgh + mw * 0.11, 0.045, 0.98);
      s.ao *= mix(0.76, 1.0, upT);
    }
    s.albedo = alb;
    s.roughness = rgh;
    s.metalness = p1.x;
    s.envIntensity = p1.y;
    s.clearcoat = p1.z;
    s.clearcoatRoughness = max(p1.w, 0.045);
    s.emissive = p2.rgb;
  }
#endif
  unitWeather(&s, in.worldPos, in.unitLocal, in.unitFx);
#endif
`;

const UNIT_OUTPUT = /* wgsl */ `
#ifdef UNIT_STUDIO
  color += unitStudioLight(s, in.worldPos);
#endif
`;

function unitExtension(palette: Float32Array | null, studio: boolean): ShaderExtension {
  const defines: Record<string, number> = {};
  if (palette) defines.UNIT_PALETTE = 1;
  if (studio) defines.UNIT_STUDIO = 1;
  return {
    uniforms: palette ? { unitPalette: { value: palette } } : {},
    attributes: { unitNode: 'vec4u' },
    varyings: palette
      ? { unitFx: '@interpolate(flat) vec4f', unitLocal: 'vec3f', unitPal: '@interpolate(flat) u32' }
      : { unitFx: '@interpolate(flat) vec4f', unitLocal: 'vec3f' },
    functions: UNIT_FUNCTIONS,
    vertex: UNIT_VERTEX,
    fragment: UNIT_FRAGMENT,
    output: UNIT_OUTPUT,
    defines,
  };
}

// Shared extension objects (same code + declarations → shared programs).
const EXT_TEXTURED = unitExtension(null, false);
const EXT_TEXTURED_STUDIO = unitExtension(null, true);

// ─────────────────────────────────────────────────────────────── palette

type Surfaceish = SurfaceMaterial & {
  map?: unknown;
  normalMap?: unknown;
  roughnessMap?: unknown;
  metalnessMap?: unknown;
  aoMap?: unknown;
  roughness?: number;
  metalness?: number;
  envMapIntensity?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  sheen?: number;
  specularIntensity?: number;
  specularColor?: Color;
  flatShading?: boolean;
  isMeshStandardMaterial?: boolean;
};

/** True if a material can be folded into the palette (opaque, untextured Standard/Physical, no custom code). */
export function paletteEligible(m: Material): boolean {
  const s = m as Surfaceish;
  if (!s.isMeshStandardMaterial || s.extension) return false;
  if (s.map || s.normalMap || s.roughnessMap || s.metalnessMap || s.aoMap || s.emissiveMap) return false;
  if (m.transparent || m.alphaTest > 0 || m.side !== 0 || m.polygonOffset || m.vertexColors || s.flatShading || !m.visible) return false;
  if ((s.sheen ?? 0) > 0) return false;
  if ((s.specularIntensity ?? 1) !== 1) return false;
  if (s.specularColor && (s.specularColor.r !== 1 || s.specularColor.g !== 1 || s.specularColor.b !== 1)) return false;
  return true;
}

/** Write a material's parameters into palette slot `slot`. */
export function writePaletteEntry(table: Float32Array, slot: number, m: Material): void {
  const s = m as Surfaceish;
  const o = slot * PAL_VEC4 * 4;
  table[o] = s.color.r;
  table[o + 1] = s.color.g;
  table[o + 2] = s.color.b;
  table[o + 3] = s.roughness ?? 1;
  table[o + 4] = s.metalness ?? 0;
  table[o + 5] = s.envMapIntensity ?? 1;
  table[o + 6] = s.clearcoat ?? 0;
  table[o + 7] = s.clearcoatRoughness ?? 0;
  const ei = s.emissiveIntensity;
  table[o + 8] = s.emissive.r * ei;
  table[o + 9] = s.emissive.g * ei;
  table[o + 10] = s.emissive.b * ei;
  table[o + 11] = 0;
}

/** New palette table (filled by writePaletteEntry). */
export function newPaletteTable(): Float32Array {
  return new Float32Array(PALETTE_SLOTS * PAL_VEC4 * 4);
}

/** The per-team palette material (its table is shared by reference: rewrite entries, then nothing else). */
export function paletteMaterial(team: number, table: Float32Array, studio = false): StandardMaterial {
  const m = new StandardMaterial({ name: `units.palette.${team}${studio ? '.thumb' : ''}`, color: 0xffffff, roughness: 1, metalness: 0 });
  m.extension = unitExtension(table, studio);
  if (studio) m.fog = false;
  return m;
}

// ─────────────────────────────────────────────────────────────── variants

const unitCache = new WeakMap<Material, Material>();
const thumbCache = new WeakMap<Material, Material>();

/** Instanced variant of a plain (textured) unit material: same parameters + the unit extension. */
export function unitVariant(base: Material): Material {
  let v = unitCache.get(base);
  if (!v) {
    const c = (base as SurfaceMaterial).clone() as SurfaceMaterial;
    c.name = `${base.name}.unit`;
    c.extension = EXT_TEXTURED;
    unitCache.set(base, c);
    v = c;
  }
  return v;
}

/** Thumbnail variant of a unit variant (or palette material): studio reflections, no fog. */
export function thumbVariant(unitMat: Material, studioPalette?: () => Material): Material {
  let v = thumbCache.get(unitMat);
  if (!v) {
    const ext = (unitMat as SurfaceMaterial).extension;
    if (ext && ext.defines?.UNIT_PALETTE && studioPalette) v = studioPalette();
    else {
      const c = (unitMat as SurfaceMaterial).clone() as SurfaceMaterial;
      c.name = `${unitMat.name}.thumb`;
      c.extension = EXT_TEXTURED_STUDIO;
      c.fog = false;
      v = c;
    }
    thumbCache.set(unitMat, v);
  }
  return v;
}
