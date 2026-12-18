/**
 * Minimal color management (three.js ColorManagement semantics, sRGB primaries only):
 * the working color space is linear-sRGB; hex / CSS inputs are sRGB and are converted on the way in/out.
 */
import { LinearSRGBColorSpace, NoColorSpace, SRGBColorSpace, type ColorSpace } from '../constants';

export function SRGBToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

export function LinearToSRGB(c: number): number {
  return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

export const ColorManagement = {
  /** false = no conversions at all (colors are stored exactly as given). */
  enabled: true,
  workingColorSpace: LinearSRGBColorSpace as ColorSpace,

  convert<T extends RGB>(color: T, source: ColorSpace, target: ColorSpace): T {
    if (!this.enabled || source === target || source === NoColorSpace || target === NoColorSpace) return color;
    if (source === SRGBColorSpace) {
      color.r = SRGBToLinear(color.r);
      color.g = SRGBToLinear(color.g);
      color.b = SRGBToLinear(color.b);
    }
    if (target === SRGBColorSpace) {
      color.r = LinearToSRGB(color.r);
      color.g = LinearToSRGB(color.g);
      color.b = LinearToSRGB(color.b);
    }
    return color;
  },
  workingToColorSpace<T extends RGB>(color: T, target: ColorSpace): T {
    return this.convert(color, this.workingColorSpace, target);
  },
  colorSpaceToWorking<T extends RGB>(color: T, source: ColorSpace): T {
    return this.convert(color, source, this.workingColorSpace);
  },
  /** 'srgb' transfer function or 'linear'. */
  getTransfer(colorSpace: ColorSpace): 'srgb' | 'linear' {
    return colorSpace === SRGBColorSpace ? 'srgb' : 'linear';
  },
};
