/** Builds WebGPU vertex buffer layouts for a geometry + a program's vertex slots. */
import type { VertexSlot } from '../materials/program';
import { vertexFormat } from './formats';
import type { AttributeLike, InterleavedLike } from './resources';

export type VertexSource =
  | { kind: 'attr'; attr: AttributeLike }
  | { kind: 'inter'; buffer: InterleavedLike }
  | { kind: 'zero' };

export interface GeometryBinding {
  key: string;
  layouts: GPUVertexBufferLayout[];
  sources: VertexSource[];
}

export interface GeometryLike {
  attributes: Record<string, AttributeLike>;
  index: AttributeLike | null;
}

export function bindGeometry(geometry: GeometryLike, slots: VertexSlot[]): GeometryBinding | null {
  const layouts: GPUVertexBufferLayout[] = [];
  const sources: VertexSource[] = [];
  const keyParts: string[] = [];
  const interIndex = new Map<InterleavedLike, number>();
  for (const slot of slots) {
    const attr = geometry.attributes[slot.name];
    if (!attr) {
      if (!slot.optional) return null;
      layouts.push({ arrayStride: 0, stepMode: 'vertex', attributes: [{ shaderLocation: slot.location, offset: 0, format: zeroFormat(slot.wgslType) }] });
      sources.push({ kind: 'zero' });
      keyParts.push(`${slot.location}:z${slot.wgslType}`);
      continue;
    }
    if (attr.isInterleavedBufferAttribute && attr.data) {
      const ib = attr.data;
      const arr = ib.array as ArrayLike<number> & ArrayBufferView;
      const bpe = (arr as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
      const fmt = vertexFormat(arr, attr.itemSize, !!attr.normalized);
      if (fmt.convert) throw new Error(`interleaved attribute '${slot.name}' has an unsupported layout`);
      const step: GPUVertexStepMode = ib.isInstancedInterleavedBuffer ? 'instance' : 'vertex';
      let li = interIndex.get(ib);
      if (li === undefined) {
        li = layouts.length;
        interIndex.set(ib, li);
        layouts.push({ arrayStride: ib.stride * bpe, stepMode: step, attributes: [] });
        sources.push({ kind: 'inter', buffer: ib });
      }
      (layouts[li].attributes as GPUVertexAttribute[]).push({ shaderLocation: slot.location, offset: (attr.offset ?? 0) * bpe, format: fmt.format });
      keyParts.push(`${slot.location}:i${li}/${ib.stride * bpe}/${(attr.offset ?? 0) * bpe}/${fmt.format}/${step}`);
      continue;
    }
    const fmt = vertexFormat(attr.array, attr.itemSize, !!attr.normalized);
    const bytes = fmt.format.startsWith('float32') || fmt.format.startsWith('uint32') || fmt.format.startsWith('sint32') ? 4 : fmt.format.includes('16') ? 2 : 1;
    const stride = Math.max(4, attr.itemSize * bytes);
    const step: GPUVertexStepMode = attr.isInstancedBufferAttribute ? 'instance' : 'vertex';
    layouts.push({ arrayStride: stride, stepMode: step, attributes: [{ shaderLocation: slot.location, offset: 0, format: fmt.format }] });
    sources.push({ kind: 'attr', attr });
    keyParts.push(`${slot.location}:${fmt.format}/${stride}/${step}`);
  }
  return { key: keyParts.join(';'), layouts, sources };
}

function zeroFormat(wgslType: string): GPUVertexFormat {
  if (wgslType.includes('u')) return wgslType === 'u32' ? 'uint32' : 'uint32x4';
  return 'float32x4';
}
