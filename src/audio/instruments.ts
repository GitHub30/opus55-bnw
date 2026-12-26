/**
 * Synthesised instruments shared by the generative score (music.ts) and the result stingers (sfx.ts).
 * Each function schedules one note/hit on `out` at time `t` and returns its end time.
 */
import { ad, ahr, amp, chain, clamp, filter, glide, midiHz, noise, osc, panner, T60, waves, type Synth } from './synth';
import { range } from './rng';

/** Big drum: pitched skin (sine drop) + skin slap (band-passed pink) + stick attack. */
export function taiko(s: Synth, out: AudioNode, t: number, vel: number, pitch = 1): number {
  const v = clamp(vel, 0, 1.2);
  const g = amp(s);
  const e1 = ad(g.gain, t, 0.95 * v, 0.003, 0.34);
  const o = osc(s, 'sine', 82 * pitch, t, e1 - t);
  glide(o.frequency, t, 82 * pitch, 47 * pitch, 0.13);
  chain(o, g, out);
  const sf = filter(s, 'bandpass', 135 * pitch, 1.3);
  const sg = amp(s);
  const e2 = ad(sg.gain, t, 1.1 * v, 0.002, 0.075);
  const n1 = noise(s, 'pink', t, e2 - t);
  chain(n1, sf, sg, out);
  const kf = filter(s, 'bandpass', 2300, 0.8);
  const kg = amp(s);
  const e3 = ad(kg.gain, t, 0.35 * v, 0.0005, 0.007);
  const n2 = noise(s, 'white', t, e3 - t);
  chain(n2, kf, kg, out);
  return Math.max(e1, e2, e3);
}

/** Tom / frame drum. */
export function tom(s: Synth, out: AudioNode, t: number, vel: number, f = 150): number {
  const v = clamp(vel, 0, 1.2);
  const g = amp(s);
  const e1 = ad(g.gain, t, 0.7 * v, 0.002, 0.17);
  const o = osc(s, 'sine', f, t, e1 - t);
  glide(o.frequency, t, f, f * 0.66, 0.1);
  chain(o, g, out);
  const nf = filter(s, 'bandpass', f * 3.2, 1.1);
  const ng = amp(s);
  const e2 = ad(ng.gain, t, 0.55 * v, 0.001, 0.03);
  const n = noise(s, 'white', t, e2 - t);
  chain(n, nf, ng, out);
  return Math.max(e1, e2);
}

/** Dry wooden rim / clack (high-intensity offbeats). */
export function rim(s: Synth, out: AudioNode, t: number, vel: number): number {
  const f = filter(s, 'bandpass', 3600 * range(s.r, 0.95, 1.05), 3);
  const g = amp(s);
  const e = ad(g.gain, t, 0.55 * clamp(vel, 0, 1.2), 0.0005, 0.022);
  chain(noise(s, 'white', t, e - t), f, g, out);
  return e;
}

/** Glassy FM bell/pluck (calm layer, stingers). */
export function bell(s: Synth, out: AudioNode, t: number, midi: number, vel: number, pan = 0, decay = 0.8): number {
  const f = midiHz(midi);
  const g = amp(s);
  const e = ad(g.gain, t, 0.22 * vel, 0.003, decay);
  const car = osc(s, 'sine', f, t, e - t, 0, true); // FM carrier: audio-rate frequency input
  const mod = osc(s, 'sine', f * 2, t, e - t);
  const mg = amp(s);
  ad(mg.gain, t, f * 1.1, 0.002, decay * 0.22);
  chain(mod, mg);
  mg.connect(car.frequency);
  if (Math.abs(pan) > 0.02) chain(car, g, panner(s, pan), out);
  else chain(car, g, out);
  return e;
}

/** Soft horn / flute-like lead with delayed vibrato (motif voice). */
export function horn(s: Synth, out: AudioNode, t: number, midi: number, dur: number, vel: number, bright = 1): number {
  const f = midiHz(midi);
  const w = waves(s.ctx);
  const g = amp(s);
  const rel = 0.16;
  const end = ahr(g.gain, t, 0.2 * vel, Math.min(0.08, dur * 0.3), Math.max(0, dur - 0.08), rel);
  const o1 = osc(s, w.reed, f, t, end - t, 0, true); // vibrato input
  const o2 = osc(s, 'sine', f * 2, t, end - t);
  const g2 = amp(s, 0.12);
  // vibrato fading in after the attack
  const lfo = osc(s, 'sine', range(s.r, 4.6, 5.6), t, end - t);
  const lg = amp(s);
  lg.gain.setValueAtTime(0, t);
  lg.gain.linearRampToValueAtTime(f * 0.0045, t + Math.min(dur, 0.5));
  chain(lfo, lg);
  lg.connect(o1.frequency);
  const lp = filter(s, 'lowpass', 1500 * bright + f * 1.5, 0.5);
  chain(o1, lp, g, out);
  chain(o2, g2, lp);
  return end;
}

/**
 * Brass section chord (swell): detuned brass-wave pairs through a lowpass whose cutoff follows the
 * swell, so the tone brightens as it gets louder.
 */
export function brass(s: Synth, out: AudioNode, t: number, midis: readonly number[], dur: number, vel: number, swell = 0.35, bright = 1, lod = false): number {
  const w = waves(s.ctx);
  const g = amp(s);
  const rel = 0.32;
  const attack = Math.max(0.03, Math.min(swell, dur * 0.7));
  const end = ahr(g.gain, t, (lod ? 0.105 : 0.075) * vel, attack, Math.max(0, dur - attack), rel);
  const lp = filter(s, 'lowpass', 300, 0.9);
  lp.frequency.setValueAtTime(320, t);
  lp.frequency.linearRampToValueAtTime((1500 + 1400 * vel) * bright, t + attack);
  lp.frequency.setTargetAtTime(650 * bright, t + attack, Math.max(0.12, dur * 0.5));
  chain(lp, g, out);
  for (const m of midis) {
    const f = midiHz(m);
    if (lod) {
      chain(osc(s, w.brass, f, t, end - t, 0), lp);
    } else {
      chain(osc(s, w.brass, f, t, end - t, range(s.r, -7, -3)), lp);
      chain(osc(s, w.brass, f, t, end - t, range(s.r, 3, 7)), lp);
    }
  }
  return end;
}

/** Sustained pad chord (string-ensemble-like), slow attack, gentle filter breathing. */
export function pad(s: Synth, out: AudioNode, t: number, midis: readonly number[], dur: number, vel: number, cutoff = 1200, attack = 1.1, release = 0.9, lod = false): number {
  const w = waves(s.ctx);
  const g = amp(s);
  g.gain.setValueAtTime(0, t);
  g.gain.setTargetAtTime((lod ? 0.07 : 0.05) * vel, t, attack / 3);
  g.gain.setTargetAtTime(0, t + dur, release / 3);
  const end = t + dur + T60(release / 3);
  const lp = filter(s, 'lowpass', cutoff, 0.5);
  lp.frequency.setValueAtTime(cutoff * 0.75, t);
  lp.frequency.linearRampToValueAtTime(cutoff * 1.25, t + Math.max(0.2, dur * 0.6));
  lp.frequency.linearRampToValueAtTime(cutoff * 0.9, t + dur + release);
  chain(lp, g, out);
  for (const m of midis) {
    const f = midiHz(m);
    if (lod) {
      chain(osc(s, w.soft, f, t, end - t, 0), lp);
    } else {
      chain(osc(s, w.soft, f, t, end - t, range(s.r, -8, -4)), lp);
      chain(osc(s, w.soft, f, t, end - t, range(s.r, 4, 8)), lp);
    }
  }
  return end;
}

/** Bowed/spiccato low string note (ostinato). */
export function lowString(s: Synth, out: AudioNode, t: number, midi: number, len: number, vel: number, bright = 1, lod = false): number {
  const f = midiHz(midi);
  const g = amp(s);
  const gainScale = lod ? 1.4 : 1;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.16 * vel * gainScale, t + 0.008);
  g.gain.setTargetAtTime(0.07 * vel * gainScale, t + 0.01, 0.07);
  g.gain.setTargetAtTime(0, t + len, 0.03);
  const end = t + len + T60(0.03);
  const lp = filter(s, 'lowpass', 1600, 1.6);
  lp.frequency.setValueAtTime((900 + 900 * vel) * bright, t);
  lp.frequency.setTargetAtTime(280 + f * 1.5, t + 0.006, 0.07);
  chain(lp, g, out);
  if (lod) {
    chain(osc(s, 'sawtooth', f, t, end - t, 0), lp);
  } else {
    chain(osc(s, 'sawtooth', f, t, end - t, -4), lp);
    chain(osc(s, 'sawtooth', f, t, end - t, 4), lp);
  }
  return end;
}

/** Sustained sine sub (weight under the harmony). */
export function sub(s: Synth, out: AudioNode, t: number, midi: number, dur: number, vel: number): number {
  const g = amp(s);
  g.gain.setValueAtTime(0, t);
  g.gain.setTargetAtTime(0.22 * vel, t, 0.15);
  g.gain.setTargetAtTime(0, t + dur, 0.25);
  const end = t + dur + T60(0.25);
  chain(osc(s, 'sine', midiHz(midi), t, end - t), g, out);
  return end;
}

/** Noise cymbal swell (reverse-cymbal feel) peaking at t + dur·0.7, then decaying. */
export function cymbalSwell(s: Synth, out: AudioNode, t: number, dur: number, vel: number): number {
  const hp = filter(s, 'highpass', 5200, 0.7);
  const bp = filter(s, 'peaking', 8500, 1);
  bp.gain.value = 6;
  const g = amp(s);
  const peakT = t + dur * 0.7;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.02 * vel, t + dur * 0.35);
  g.gain.exponentialRampToValueAtTime(0.32 * vel, peakT);
  g.gain.setTargetAtTime(0, peakT, dur * 0.35);
  const end = peakT + T60(dur * 0.35) * 0.8;
  chain(noise(s, 'white', t, end - t), hp, bp, g, out);
  return end;
}
