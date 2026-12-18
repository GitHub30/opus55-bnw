import { EventDispatcher } from '../core/EventDispatcher';
import { StaticDrawUsage, type Usage } from '../constants';
import { generateUUID } from '../math/MathUtils';
import type { TypedArray, UpdateRange } from './BufferAttribute';

/**
 * One typed array holding several attributes per vertex (`stride` elements per vertex). The renderer binds it as
 * a single vertex buffer; each InterleavedBufferAttribute is an (offset, itemSize) view into it.
 */
export class InterleavedBuffer extends EventDispatcher {
  declare readonly isInterleavedBuffer: true;
  declare array: TypedArray;
  declare stride: number;
  declare count: number;
  usage: Usage = StaticDrawUsage;
  updateRanges: UpdateRange[] = [];
  version = 0;
  private _uuid: string | undefined;

  constructor(array: TypedArray, stride: number) {
    super();
    this.array = array;
    this.stride = stride;
    this.count = array !== undefined ? array.length / stride : 0;
  }

  get uuid(): string {
    return (this._uuid ??= generateUUID());
  }
  set uuid(v: string) {
    this._uuid = v;
  }
  set needsUpdate(value: boolean) {
    if (value === true) this.version++;
  }
  setUsage(value: Usage): this {
    this.usage = value;
    return this;
  }
  /** Mark array elements [start, start + count) for upload. */
  addUpdateRange(start: number, count: number): void {
    this.updateRanges.push({ start, count });
  }
  clearUpdateRanges(): void {
    this.updateRanges.length = 0;
  }
  copy(source: InterleavedBuffer): this {
    this.array = new (source.array.constructor as new (a: ArrayLike<number>) => TypedArray)(source.array);
    this.count = source.count;
    this.stride = source.stride;
    this.usage = source.usage;
    return this;
  }
  /** Copy vertex index2 of `attribute` (another interleaved buffer) into vertex index1 of this. */
  copyAt(index1: number, attribute: InterleavedBuffer, index2: number): this {
    index1 *= this.stride;
    index2 *= attribute.stride;
    for (let i = 0, l = this.stride; i < l; i++) this.array[index1 + i] = attribute.array[index2 + i];
    return this;
  }
  set(value: ArrayLike<number>, offset = 0): this {
    this.array.set(value, offset);
    return this;
  }
  /**
   * Deep copy. Pass a shared map when cloning several attributes that view the same buffer so they keep sharing
   * one clone.
   */
  clone(data?: Map<InterleavedBuffer, InterleavedBuffer>): InterleavedBuffer {
    if (data) {
      let c = data.get(this);
      if (!c) {
        c = this.cloneSelf();
        data.set(this, c);
      }
      return c;
    }
    return this.cloneSelf();
  }
  protected cloneSelf(): InterleavedBuffer {
    const array = new (this.array.constructor as new (a: ArrayLike<number>) => TypedArray)(this.array);
    const b = new (this.constructor as new (a: TypedArray, s: number) => InterleavedBuffer)(array, this.stride);
    b.copy(this);
    b.array = array;
    return b;
  }
  /** Tells the renderer to free the GPU buffer. */
  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}
(InterleavedBuffer.prototype as { isInterleavedBuffer: boolean }).isInterleavedBuffer = true;

/** Interleaved buffer stepped per instance (WebGPU stepMode 'instance'). */
export class InstancedInterleavedBuffer extends InterleavedBuffer {
  declare readonly isInstancedInterleavedBuffer: true;
  declare meshPerAttribute: number;

  constructor(array: TypedArray, stride: number, meshPerAttribute = 1) {
    super(array, stride);
    this.meshPerAttribute = meshPerAttribute;
  }
  override copy(source: InterleavedBuffer): this {
    super.copy(source);
    this.meshPerAttribute = (source as InstancedInterleavedBuffer).meshPerAttribute ?? 1;
    return this;
  }
}
(InstancedInterleavedBuffer.prototype as { isInstancedInterleavedBuffer: boolean }).isInstancedInterleavedBuffer = true;
