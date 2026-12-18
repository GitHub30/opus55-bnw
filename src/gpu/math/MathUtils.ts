/**
 * Scalar math helpers (three.js-compatible names and semantics).
 * Exported both as named functions and as the `MathUtils` namespace object.
 */

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;

const _hex: string[] = [];
for (let i = 0; i < 256; i++) _hex[i] = (i < 16 ? '0' : '') + i.toString(16);

/** RFC 4122 version-4 UUID (lowercase). */
export function generateUUID(): string {
  const d0 = (Math.random() * 0x100000000) >>> 0;
  const d1 = (Math.random() * 0x100000000) >>> 0;
  const d2 = (Math.random() * 0x100000000) >>> 0;
  const d3 = (Math.random() * 0x100000000) >>> 0;
  return (
    _hex[d0 & 0xff] + _hex[(d0 >>> 8) & 0xff] + _hex[(d0 >>> 16) & 0xff] + _hex[d0 >>> 24] + '-' +
    _hex[d1 & 0xff] + _hex[(d1 >>> 8) & 0xff] + '-' +
    _hex[((d1 >>> 16) & 0x0f) | 0x40] + _hex[d1 >>> 24] + '-' +
    _hex[(d2 & 0x3f) | 0x80] + _hex[(d2 >>> 8) & 0xff] + '-' +
    _hex[(d2 >>> 16) & 0xff] + _hex[d2 >>> 24] + _hex[d3 & 0xff] + _hex[(d3 >>> 8) & 0xff] + _hex[(d3 >>> 16) & 0xff] + _hex[d3 >>> 24]
  );
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Modulo that is always positive for positive m: ((n % m) + m) % m. */
export function euclideanModulo(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/** Linear mapping of x from [a1, a2] to [b1, b2]. */
export function mapLinear(x: number, a1: number, a2: number, b1: number, b2: number): number {
  return b1 + ((x - a1) * (b2 - b1)) / (a2 - a1);
}

export function inverseLerp(x: number, y: number, value: number): number {
  return x !== y ? (value - x) / (y - x) : 0;
}

export function lerp(x: number, y: number, t: number): number {
  return (1 - t) * x + t * y;
}

/** Frame-rate independent exponential smoothing towards y (lambda = rate, dt = seconds). */
export function damp(x: number, y: number, lambda: number, dt: number): number {
  return lerp(x, y, 1 - Math.exp(-lambda * dt));
}

export function pingpong(x: number, length = 1): number {
  return length - Math.abs(euclideanModulo(x, length * 2) - length);
}

export function smoothstep(x: number, min: number, max: number): number {
  if (x <= min) return 0;
  if (x >= max) return 1;
  x = (x - min) / (max - min);
  return x * x * (3 - 2 * x);
}

export function smootherstep(x: number, min: number, max: number): number {
  if (x <= min) return 0;
  if (x >= max) return 1;
  x = (x - min) / (max - min);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/** Random integer in [low, high]. */
export function randInt(low: number, high: number): number {
  return low + Math.floor(Math.random() * (high - low + 1));
}

export function randFloat(low: number, high: number): number {
  return low + Math.random() * (high - low);
}

/** Random float in [-range/2, range/2]. */
export function randFloatSpread(range: number): number {
  return range * (0.5 - Math.random());
}

let _seed = 1234567;
/** Deterministic pseudo-random float in [0, 1) (Mulberry32); pass a seed to reset the sequence. */
export function seededRandom(s?: number): number {
  if (s !== undefined) _seed = s;
  let t = (_seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function degToRad(degrees: number): number {
  return degrees * DEG2RAD;
}

export function radToDeg(radians: number): number {
  return radians * RAD2DEG;
}

export function isPowerOfTwo(value: number): boolean {
  return (value & (value - 1)) === 0 && value !== 0;
}

export function ceilPowerOfTwo(value: number): number {
  return Math.pow(2, Math.ceil(Math.log(value) / Math.LN2));
}

export function floorPowerOfTwo(value: number): number {
  return Math.pow(2, Math.floor(Math.log(value) / Math.LN2));
}

type NumericArray = ArrayLike<number> & { constructor: unknown };

/** Integer range used by normalized vertex attributes of the given array type (undefined for float arrays). */
export function getNormalizationScale(array: NumericArray): number | undefined {
  switch (array.constructor) {
    case Uint32Array:
      return 4294967295;
    case Uint16Array:
      return 65535;
    case Uint8Array:
    case Uint8ClampedArray:
      return 255;
    case Int32Array:
      return 2147483647;
    case Int16Array:
      return 32767;
    case Int8Array:
      return 127;
    default:
      return undefined;
  }
}

/** Integer component → float in [0,1] / [-1,1] (identity for float arrays). */
export function denormalize(value: number, array: NumericArray): number {
  const scale = getNormalizationScale(array);
  if (scale === undefined) return value;
  return Math.max(value / scale, -1);
}

/** Float in [0,1] / [-1,1] → integer component (identity for float arrays). */
export function normalize(value: number, array: NumericArray): number {
  const scale = getNormalizationScale(array);
  if (scale === undefined) return value;
  return Math.round(value * scale);
}

export const MathUtils = {
  DEG2RAD,
  RAD2DEG,
  generateUUID,
  clamp,
  euclideanModulo,
  mapLinear,
  inverseLerp,
  lerp,
  damp,
  pingpong,
  smoothstep,
  smootherstep,
  randInt,
  randFloat,
  randFloatSpread,
  seededRandom,
  degToRad,
  radToDeg,
  isPowerOfTwo,
  ceilPowerOfTwo,
  floorPowerOfTwo,
  getNormalizationScale,
  normalize,
  denormalize,
};
