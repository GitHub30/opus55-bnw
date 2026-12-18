import { BufferAttribute, type TypedArray } from './BufferAttribute';
import { BufferGeometry, type GeometryAttribute } from './BufferGeometry';
import type { InterleavedBufferAttribute } from './InterleavedBufferAttribute';

/**
 * Concatenates attributes of identical array type, itemSize, normalized flag and gpuType into one
 * BufferAttribute (interleaved inputs are de-interleaved). Returns null on mismatch, like three.
 */
export function mergeAttributes(attributes: GeometryAttribute[]): BufferAttribute | null {
  let Ctor: (new (n: number) => TypedArray) | undefined;
  let itemSize: number | undefined;
  let normalized: boolean | undefined;
  let gpuType: number | undefined;
  let length = 0;
  for (const attr of attributes) {
    const C = attr.array.constructor as new (n: number) => TypedArray;
    const g = (attr as BufferAttribute).gpuType;
    if (Ctor === undefined) {
      Ctor = C;
      itemSize = attr.itemSize;
      normalized = attr.normalized;
      gpuType = g;
    }
    if (Ctor !== C || itemSize !== attr.itemSize || normalized !== attr.normalized || gpuType !== g) {
      console.error('mergeAttributes: attributes are not compatible (array type, itemSize, normalized, gpuType).');
      return null;
    }
    length += attr.count * attr.itemSize;
  }
  if (Ctor === undefined || itemSize === undefined) return null;
  const array = new Ctor(length);
  const result = new BufferAttribute(array, itemSize, normalized);
  let offset = 0;
  for (const attr of attributes) {
    if ((attr as InterleavedBufferAttribute).isInterleavedBufferAttribute) {
      const ia = attr as InterleavedBufferAttribute;
      const src = ia.data.array;
      const stride = ia.data.stride;
      for (let j = 0; j < ia.count; j++) {
        const s = j * stride + ia.offset;
        for (let c = 0; c < itemSize; c++) array[offset + j * itemSize + c] = src[s + c];
      }
    } else {
      array.set(attr.array, offset);
    }
    offset += attr.count * itemSize;
  }
  if (gpuType !== undefined) result.gpuType = gpuType;
  return result;
}

/**
 * Merges geometries that share the same attribute set (and all indexed or all non-indexed) into one.
 * With `useGroups`, adds one group per input (materialIndex = input index). Returns null on mismatch.
 * Morph attributes are not supported.
 */
export function mergeGeometries(geometries: BufferGeometry[], useGroups = false): BufferGeometry | null {
  if (geometries.length === 0) return null;
  const indexed = geometries[0].index !== null;
  const names = Object.keys(geometries[0].attributes);
  const used = new Set(names);
  const lists: Record<string, GeometryAttribute[]> = {};
  const merged = new BufferGeometry();
  let groupOffset = 0;
  for (let i = 0; i < geometries.length; i++) {
    const g = geometries[i];
    if (indexed !== (g.index !== null)) {
      console.error(`mergeGeometries: input ${i} indexing differs from input 0.`);
      return null;
    }
    let n = 0;
    for (const name in g.attributes) {
      if (!used.has(name)) {
        console.error(`mergeGeometries: input ${i} has attribute "${name}" that input 0 lacks.`);
        return null;
      }
      (lists[name] ??= []).push(g.attributes[name]);
      n++;
    }
    if (n !== used.size) {
      console.error(`mergeGeometries: input ${i} lacks attributes present in input 0.`);
      return null;
    }
    if (useGroups) {
      let count: number;
      if (indexed) count = g.index!.count;
      else if (g.attributes.position !== undefined) count = g.attributes.position.count;
      else return null;
      merged.addGroup(groupOffset, count, i);
      groupOffset += count;
    }
  }
  if (indexed) {
    let total = 0;
    for (const g of geometries) total += g.index!.count;
    const out = new Array<number>(total);
    let k = 0;
    let base = 0;
    for (const g of geometries) {
      const idx = g.index!;
      for (let j = 0; j < idx.count; j++) out[k++] = idx.getX(j) + base;
      base += g.attributes.position.count;
    }
    merged.setIndex(out);
  }
  for (const name in lists) {
    const attr = mergeAttributes(lists[name]);
    if (!attr) {
      console.error(`mergeGeometries: failed merging attribute "${name}".`);
      return null;
    }
    merged.setAttribute(name, attr);
  }
  return merged;
}

/**
 * Welds vertices whose attributes (all of them) agree within `tolerance` and returns an indexed copy.
 * Same hashing as three (values quantized to the tolerance), so the resulting vertex order matches.
 * Interleaved attributes come back de-interleaved.
 */
export function mergeVertices(geometry: BufferGeometry, tolerance = 1e-4): BufferGeometry {
  tolerance = Math.max(tolerance, Number.EPSILON);
  const indices = geometry.getIndex();
  const positions = geometry.getAttribute('position');
  const vertexCount = indices ? indices.count : positions.count;
  const names = Object.keys(geometry.attributes);
  const attrs = names.map((n) => geometry.attributes[n]);
  const half = tolerance * 0.5;
  const mult = Math.pow(10, Math.log10(1 / tolerance));
  const add = half * mult;
  const hashToIndex = new Map<string, number>();
  const source: number[] = [];
  const newIndices: number[] = [];
  const parts: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    const index = indices ? indices.getX(i) : i;
    parts.length = 0;
    for (const a of attrs) {
      const s = a.itemSize;
      parts.push(Math.trunc(a.getX(index) * mult + add));
      if (s > 1) parts.push(Math.trunc(a.getY(index) * mult + add));
      if (s > 2) parts.push(Math.trunc(a.getZ(index) * mult + add));
      if (s > 3) parts.push(Math.trunc(a.getW(index) * mult + add));
    }
    const hash = parts.join(',');
    const found = hashToIndex.get(hash);
    if (found !== undefined) {
      newIndices.push(found);
    } else {
      const next = source.length;
      source.push(index);
      hashToIndex.set(hash, next);
      newIndices.push(next);
    }
  }
  const result = geometry.clone();
  for (let k = 0; k < names.length; k++) result.setAttribute(names[k], remap(attrs[k], source));
  result.setIndex(newIndices);
  return result;
}

/** New attribute holding items `source[i]` of `attr` (raw values). */
function remap(attr: GeometryAttribute, source: number[]): BufferAttribute {
  const itemSize = attr.itemSize;
  const out = new (attr.array.constructor as new (n: number) => TypedArray)(source.length * itemSize);
  const interleaved = (attr as InterleavedBufferAttribute).isInterleavedBufferAttribute === true;
  const stride = interleaved ? (attr as InterleavedBufferAttribute).data.stride : itemSize;
  const offset = interleaved ? (attr as InterleavedBufferAttribute).offset : 0;
  const src = attr.array;
  for (let i = 0; i < source.length; i++) {
    const s = source[i] * stride + offset;
    for (let c = 0; c < itemSize; c++) out[i * itemSize + c] = src[s + c];
  }
  const result = new BufferAttribute(out, itemSize, attr.normalized);
  if (!interleaved) {
    result.name = (attr as BufferAttribute).name;
    result.usage = (attr as BufferAttribute).usage;
    result.gpuType = (attr as BufferAttribute).gpuType;
  }
  return result;
}

/** Namespace form, mirroring `import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js'`. */
export const BufferGeometryUtils = { mergeAttributes, mergeGeometries, mergeVertices };
