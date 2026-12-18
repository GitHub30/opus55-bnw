/**
 * Fully custom WGSL material. The renderer prepends (in this order): `const` defines, the Frame/Instance
 * structs and group-0/2 bindings, the environment chunk (envFog, envUnderwater, envSkyRadiance, …), helpers
 * (ndcToUV, screenUV, linearDepth, sceneDepthAt, worldFromDepth, normalMatrix, clipDiscard, …), the lighting
 * library when `lit: true`, and then group 1:
 *
 *   struct MaterialUniforms { <uniform members in declaration order> }
 *   @group(1) @binding(0) var<uniform> material: MaterialUniforms;
 *   @group(1) @binding(1) var <tex>: texture_2d<f32>;   @group(1) @binding(2) var <tex>_s: sampler;  …
 *
 * Your code declares its own vertex input struct; `attributes` maps geometry attribute names to
 * @location indices (array order = location). Draw instance data: `instances[in.instance].model`
 * (`@builtin(instance_index)`), `.color` = instance color (rgb, a = 1).
 *
 * Defines (preprocessor, also usable in your code): SHADOW_PASS (shadow pass, only if `shadow` is set),
 * CLIP_PLANE (reflection pass — call clipDiscard(worldPos) in the fragment stage to honour it).
 */
import { Material } from './Material';
import { inferUniformType, type UniformBuffer } from '../core/uniforms';
import { hashString, type Defines } from '../core/preprocess';
import { declKey, splitUniforms, type ProgramSource, type ProgramVariant, type UniformValue, type VertexSlot } from './program';
import type { Blending, Side } from '../constants';

export interface ShaderMaterialParameters {
  name?: string;
  uniforms?: Record<string, UniformValue>;
  /** WGSL module containing the entry points. */
  code: string;
  vertexEntry?: string;
  fragmentEntry?: string;
  /** Geometry attribute names; index = @location. Entries may be `{ name, optional }` (zeros bound when missing). */
  attributes?: (string | { name: string; optional?: boolean })[];
  defines?: Defines;
  /** Include the PBR lighting library (Surface, shadeSurface, sunShadow, envRadiance…). */
  lit?: boolean;
  /** Enables shadow casting: entry points used in the shadow pass (SHADOW_PASS defined). */
  shadow?: { vertexEntry: string; fragmentEntry?: string };
  transparent?: boolean;
  opacity?: number;
  side?: Side;
  blending?: Blending;
  depthWrite?: boolean;
  depthTest?: boolean;
  depthFunc?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  colorWrite?: boolean;
  premultipliedAlpha?: boolean;
  polygonOffset?: boolean;
  polygonOffsetFactor?: number;
  polygonOffsetUnits?: number;
  toneMapped?: boolean;
  fog?: boolean;
  [key: string]: unknown;
}

export class ShaderMaterial extends Material {
  override type = 'ShaderMaterial';
  readonly isShaderMaterial = true;
  uniforms: Record<string, UniformValue>;
  code: string;
  vertexEntry: string;
  fragmentEntry: string;
  attributes: { name: string; optional?: boolean }[];
  defines: Defines;
  lit: boolean;
  shadow: { vertexEntry: string; fragmentEntry?: string } | null;

  private split: ReturnType<typeof splitUniforms> | null = null;
  private splitKey = '';

  constructor(p: ShaderMaterialParameters) {
    super();
    this.uniforms = p.uniforms ?? {};
    this.code = p.code;
    this.vertexEntry = p.vertexEntry ?? 'vs';
    this.fragmentEntry = p.fragmentEntry ?? 'fs';
    this.attributes = (p.attributes ?? ['position']).map((a) => (typeof a === 'string' ? { name: a } : a));
    this.defines = p.defines ?? {};
    this.lit = !!p.lit;
    this.shadow = p.shadow ?? null;
    const rest: Record<string, unknown> = { ...p };
    for (const k of ['uniforms', 'code', 'vertexEntry', 'fragmentEntry', 'attributes', 'defines', 'lit', 'shadow']) delete rest[k];
    this.setValues(rest);
  }

  private decls(): ReturnType<typeof splitUniforms> {
    // uniform set can change between frames (rare); re-split when the key set changes
    const k = Object.keys(this.uniforms).join(',');
    if (!this.split || k !== this.splitKey) {
      this.split = splitUniforms(this.uniforms, inferUniformType);
      this.splitKey = k;
    }
    return this.split;
  }

  getProgram(v: ProgramVariant): ProgramSource {
    const { members, textures } = this.decls();
    const d: Defines = { ...this.defines };
    if (v.pass === 'shadow') d.SHADOW_PASS = 1;
    if (v.clip) d.CLIP_PLANE = 1;
    const vertex: VertexSlot[] = this.attributes.map((a, i) => ({ name: a.name, location: i, wgslType: '', optional: a.optional }));
    const dkey = Object.keys(d)
      .sort()
      .map((k) => `${k}=${d[k]}`)
      .join(',');
    const shadow = v.pass === 'shadow';
    return {
      key: `shader|${hashString(this.code).toString(36)}|${this.code.length}|${dkey}|${declKey(members, textures)}|${this.attributes.map((a) => a.name).join(',')}|${this.lit}|${shadow ? this.shadow?.vertexEntry + '/' + this.shadow?.fragmentEntry : this.vertexEntry + '/' + this.fragmentEntry}`,
      code: this.code,
      defines: d,
      lit: this.lit,
      vertexEntry: shadow ? this.shadow!.vertexEntry : this.vertexEntry,
      fragmentEntry: shadow ? (this.shadow!.fragmentEntry ?? null) : this.fragmentEntry,
      vertex,
      uniforms: members,
      textures,
    };
  }

  writeUniforms(buf: UniformBuffer): void {
    buf.setAll(this.uniforms as Record<string, { value: unknown }>);
  }

  clone(): ShaderMaterial {
    const m = new ShaderMaterial({ code: this.code, vertexEntry: this.vertexEntry, fragmentEntry: this.fragmentEntry, attributes: this.attributes, defines: { ...this.defines }, lit: this.lit, shadow: this.shadow ?? undefined });
    m.copy(this);
    m.uniforms = cloneUniforms(this.uniforms);
    return m;
  }
}

/** Deep-ish clone of `{ value }` uniforms (math objects cloned, textures shared). */
export function cloneUniforms(src: Record<string, UniformValue>): Record<string, UniformValue> {
  const out: Record<string, UniformValue> = {};
  for (const [k, u] of Object.entries(src)) {
    const v = u.value as { clone?: () => unknown; isTexture?: boolean } | unknown;
    let value: unknown = v;
    if (v && typeof v === 'object' && !(v as { isTexture?: boolean }).isTexture && typeof (v as { clone?: unknown }).clone === 'function') value = (v as { clone: () => unknown }).clone();
    else if (Array.isArray(v)) value = v.map((x) => (x && typeof x === 'object' && typeof x.clone === 'function' ? x.clone() : x));
    out[k] = { ...u, value };
  }
  return out;
}
