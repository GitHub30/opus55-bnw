/**
 * Uniform block layout (WGSL host-shareable rules) + packing of `{ value }` uniforms into a GPU buffer.
 *
 * Supported member types: f32, i32, u32, vec2f, vec3f, vec4f, mat3x3f, mat4x4f and fixed arrays of
 * vec4f / mat4x4f (`array<vec4f, N>`). Scalars/vectors are inferred from the JS value:
 *   number → f32 · boolean → f32 (0/1) · Vector2 → vec2f · Vector3 / Color → vec3f · Vector4 / Quaternion → vec4f
 *   Matrix3 → mat3x3f · Matrix4 → mat4x4f · number[] → array<vec4f, ceil(n/4)> (packed, read as a[i/4][i%4])
 *   Vector4[] / Vector3[] / Color[] → array<vec4f, n> · Matrix4[] → array<mat4x4f, n>
 */

export type UniformType =
  | 'f32'
  | 'i32'
  | 'u32'
  | 'vec2f'
  | 'vec3f'
  | 'vec4f'
  | 'mat3x3f'
  | 'mat4x4f'
  | `array<vec4f, ${number}>`
  | `array<mat4x4f, ${number}>`;

export interface UniformMember {
  name: string;
  type: UniformType;
}

interface PlacedMember extends UniformMember {
  /** Byte offset. */
  offset: number;
  size: number;
}

const BASE: Record<string, { align: number; size: number }> = {
  f32: { align: 4, size: 4 },
  i32: { align: 4, size: 4 },
  u32: { align: 4, size: 4 },
  vec2f: { align: 8, size: 8 },
  vec3f: { align: 16, size: 12 },
  vec4f: { align: 16, size: 16 },
  mat3x3f: { align: 16, size: 48 },
  mat4x4f: { align: 16, size: 64 },
};

function sizeAlign(type: UniformType): { align: number; size: number } {
  const b = BASE[type];
  if (b) return b;
  const m = /^array<(vec4f|mat4x4f), (\d+)>$/.exec(type);
  if (!m) throw new Error(`Unsupported uniform type ${type}`);
  const el = BASE[m[1]];
  return { align: 16, size: el.size * Number(m[2]) };
}

export class UniformLayout {
  readonly members: PlacedMember[] = [];
  readonly byName = new Map<string, PlacedMember>();
  /** Total struct size in bytes (multiple of 16). */
  readonly size: number;

  constructor(
    readonly structName: string,
    members: UniformMember[],
  ) {
    let offset = 0;
    for (const m of members) {
      const { align, size } = sizeAlign(m.type);
      offset = Math.ceil(offset / align) * align;
      const placed = { ...m, offset, size };
      this.members.push(placed);
      this.byName.set(m.name, placed);
      offset += size;
    }
    // At least 16 bytes (an empty struct is not valid WGSL; a padding member is emitted instead).
    this.size = Math.max(16, Math.ceil(offset / 16) * 16);
  }

  /** WGSL struct declaration. */
  wgsl(): string {
    if (this.members.length === 0) return `struct ${this.structName} { _pad: vec4f, }`;
    return `struct ${this.structName} {\n${this.members.map((m) => `  ${m.name}: ${m.type},`).join('\n')}\n}`;
  }
}

export function inferUniformType(value: unknown): UniformType | 'texture' | null {
  if (typeof value === 'number' || typeof value === 'boolean') return 'f32';
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.isTexture || v.isRenderTargetTexture) return 'texture';
  if (v.isVector2) return 'vec2f';
  if (v.isVector3 || v.isColor) return 'vec3f';
  if (v.isVector4 || v.isQuaternion) return 'vec4f';
  if (v.isMatrix3) return 'mat3x3f';
  if (v.isMatrix4) return 'mat4x4f';
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    const first = value[0] as Record<string, unknown> | number;
    if (typeof first === 'number') return `array<vec4f, ${Math.ceil(value.length / 4)}>`;
    if (first && typeof first === 'object' && first.isMatrix4) return `array<mat4x4f, ${value.length}>`;
    return `array<vec4f, ${value.length}>`;
  }
  if (value instanceof Float32Array) return `array<vec4f, ${Math.ceil(value.length / 4)}>`;
  return null;
}

/** Write one JS value at a byte offset into a Float32Array/Uint32Array/Int32Array view triple. */
export function writeUniform(f32: Float32Array, u32: Uint32Array, i32: Int32Array, offset: number, type: UniformType, value: unknown): void {
  const o = offset >> 2;
  switch (type) {
    case 'f32':
      f32[o] = typeof value === 'boolean' ? (value ? 1 : 0) : (value as number);
      return;
    case 'u32':
      u32[o] = (value as number) >>> 0;
      return;
    case 'i32':
      i32[o] = (value as number) | 0;
      return;
    case 'vec2f': {
      const v = value as { x: number; y: number };
      f32[o] = v.x;
      f32[o + 1] = v.y;
      return;
    }
    case 'vec3f': {
      const v = value as { x?: number; y?: number; z?: number; r?: number; g?: number; b?: number; isColor?: boolean };
      if (v.isColor) {
        f32[o] = v.r!;
        f32[o + 1] = v.g!;
        f32[o + 2] = v.b!;
      } else {
        f32[o] = v.x!;
        f32[o + 1] = v.y!;
        f32[o + 2] = v.z!;
      }
      return;
    }
    case 'vec4f': {
      const v = value as { x: number; y: number; z: number; w: number };
      f32[o] = v.x;
      f32[o + 1] = v.y;
      f32[o + 2] = v.z;
      f32[o + 3] = v.w;
      return;
    }
    case 'mat3x3f': {
      const e = (value as { elements: ArrayLike<number> }).elements;
      // columns padded to vec4
      f32[o] = e[0];
      f32[o + 1] = e[1];
      f32[o + 2] = e[2];
      f32[o + 4] = e[3];
      f32[o + 5] = e[4];
      f32[o + 6] = e[5];
      f32[o + 8] = e[6];
      f32[o + 9] = e[7];
      f32[o + 10] = e[8];
      return;
    }
    case 'mat4x4f': {
      const e = (value as { elements: ArrayLike<number> }).elements;
      for (let i = 0; i < 16; i++) f32[o + i] = e[i];
      return;
    }
    default: {
      if (type.startsWith('array<mat4x4f')) {
        const arr = value as { elements: ArrayLike<number> }[];
        for (let k = 0; k < arr.length; k++) {
          const e = arr[k].elements;
          for (let i = 0; i < 16; i++) f32[o + k * 16 + i] = e[i];
        }
        return;
      }
      // array<vec4f, N>
      if (value instanceof Float32Array) {
        f32.set(value, o);
        return;
      }
      const arr = value as unknown[];
      if (arr.length && typeof arr[0] === 'number') {
        for (let i = 0; i < arr.length; i++) f32[o + i] = arr[i] as number;
        return;
      }
      for (let k = 0; k < arr.length; k++) {
        const v = arr[k] as { x?: number; y?: number; z?: number; w?: number; r?: number; g?: number; b?: number; isColor?: boolean };
        const b = o + k * 4;
        if (v.isColor) {
          f32[b] = v.r!;
          f32[b + 1] = v.g!;
          f32[b + 2] = v.b!;
          f32[b + 3] = 1;
        } else {
          f32[b] = v.x ?? 0;
          f32[b + 1] = v.y ?? 0;
          f32[b + 2] = v.z ?? 0;
          f32[b + 3] = v.w ?? 0;
        }
      }
    }
  }
}

/** CPU mirror + GPU buffer for one uniform block instance. */
export class UniformBuffer {
  readonly data: ArrayBuffer;
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  readonly buffer: GPUBuffer;
  private lastU32: Uint32Array | null = null;

  constructor(
    readonly device: GPUDevice,
    readonly layout: UniformLayout,
    label = layout.structName,
  ) {
    this.data = new ArrayBuffer(layout.size);
    this.f32 = new Float32Array(this.data);
    this.u32 = new Uint32Array(this.data);
    this.i32 = new Int32Array(this.data);
    this.buffer = device.createBuffer({ label, size: layout.size, usage: 0x40 | 0x8 /* UNIFORM | COPY_DST */ });
  }

  set(name: string, value: unknown): void {
    const m = this.layout.byName.get(name);
    if (m) writeUniform(this.f32, this.u32, this.i32, m.offset, m.type, value);
  }

  /** Write every member from a `{ name: { value } }` record. */
  setAll(uniforms: Record<string, { value: unknown }>): void {
    for (const m of this.layout.members) {
      const u = uniforms[m.name];
      if (u && u.value !== undefined && u.value !== null) writeUniform(this.f32, this.u32, this.i32, m.offset, m.type, u.value);
    }
  }

  upload(force = false): void {
    const cur = this.u32;
    const prev = this.lastU32;
    if (!force && prev) {
      let dirty = false;
      for (let i = 0; i < cur.length; i++) {
        if (cur[i] !== prev[i]) {
          dirty = true;
          break;
        }
      }
      if (!dirty) return;
      prev.set(cur);
    } else {
      if (!prev) this.lastU32 = new Uint32Array(cur);
      else prev.set(cur);
    }
    this.device.queue.writeBuffer(this.buffer, 0, this.data);
  }

  destroy(): void {
    this.buffer.destroy();
  }
}
