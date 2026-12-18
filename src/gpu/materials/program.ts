/**
 * What a material hands the renderer: WGSL code for a pass/variant plus its binding declarations.
 * The renderer prepends the frame prelude (frame + environment + helpers [+ lighting]) and the generated
 * material bindings (group 1), runs the preprocessor and builds/caches the pipeline.
 */
import type { Texture } from '../textures/Texture';
import type { UniformMember, UniformType } from '../core/uniforms';
import type { Defines } from '../core/preprocess';

export type TextureBindingType = 'texture_2d' | 'texture_3d' | 'texture_2d_array' | 'texture_cube' | 'texture_depth_2d';

/** A uniform as declared by user code: `{ value }` with an optional explicit type. */
export interface UniformValue {
  value: unknown;
  type?: UniformType | TextureBindingType;
}

export interface TextureSlot {
  /** WGSL variable name (the sampler is `<name>_s`). */
  name: string;
  type: TextureBindingType;
  /** Resolve the current texture (null → a 1x1 placeholder of the right dimension). */
  get(): Texture | null;
  /** 'unfilterable' for r32float etc. without float32-filterable (sampler becomes non-filtering). */
  filterable?: boolean;
}

export interface VertexSlot {
  /** Geometry attribute name. */
  name: string;
  location: number;
  /** WGSL type the shader declares (f32, vec2f, vec3f, vec4f, u32, vec4u …). */
  wgslType: string;
  /** If true and the geometry lacks the attribute, a zero/one constant buffer is bound instead. */
  optional?: boolean;
}

export type PassKind = 'color' | 'shadow';

export interface ProgramVariant {
  pass: PassKind;
  /** Reflection pass: fragments below frame.clipPlane must be discarded (CLIP_PLANE define). */
  clip: boolean;
  /** Attribute names the geometry provides. */
  attributes: ReadonlySet<string>;
  skinned: boolean;
}

export interface ProgramSource {
  /** Cache key: identical keys must produce identical WGSL and bindings. */
  key: string;
  code: string;
  defines: Defines;
  /** Include the PBR lighting library (shadeSurface, Surface, …). */
  lit: boolean;
  vertexEntry: string;
  /** null = depth-only (shadow pass without alpha test). */
  fragmentEntry: string | null;
  vertex: VertexSlot[];
  uniforms: UniformMember[];
  textures: TextureSlot[];
}

/** Classify `{ value }` uniforms into uniform members and texture slots. */
export function splitUniforms(
  uniforms: Record<string, UniformValue>,
  inferType: (v: unknown) => UniformType | 'texture' | null,
): { members: UniformMember[]; textures: TextureSlot[] } {
  const members: UniformMember[] = [];
  const textures: TextureSlot[] = [];
  for (const name of Object.keys(uniforms)) {
    const u = uniforms[name];
    const declared = u.type;
    if (declared && declared.startsWith('texture')) {
      textures.push({ name, type: declared as TextureBindingType, get: () => (u.value as Texture | null) ?? null });
      continue;
    }
    const t = declared ?? inferType(u.value);
    if (t === 'texture') {
      const tex = u.value as Texture;
      textures.push({ name, type: dimensionToBinding(tex.dimension), get: () => (u.value as Texture | null) ?? null });
      continue;
    }
    if (!t) {
      if (u.value === null || u.value === undefined)
        throw new Error(`uniform '${name}' is null: declare its type ({ value: null, type: 'texture_2d' })`);
      throw new Error(`uniform '${name}': cannot infer a WGSL type`);
    }
    members.push({ name, type: t as UniformType });
  }
  return { members, textures };
}

export function dimensionToBinding(d: GPUTextureViewDimension): TextureBindingType {
  switch (d) {
    case '3d':
      return 'texture_3d';
    case '2d-array':
      return 'texture_2d_array';
    case 'cube':
      return 'texture_cube';
    default:
      return 'texture_2d';
  }
}

export function bindingToDimension(t: TextureBindingType): GPUTextureViewDimension {
  switch (t) {
    case 'texture_3d':
      return '3d';
    case 'texture_2d_array':
      return '2d-array';
    case 'texture_cube':
      return 'cube';
    default:
      return '2d';
  }
}

/** Stable short key of uniform/texture declarations. */
export function declKey(members: UniformMember[], textures: TextureSlot[]): string {
  return members.map((m) => `${m.name}:${m.type}`).join(',') + '|' + textures.map((t) => `${t.name}:${t.type}`).join(',');
}
