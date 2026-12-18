import { ColorManagement, LinearToSRGB, SRGBToLinear } from './ColorManagement';
import { clamp, euclideanModulo, lerp } from './MathUtils';
import { SRGBColorSpace, type ColorSpace } from '../constants';
import type { Matrix3 } from './Matrix3';
import type { AttributeLike, NumberArray } from './types';

export type ColorRepresentation = Color | string | number;

export interface HSL {
  h: number;
  s: number;
  l: number;
}

export interface RGB {
  r: number;
  g: number;
  b: number;
}

/** CSS / X11 color keywords (sRGB hex). */
const NAMES: Record<string, number> = {
  aliceblue:0xf0f8ff, antiquewhite:0xfaebd7, aqua:0x00ffff, aquamarine:0x7fffd4, azure:0xf0ffff, beige:0xf5f5dc,
  bisque:0xffe4c4, black:0x000000, blanchedalmond:0xffebcd, blue:0x0000ff, blueviolet:0x8a2be2, brown:0xa52a2a,
  burlywood:0xdeb887, cadetblue:0x5f9ea0, chartreuse:0x7fff00, chocolate:0xd2691e, coral:0xff7f50,
  cornflowerblue:0x6495ed, cornsilk:0xfff8dc, crimson:0xdc143c, cyan:0x00ffff, darkblue:0x00008b, darkcyan:0x008b8b,
  darkgoldenrod:0xb8860b, darkgray:0xa9a9a9, darkgreen:0x006400, darkgrey:0xa9a9a9, darkkhaki:0xbdb76b,
  darkmagenta:0x8b008b, darkolivegreen:0x556b2f, darkorange:0xff8c00, darkorchid:0x9932cc, darkred:0x8b0000,
  darksalmon:0xe9967a, darkseagreen:0x8fbc8f, darkslateblue:0x483d8b, darkslategray:0x2f4f4f, darkslategrey:0x2f4f4f,
  darkturquoise:0x00ced1, darkviolet:0x9400d3, deeppink:0xff1493, deepskyblue:0x00bfff, dimgray:0x696969,
  dimgrey:0x696969, dodgerblue:0x1e90ff, firebrick:0xb22222, floralwhite:0xfffaf0, forestgreen:0x228b22,
  fuchsia:0xff00ff, gainsboro:0xdcdcdc, ghostwhite:0xf8f8ff, gold:0xffd700, goldenrod:0xdaa520, gray:0x808080,
  green:0x008000, greenyellow:0xadff2f, grey:0x808080, honeydew:0xf0fff0, hotpink:0xff69b4, indianred:0xcd5c5c,
  indigo:0x4b0082, ivory:0xfffff0, khaki:0xf0e68c, lavender:0xe6e6fa, lavenderblush:0xfff0f5, lawngreen:0x7cfc00,
  lemonchiffon:0xfffacd, lightblue:0xadd8e6, lightcoral:0xf08080, lightcyan:0xe0ffff, lightgoldenrodyellow:0xfafad2,
  lightgray:0xd3d3d3, lightgreen:0x90ee90, lightgrey:0xd3d3d3, lightpink:0xffb6c1, lightsalmon:0xffa07a,
  lightseagreen:0x20b2aa, lightskyblue:0x87cefa, lightslategray:0x778899, lightslategrey:0x778899,
  lightsteelblue:0xb0c4de, lightyellow:0xffffe0, lime:0x00ff00, limegreen:0x32cd32, linen:0xfaf0e6, magenta:0xff00ff,
  maroon:0x800000, mediumaquamarine:0x66cdaa, mediumblue:0x0000cd, mediumorchid:0xba55d3, mediumpurple:0x9370db,
  mediumseagreen:0x3cb371, mediumslateblue:0x7b68ee, mediumspringgreen:0x00fa9a, mediumturquoise:0x48d1cc,
  mediumvioletred:0xc71585, midnightblue:0x191970, mintcream:0xf5fffa, mistyrose:0xffe4e1, moccasin:0xffe4b5,
  navajowhite:0xffdead, navy:0x000080, oldlace:0xfdf5e6, olive:0x808000, olivedrab:0x6b8e23, orange:0xffa500,
  orangered:0xff4500, orchid:0xda70d6, palegoldenrod:0xeee8aa, palegreen:0x98fb98, paleturquoise:0xafeeee,
  palevioletred:0xdb7093, papayawhip:0xffefd5, peachpuff:0xffdab9, peru:0xcd853f, pink:0xffc0cb, plum:0xdda0dd,
  powderblue:0xb0e0e6, purple:0x800080, rebeccapurple:0x663399, red:0xff0000, rosybrown:0xbc8f8f, royalblue:0x4169e1,
  saddlebrown:0x8b4513, salmon:0xfa8072, sandybrown:0xf4a460, seagreen:0x2e8b57, seashell:0xfff5ee, sienna:0xa0522d,
  silver:0xc0c0c0, skyblue:0x87ceeb, slateblue:0x6a5acd, slategray:0x708090, slategrey:0x708090, snow:0xfffafa,
  springgreen:0x00ff7f, steelblue:0x4682b4, tan:0xd2b48c, teal:0x008080, thistle:0xd8bfd8, tomato:0xff6347,
  turquoise:0x40e0d0, violet:0xee82ee, wheat:0xf5deb3, white:0xffffff, whitesmoke:0xf5f5f5, yellow:0xffff00,
  yellowgreen:0x9acd32,
};

function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * 6 * (2 / 3 - t);
  return p;
}

const RE_FUNC = /^(\w+)\(([^)]*)\)/;
const RE_RGB = /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*(\d*\.?\d+)\s*)?$/;
const RE_RGB_PCT = /^\s*(\d+)%\s*,\s*(\d+)%\s*,\s*(\d+)%\s*(?:,\s*(\d*\.?\d+)\s*)?$/;
const RE_HSL = /^\s*(\d*\.?\d+)\s*,\s*(\d*\.?\d+)%\s*,\s*(\d*\.?\d+)%\s*(?:,\s*(\d*\.?\d+)\s*)?$/;
const RE_HEX = /^#([A-Fa-f\d]+)$/;

/**
 * RGB color (three.js-compatible API and ColorManagement semantics).
 *
 * Components r/g/b are stored in the LINEAR-sRGB working space. Inputs that are sRGB by convention — hex numbers
 * (constructor, set, setHex), CSS strings (setStyle) and color names — are converted sRGB → linear on the way in;
 * getHex / getHexString / getStyle convert back to sRGB. setRGB / setHSL / setScalar / the 3-number constructor
 * take working-space (linear) values unless a colorSpace argument says otherwise (e.g. setRGB(r, g, b, 'srgb')).
 */
export class Color {
  declare readonly isColor: true;
  static NAMES = NAMES;

  r = 1;
  g = 1;
  b = 1;

  constructor(r?: ColorRepresentation, g?: number, b?: number) {
    this.set(r as ColorRepresentation, g, b);
  }

  /** set(hex | css | Color) or set(r, g, b) in the working (linear) space. */
  set(r: ColorRepresentation, g?: number, b?: number): this {
    if (g === undefined && b === undefined) {
      const value = r;
      if (typeof value === 'number') this.setHex(value);
      else if (typeof value === 'string') this.setStyle(value);
      else if (value && typeof value === 'object') this.copy(value);
    } else {
      this.setRGB(r as number, g as number, b as number);
    }
    return this;
  }
  setScalar(scalar: number): this {
    this.r = scalar;
    this.g = scalar;
    this.b = scalar;
    return this;
  }
  /** 0xRRGGBB, interpreted in colorSpace (default sRGB) and stored linear. */
  setHex(hex: number, colorSpace: ColorSpace = SRGBColorSpace): this {
    hex = Math.floor(hex);
    this.r = ((hex >> 16) & 255) / 255;
    this.g = ((hex >> 8) & 255) / 255;
    this.b = (hex & 255) / 255;
    ColorManagement.colorSpaceToWorking(this, colorSpace);
    return this;
  }
  /** Components in colorSpace (default: the linear working space — stored as given). */
  setRGB(r: number, g: number, b: number, colorSpace: ColorSpace = ColorManagement.workingColorSpace): this {
    this.r = r;
    this.g = g;
    this.b = b;
    ColorManagement.colorSpaceToWorking(this, colorSpace);
    return this;
  }
  /** h, s, l in [0, 1], in colorSpace (default: working space). */
  setHSL(h: number, s: number, l: number, colorSpace: ColorSpace = ColorManagement.workingColorSpace): this {
    h = euclideanModulo(h, 1);
    s = clamp(s, 0, 1);
    l = clamp(l, 0, 1);
    if (s === 0) {
      this.r = this.g = this.b = l;
    } else {
      const p = l <= 0.5 ? l * (1 + s) : l + s - l * s;
      const q = 2 * l - p;
      this.r = hue2rgb(q, p, h + 1 / 3);
      this.g = hue2rgb(q, p, h);
      this.b = hue2rgb(q, p, h - 1 / 3);
    }
    ColorManagement.colorSpaceToWorking(this, colorSpace);
    return this;
  }
  /** CSS color: 'rgb(r,g,b)', 'rgb(r%,g%,b%)', 'rgba(...)', 'hsl(h,s%,l%)', 'hsla(...)', '#rgb', '#rrggbb', or a name. */
  setStyle(style: string, colorSpace: ColorSpace = SRGBColorSpace): this {
    let m: RegExpExecArray | null;
    if ((m = RE_FUNC.exec(style))) {
      const name = m[1];
      const args = m[2];
      let c: RegExpExecArray | null;
      if (name === 'rgb' || name === 'rgba') {
        if ((c = RE_RGB.exec(args))) {
          return this.setRGB(Math.min(255, parseInt(c[1], 10)) / 255, Math.min(255, parseInt(c[2], 10)) / 255, Math.min(255, parseInt(c[3], 10)) / 255, colorSpace);
        }
        if ((c = RE_RGB_PCT.exec(args))) {
          return this.setRGB(Math.min(100, parseInt(c[1], 10)) / 100, Math.min(100, parseInt(c[2], 10)) / 100, Math.min(100, parseInt(c[3], 10)) / 100, colorSpace);
        }
      } else if (name === 'hsl' || name === 'hsla') {
        if ((c = RE_HSL.exec(args))) {
          return this.setHSL(parseFloat(c[1]) / 360, parseFloat(c[2]) / 100, parseFloat(c[3]) / 100, colorSpace);
        }
      } else if (import.meta.env?.DEV) {
        console.warn('[gpu] Color.setStyle: unknown color model ' + style);
      }
    } else if ((m = RE_HEX.exec(style))) {
      const hex = m[1];
      if (hex.length === 3) {
        return this.setRGB(parseInt(hex.charAt(0), 16) / 15, parseInt(hex.charAt(1), 16) / 15, parseInt(hex.charAt(2), 16) / 15, colorSpace);
      }
      if (hex.length === 6) return this.setHex(parseInt(hex, 16), colorSpace);
      if (import.meta.env?.DEV) console.warn('[gpu] Color.setStyle: invalid hex color ' + style);
    } else if (style && style.length > 0) {
      return this.setColorName(style, colorSpace);
    }
    return this;
  }
  setColorName(style: string, colorSpace: ColorSpace = SRGBColorSpace): this {
    const hex = NAMES[style.toLowerCase()];
    if (hex !== undefined) this.setHex(hex, colorSpace);
    else if (import.meta.env?.DEV) console.warn('[gpu] Color.setColorName: unknown color ' + style);
    return this;
  }
  clone(): Color {
    return new Color(this.r, this.g, this.b);
  }
  copy(color: RGB): this {
    this.r = color.r;
    this.g = color.g;
    this.b = color.b;
    return this;
  }
  copySRGBToLinear(color: RGB): this {
    this.r = SRGBToLinear(color.r);
    this.g = SRGBToLinear(color.g);
    this.b = SRGBToLinear(color.b);
    return this;
  }
  copyLinearToSRGB(color: RGB): this {
    this.r = LinearToSRGB(color.r);
    this.g = LinearToSRGB(color.g);
    this.b = LinearToSRGB(color.b);
    return this;
  }
  convertSRGBToLinear(): this {
    return this.copySRGBToLinear(this);
  }
  convertLinearToSRGB(): this {
    return this.copyLinearToSRGB(this);
  }
  /** 0xRRGGBB in colorSpace (default sRGB). */
  getHex(colorSpace: ColorSpace = SRGBColorSpace): number {
    ColorManagement.workingToColorSpace(_color.copy(this), colorSpace);
    return (
      Math.round(clamp(_color.r * 255, 0, 255)) * 65536 +
      Math.round(clamp(_color.g * 255, 0, 255)) * 256 +
      Math.round(clamp(_color.b * 255, 0, 255))
    );
  }
  getHexString(colorSpace: ColorSpace = SRGBColorSpace): string {
    return ('000000' + this.getHex(colorSpace).toString(16)).slice(-6);
  }
  getHSL(target: HSL, colorSpace: ColorSpace = ColorManagement.workingColorSpace): HSL {
    ColorManagement.workingToColorSpace(_color.copy(this), colorSpace);
    const r = _color.r;
    const g = _color.g;
    const b = _color.b;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let hue = 0;
    let saturation = 0;
    const lightness = (min + max) / 2;
    if (min !== max) {
      const delta = max - min;
      saturation = lightness <= 0.5 ? delta / (max + min) : delta / (2 - max - min);
      if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;
      hue /= 6;
    }
    target.h = hue;
    target.s = saturation;
    target.l = lightness;
    return target;
  }
  getRGB<T extends RGB>(target: T, colorSpace: ColorSpace = ColorManagement.workingColorSpace): T {
    ColorManagement.workingToColorSpace(_color.copy(this), colorSpace);
    target.r = _color.r;
    target.g = _color.g;
    target.b = _color.b;
    return target;
  }
  /** CSS string: 'rgb(R,G,B)' for sRGB (default), 'color(srgb-linear r g b)' otherwise. */
  getStyle(colorSpace: ColorSpace = SRGBColorSpace): string {
    ColorManagement.workingToColorSpace(_color.copy(this), colorSpace);
    const r = _color.r;
    const g = _color.g;
    const b = _color.b;
    if (colorSpace !== SRGBColorSpace) return `color(${colorSpace} ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)})`;
    return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
  }
  offsetHSL(h: number, s: number, l: number): this {
    this.getHSL(_hslA);
    return this.setHSL(_hslA.h + h, _hslA.s + s, _hslA.l + l);
  }
  add(color: RGB): this {
    this.r += color.r;
    this.g += color.g;
    this.b += color.b;
    return this;
  }
  addColors(color1: RGB, color2: RGB): this {
    this.r = color1.r + color2.r;
    this.g = color1.g + color2.g;
    this.b = color1.b + color2.b;
    return this;
  }
  addScalar(s: number): this {
    this.r += s;
    this.g += s;
    this.b += s;
    return this;
  }
  /** Subtract, clamped at 0. */
  sub(color: RGB): this {
    this.r = Math.max(0, this.r - color.r);
    this.g = Math.max(0, this.g - color.g);
    this.b = Math.max(0, this.b - color.b);
    return this;
  }
  multiply(color: RGB): this {
    this.r *= color.r;
    this.g *= color.g;
    this.b *= color.b;
    return this;
  }
  multiplyScalar(s: number): this {
    this.r *= s;
    this.g *= s;
    this.b *= s;
    return this;
  }
  lerp(color: RGB, alpha: number): this {
    this.r += (color.r - this.r) * alpha;
    this.g += (color.g - this.g) * alpha;
    this.b += (color.b - this.b) * alpha;
    return this;
  }
  lerpColors(color1: RGB, color2: RGB, alpha: number): this {
    this.r = color1.r + (color2.r - color1.r) * alpha;
    this.g = color1.g + (color2.g - color1.g) * alpha;
    this.b = color1.b + (color2.b - color1.b) * alpha;
    return this;
  }
  lerpHSL(color: Color, alpha: number): this {
    this.getHSL(_hslA);
    color.getHSL(_hslB);
    return this.setHSL(lerp(_hslA.h, _hslB.h, alpha), lerp(_hslA.s, _hslB.s, alpha), lerp(_hslA.l, _hslB.l, alpha));
  }
  setFromVector3(v: { x: number; y: number; z: number }): this {
    this.r = v.x;
    this.g = v.y;
    this.b = v.z;
    return this;
  }
  applyMatrix3(m: Matrix3): this {
    const r = this.r;
    const g = this.g;
    const b = this.b;
    const e = m.elements;
    this.r = e[0] * r + e[3] * g + e[6] * b;
    this.g = e[1] * r + e[4] * g + e[7] * b;
    this.b = e[2] * r + e[5] * g + e[8] * b;
    return this;
  }
  equals(c: RGB): boolean {
    return c.r === this.r && c.g === this.g && c.b === this.b;
  }
  fromArray(array: ArrayLike<number>, offset = 0): this {
    this.r = array[offset];
    this.g = array[offset + 1];
    this.b = array[offset + 2];
    return this;
  }
  toArray<T extends NumberArray = number[]>(array: T = [] as unknown as T, offset = 0): T {
    array[offset] = this.r;
    array[offset + 1] = this.g;
    array[offset + 2] = this.b;
    return array;
  }
  fromBufferAttribute(attribute: AttributeLike, index: number): this {
    this.r = attribute.getX(index);
    this.g = attribute.getY(index);
    this.b = attribute.getZ(index);
    return this;
  }
  toJSON(): number {
    return this.getHex();
  }
  *[Symbol.iterator](): Generator<number> {
    yield this.r;
    yield this.g;
    yield this.b;
  }
}
(Color.prototype as { isColor: boolean }).isColor = true;

const _color = /*@__PURE__*/ new Color();
const _hslA: HSL = { h: 0, s: 0, l: 0 };
const _hslB: HSL = { h: 0, s: 0, l: 0 };
