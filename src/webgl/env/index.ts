/**
 * STEELWAKE environment — sky, clouds, ocean, cutaway water body, seabed, weather and lighting.
 * Everything is procedural (no external assets).
 *
 *   export function createEnvironment(deps: RenderDeps, preset: EnvPresetId): Environment
 *
 * Frame flow (driven by the integration / engine):
 *   update(frame)          — time base for the waves (CPU twin == GPU), grid / shadow fitting, weather.
 *   waterHeight / Normal   — valid for the frame passed to the last update().
 *   beforeRender(r, s, c)  — height field, foam map, volumetric cloud buffer, planar reflection.
 *                            Wire it with engine.onBeforeRender. If the host never calls it, a scene.onBeforeRender
 *                            safety net runs it before the first main-camera render after each update().
 *   main render            — sky dome (far plane), ocean, meniscus, seabed, shafts, particles, rain.
 */
import * as THREE from 'three';
import type { Environment, FrameInfo, QualitySettings, RenderDeps } from '../contracts';
import type { EnvPresetId } from '../../game/ids';
import { WORLD } from '../../game/world';
import { PRESETS, deg, lightDirection, type EnvPresetParams } from './presets';
import { createSharedUniforms } from './shared';
import { WaveSet } from './waves';
import { Atmosphere, coeffsFor, skyRadianceCPU, transmittance } from './atmosphere';
import { createEnvTextures } from './textures';
import { CloudPass, CLOUD_GLSL, createCloudUniforms, createNoise3D } from './clouds';
import { ENV_COMMON_GLSL } from './shared';
import { SkyDome } from './sky';
import { HeightField } from './heightfield';
import { Ocean, gridSpecFor } from './ocean';
import { createPatcher, FOG_SHADER_GLSL } from './patch';
import { Seabed, seabedHeightAt } from './seabed';
import { FoamMap } from './foam';
import { PlanarReflection } from './reflection';
import { Underwater } from './underwater';
import { Weather } from './weather';
import { TerrainSystem } from './terrain';

export { PRESETS } from './presets';

const lum = (v: THREE.Vector3) => 0.2126 * v.x + 0.7152 * v.y + 0.0722 * v.z;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _size = new THREE.Vector2();
const _corner = new THREE.Vector3();
const _xL = new THREE.Vector3();
const _yL = new THREE.Vector3();
const _zL = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** Lane coordinate used for seabedHeight(x) (middle of the battle lane). */
const LANE_Z = (WORLD.laneMinZ + WORLD.laneMaxZ) / 2;

function waveCountFor(q: QualitySettings): number {
  return q.level === 'low' ? 6 : q.level === 'medium' ? 9 : 12;
}

function cloudConfigFor(q: QualitySettings): { scale: number; steps: number; bands: number } {
  switch (q.level) {
    case 'ultra':
      return { scale: 0.5, steps: 56, bands: 2 };
    case 'high':
      return { scale: 0.5, steps: 44, bands: 3 };
    default:
      return { scale: 0.35, steps: 24, bands: 4 };
  }
}

export function createEnvironment(deps: RenderDeps, preset: EnvPresetId): Environment {
  const renderer = deps.renderer;
  const scene = deps.scene;
  let quality: QualitySettings = { ...deps.quality };
  const lowSpec = quality.level === 'low';

  // ───────────────────────────────────────────── shared state
  const shared = createSharedUniforms();
  shared.uEnvZFront.value = WORLD.zFront;
  const sharedRec = shared as unknown as Record<string, THREE.IUniform>;
  const cloud = createCloudUniforms();
  const textures = createEnvTextures(renderer, lowSpec);
  cloud.uWeather.value = textures.weather;
  shared.uEnvCaustics.value = textures.caustics;
  const atmosphere = new Atmosphere();
  shared.uEnvSkyLUT.value = atmosphere.texture;
  const waves = new WaveSet();

  // ───────────────────────────────────────────── scene objects
  const group = new THREE.Group();
  group.name = 'environment';
  const sky = new SkyDome(shared, cloud);
  const ocean = new Ocean(shared, cloud, waves, gridSpecFor(quality.oceanDetail));
  const ou = ocean.material.uniforms;
  ou.uNormalTex.value = textures.waterNormal;
  ou.uFoamTex.value = textures.foam;
  const heightField = new HeightField(waves, shared, false);
  const foam = new FoamMap(waves, lowSpec);
  ou.uFoamMap.value = foam.target.texture;
  (ou.uFoamRect.value as THREE.Vector4).copy(foam.rect);
  // far landmasses: geometry refined per quality, skyline baked for the sea's non-planar reflections
  const terrain = new TerrainSystem(0, LANE_Z);
  ou.uSkyline.value = terrain.skyline;
  ou.uSkylineC.value = terrain.skylineInfo;
  const patch = createPatcher(shared, (o) => terrain.note(o));
  const seabed = new Seabed({ lowSpec, sand: textures.sand, sandNormal: textures.sandNormal });
  for (const m of seabed.materials) patch(m);
  const underwater = new Underwater(shared, lowSpec ? 700 : 2000);
  const weather = new Weather(shared, 3200);

  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.name = 'env.sun';
  sun.shadow.camera.near = 0.5;
  sun.shadow.camera.far = 600;
  const hemi = new THREE.HemisphereLight(0xffffff, 0x223344, 0.3);
  hemi.name = 'env.hemi';
  group.add(sky.mesh, ocean.mesh, ocean.edge, seabed.group, underwater.group, weather.group, sun, sun.target, hemi);
  scene.add(group);
  scene.background = null;

  // environment-map scene (sky only, sea colour below the horizon)
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(sky.mesh.geometry, sky.material);
  envSky.frustumCulled = false;
  envScene.add(envSky);
  let envTarget: THREE.WebGLRenderTarget | null = null;

  // optional subsystems (created lazily)
  let noise3D: THREE.WebGL3DRenderTarget | null = null;
  let cloudPass: CloudPass | null = null;
  let reflection: PlanarReflection | null = null;

  // ───────────────────────────────────────────── preset-derived state
  let current: EnvPresetParams = PRESETS[preset] ?? PRESETS.golden;
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightIrr = new THREE.Vector3(3, 3, 3);
  let baseSun = 3;
  let baseHemi = 0.3;
  const avgSky = new THREE.Vector3();
  let time = 0;
  let camX = 0;
  let camZ = 150;
  let halfTan = 0.6;
  let disposed = false;
  // beforeRender bookkeeping for the scene-hook safety net (installed at the end)
  let frameNo = 0;
  let preparedFrame = -1;
  let preparing = false;
  let autoPrepare = true;

  function setVec(u: { value: THREE.Vector3 }, rgb: readonly number[], k = 1): void {
    u.value.set(rgb[0] * k, rgb[1] * k, rgb[2] * k);
  }

  function rainDrops(): number {
    if (current.rain <= 0) return 0;
    return Math.round(Math.min(3200, quality.particleBudget * 0.35) * current.rain);
  }

  function applyQualityToggles(): void {
    const q = quality;
    // shadows
    sun.castShadow = q.shadows;
    if (sun.shadow.mapSize.x !== q.shadowMapSize) {
      sun.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
    }
    // clouds
    if (q.clouds && !cloudPass) {
      noise3D = createNoise3D(renderer, q.level === 'medium' ? 64 : 128);
      cloud.uNoise3D.value = noise3D.texture as unknown as THREE.Data3DTexture;
      cloudPass = new CloudPass(sharedRec, cloud, ENV_COMMON_GLSL, CLOUD_GLSL);
    }
    if (cloudPass) {
      const c = cloudConfigFor(q);
      cloudPass.configure(c.scale, c.steps, c.bands);
    }
    if (!q.clouds) {
      sky.material.uniforms.uCloudMode.value = 0;
      ou.uCloudMode.value = 0;
    }
    // reflections
    if (q.reflections && !reflection) reflection = new PlanarReflection();
    if (!q.reflections) ou.uReflStrength.value = 0;
    // distant terrain relief octaves (pixel-footprint faded; fewer on small GPUs)
    shared.uEnvTerrain.value.x = q.level === 'low' ? 4 : q.level === 'medium' ? 5 : q.level === 'high' ? 7 : 8;
    // distant terrain mesh refinement: target edge length (world units) of the subdivided landmasses
    terrain.setDetail(q.level === 'low' ? Infinity : q.level === 'medium' ? 20 : q.level === 'high' ? 10 : 7);
    // rough-sea reflection taps along elevation (vertical-streak filtering)
    (ou.uOcean4.value as THREE.Vector4).y = q.level === 'low' ? 2 : q.level === 'medium' ? 3 : q.level === 'high' ? 4 : 5;
    // underwater effects
    underwater.group.visible = q.underwaterFx;
    shared.uEnvCausticParams.value.x = q.underwaterFx ? current.water.caustics : 0;
    underwater.setSnowCount(Math.round(Math.min(2000, q.particleBudget * 0.18)));
    // ocean density / waves
    ocean.setSpec(gridSpecFor(q.oceanDetail));
    weather.setDrops(rainDrops());
  }

  function bakeEnvMap(): void {
    const su = sky.material.uniforms;
    su.uEnvPass.value = 1;
    const flash = shared.uEnvFlash.value;
    shared.uEnvFlash.value = 0;
    const prevTarget = renderer.getRenderTarget();
    const rt = pmrem.fromScene(envScene, 0, 0.1, 100, { size: 256 });
    renderer.setRenderTarget(prevTarget);
    su.uEnvPass.value = 0;
    shared.uEnvFlash.value = flash;
    envTarget?.dispose();
    envTarget = rt;
    scene.environment = rt.texture;
  }

  function applyPreset(p: EnvPresetParams): void {
    current = p;
    lightDirection(p, sunDir);
    shared.uEnvSunDir.value.copy(sunDir);
    const coeffs = coeffsFor(p);

    // direct light: atmospheric transmittance, normalised so low suns stay usable
    const Tsea = transmittance(coeffs, sunDir, 120, new THREE.Vector3());
    const lumT = Math.max(lum(Tsea), 0.02);
    const boost = Math.pow(lumT, -0.6);
    lightIrr.copy(Tsea).multiplyScalar(p.light * boost);
    lightIrr.x *= p.lightTint[0];
    lightIrr.y *= p.lightTint[1];
    lightIrr.z *= p.lightTint[2];
    // closed cloud decks: little direct beam survives (soft shadows); the light arrives diffusely instead
    const overcast = Math.min(1, Math.max(0, (p.clouds.cover - 0.85) / 0.13));
    const direct = 1 - 0.85 * overcast;
    const lightClear = lum(lightIrr);
    lightIrr.multiplyScalar(direct);
    baseSun = Math.max(lum(lightIrr), 1e-4);
    sun.color.setRGB(lightIrr.x / baseSun, lightIrr.y / baseSun, lightIrr.z / baseSun, THREE.LinearSRGBColorSpace);
    sun.intensity = baseSun;

    // sky radiance scale (CPU twin of the LUT) and the average clear-sky radiance → ambient terms
    const sunE = new THREE.Vector3(p.skyTint[0], p.skyTint[1], p.skyTint[2]).multiplyScalar(p.light * p.sky * Math.pow(lumT, -0.3));
    const glow = new THREE.Vector3(p.glow[0], p.glow[1], p.glow[2]);
    avgSky.set(0, 0, 0);
    let n = 0;
    const tmp = new THREE.Vector3();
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
    // (∫ L cosθ dΩ = 2.85·Lz; ×2 matches the base radiance the volumetric deck actually renders)
    const eClear = lightClear * Math.max(sunDir.y, 0.05) + Math.PI * lum(avgSky);
    const tDiff = 0.72 - 0.5 * p.clouds.darkness;
    const ovL = ((eClear * tDiff) / 1.45) * (p.night ? 0.6 : 1);
    const ovCol = new THREE.Vector3(p.hazeTint[0], p.hazeTint[1], p.hazeTint[2]).lerp(_v2.set(1, 1, 1), 0.55);
    ovCol.multiplyScalar(ovL / Math.max(lum(ovCol), 1e-4));
    atmosphere.bake(renderer, coeffs, sunDir, sunE, p.multi, glow, overcast, ovCol, p.night ? 0.8 : 0);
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
    shared.uEnvHaze.value.set(p.haze, 1 / p.hazeHeight, p.hazeTintMix, Math.max(hzL, 1e-3));
    setVec(shared.uEnvHazeTint, p.hazeTint);

    // water optics: in-scatter scales with the light reaching the sea
    const eDown = lum(lightIrr) * Math.max(sunDir.y, 0) + Math.PI * lum(avgSky);
    const waterLight = Math.max(eDown / 3.0, p.night ? 0.18 : 0.35);
    const w = p.water;
    setVec(shared.uEnvWaterAbsorb, w.absorb);
    setVec(shared.uEnvWaterKd, w.kd);
    shared.uEnvWaterScatter.value.set(w.scatter[0] * w.absorb[0], w.scatter[1] * w.absorb[1], w.scatter[2] * w.absorb[2]).multiplyScalar(waterLight);
    setVec(shared.uEnvWaterDeep, w.deep, Math.max(waterLight, 0.35));
    const smax = Math.max(w.scatter[0], w.scatter[1], w.scatter[2], 1e-4);
    shared.uEnvWaterAmbient.value.set(w.scatter[0] / smax, w.scatter[1] / smax, w.scatter[2] / smax).lerp(_v.set(1, 1, 1), 0.3);
    // refracted sun / moon direction (Snell): cos(e_t) = cos(e) / n
    const ce = Math.cos(deg(p.elevation)) / 1.333;
    const st = Math.sqrt(Math.max(0, 1 - ce * ce));
    const hl = Math.hypot(sunDir.x, sunDir.z) || 1;
    shared.uEnvRefract.value.set((sunDir.x / hl) * ce, st, (sunDir.z / hl) * ce, 0.72);
    shared.uEnvCausticParams.value.set(quality.underwaterFx ? w.caustics : 0, 1 / 9, 0, 0.05);

    // clouds
    const c = p.clouds;
    cloud.uCloudA.value.set(c.cover, c.density, c.base, c.thickness);
    cloud.uCloudB.value.set(c.layer, c.scale, c.ambient, c.darkness);
    cloud.uCloudC.value.z = c.cirrus;
    cloud.uCloudFade.value = 45000 * Math.pow(0.00075 / Math.max(p.haze, 1e-5), 0.35);
    cloud.uCloudC.value.w = c.seed;
    const Tcl = transmittance(coeffs, sunDir, c.base + c.thickness * 0.5, new THREE.Vector3());
    cloud.uCloudSun.value.set(Tcl.x * c.tint[0], Tcl.y * c.tint[1], Tcl.z * c.tint[2]).multiplyScalar(p.light * boost * (1 - 0.75 * overcast) * (p.night ? 0.25 : 1));
    cloud.uCloudSun.value.x *= p.lightTint[0];
    cloud.uCloudSun.value.y *= p.lightTint[1];
    cloud.uCloudSun.value.z *= p.lightTint[2];
    // deck tops see the bright sky + diffused sun; bases see the dark sea
    cloud.uCloudAmb.value.copy(avgSky).multiplyScalar(1.15 + 0.35 * overcast);
    cloud.uCloudAmbLow.value.copy(avgSky).multiplyScalar(0.42);

    // sky dome
    const su = sky.material.uniforms;
    (su.uSunDisc.value as THREE.Vector4).set(deg(p.discSize), p.disc > 0 ? 1 : 0, p.night ? 1 : 0, 0);
    if (p.night) {
      (su.uSunDiscColor.value as THREE.Vector3).copy(lightIrr).multiplyScalar(8 * p.disc);
    } else {
      (su.uSunDiscColor.value as THREE.Vector3).copy(Tsea).multiplyScalar(30 * p.disc * Math.pow(lumT, -0.55));
    }
    su.uStars.value = p.stars;
    (su.uSeaColor.value as THREE.Vector3)
      .set(w.scatter[0], w.scatter[1], w.scatter[2])
      .multiplyScalar(waterLight * 0.8)
      .addScaledVector(avgSky, 0.06);

    // ocean
    (ou.uOcean.value as THREE.Vector4).set(p.sea.detail, p.sea.whitecaps, 0, deg(p.discSize));
    (ou.uOcean2.value as THREE.Vector4).set(305, p.night ? 0.5 : 1, p.glint, p.rain * 0.6);
    const wdir = deg(p.sea.windDir);
    (ou.uOcean3.value as THREE.Vector4).set(Math.cos(wdir) * (1.2 / 61), Math.sin(wdir) * (1.2 / 61), 0, 0);
    // slope variance of the capillary / short gravity waves no pixel resolves (Cox–Munk-like, grows with wind)
    (ou.uOcean4.value as THREE.Vector4).x = 0.0008 + 0.002 * p.sea.detail * p.sea.detail + 0.004 * p.sea.whitecaps;
    setVec(ou.uShallow, w.shallow);
    (ou.uSunLight.value as THREE.Vector3).copy(lightIrr);
    (ou.uSunRadiance.value as THREE.Vector3).copy(lightIrr);
    (ou.uSkyIrr.value as THREE.Vector3).copy(avgSky).multiplyScalar(Math.PI);
    (ocean.edgeMaterial.uniforms.uEdgeColor.value as THREE.Vector3).copy(avgSky).multiplyScalar(1.25).addScaledVector(lightIrr, 0.035);

    // hemisphere fill
    hemi.color.setRGB(p.hemiSky[0], p.hemiSky[1], p.hemiSky[2], THREE.LinearSRGBColorSpace);
    hemi.groundColor.setRGB(p.hemiGround[0], p.hemiGround[1], p.hemiGround[2], THREE.LinearSRGBColorSpace);
    baseHemi = p.hemi;
    hemi.intensity = baseHemi;

    // underwater
    const su2 = underwater.shaftMaterial.uniforms;
    const shaftLight = lum(lightIrr) * Math.max(sunDir.y, 0.05);
    (su2.uShaftColor.value as THREE.Vector3)
      .set(w.scatter[0] / smax, w.scatter[1] / smax, w.scatter[2] / smax)
      .lerp(_v.set(1, 1, 1), 0.25)
      .multiplyScalar(0.06 * shaftLight + 0.004);
    const rx = shared.uEnvRefract.value;
    (su2.uSlant.value as THREE.Vector2).set(rx.x / Math.max(rx.y, 0.2), w.shafts);
    (underwater.snowMaterial.uniforms.uSnowColor.value as THREE.Vector3)
      .set(w.scatter[0], w.scatter[1], w.scatter[2])
      .multiplyScalar(waterLight * 2.4)
      .addScaledVector(_v2.set(1, 1, 1), 0.01 * waterLight);

    // waves / foam / weather
    waves.build(p.sea, waveCountFor(quality));
    (ou.uOcean.value as THREE.Vector4).z = waves.maxAmp;
    foam.whitecaps = p.sea.whitecaps;
    weather.lightning = p.lightning;
    weather.rain.visible = p.rain > 0;
    weather.setDrops(rainDrops());
    (weather.rainMaterial.uniforms.uRainColor.value as THREE.Vector3).copy(avgSky).multiplyScalar(0.32 * p.rain);
    if (!p.lightning) {
      weather.flash = 0;
      shared.uEnvFlash.value = 0;
    }

    cloudPass?.invalidate();
    bakeEnvMap();
  }

  // ───────────────────────────────────────────── shadow fitting
  function fitShadow(camera: THREE.PerspectiveCamera): void {
    if (!sun.castShadow) return;
    _zL.copy(sunDir).normalize();
    _xL.crossVectors(UP, _zL);
    if (_xL.lengthSq() < 1e-6) _xL.set(1, 0, 0);
    _xL.normalize();
    _yL.crossVectors(_zL, _xL).normalize();
    const zMin = -46;
    const zMax = WORLD.zFront + 3;
    const yMin = -26;
    const yMax = 70;
    const P = camera.projectionMatrix.elements;
    const tanX = (1 + Math.abs(P[8])) / P[0];
    const cz = camera.matrixWorld.elements[14];
    const cx = camera.matrixWorld.elements[12];
    const w = tanX * Math.max(cz - zMin, 20) + 14;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? cx + w : cx - w, i & 2 ? yMax : yMin, i & 4 ? zMax : zMin);
      const a = _corner.dot(_xL);
      const b = _corner.dot(_yL);
      const c = _corner.dot(_zL);
      minX = Math.min(minX, a);
      maxX = Math.max(maxX, a);
      minY = Math.min(minY, b);
      maxY = Math.max(maxY, b);
      minZ = Math.min(minZ, c);
      maxZ = Math.max(maxZ, c);
    }
    // quantised extents (stable texel size while panning), texel-snapped centre
    const q = 16;
    const hw = Math.ceil((maxX - minX) / 2 / q) * q;
    const hh = Math.ceil((maxY - minY) / 2 / q) * q;
    const size = sun.shadow.mapSize.x;
    const tx = (2 * hw) / size;
    const ty = (2 * hh) / size;
    const ccx = Math.round((minX + maxX) / 2 / tx) * tx;
    const ccy = Math.round((minY + maxY) / 2 / ty) * ty;
    const lift = 40;
    const range = maxZ - minZ + lift + 10;
    _v.copy(_xL).multiplyScalar(ccx).addScaledVector(_yL, ccy).addScaledVector(_zL, maxZ + lift);
    sun.position.copy(_v);
    sun.target.position.copy(_v).sub(_zL);
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    const sc = sun.shadow.camera;
    if (sc.left !== -hw || sc.top !== hh || sc.far !== range) {
      sc.left = -hw;
      sc.right = hw;
      sc.top = hh;
      sc.bottom = -hh;
      sc.near = 1;
      sc.far = range;
      sc.updateProjectionMatrix();
    }
    const texel = Math.max(tx, ty);
    sun.shadow.normalBias = texel * 0.75;
    sun.shadow.bias = -(texel * 0.35) / range;
  }

  // ───────────────────────────────────────────── init
  applyQualityToggles();
  applyPreset(current);

  /** Per-frame render-target work: height field, foam map, volumetric cloud buffer, planar reflection. */
  function prepare(r: THREE.WebGLRenderer, s: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    if (disposed || preparing) return;
    preparedFrame = frameNo;
    preparing = true;
    try {
      terrain.update();
      camera.updateMatrixWorld();
      const cx = camera.matrixWorld.elements[12];
      heightField.render(r, cx, WORLD.zFront);
      foam.render(r);
      r.getDrawingBufferSize(_size);
      const su = sky.material.uniforms;
      if (quality.clouds && cloudPass) {
        cloudPass.render(r, camera, time);
        su.uCloudTex.value = cloudPass.target.texture;
        su.uCloudMode.value = 1;
        (su.uDrawSize.value as THREE.Vector2).set(_size.x, _size.y);
        ou.uCloudTex.value = cloudPass.target.texture;
        ou.uCloudMode.value = 1;
      } else {
        su.uCloudMode.value = 0;
        ou.uCloudMode.value = 0;
      }
      if (quality.reflections && reflection) {
        const hidden: THREE.Object3D[] = [sky.mesh, ocean.mesh, ocean.edge, seabed.group, underwater.group, weather.group];
        reflection.render(
          r,
          s,
          camera,
          hidden,
          () => {
            shared.uEnvReflPass.value = 1;
          },
          () => {
            shared.uEnvReflPass.value = 0;
          },
        );
        ou.uReflTex.value = reflection.target.texture;
        ou.uReflDepth.value = reflection.target.depthTexture;
        (ou.uReflMatrix.value as THREE.Matrix4).copy(reflection.textureMatrix);
        (ou.uReflInv.value as THREE.Matrix4).copy(reflection.inverseMatrix);
        ou.uReflStrength.value = 1;
      } else {
        ou.uReflStrength.value = 0;
      }
    } finally {
      preparing = false;
    }
  }

  // Safety net for hosts that never call env.beforeRender (the contract asks for it once per frame, before the
  // main render): WebGLRenderer.render invokes scene.onBeforeRender before it pushes any render state, which is
  // equivalent to calling beforeRender right before the render. It fires for the first render of the main camera
  // after each update(); the reflection pass's own scene render is skipped by the re-entrancy guard, and the first
  // explicit beforeRender call retires it for good, so a correctly wired host pays nothing.
  const prevSceneHook = scene.onBeforeRender;
  const sceneHook: THREE.Scene['onBeforeRender'] = (r, s, c, g, m, grp) => {
    prevSceneHook.call(scene, r, s, c, g, m, grp);
    if (autoPrepare && !disposed && !preparing && c === deps.camera && preparedFrame !== frameNo) prepare(r, scene, deps.camera);
  };

  const env: Environment = {
    group,
    sun,
    sunDirection: sunDir,
    get preset() {
      return current.id;
    },
    get exposure() {
      return current.exposure;
    },
    get bloomStrength() {
      return current.bloom;
    },
    get envMap() {
      return envTarget ? envTarget.texture : null;
    },
    fogShader: { uniforms: sharedRec, glsl: FOG_SHADER_GLSL },

    setPreset(id: EnvPresetId) {
      const p = PRESETS[id];
      if (!p || disposed) return;
      applyPreset(p);
    },

    setQuality(q: QualitySettings) {
      const waveChange = waveCountFor(q) !== waveCountFor(quality);
      quality = { ...q };
      applyQualityToggles();
      if (waveChange) {
        waves.build(current.sea, waveCountFor(quality));
        (ou.uOcean.value as THREE.Vector4).z = waves.maxAmp;
        waves.setTime(time);
      }
      shared.uEnvCausticParams.value.x = q.underwaterFx ? current.water.caustics : 0;
    },

    update(frame: FrameInfo) {
      const cam = frame.camera;
      frameNo++;
      time = frame.time;
      shared.uEnvTime.value = time;
      waves.setTime(time);
      cam.updateMatrixWorld();
      const P = cam.projectionMatrix.elements;
      halfTan = ((1 + Math.abs(P[8])) / P[0]) * 1.06;
      camX = cam.matrixWorld.elements[12];
      camZ = cam.matrixWorld.elements[14];
      const dNear = Math.max(camZ - WORLD.zFront, 8);
      const dFar = Math.max(dNear * 2, Math.min(cam.far * 0.92, 22000));
      const marginX = 4 + 2 * waves.maxAmp;
      const rows = ocean.spec.rows;
      const invDStep = (1 / dNear - 1 / dFar) / rows;
      waves.setGrid(camX, camZ, invDStep, ocean.spec.cols, halfTan, marginX);
      ocean.gridUniform.value.set(1 / dNear, 1 / dFar, halfTan, marginX);

      // drifting clouds (deterministic in time)
      const c = current.clouds;
      const hd = deg(c.heading);
      cloud.uCloudC.value.x = -Math.sin(hd) * c.speed * time;
      cloud.uCloudC.value.y = Math.cos(hd) * c.speed * time;

      fitShadow(cam);

      renderer.getDrawingBufferSize(_size);
      underwater.cam.value.set(camX, camZ, halfTan);
      underwater.px.value = (_size.y / 2) * P[5];
      weather.res.value.set(_size.x, _size.y);
      weather.update(time, frame.dt, camX, camZ, halfTan);
      const f = weather.flash;
      cloud.uCloudFlash.value.set(weather.flashDir.x, weather.flashDir.y, weather.flashDir.z, f);
      hemi.intensity = baseHemi * (1 + f * 7);
      sun.intensity = baseSun * (1 + f * 0.6);

      foam.advance(frame.dt);
    },

    beforeRender(r: THREE.WebGLRenderer, s: THREE.Scene, camera: THREE.PerspectiveCamera) {
      autoPrepare = false; // the host drives it: the scene-hook safety net retires
      prepare(r, s, camera);
    },

    waterHeight(x: number, z: number) {
      return waves.height(x, z);
    },
    waterNormal(x: number, z: number, target: THREE.Vector3) {
      return waves.normal(x, z, target);
    },
    seabedHeight(x: number) {
      return seabedHeightAt(x, LANE_Z);
    },
    addFoam(x: number, z: number, radius: number, amount: number) {
      foam.add(x, z, radius, amount);
    },
    patchMaterial<T extends THREE.Material>(m: T): T {
      return patch(m);
    },

    waitReady() {
      return terrain.flush();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.removeFromParent();
      if (scene.environment === envTarget?.texture) scene.environment = null;
      envTarget?.dispose();
      envTarget = null;
      pmrem.dispose();
      sky.dispose();
      ocean.dispose();
      heightField.dispose();
      foam.dispose();
      seabed.dispose();
      underwater.dispose();
      weather.dispose();
      atmosphere.dispose();
      textures.dispose();
      cloudPass?.dispose();
      noise3D?.dispose();
      reflection?.dispose();
      terrain.dispose();
      sun.shadow.map?.dispose();
      sun.dispose();
      hemi.dispose();
      // unhook the safety net (if something wrapped it since, it stays inert: `disposed` short-circuits it)
      if (scene.onBeforeRender === sceneHook) scene.onBeforeRender = prevSceneHook;
    },
  };
  scene.onBeforeRender = sceneHook;
  return env;
}
