/**
 * STEELWAKE environment — sky, atmosphere, clouds, ocean, cutaway water body, seabed, weather and lighting on the
 * game's WebGPU engine (src/gpu). Everything is procedural (no external assets).
 *
 *   export function createEnvironment(deps: RenderDeps, preset: EnvPresetId): Environment
 *
 * createEnvironment installs the environment WGSL chunk (shared.ts: envSkyRadiance, envSunVisibility,
 * envModulateLighting, envFog, envUnderwater + helpers) with renderer.setEnvironment(): every lit material gets
 * aerial perspective, cloud shadows, under-water absorption / in-scatter and caustics without patching.
 *
 * Frame flow (driven by the engine: onFrame → beginFrame → shadows → onBeforeRender → main view):
 *   update(frame)          — time base for the waves (CPU twin == GPU), grid / shadow / map placement, weather,
 *                            everything the env uniform block needs (uploaded once per frame at beginFrame).
 *   waterHeight / Normal   — valid for the frame passed to the last update().
 *   beforeRender(r, s, c)  — GPU work recorded into renderer.encoder: swell height field, FFT detail spectrum,
 *                            foam map, volumetric clouds (+ cloud shadow map), planar reflection.
 *   main render            — sky (far plane), ocean, meniscus, seabed, shafts, marine snow, rain.
 *
 * Preset switches re-bake the atmosphere LUTs (compute) and ask the renderer to re-capture its IBL.
 */
import {
  DirectionalLight,
  Group,
  HemisphereLight,
  Vector3,
  Vector4,
  type EnvironmentShader,
  type Object3D,
  type PerspectiveCamera,
  type Renderer,
  type Scene,
} from '../../gpu';
import type { Environment, FrameInfo, QualitySettings, RenderDeps } from '../contracts';
import type { EnvPresetId } from '../../game/ids';
import { WORLD } from '../../game/world';
import { PRESETS, deg, lightDirection, type EnvPresetParams } from './presets';
import { ENV_WGSL, createEnvTextureSlots, createEnvUniforms } from './shared';
import { WaveSet } from './waves';
import { Atmosphere, coeffsFor, skyRadianceCPU, transmittance } from './atmosphere';
import { createEnvTextures } from './textures';
import { CloudPass, SkyEnvPass, createCloudUniforms, type CloudConfig } from './clouds';
import { SkyDome } from './sky';
import { HeightField } from './heightfield';
import { OceanFFT } from './fft';
import { Ocean, SKYLINE_BINS, gridSpecFor } from './ocean';
import { Seabed, seabedHeightAt } from './seabed';
import { FoamMap } from './foam';
import { PlanarReflection } from './reflection';
import { Underwater } from './underwater';
import { Weather } from './weather';
import { TERRAIN_PARAMS, TerrainSystem } from './terrain';

export { PRESETS } from './presets';
export { terrainExtension } from './terrain';

const lum = (v: Vector3) => 0.2126 * v.x + 0.7152 * v.y + 0.0722 * v.z;
const _v = new Vector3();
const _v2 = new Vector3();
const UP = new Vector3(0, 1, 0);

/** Lane coordinate used for seabedHeight(x) (middle of the battle lane). */
const LANE_Z = (WORLD.laneMinZ + WORLD.laneMaxZ) / 2;
/** Cloud-shadow map footprint (world units): wide enough for the lane, the cutaway and the near sea. */
const CLOUD_SHADOW_SIZE = 2400;

function waveCountFor(q: QualitySettings): number {
  return q.level === 'low' ? 6 : q.level === 'medium' ? 9 : 12;
}

function cloudConfigFor(q: QualitySettings): CloudConfig {
  switch (q.level) {
    case 'ultra':
      return { scale: 0.5, steps: 64, quarter: true, maxWidth: 1280 };
    case 'high':
      return { scale: 0.5, steps: 44, quarter: true, maxWidth: 960 };
    default:
      return { scale: 0.35, steps: 26, quarter: true, maxWidth: 640 };
  }
}

/** GPU FFT detail spectrum per quality (low: none — tiling normal maps only). */
function fftConfigFor(q: QualitySettings): { cascades: number; size: number } | null {
  switch (q.level) {
    case 'ultra':
      return { cascades: 3, size: 256 };
    case 'high':
      return { cascades: 2, size: 256 };
    case 'medium':
      return { cascades: 1, size: 128 };
    default:
      return null;
  }
}

/** Optional extra over the Environment contract: the drawing-buffer size of the main view (clouds, reflection). */
/** Brightness of the underwater body relative to the physical estimate (matches the original look). */
const UNDERWATER_GAIN = 2.2;

export interface EnvironmentExtras {
  /** Tell the environment the main view's drawing-buffer size in pixels (else estimated from the window). */
  setViewSize(width: number, height: number): void;
  /** Resolve once any off-thread distant terrain refinement and skyline bake finish. */
  waitReady(): Promise<void>;
  /** Internal parts (sandbox tests). */
  readonly internals: {
    readonly heightField: HeightField;
    readonly waves: WaveSet;
  };
}

export function createEnvironment(deps: RenderDeps, preset: EnvPresetId): Environment & EnvironmentExtras {
  const renderer = deps.renderer;
  const scene = deps.scene;
  let quality: QualitySettings = { ...deps.quality };
  const lowSpec = quality.level === 'low';

  // ───────────────────────────────────────────── shared state + environment chunk
  const env = createEnvUniforms();
  env.waterAbsorb.value.w = WORLD.zFront;
  const slots = createEnvTextureSlots();
  const cloud = createCloudUniforms();
  const atmosphere = new Atmosphere(renderer);
  const waves = new WaveSet();
  const heightField = new HeightField(renderer, waves, lowSpec);
  slots.tEnvSky.value = atmosphere.sky.texture;
  slots.tEnvHeight.value = heightField.target.texture;
  const shader: EnvironmentShader = { functions: ENV_WGSL, uniforms: env, textures: slots };
  // install the chunk before any GPU work is recorded (setEnvironment replaces the env uniform buffer)
  renderer.flush();
  renderer.setEnvironment(shader);
  const textures = createEnvTextures(renderer, lowSpec);
  slots.tEnvCaustics.value = textures.caustics;
  const skyEnv = new SkyEnvPass(renderer, cloud, textures.weather, atmosphere.sky);

  // ───────────────────────────────────────────── scene objects
  const group = new Group();
  group.name = 'environment';
  const sky = new SkyDome(cloud, textures.weather);
  const ocean = new Ocean(cloud, waves, gridSpecFor(quality.oceanDetail));
  const ou = ocean.u;
  ou.tDetail.value = textures.detail;
  ou.tWeather.value = textures.weather;
  const foam = new FoamMap(renderer, waves, lowSpec);
  ou.tFoamMap.value = foam.target.texture;
  ou.foamRect.value.copy(foam.rect);
  // far landmasses: geometry refined per quality, skyline baked for the sea's non-planar reflections
  ou.skylineC.value.set(0, LANE_Z, 0, 0);
  const terrain = new TerrainSystem(SKYLINE_BINS, ou.skyline.value, ou.skylineC.value);
  const seabed = new Seabed({ lowSpec, sand: textures.sand, sandNormal: textures.sandNormal });
  const underwater = new Underwater(lowSpec ? 700 : 2000);
  const weather = new Weather(env, 3200);

  const sun = new DirectionalLight(0xffffff, 3);
  sun.name = 'env.sun';
  const hemi = new HemisphereLight(0xffffff, 0x223344, 0.3);
  hemi.name = 'env.hemi';
  group.add(sky.mesh, ocean.mesh, ocean.edge, seabed.group, underwater.group, weather.group, sun, sun.target, hemi);
  scene.add(group);
  scene.background = null;

  // objects the planar reflection never draws (the sea reflects the sky / clouds itself)
  const notReflected = new Set<Object3D>([sky.mesh, ocean.mesh, ocean.edge, seabed.group, underwater.group, weather.group]);
  const reflFilter = (o: Object3D): boolean => !notReflected.has(o);

  // optional subsystems (created lazily per quality)
  let cloudPass: CloudPass | null = null;
  let cloudShadowReady = false;
  let reflection: PlanarReflection | null = null;
  let fft: OceanFFT | null = null;
  let fftKey = '';

  // ───────────────────────────────────────────── preset-derived state
  let current: EnvPresetParams = PRESETS[preset] ?? PRESETS.golden;
  const sunDir = new Vector3(0, 1, 0);
  const lightIrr = new Vector3(3, 3, 3);
  const avgSky = new Vector3();
  const Tsea = new Vector3();
  const Tcl = new Vector3();
  const sunE = new Vector3();
  const glow = new Vector3();
  const ovCol = new Vector3();
  const tmp = new Vector3();
  let baseSun = 3;
  let baseHemi = 0.3;
  let overcast = 0;
  let time = 0;
  let camX = 0;
  let camZ = 150;
  let halfTan = 0.6;
  let viewW = 0;
  let viewH = 0;
  let disposed = false;

  function setVec(u: { value: Vector4 }, rgb: readonly number[], k = 1): void {
    u.value.set(rgb[0] * k, rgb[1] * k, rgb[2] * k, u.value.w);
  }
  function setVec3(u: { value: Vector4 }, v: Vector3, k = 1): void {
    u.value.set(v.x * k, v.y * k, v.z * k, u.value.w);
  }

  const _size: [number, number] = [0, 0];
  function drawSize(camera: PerspectiveCamera): [number, number] {
    if (viewW > 0 && viewH > 0) {
      _size[0] = viewW;
      _size[1] = viewH;
      return _size;
    }
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio) : 1;
    const h = Math.max(64, Math.round((typeof window !== 'undefined' ? window.innerHeight : 540) * dpr));
    _size[0] = Math.round(h * (camera.aspect || 16 / 9));
    _size[1] = h;
    return _size;
  }

  function rainDrops(): number {
    if (current.rain <= 0) return 0;
    return Math.round(Math.min(3200, quality.particleBudget * 0.35) * current.rain);
  }

  function causticStrength(): number {
    return quality.underwaterFx ? current.water.caustics : 0;
  }

  function applyFFT(): void {
    const cfg = fftConfigFor(quality);
    const key = cfg ? `${cfg.cascades}x${cfg.size}` : '';
    if (key !== fftKey) {
      fftKey = key;
      fft?.dispose();
      fft = cfg ? new OceanFFT(renderer, cfg) : null;
      ou.tFFT.value = fft ? fft.target.texture : null;
      if (fft) fft.setSea(current.sea);
    }
    const n = fft ? fft.cascades : 0;
    if (fft) {
      ou.fftScale.value.set(fft.scales.x, fft.scales.y, fft.scales.z, fft.size);
      ou.fftVar.value.copy(fft.variance);
    } else ou.fftVar.value.set(0, 0, 0, 0);
    ou.ocean3.value.z = n;
    // tiling normal-map layers stand in for the bands no cascade covers
    if (n === 0) ou.detW.value.set(1, 1, 1, 0);
    else if (n === 1) ou.detW.value.set(0, 0, 1, 0);
    else ou.detW.value.set(0, 0, 0, 0);
  }

  function applyQualityToggles(): void {
    const q = quality;
    sun.castShadow = q.shadows;
    // clouds
    if (q.clouds && !cloudPass) {
      const noise = textures.ensureNoise3D(q.level === 'medium' ? 64 : 128);
      cloudPass = new CloudPass(renderer, cloud, textures.weather, noise, atmosphere.sky);
      cloudShadowReady = false;
    }
    if (cloudPass) cloudPass.configure(cloudConfigFor(q));
    if (!q.clouds) {
      sky.skyInfo.value.y = 0;
      ou.ocean4.value.w = 0;
      env.waterAmbient.value.w = 0;
      slots.tEnvCloudShadow.value = null;
    }
    // reflections
    if (q.reflections && !reflection) reflection = new PlanarReflection(renderer);
    if (!q.reflections) ou.ocean3.value.w = 0;
    // distant terrain relief octaves (pixel-footprint faded; fewer on small GPUs) and mesh refinement
    TERRAIN_PARAMS.value.x = q.level === 'low' ? 4 : q.level === 'medium' ? 5 : q.level === 'high' ? 7 : 8;
    terrain.setDetail(q.level === 'low' ? Infinity : q.level === 'medium' ? 20 : q.level === 'high' ? 10 : 7);
    // rough-sea reflection taps along elevation (vertical-streak filtering)
    ou.ocean4.value.y = q.level === 'low' ? 2 : q.level === 'medium' ? 3 : q.level === 'high' ? 4 : 5;
    // underwater effects
    underwater.group.visible = q.underwaterFx;
    underwater.shaftInfo.value.x = q.level === 'ultra' ? 24 : q.level === 'high' ? 16 : 8;
    env.waterScatter.value.w = causticStrength();
    underwater.setSnowCount(Math.round(Math.min(2000, q.particleBudget * 0.18)));
    // ocean density / detail spectrum
    ocean.setSpec(gridSpecFor(q.oceanDetail));
    applyFFT();
    weather.setDrops(rainDrops());
  }

  function applyPreset(p: EnvPresetParams): void {
    current = p;
    lightDirection(p, sunDir);
    env.sunDir.value.set(sunDir.x, sunDir.y, sunDir.z, time);
    cloud.cloudSunDir.value.set(sunDir.x, sunDir.y, sunDir.z, 0);
    const coeffs = coeffsFor(p);

    // direct light: atmospheric transmittance, normalised so low suns stay usable
    transmittance(coeffs, sunDir, 120, Tsea);
    const lumT = Math.max(lum(Tsea), 0.02);
    const boost = Math.pow(lumT, -0.6);
    lightIrr.copy(Tsea).multiplyScalar(p.light * boost);
    lightIrr.x *= p.lightTint[0];
    lightIrr.y *= p.lightTint[1];
    lightIrr.z *= p.lightTint[2];
    // closed cloud decks: little direct beam survives (soft shadows); the light arrives diffusely instead
    overcast = Math.min(1, Math.max(0, (p.clouds.cover - 0.85) / 0.13));
    const direct = 1 - 0.85 * overcast;
    const lightClear = lum(lightIrr);
    lightIrr.multiplyScalar(direct);
    baseSun = Math.max(lum(lightIrr), 1e-4);
    sun.color.setRGB(lightIrr.x / baseSun, lightIrr.y / baseSun, lightIrr.z / baseSun);
    sun.intensity = baseSun;

    // sky radiance scale (CPU twin of the LUT) and the average clear-sky radiance → ambient terms
    sunE.set(p.skyTint[0], p.skyTint[1], p.skyTint[2]).multiplyScalar(p.light * p.sky * Math.pow(lumT, -0.3));
    glow.set(p.glow[0], p.glow[1], p.glow[2]);
    avgSky.set(0, 0, 0);
    let n = 0;
    for (const el of [6, 22, 48]) {
      for (let a = 0; a < 8; a++) {
        const az = (a / 8) * Math.PI * 2;
        const e = deg(el);
        _v.set(Math.sin(az) * Math.cos(e), Math.sin(e), -Math.cos(az) * Math.cos(e));
        avgSky.add(skyRadianceCPU(coeffs, _v, sunDir, sunE, p.multi, tmp));
        n++;
      }
    }
    avgSky.add(skyRadianceCPU(coeffs, UP, sunDir, sunE, p.multi, tmp).multiplyScalar(2));
    avgSky.multiplyScalar(1 / (n + 2));
    avgSky.x += p.glow[0] * 0.6;
    avgSky.y += p.glow[1] * 0.6;
    avgSky.z += p.glow[2] * 0.6;
    // reference horizon luminance away from the sun (limits the glow of optically thin haze)
    const sunAz = Math.atan2(sunDir.x, -sunDir.z);
    let hzL = 0;
    let hn = 0;
    for (let a = 0; a < 12; a++) {
      const az = (a / 12) * Math.PI * 2;
      let dAz = Math.abs(az - sunAz) % (Math.PI * 2);
      if (dAz > Math.PI) dAz = Math.PI * 2 - dAz;
      if (dAz < deg(70)) continue;
      const e = deg(1.5);
      _v.set(Math.sin(az) * Math.cos(e), Math.sin(e), -Math.cos(az) * Math.cos(e));
      hzL += lum(skyRadianceCPU(coeffs, _v, sunDir, sunE, p.multi, tmp));
      hn++;
    }
    hzL = hzL / Math.max(hn, 1) + lum(glow);
    // closed cloud decks: the sky (and so haze, reflections, IBL) takes the diffuse overcast distribution
    // L(el) = Lz·(0.72 + 0.28·sin el); Lz from the clear-sky irradiance diffusely transmitted by the deck
    const eClear = lightClear * Math.max(sunDir.y, 0.05) + Math.PI * lum(avgSky);
    const tDiff = 0.72 - 0.5 * p.clouds.darkness;
    const ovL = ((eClear * tDiff) / 1.45) * (p.night ? 0.6 : 1);
    ovCol.set(p.hazeTint[0], p.hazeTint[1], p.hazeTint[2]).lerp(_v2.set(1, 1, 1), 0.55);
    ovCol.multiplyScalar(ovL / Math.max(lum(ovCol), 1e-4));
    const enc = renderer.encoder;
    atmosphere.bake(enc, coeffs, sunDir, sunE, p.multi, glow, overcast, ovCol, p.night ? 0.8 : 0);
    if (overcast > 0) {
      // hemisphere mean / low-horizon value of the LUT's overcast distribution (0.72 + 0.28·sin el)
      avgSky.lerp(_v.copy(ovCol).multiplyScalar(0.86), overcast);
      hzL = hzL + (lum(ovCol) * 0.727 - hzL) * overcast;
    }
    // overcast / storm decks are grey: pull the ambient toward its luminance
    const greyK = Math.min(1, Math.max(0, (p.clouds.cover - 0.6) / 0.4)) * 0.65;
    const avgL = lum(avgSky);
    avgSky.lerp(_v.set(avgL, avgL, avgL), greyK);

    // haze
    env.haze.value.set(p.haze, 1 / p.hazeHeight, p.hazeTintMix, Math.max(hzL, 1e-3));
    setVec(env.hazeTint, p.hazeTint);

    // water optics: in-scatter scales with the light reaching the sea
    const eDown = lum(lightIrr) * Math.max(sunDir.y, 0) + Math.PI * lum(avgSky);
    // UNDERWATER_GAIN: art-directed lift of the water body's in-scatter (the cutaway reads as murky navy otherwise)
    const gain = p.night ? 1 : UNDERWATER_GAIN;
    const waterLight = Math.max(eDown / 3.0, p.night ? 0.18 : 0.35) * gain;
    const w = p.water;
    setVec(env.waterAbsorb, w.absorb);
    setVec(env.waterKd, w.kd);
    env.waterKd.value.w = 1 / 9;
    env.waterScatter.value.set(w.scatter[0] * w.absorb[0] * waterLight, w.scatter[1] * w.absorb[1] * waterLight, w.scatter[2] * w.absorb[2] * waterLight, causticStrength());
    setVec(env.waterDeep, w.deep, Math.max(waterLight, 0.35 * gain));
    env.waterDeep.value.w = 0.05;
    const smax = Math.max(w.scatter[0], w.scatter[1], w.scatter[2], 1e-4);
    _v.set(w.scatter[0] / smax, w.scatter[1] / smax, w.scatter[2] / smax).lerp(_v2.set(1, 1, 1), 0.3);
    setVec3(env.waterAmbient, _v);
    // refracted sun / moon direction (Snell): cos(e_t) = cos(e) / n
    const ce = Math.cos(deg(p.elevation)) / 1.333;
    const st = Math.sqrt(Math.max(0, 1 - ce * ce));
    const hl = Math.hypot(sunDir.x, sunDir.z) || 1;
    env.refract.value.set((sunDir.x / hl) * ce, st, (sunDir.z / hl) * ce, 0.72);

    // clouds
    const c = p.clouds;
    cloud.cloudA.value.set(c.cover, c.density, c.base, c.thickness);
    cloud.cloudB.value.set(c.layer, c.scale, c.ambient, c.darkness);
    cloud.cloudC.value.z = c.cirrus;
    cloud.cloudC.value.w = c.seed;
    transmittance(coeffs, sunDir, c.base + c.thickness * 0.5, Tcl);
    const kSun = p.light * boost * (1 - 0.75 * overcast) * (p.night ? 0.25 : 1);
    cloud.cloudSun.value.set(
      Tcl.x * c.tint[0] * kSun * p.lightTint[0],
      Tcl.y * c.tint[1] * kSun * p.lightTint[1],
      Tcl.z * c.tint[2] * kSun * p.lightTint[2],
      45000 * Math.pow(0.00075 / Math.max(p.haze, 1e-5), 0.35),
    );
    // sky dome & sea colour (w packs storm/rain surface wetness for envWetness())
    env.seaColor.value.set(
      w.scatter[0] * waterLight * 0.8 + avgSky.x * 0.06,
      w.scatter[1] * waterLight * 0.8 + avgSky.y * 0.06,
      w.scatter[2] * waterLight * 0.8 + avgSky.z * 0.06,
      Math.min(1, p.rain),
    );
    // deck tops see the bright sky + diffused sun; bases see sky + deep marine sea-bounce
    setVec3(cloud.cloudAmb, avgSky, 1.15 + 0.35 * overcast);
    cloud.cloudAmbLow.value.set(
      avgSky.x * 0.34 + env.seaColor.value.x * 0.85,
      avgSky.y * 0.34 + env.seaColor.value.y * 0.85,
      avgSky.z * 0.34 + env.seaColor.value.z * 0.85,
      0,
    );

    sky.sunDisc.value.set(deg(p.discSize), p.disc > 0 ? 1 : 0, p.night ? 1 : 0, 0);
    if (p.night) setVec3(sky.sunDiscColor, lightIrr, 8 * p.disc);
    else setVec3(sky.sunDiscColor, Tsea, 30 * p.disc * Math.pow(lumT, -0.55));
    sky.skyInfo.value.x = p.stars;

    // ocean
    ou.ocean.value.set(p.sea.detail, p.sea.whitecaps, 0, deg(p.discSize));
    ou.ocean2.value.set(305, p.night ? 0.5 : 1, p.glint, p.rain * 0.6);
    const wdir = deg(p.sea.windDir);
    ou.ocean3.value.x = Math.cos(wdir) * (1.2 / 61);
    ou.ocean3.value.y = Math.sin(wdir) * (1.2 / 61);
    // slope variance of the capillary / short gravity waves no pixel resolves (Cox–Munk-like, grows with wind)
    ou.ocean4.value.x = 0.0008 + 0.002 * p.sea.detail * p.sea.detail + 0.004 * p.sea.whitecaps;
    setVec(ou.shallow, w.shallow);
    setVec3(ou.sunLight, lightIrr);
    setVec3(ou.skyIrr, avgSky, Math.PI);
    ou.edgeColor.value.set(avgSky.x * 1.25 + lightIrr.x * 0.035, avgSky.y * 1.25 + lightIrr.y * 0.035, avgSky.z * 1.25 + lightIrr.z * 0.035, 0);

    // hemisphere fill
    hemi.color.setRGB(p.hemiSky[0], p.hemiSky[1], p.hemiSky[2]);
    hemi.groundColor.setRGB(p.hemiGround[0], p.hemiGround[1], p.hemiGround[2]);
    baseHemi = p.hemi;
    hemi.intensity = baseHemi;

    // underwater
    // beams: the sun-lit in-scatter coefficient (direct share of the downwelling light), focused by the waves
    const directShare = (lum(lightIrr) * Math.max(sunDir.y, 0.05)) / Math.max(eDown, 1e-4);
    setVec3(underwater.shaftColor, _v.set(env.waterScatter.value.x, env.waterScatter.value.y, env.waterScatter.value.z), 10.0 * directShare);
    underwater.shaftInfo.value.y = w.shafts;
    underwater.snowColor.value.set(
      w.scatter[0] * waterLight * 2.4 + 0.01 * waterLight,
      w.scatter[1] * waterLight * 2.4 + 0.01 * waterLight,
      w.scatter[2] * waterLight * 2.4 + 0.01 * waterLight,
      0,
    );

    // waves / detail spectrum / foam / weather
    waves.build(p.sea, waveCountFor(quality));
    waves.setTime(time);
    ou.ocean.value.z = waves.maxAmp;
    if (fft) {
      fft.setSea(p.sea);
      ou.fftVar.value.copy(fft.variance);
    }
    foam.whitecaps = p.sea.whitecaps;
    weather.lightning = p.lightning;
    weather.rain.visible = p.rain > 0;
    weather.setDrops(rainDrops());
    weather.rainColor.value.set(avgSky.x * 0.32 * p.rain, avgSky.y * 0.32 * p.rain, avgSky.z * 0.32 * p.rain, 1);
    if (!p.lightning) {
      weather.flash = 0;
      env.hazeTint.value.w = 0;
      cloud.cloudFlash.value.w = 0;
    }

    // IBL source (sky × tint + 2D cloud deck) from the fresh LUT, then the renderer re-captures its IBL
    skyEnv.render(enc, env.haze.value, env.hazeTint.value);
    cloudPass?.invalidate();
    cloudShadowReady = false;
    renderer.updateEnvironmentLighting();
    renderer.flush();
  }

  // ───────────────────────────────────────────── init
  applyQualityToggles();
  applyPreset(current);

  const environment: Environment & EnvironmentExtras = {
    group,
    sun,
    sunDirection: sunDir,
    shader,
    get preset() {
      return current.id;
    },
    get exposure() {
      return current.exposure;
    },
    get bloomStrength() {
      return current.bloom;
    },
    internals: { heightField, waves },

    setViewSize(width: number, height: number) {
      viewW = Math.max(0, Math.round(width));
      viewH = Math.max(0, Math.round(height));
    },

    waitReady() {
      return terrain.flush();
    },

    setPreset(id: EnvPresetId) {
      const p = PRESETS[id];
      if (!p || disposed) return;
      applyPreset(p);
    },

    setQuality(q: QualitySettings) {
      if (disposed) return;
      const waveChange = waveCountFor(q) !== waveCountFor(quality);
      quality = { ...q };
      applyQualityToggles();
      if (waveChange) {
        waves.build(current.sea, waveCountFor(quality));
        ou.ocean.value.z = waves.maxAmp;
        waves.setTime(time);
      }
      renderer.flush();
    },

    update(frame: FrameInfo) {
      if (disposed) return;
      const cam = frame.camera;
      time = frame.time;
      env.sunDir.value.w = time;
      cloud.cloudAmb.value.w = time;
      waves.setTime(time);
      cam.updateMatrixWorld();
      const P = cam.projectionMatrix.elements;
      halfTan = ((1 + Math.abs(P[8])) / P[0]) * 1.06;
      camX = cam.matrixWorld.elements[12];
      camZ = cam.matrixWorld.elements[14];
      const dNear = Math.max(camZ - WORLD.zFront, 8);
      const dFar = Math.max(dNear * 2, Math.min(cam.far * 0.92, 22000));
      const marginX = 4 + 2 * waves.maxAmp;
      const invDStep = (1 / dNear - 1 / dFar) / ocean.spec.rows;
      waves.setGrid(camX, camZ, invDStep, ocean.spec.cols, halfTan, marginX);
      ou.grid.value.set(1 / dNear, 1 / dFar, halfTan, marginX);

      // maps placed now so the env uniform block (uploaded at beginFrame) matches this frame's GPU passes
      heightField.place(camX, WORLD.zFront);
      env.heightRect.value.copy(heightField.rect);
      if (cloudPass) {
        const texel = CLOUD_SHADOW_SIZE / 256;
        const x0 = Math.round((camX - CLOUD_SHADOW_SIZE / 2) / texel) * texel;
        const z0 = -1700;
        cloudPass.shadowRect.set(x0, z0, CLOUD_SHADOW_SIZE, CLOUD_SHADOW_SIZE);
        env.cloudRect.value.set(x0, z0, 1 / CLOUD_SHADOW_SIZE, 1 / CLOUD_SHADOW_SIZE);
        env.waterAmbient.value.w = quality.clouds && cloudShadowReady ? 0.92 * (1 - 0.8 * overcast) : 0;
      }

      // drifting clouds (deterministic in time)
      const c = current.clouds;
      const hd = deg(c.heading);
      cloud.cloudC.value.x = -Math.sin(hd) * c.speed * time;
      cloud.cloudC.value.y = Math.cos(hd) * c.speed * time;

      // sun: the engine fits the shadow cascades to the view; keep the light near the lane for stable precision
      sun.target.position.set(camX, 0, LANE_Z);
      sun.position.copy(sun.target.position).addScaledVector(sunDir, 200);
      sun.updateMatrixWorld();
      sun.target.updateMatrixWorld();

      underwater.cam.value.set(camX, camZ, halfTan, (drawSize(cam)[1] / 2) * P[5]);
      weather.update(time, frame.dt, camX, camZ, halfTan);
      const f = weather.flash;
      cloud.cloudFlash.value.set(weather.flashDir.x, weather.flashDir.y, weather.flashDir.z, f);
      hemi.intensity = baseHemi * (1 + f * 7);
      sun.intensity = baseSun * (1 + f * 0.6);

      foam.advance(frame.dt);
      terrain.update(scene);
    },

    beforeRender(r: Renderer, s: Scene, camera: PerspectiveCamera) {
      if (disposed) return;
      const enc = r.encoder;
      heightField.render(enc);
      fft?.render(enc, time);
      foam.render(enc);
      const dw = drawSize(camera)[0];
      const dh = _size[1];
      if (quality.clouds && cloudPass) {
        cloudPass.render(enc, camera, dw, dh, time, env.haze.value, env.hazeTint.value);
        sky.clouds.value = cloudPass.current.texture;
        sky.skyInfo.value.y = 1;
        ou.tClouds.value = cloudPass.current.texture;
        ou.ocean4.value.w = 1;
        slots.tEnvCloudShadow.value = cloudPass.shadow.texture;
        cloudShadowReady = true;
      } else {
        sky.skyInfo.value.y = 0;
        ou.ocean4.value.w = 0;
      }
      if (quality.reflections && reflection) {
        reflection.render(s, camera, dw, dh, reflFilter);
        ou.tRefl.value = reflection.target.texture;
        ou.reflMatrix.value.copy(reflection.textureMatrix);
        ou.ocean3.value.w = reflection.valid ? 1 : 0;
      } else {
        ou.ocean3.value.w = 0;
      }
    },

    waterHeight(x: number, z: number) {
      return waves.height(x, z);
    },
    waterNormal(x: number, z: number, target: Vector3) {
      return waves.normal(x, z, target);
    },
    seabedHeight(x: number) {
      return seabedHeightAt(x, LANE_Z);
    },
    addFoam(x: number, z: number, radius: number, amount: number) {
      foam.add(x, z, radius, amount);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      group.removeFromParent();
      renderer.setEnvironment(null);
      sky.dispose();
      ocean.dispose();
      heightField.dispose();
      foam.dispose();
      seabed.dispose();
      underwater.dispose();
      weather.dispose();
      skyEnv.dispose();
      atmosphere.dispose();
      textures.dispose();
      cloudPass?.dispose();
      reflection?.dispose();
      fft?.dispose();
      terrain.dispose();
      sun.dispose();
      hemi.dispose();
    },
  };
  return environment;
}
