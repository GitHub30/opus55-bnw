/**
 * Half-float (IEEE 754 binary16) conversion. toHalfFloat is table driven (one lookup per sign/exponent, then a
 * mantissa shift) and truncates like three.js's DataUtils; values are clamped to ±65504.
 */

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

// Indexed by the 9 high bits of the float32 (sign + 8-bit exponent).
const _base = new Uint16Array(512);
const _shift = new Uint8Array(512);

for (let i = 0; i < 256; i++) {
  const e = i - 127; // unbiased float32 exponent
  let base: number;
  let shift: number;
  if (e < -24) {
    // too small even for a subnormal half: ±0
    base = 0;
    shift = 24;
  } else if (e < -14) {
    // half subnormal: implicit leading 1 becomes an explicit mantissa bit
    base = 0x0400 >> (-14 - e);
    shift = -e - 1;
  } else if (e <= 15) {
    base = (e + 15) << 10;
    shift = 13;
  } else if (e < 128) {
    // overflow → ±Infinity
    base = 0x7c00;
    shift = 24;
  } else {
    // Infinity / NaN keep (part of) their mantissa
    base = 0x7c00;
    shift = 13;
  }
  _base[i] = base;
  _base[i | 0x100] = base | 0x8000;
  _shift[i] = shift;
  _shift[i | 0x100] = shift;
}

/** float → half bits (Uint16). */
export function toHalfFloat(val: number): number {
  _f32[0] = val > 65504 ? 65504 : val < -65504 ? -65504 : val;
  const f = _u32[0];
  const e = f >>> 23;
  return _base[e] + ((f & 0x007fffff) >> _shift[e]);
}

/** half bits (Uint16) → float. */
export function fromHalfFloat(val: number): number {
  const e = (val >> 10) & 0x1f;
  const m = val & 0x3ff;
  const s = val & 0x8000 ? -1 : 1;
  if (e === 0) return s * m * 5.960464477539063e-8; // m * 2^-24 (also ±0)
  if (e === 31) return m !== 0 ? NaN : s * Infinity;
  return s * (1024 + m) * Math.pow(2, e - 25);
}

export const DataUtils = { toHalfFloat, fromHalfFloat };
