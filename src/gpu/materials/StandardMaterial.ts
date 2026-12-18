/**
 * Built-in surface materials:
 *   StandardMaterial  — metallic/roughness PBR (map, normalMap, roughnessMap.g, metalnessMap.b, aoMap.r,
 *                       emissiveMap, vertex colors, flat shading, alpha test, clip/shadow variants)
 *   PhysicalMaterial  — + clearcoat, sheen, specular intensity/color
 *   BasicMaterial     — unlit (color · map · vertex colors, optional fog)
 * All accept a ShaderExtension to splice WGSL into the vertex/fragment stages (see shaders/surface.ts).
 */
import { Color, Vector2 } from '../math';
import type { Texture } from '../textures/Texture';
import { Material } from './Material';
import { setDefaultMeshMaterialFactory } from '../scene/objects';
import { inferUniformType, type UniformBuffer, type UniformMember } from '../core/uniforms';
import type { Defines } from '../core/preprocess';
import { hashString } from '../core/preprocess';
import { SURFACE_TEMPLATE_WGSL } from '../shaders/surface';
import { declKey, splitUniforms, type ProgramSource, type ProgramVariant, type TextureSlot, type UniformValue, type VertexSlot } from './program';

export interface ShaderExtension {
  /** Extra uniforms (`{ value }`; textures allowed) — read in WGSL as `material.<name>` / `<name>` + `<name>_s`. */
  uniforms?: Record<string, UniformValue>;
  /** Extra vertex attributes (geometry attribute name → WGSL type) — read as `in.<name>` in the vertex hooks. */
  attributes?: Record<string, string>;
  /** Extra varyings (name → WGSL type, optionally prefixed with `@interpolate(flat) `). */
  varyings?: Record<string, string>;
  /** Global WGSL (helper functions, consts). */
  functions?: string;
  vertex?: string;
  vertexWorld?: string;
  fragment?: string;
  output?: string;
  defines?: Defines;
}

const BUILTIN_MEMBERS: UniformMember[] = [
  { name: 'color', type: 'vec4f' },
  { name: 'emissive', type: 'vec4f' },
  { name: 'params', type: 'vec4f' },
  { name: 'params2', type: 'vec4f' },
  { name: 'params3', type: 'vec4f' },
  { name: 'sheenColor', type: 'vec4f' },
  { name: 'specularColor', type: 'vec4f' },
  { name: 'mapT0', type: 'vec4f' },
  { name: 'mapT1', type: 'vec4f' },
  { name: 'normalT0', type: 'vec4f' },
  { name: 'normalT1', type: 'vec4f' },
  { name: 'ormT0', type: 'vec4f' },
  { name: 'ormT1', type: 'vec4f' },
  { name: 'emissiveT0', type: 'vec4f' },
  { name: 'emissiveT1', type: 'vec4f' },
];

const ATTR_LOCATIONS: Record<string, { location: number; type: string }> = {
  position: { location: 0, type: 'vec3f' },
  normal: { location: 1, type: 'vec3f' },
  uv: { location: 2, type: 'vec2f' },
  color: { location: 3, type: 'vec4f' },
  uv1: { location: 4, type: 'vec2f' },
  skinIndex: { location: 5, type: 'vec4u' },
  skinWeight: { location: 6, type: 'vec4f' },
};

type MapName = 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'aoMap' | 'emissiveMap';

export class SurfaceMaterial extends Material {
  readonly isSurfaceMaterial = true;
  readonly lit: boolean = true;
  color = new Color(1, 1, 1);
  map: Texture | null = null;
  emissive = new Color(0, 0, 0);
  emissiveMap: Texture | null = null;
  emissiveIntensity = 1;
  extension: ShaderExtension | null = null;

  protected extSplit: { members: UniformMember[]; textures: TextureSlot[]; key: string } | null = null;
  private extRef: ShaderExtension | null = null;

  /** Uniform/texture declarations of the extension (cached; re-split when the extension object changes). */
  protected ext(): { members: UniformMember[]; textures: TextureSlot[]; key: string } {
    if (this.extRef !== this.extension || !this.extSplit) {
      this.extRef = this.extension;
      if (!this.extension) this.extSplit = { members: [], textures: [], key: '' };
      else {
        const e = this.extension;
        const { members, textures } = splitUniforms(e.uniforms ?? {}, inferUniformType);
        const code = [e.functions, e.vertex, e.vertexWorld, e.fragment, e.output, JSON.stringify(e.attributes ?? {}), JSON.stringify(e.varyings ?? {}), JSON.stringify(e.defines ?? {})].join('\u0001');
        this.extSplit = { members, textures, key: `${hashString(code).toString(36)}:${declKey(members, textures)}` };
      }
    }
    return this.extSplit;
  }

  protected mapsUsed(): MapName[] {
    const out: MapName[] = [];
    if (this.map) out.push('map');
    if (this.emissiveMap) out.push('emissiveMap');
    return out;
  }

  protected litDefines(_d: Defines): void {
    /* overridden by StandardMaterial */
  }

  getProgram(v: ProgramVariant): ProgramSource {
    const ext = this.ext();
    const e = this.extension;
    const has = (n: string) => v.attributes.has(n);
    const d: Defines = { ...(e?.defines ?? {}) };
    if (this.lit) d.LIT = 1;
    if (has('normal')) d.HAS_NORMAL = 1;
    const hasUV = has('uv');
    if (hasUV) d.HAS_UV = 1;
    if (has('uv1')) d.HAS_UV1 = 1;
    if (this.vertexColors && has('color')) {
      d.HAS_COLOR = 1;
      d.VERTEX_COLORS = 1;
    }
    if (v.skinned && has('skinIndex') && has('skinWeight')) d.SKINNED = 1;
    const maps = hasUV ? this.mapsUsed() : [];
    for (const m of maps) d[`USE_${m.replace(/([A-Z])/g, '_$1').toUpperCase()}`] = 1;
    if (this.lit) this.litDefines(d);
    if (this.alphaTest > 0) d.ALPHA_TEST = 1;
    if (this.fog) d.USE_FOG = 1;
    if (this.premultipliedAlpha) d.PREMULTIPLIED = 1;
    if (v.pass === 'shadow') d.SHADOW_PASS = 1;
    if (v.clip) d.CLIP_PLANE = 1;

    // vertex inputs
    const vertex: VertexSlot[] = [{ name: 'position', location: 0, wgslType: 'vec3f' }];
    for (const n of ['normal', 'uv', 'uv1'] as const) if (has(n)) vertex.push({ name: n, location: ATTR_LOCATIONS[n].location, wgslType: ATTR_LOCATIONS[n].type });
    if (d.HAS_COLOR) vertex.push({ name: 'color', location: 3, wgslType: 'vec4f' });
    if (d.SKINNED) {
      vertex.push({ name: 'skinIndex', location: 5, wgslType: 'vec4u' });
      vertex.push({ name: 'skinWeight', location: 6, wgslType: 'vec4f' });
    }
    let extAttrs = '';
    let loc = 8;
    for (const [name, type] of Object.entries(e?.attributes ?? {})) {
      vertex.push({ name, location: loc, wgslType: type });
      extAttrs += `  @location(${loc}) ${name}: ${type},\n`;
      loc++;
    }
    let extVary = '';
    loc = 8;
    for (const [name, type] of Object.entries(e?.varyings ?? {})) {
      const m = /^(@interpolate\([^)]*\)\s*)?(.*)$/.exec(type)!;
      extVary += `  @location(${loc}) ${m[1] ?? ''}${name}: ${m[2]},\n`;
      loc++;
    }

    const textures: TextureSlot[] = maps.map((m) => ({ name: m, type: 'texture_2d', get: () => this[m as keyof this] as unknown as Texture | null }));
    textures.push(...ext.textures);

    const code = SURFACE_TEMPLATE_WGSL.replace('/*EXT_ATTRIBUTES*/', extAttrs)
      .replace('/*EXT_VARYINGS*/', extVary)
      .replace('/*EXT_FUNCTIONS*/', e?.functions ?? '')
      .replace('/*EXT_VERTEX*/', e?.vertex ?? '')
      .replace('/*EXT_VERTEX_WORLD*/', e?.vertexWorld ?? '')
      .replace(/\/\*EXT_FRAGMENT\*\//g, e?.fragment ?? '')
      .replace('/*EXT_OUTPUT*/', e?.output ?? '');

    const dkey = Object.keys(d)
      .sort()
      .map((k) => `${k}=${d[k]}`)
      .join(',');
    const shadowNeedsFragment = v.pass === 'shadow' && (this.alphaTest > 0 || !!e?.fragment?.includes('discard'));
    return {
      key: `surface|${dkey}|${ext.key}|${vertex.map((s) => s.name).join(',')}`,
      code,
      defines: d,
      lit: true, // the Surface struct lives in the lighting library (shadeSurface is only called when LIT)
      vertexEntry: 'vs',
      fragmentEntry: v.pass === 'shadow' ? (shadowNeedsFragment ? 'fsShadow' : null) : 'fs',
      vertex,
      uniforms: [...BUILTIN_MEMBERS, ...ext.members],
      textures,
    };
  }

  /** Fill the material uniform buffer (built-ins + extension uniforms). */
  writeUniforms(buf: UniformBuffer): void {
    const c = this.color;
    setVec4(buf, 'color', c.r, c.g, c.b, this.opacity);
    const ei = this.emissiveIntensity;
    setVec4(buf, 'emissive', this.emissive.r * ei, this.emissive.g * ei, this.emissive.b * ei, 0);
    this.writeLitUniforms(buf);
    writeTransform(buf, 'map', this.map);
    writeTransform(buf, 'emissive', this.emissiveMap ?? this.map);
    if (this.extension?.uniforms) buf.setAll(this.extension.uniforms as Record<string, { value: unknown }>);
  }

  protected writeLitUniforms(buf: UniformBuffer): void {
    setVec4(buf, 'params', 1, 0, 1, this.alphaTest);
    setVec4(buf, 'params2', 1, 1, 1, 0);
    setVec4(buf, 'params3', 0, 1, 1, 0);
  }

  override copy(source: SurfaceMaterial): this {
    super.copy(source);
    this.color.copy(source.color);
    this.map = source.map;
    this.emissive.copy(source.emissive);
    this.emissiveMap = source.emissiveMap;
    this.emissiveIntensity = source.emissiveIntensity;
    this.extension = source.extension;
    return this;
  }

  clone(): this {
    return new (this.constructor as new () => this)().copy(this);
  }
}

function setVec4(buf: UniformBuffer, name: string, x: number, y: number, z: number, w: number): void {
  const m = buf.layout.byName.get(name);
  if (!m) return;
  const o = m.offset >> 2;
  buf.f32[o] = x;
  buf.f32[o + 1] = y;
  buf.f32[o + 2] = z;
  buf.f32[o + 3] = w;
}

function writeTransform(buf: UniformBuffer, prefix: string, tex: Texture | null): void {
  if (!tex) {
    setVec4(buf, `${prefix}T0`, 1, 0, 0, 0);
    setVec4(buf, `${prefix}T1`, 0, 1, 0, 0);
    return;
  }
  if (tex.matrixAutoUpdate) tex.updateMatrix();
  const e = tex.matrix.elements;
  setVec4(buf, `${prefix}T0`, e[0], e[3], e[6], 0);
  setVec4(buf, `${prefix}T1`, e[1], e[4], e[7], 0);
}

export interface StandardMaterialParameters {
  name?: string;
  color?: Color | number | string;
  map?: Texture | null;
  normalMap?: Texture | null;
  normalScale?: Vector2;
  roughness?: number;
  roughnessMap?: Texture | null;
  metalness?: number;
  metalnessMap?: Texture | null;
  aoMap?: Texture | null;
  aoMapIntensity?: number;
  emissive?: Color | number | string;
  emissiveMap?: Texture | null;
  emissiveIntensity?: number;
  envMapIntensity?: number;
  flatShading?: boolean;
  vertexColors?: boolean;
  transparent?: boolean;
  opacity?: number;
  alphaTest?: number;
  side?: 0 | 1 | 2;
  depthWrite?: boolean;
  depthTest?: boolean;
  fog?: boolean;
  polygonOffset?: boolean;
  polygonOffsetFactor?: number;
  polygonOffsetUnits?: number;
  toneMapped?: boolean;
  extension?: ShaderExtension | null;
  [key: string]: unknown;
}

export class StandardMaterial extends SurfaceMaterial {
  override type = 'StandardMaterial';
  readonly isMeshStandardMaterial = true;
  normalMap: Texture | null = null;
  normalScale = new Vector2(1, 1);
  roughness = 1;
  roughnessMap: Texture | null = null;
  metalness = 0;
  metalnessMap: Texture | null = null;
  aoMap: Texture | null = null;
  aoMapIntensity = 1;
  envMapIntensity = 1;
  flatShading = false;

  constructor(params?: StandardMaterialParameters) {
    super();
    this.setValues(params);
  }

  protected override mapsUsed(): MapName[] {
    const out = super.mapsUsed();
    if (this.normalMap) out.push('normalMap');
    if (this.roughnessMap) out.push('roughnessMap');
    if (this.metalnessMap) out.push('metalnessMap');
    if (this.aoMap) out.push('aoMap');
    return out;
  }

  protected override litDefines(d: Defines): void {
    if (this.flatShading) d.FLAT_SHADING = 1;
  }

  protected override writeLitUniforms(buf: UniformBuffer): void {
    setVec4(buf, 'params', this.roughness, this.metalness, this.aoMapIntensity, this.alphaTest);
    setVec4(buf, 'params2', this.normalScale.x, this.normalScale.y, this.envMapIntensity, 0);
    setVec4(buf, 'params3', 0, 1, 1, 0);
    setVec4(buf, 'sheenColor', 0, 0, 0, 0);
    setVec4(buf, 'specularColor', 1, 1, 1, 0);
    writeTransform(buf, 'normal', this.normalMap ?? this.map);
    writeTransform(buf, 'orm', this.roughnessMap ?? this.metalnessMap ?? this.aoMap ?? this.map);
  }

  override copy(source: StandardMaterial): this {
    super.copy(source);
    this.normalMap = source.normalMap;
    this.normalScale.copy(source.normalScale);
    this.roughness = source.roughness;
    this.roughnessMap = source.roughnessMap;
    this.metalness = source.metalness;
    this.metalnessMap = source.metalnessMap;
    this.aoMap = source.aoMap;
    this.aoMapIntensity = source.aoMapIntensity;
    this.envMapIntensity = source.envMapIntensity;
    this.flatShading = source.flatShading;
    return this;
  }
}

export interface PhysicalMaterialParameters extends StandardMaterialParameters {
  clearcoat?: number;
  clearcoatRoughness?: number;
  sheen?: number;
  sheenColor?: Color | number | string;
  sheenRoughness?: number;
  specularIntensity?: number;
  specularColor?: Color | number | string;
}

export class PhysicalMaterial extends StandardMaterial {
  override type = 'PhysicalMaterial';
  readonly isMeshPhysicalMaterial = true;
  clearcoat = 0;
  clearcoatRoughness = 0;
  sheen = 0;
  sheenColor = new Color(0, 0, 0);
  sheenRoughness = 1;
  specularIntensity = 1;
  specularColor = new Color(1, 1, 1);

  constructor(params?: PhysicalMaterialParameters) {
    super();
    this.setValues(params);
  }

  protected override writeLitUniforms(buf: UniformBuffer): void {
    super.writeLitUniforms(buf);
    setVec4(buf, 'params2', this.normalScale.x, this.normalScale.y, this.envMapIntensity, this.clearcoat);
    setVec4(buf, 'params3', this.clearcoatRoughness, this.sheen > 0 ? this.sheenRoughness : 1, this.specularIntensity, 0);
    const k = this.sheen;
    setVec4(buf, 'sheenColor', this.sheenColor.r * k, this.sheenColor.g * k, this.sheenColor.b * k, 0);
    setVec4(buf, 'specularColor', this.specularColor.r, this.specularColor.g, this.specularColor.b, 0);
  }

  override copy(source: PhysicalMaterial): this {
    super.copy(source);
    this.clearcoat = source.clearcoat;
    this.clearcoatRoughness = source.clearcoatRoughness;
    this.sheen = source.sheen;
    this.sheenColor.copy(source.sheenColor);
    this.sheenRoughness = source.sheenRoughness;
    this.specularIntensity = source.specularIntensity;
    this.specularColor.copy(source.specularColor);
    return this;
  }
}

export interface BasicMaterialParameters {
  name?: string;
  color?: Color | number | string;
  map?: Texture | null;
  vertexColors?: boolean;
  transparent?: boolean;
  opacity?: number;
  alphaTest?: number;
  side?: 0 | 1 | 2;
  blending?: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  depthWrite?: boolean;
  depthTest?: boolean;
  fog?: boolean;
  toneMapped?: boolean;
  extension?: ShaderExtension | null;
  [key: string]: unknown;
}

export class BasicMaterial extends SurfaceMaterial {
  override type = 'BasicMaterial';
  override readonly lit = false;
  readonly isMeshBasicMaterial = true;

  constructor(params?: BasicMaterialParameters) {
    super();
    this.setValues(params);
  }
}

// `new Mesh(geometry)` without a material gets a white BasicMaterial (three.js's MeshBasicMaterial default).
setDefaultMeshMaterialFactory(() => new BasicMaterial());
