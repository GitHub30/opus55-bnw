/**
 * Environment presets — one coherent cinematic look per EnvPresetId.
 *
 * Conventions
 *  - sun / moon azimuth: degrees from the camera view axis (-Z) toward +X. 0 = straight ahead (in frame,
 *    on the horizon behind the battle lane), +20 = right of centre, ±180 = behind the camera.
 *  - wind direction: degrees in the XZ plane from +X toward +Z (direction the waves travel to).
 *  - distances in world units (1 unit ≈ 10 m) unless noted; cloud heights in metres (sky space).
 */
import type { EnvPresetId } from '../../game/ids';

export type RGB = readonly [number, number, number];

export interface SeaState {
  /** Significant wave height (world units, crest to trough of the larger waves). */
  hs: number;
  /** Shortest / longest wavelength of the geometric Gerstner waves. */
  lambdaMin: number;
  lambdaMax: number;
  /** Direction the swell travels toward (deg, XZ plane, from +X toward +Z). */
  windDir: number;
  /** Angular spread of individual wave trains (deg). */
  spread: number;
  /** Gerstner choppiness 0..1 (sharp crests, broad troughs). */
  choppy: number;
  /** Dispersion time scale (1 = physical deep-water speed). */
  speed: number;
  /** Strength of the fine normal-map ripples. */
  detail: number;
  /** Whitecap amount from crest steepness 0..1. */
  whitecaps: number;
  /** Spectral slope: amplitude ∝ wavelength^slope (default 0.85; lower = steeper, choppier short waves). */
  slope?: number;
  /** Seed for directions / phases. */
  seed: number;
}

export interface CloudParams {
  /** 0..1 sky coverage. */
  cover: number;
  /** Optical density multiplier. */
  density: number;
  /** Cloud base / thickness (metres above sea level). */
  base: number;
  thickness: number;
  /** 0 = puffy cumulus, 1 = flat stratiform deck. */
  layer: number;
  /** Horizontal feature size multiplier (1 = ~1.5 km cells). */
  scale: number;
  /** Drift speed (m/s) and direction (deg, from -Z toward +X like azimuths). */
  speed: number;
  heading: number;
  /** High cirrus veil amount 0..1. */
  cirrus: number;
  /** Ambient (sky) light multiplier inside clouds and darkness of bases. */
  ambient: number;
  darkness: number;
  /** Extra tint on the direct light reaching the clouds (sunset reds etc.). */
  tint: RGB;
  /** Wind seed offset so every preset shows a different sky. */
  seed: number;
}

export interface WaterOptics {
  /** Beam attenuation coefficient per world unit (red absorbed fastest). */
  absorb: RGB;
  /** Diffuse downwelling attenuation per unit of depth. */
  kd: RGB;
  /** In-scatter colour (single-scatter albedo × phase, scaled by the light entering the sea). */
  scatter: RGB;
  /** Faint ambient that survives at depth (keeps the abyss indigo instead of black). */
  deep: RGB;
  /** Shallow / turquoise tint near coasts and in backlit crests. */
  shallow: RGB;
  /** Caustics strength. */
  caustics: number;
  /** Light-shaft strength. */
  shafts: number;
}

export interface EnvPresetParams {
  id: EnvPresetId;
  night: boolean;
  /** Sun (or moon at night) direction. */
  elevation: number;
  azimuth: number;
  /** DirectionalLight intensity before atmospheric transmittance tint. */
  light: number;
  /** Multiplies the transmittance colour of the light. */
  lightTint: RGB;
  /** Disc radiance multiplier and angular radius (deg). */
  disc: number;
  discSize: number;
  /** Atmosphere. */
  rayleigh: number;
  mie: number;
  mieG: number;
  ozone: number;
  /** Sky radiance scale relative to the light (artistic exposure of the sky dome). */
  sky: number;
  /** Multiplies the sky colour (grading). */
  skyTint: RGB;
  /** Approximate multiple scattering brightening of the sky (twilight). */
  multi: number;
  /** Below-horizon / twilight sky glow colour added to the LUT. */
  glow: RGB;
  clouds: CloudParams;
  /** Haze (air) density at sea level per world unit, and scale height in world units. */
  haze: number;
  hazeHeight: number;
  /** Mixes a flat tint into the haze colour (fog/mist colour grading). */
  hazeTint: RGB;
  hazeTintMix: number;
  sea: SeaState;
  water: WaterOptics;
  /** Hemisphere fill. */
  hemiSky: RGB;
  hemiGround: RGB;
  hemi: number;
  exposure: number;
  bloom: number;
  /** Sun / moon glint (glitter path) strength on the sea. */
  glint: number;
  rain: number;
  lightning: boolean;
  stars: number;
}

const deg = (d: number) => (d * Math.PI) / 180;
export { deg };

export const PRESETS: Record<EnvPresetId, EnvPresetParams> = {
  // ───────────────────────────────────────────────────────── dawn: pastel, misty, calm, sun low left
  dawn: {
    id: 'dawn',
    night: false,
    elevation: 3.2,
    azimuth: -21,
    light: 2.4,
    lightTint: [1.0, 0.93, 0.9],
    disc: 1.0,
    discSize: 0.36,
    rayleigh: 1.0,
    mie: 1.1,
    mieG: 0.84,
    ozone: 1.0,
    sky: 2.4,
    skyTint: [1.0, 0.97, 1.03],
    multi: 0.28,
    glow: [0.05, 0.035, 0.05],
    clouds: {
      cover: 0.46,
      density: 0.55,
      base: 3100,
      thickness: 650,
      layer: 0.8,
      scale: 1.1,
      speed: 6,
      heading: 70,
      cirrus: 0.45,
      ambient: 1.05,
      darkness: 0.35,
      tint: [1.0, 0.86, 0.82],
      seed: 11.3,
    },
    haze: 0.0016,
    hazeHeight: 28,
    hazeTint: [0.86, 0.84, 0.92],
    hazeTintMix: 0.18,
    sea: {
      hs: 0.6,
      lambdaMin: 2.6,
      lambdaMax: 30,
      windDir: 22,
      spread: 34,
      choppy: 0.5,
      speed: 1.25,
      detail: 0.75,
      whitecaps: 0,
      seed: 3,
    },
    water: {
      absorb: [0.06, 0.026, 0.02],
      kd: [0.085, 0.04, 0.03],
      scatter: [0.02, 0.085, 0.13],
      deep: [0.004, 0.006, 0.016],
      shallow: [0.12, 0.42, 0.42],
      caustics: 0.55,
      shafts: 0.55,
    },
    hemiSky: [0.62, 0.64, 0.82],
    hemiGround: [0.12, 0.13, 0.17],
    hemi: 0.35,
    exposure: 1.25,
    bloom: 0.04,
    glint: 0.8,
    rain: 0,
    lightning: false,
    stars: 0,
  },

  // ───────────────────────────────────────────────────────── noon: crisp, deep blue, fair-weather cumulus
  noon: {
    id: 'noon',
    night: false,
    elevation: 54,
    azimuth: -146,
    light: 3.3,
    lightTint: [1.0, 0.985, 0.96],
    disc: 1.0,
    discSize: 0.3,
    rayleigh: 1.0,
    mie: 1.0,
    mieG: 0.78,
    ozone: 1.0,
    sky: 2.6,
    skyTint: [0.98, 1.0, 1.04],
    multi: 0.16,
    glow: [0, 0, 0],
    clouds: {
      cover: 0.3,
      density: 0.9,
      base: 1500,
      thickness: 1500,
      layer: 0.0,
      scale: 0.85,
      speed: 9,
      heading: 80,
      cirrus: 0.25,
      ambient: 1.0,
      darkness: 0.55,
      tint: [1, 1, 1],
      seed: 1.7,
    },
    haze: 0.00075,
    hazeHeight: 60,
    hazeTint: [0.85, 0.9, 0.98],
    hazeTintMix: 0.08,
    sea: {
      hs: 0.95,
      lambdaMin: 2.8,
      lambdaMax: 42,
      windDir: 28,
      spread: 30,
      choppy: 0.72,
      speed: 1.3,
      detail: 1.0,
      whitecaps: 0.12,
      seed: 7,
    },
    water: {
      absorb: [0.055, 0.02, 0.014],
      kd: [0.075, 0.034, 0.026],
      scatter: [0.012, 0.075, 0.13],
      deep: [0.003, 0.005, 0.018],
      shallow: [0.1, 0.5, 0.5],
      caustics: 1.0,
      shafts: 0.8,
    },
    hemiSky: [0.62, 0.74, 0.95],
    hemiGround: [0.1, 0.14, 0.18],
    hemi: 0.3,
    exposure: 1.0,
    bloom: 0.04,
    glint: 1.0,
    rain: 0,
    lightning: false,
    stars: 0,
  },

  // ───────────────────────────────────────────────────────── overcast: soft grey, flat light, choppy grey-green sea
  overcast: {
    id: 'overcast',
    night: false,
    elevation: 34,
    azimuth: -32,
    light: 2.4,
    lightTint: [0.92, 0.95, 1.0],
    disc: 0.0,
    discSize: 0.3,
    rayleigh: 0.7,
    mie: 4.0,
    mieG: 0.7,
    ozone: 1.0,
    sky: 2.3,
    skyTint: [0.9, 0.93, 0.98],
    multi: 0.4,
    glow: [0.0, 0.0, 0.0],
    clouds: {
      cover: 0.98,
      density: 1.1,
      base: 900,
      thickness: 1600,
      layer: 0.85,
      scale: 1.3,
      speed: 12,
      heading: 95,
      cirrus: 0,
      ambient: 1.0,
      darkness: 0.7,
      tint: [0.95, 0.97, 1.0],
      seed: 23.1,
    },
    haze: 0.0026,
    hazeHeight: 70,
    hazeTint: [0.7, 0.74, 0.78],
    hazeTintMix: 0.35,
    sea: {
      hs: 1.25,
      lambdaMin: 3.0,
      lambdaMax: 48,
      windDir: 18,
      spread: 36,
      choppy: 0.78,
      speed: 1.35,
      detail: 1.15,
      whitecaps: 0.3,
      slope: 0.7,
      seed: 11,
    },
    water: {
      absorb: [0.07, 0.034, 0.03],
      kd: [0.09, 0.05, 0.045],
      scatter: [0.05, 0.13, 0.14],
      deep: [0.003, 0.006, 0.01],
      shallow: [0.14, 0.32, 0.3],
      caustics: 0.15,
      shafts: 0.12,
    },
    hemiSky: [0.66, 0.7, 0.76],
    hemiGround: [0.12, 0.13, 0.14],
    hemi: 0.55,
    exposure: 1.2,
    bloom: 0.04,
    glint: 0.06,
    rain: 0,
    lightning: false,
    stars: 0,
  },

  // ───────────────────────────────────────────────────────── golden: warm low sun right of centre, long glitter path
  golden: {
    id: 'golden',
    night: false,
    elevation: 8.5,
    azimuth: 13,
    light: 3.1,
    lightTint: [1.0, 0.96, 0.9],
    disc: 1.0,
    discSize: 0.34,
    rayleigh: 1.0,
    mie: 0.9,
    mieG: 0.84,
    ozone: 1.0,
    sky: 2.2,
    skyTint: [1.02, 0.99, 0.96],
    multi: 0.2,
    glow: [0.02, 0.012, 0.004],
    clouds: {
      cover: 0.42,
      density: 0.8,
      base: 1700,
      thickness: 1300,
      layer: 0.25,
      scale: 1.0,
      speed: 7,
      heading: 60,
      cirrus: 0.5,
      ambient: 0.95,
      darkness: 0.6,
      tint: [1.0, 0.9, 0.78],
      seed: 5.9,
    },
    haze: 0.0011,
    hazeHeight: 45,
    hazeTint: [1.0, 0.86, 0.7],
    hazeTintMix: 0.1,
    sea: {
      hs: 0.85,
      lambdaMin: 2.7,
      lambdaMax: 40,
      windDir: 32,
      spread: 30,
      choppy: 0.68,
      speed: 1.3,
      detail: 0.95,
      whitecaps: 0.06,
      seed: 5,
    },
    water: {
      absorb: [0.058, 0.023, 0.017],
      kd: [0.08, 0.036, 0.028],
      scatter: [0.022, 0.075, 0.11],
      deep: [0.004, 0.005, 0.015],
      shallow: [0.16, 0.46, 0.4],
      caustics: 0.75,
      shafts: 1.0,
    },
    hemiSky: [0.6, 0.66, 0.85],
    hemiGround: [0.15, 0.12, 0.1],
    hemi: 0.3,
    exposure: 1.08,
    bloom: 0.025,
    glint: 0.7,
    rain: 0,
    lightning: false,
    stars: 0,
  },

  // ───────────────────────────────────────────────────────── dusk: sun touching the horizon, red glitter, purple sky
  dusk: {
    id: 'dusk',
    night: false,
    elevation: 0.85,
    azimuth: 7,
    light: 2.6,
    lightTint: [1.0, 0.85, 0.8],
    disc: 1.0,
    discSize: 0.42,
    rayleigh: 1.1,
    mie: 1.0,
    mieG: 0.84,
    ozone: 1.4,
    sky: 2.8,
    skyTint: [1.0, 0.95, 1.06],
    multi: 0.45,
    glow: [0.06, 0.03, 0.05],
    clouds: {
      cover: 0.5,
      density: 0.6,
      base: 2800,
      thickness: 800,
      layer: 0.7,
      scale: 1.15,
      speed: 5,
      heading: 110,
      cirrus: 0.7,
      ambient: 0.9,
      darkness: 0.7,
      tint: [1.0, 0.72, 0.6],
      seed: 31.7,
    },
    haze: 0.0014,
    hazeHeight: 40,
    hazeTint: [0.9, 0.7, 0.75],
    hazeTintMix: 0.12,
    sea: {
      hs: 0.7,
      lambdaMin: 2.6,
      lambdaMax: 36,
      windDir: 24,
      spread: 32,
      choppy: 0.62,
      speed: 1.25,
      detail: 0.9,
      whitecaps: 0.04,
      seed: 13,
    },
    water: {
      absorb: [0.06, 0.025, 0.018],
      kd: [0.085, 0.04, 0.03],
      scatter: [0.025, 0.05, 0.09],
      deep: [0.005, 0.004, 0.016],
      shallow: [0.18, 0.3, 0.36],
      caustics: 0.35,
      shafts: 0.6,
    },
    hemiSky: [0.5, 0.48, 0.72],
    hemiGround: [0.12, 0.08, 0.1],
    hemi: 0.42,
    exposure: 1.38,
    bloom: 0.035,
    glint: 0.7,
    rain: 0,
    lightning: false,
    stars: 0.05,
  },

  // ───────────────────────────────────────────────────────── storm: dark rolling deck, big seas, rain, lightning
  storm: {
    id: 'storm',
    night: false,
    elevation: 24,
    azimuth: 26,
    light: 2.0,
    lightTint: [0.85, 0.9, 1.0],
    disc: 0.0,
    discSize: 0.3,
    rayleigh: 0.6,
    mie: 6.0,
    mieG: 0.65,
    ozone: 1.0,
    sky: 1.6,
    skyTint: [0.82, 0.86, 0.9],
    multi: 0.5,
    glow: [0, 0, 0],
    clouds: {
      cover: 1.0,
      density: 1.25,
      base: 650,
      thickness: 2600,
      layer: 0.8,
      scale: 1.2,
      speed: 26,
      heading: 100,
      cirrus: 0,
      ambient: 0.85,
      darkness: 0.85,
      tint: [0.9, 0.95, 1.0],
      seed: 47.2,
    },
    haze: 0.0045,
    hazeHeight: 90,
    hazeTint: [0.45, 0.5, 0.55],
    hazeTintMix: 0.45,
    sea: {
      hs: 2.3,
      lambdaMin: 4.0,
      lambdaMax: 80,
      windDir: 14,
      spread: 38,
      choppy: 1.0,
      speed: 1.25,
      detail: 1.35,
      whitecaps: 1.0,
      slope: 0.5,
      seed: 17,
    },
    water: {
      absorb: [0.08, 0.042, 0.038],
      kd: [0.1, 0.06, 0.055],
      scatter: [0.045, 0.11, 0.12],
      deep: [0.002, 0.004, 0.007],
      shallow: [0.12, 0.26, 0.24],
      caustics: 0.05,
      shafts: 0.05,
    },
    hemiSky: [0.48, 0.53, 0.6],
    hemiGround: [0.07, 0.08, 0.09],
    hemi: 0.75,
    exposure: 1.5,
    bloom: 0.05,
    glint: 0.04,
    rain: 1,
    lightning: true,
    stars: 0,
  },

  // ───────────────────────────────────────────────────────── night: low moon, stars, moon glitter path
  night: {
    id: 'night',
    night: true,
    elevation: 10.5,
    azimuth: -9,
    light: 0.38,
    lightTint: [0.62, 0.74, 1.0],
    disc: 1.0,
    discSize: 0.42,
    rayleigh: 1.0,
    mie: 0.8,
    mieG: 0.78,
    ozone: 1.0,
    sky: 2.2,
    skyTint: [0.42, 0.6, 1.0],
    multi: 0.25,
    glow: [0.0035, 0.0055, 0.011],
    clouds: {
      cover: 0.3,
      density: 0.6,
      base: 1800,
      thickness: 1000,
      layer: 0.35,
      scale: 1.05,
      speed: 6,
      heading: 75,
      cirrus: 0.2,
      ambient: 1.1,
      darkness: 0.5,
      tint: [0.8, 0.88, 1.0],
      seed: 61.4,
    },
    haze: 0.001,
    hazeHeight: 50,
    hazeTint: [0.3, 0.38, 0.55],
    hazeTintMix: 0.2,
    sea: {
      hs: 0.7,
      lambdaMin: 2.6,
      lambdaMax: 34,
      windDir: 26,
      spread: 30,
      choppy: 0.62,
      speed: 1.25,
      detail: 0.9,
      whitecaps: 0.02,
      seed: 19,
    },
    water: {
      absorb: [0.065, 0.026, 0.018],
      kd: [0.085, 0.038, 0.028],
      scatter: [0.01, 0.05, 0.12],
      deep: [0.002, 0.004, 0.014],
      shallow: [0.08, 0.26, 0.4],
      caustics: 0.3,
      shafts: 0.4,
    },
    hemiSky: [0.26, 0.36, 0.62],
    hemiGround: [0.04, 0.05, 0.08],
    hemi: 0.6,
    exposure: 1.9,
    bloom: 0.12,
    glint: 0.65,
    rain: 0,
    lightning: false,
    stars: 1,
  },
};

/** Direction toward the sun (or moon) for a preset. */
export function lightDirection(p: EnvPresetParams, out: { x: number; y: number; z: number }): void {
  const e = deg(p.elevation);
  const a = deg(p.azimuth);
  out.x = Math.sin(a) * Math.cos(e);
  out.y = Math.sin(e);
  out.z = -Math.cos(a) * Math.cos(e);
}
