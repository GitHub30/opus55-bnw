/**
 * 2-D "side view" spatialisation: the listener is the camera target x; the visible lane width sets the
 * scale. Pure functions (unit-testable without Web Audio).
 */
import { clamp } from './synth';

/** View width (world units) at which sounds have their nominal loudness. */
export const REF_VIEW_WIDTH = 120;

export interface Spatial {
  /** Stereo position −1..1. */
  pan: number;
  /** Distance (and zoom) attenuation, linear gain. */
  gain: number;
  /** Lowpass cutoff in Hz for air absorption / underwater muffling (0 = no filter needed). */
  cutoff: number;
  /** Source below the surface → underwater reverb + muffling. */
  underwater: boolean;
  /** Reverb send multiplier (distant sources are wetter). */
  send: number;
  /** Arrival delay (s) for distant heavy sounds (opt-in per sound). */
  delay: number;
  /** Horizontal distance in view widths. */
  dist: number;
}

/**
 * @param uwCut lowpass cutoff for submerged sources (Hz); shallow sources are muffled a bit less.
 */
export function spatialise(x: number, y: number, listenerX: number, viewWidth: number, uwCut = 600, out?: Spatial): Spatial {
  const vw = Math.max(20, Number.isFinite(viewWidth) && viewWidth > 0 ? viewWidth : REF_VIEW_WIDTH);
  const dx = (Number.isFinite(x) ? x : listenerX) - listenerX;
  const dist = Math.abs(dx) / vw;
  const pan = clamp(dx / (vw * 0.6), -1, 1) * 0.92;
  let gain = 1 / (1 + Math.max(0, dist - 0.35) * 1.7);
  // zoomed in (narrow view) → a little louder; zoomed out → a little quieter
  gain *= clamp(Math.pow(REF_VIEW_WIDTH / vw, 0.18), 0.82, 1.12);
  let cutoff = dist > 0.55 ? 15000 / (1 + (dist - 0.55) * 2.6) : 0;
  const depth = Number.isFinite(y) && y < -0.5 ? -y : 0;
  const underwater = depth > 0;
  if (underwater) {
    const uw = uwCut * (1 + 0.6 * Math.exp(-depth / 3));
    cutoff = cutoff > 0 ? Math.min(cutoff, uw) : uw;
    gain *= 0.88;
  }
  const send = clamp(0.3 + dist * 0.45, 0.3, 1.1);
  const delay = clamp((dist - 0.6) * 0.14, 0, 0.3);
  const o = out ?? ({} as Spatial);
  o.pan = pan;
  o.gain = gain;
  o.cutoff = cutoff;
  o.underwater = underwater;
  o.send = send;
  o.delay = delay;
  o.dist = dist;
  return o;
}
