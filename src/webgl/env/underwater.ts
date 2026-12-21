/**
 * Cheap volumetric-looking underwater effects behind the cutaway plane:
 *  - light shafts: a few stacked camera-wide curtains (one draw call) carrying a slanted, slowly
 *    shifting shaft pattern that follows the refracted sun direction, fading with depth and absorbed
 *    along the view path (envFogTransmit), clipped at the live water surface;
 *  - particulates: drifting marine snow (points), brighter near the surface, wrapped around the camera.
 */
import * as THREE from 'three';
import { ENV_COMMON_GLSL, type SharedUniforms } from './shared';
import { rng } from './waves';

const LAYERS = [9.5, 5.5, 1.0, -4.5, -11, -19, -29];

const SHAFT_VERT = /* glsl */ `
attribute float aLayer;
uniform vec3 uCam;      // camera x, z, halfTan
varying vec3 vWorld;
varying float vLayer;
void main() {
  float d = max(uCam.y - aLayer, 5.0);
  float hw = d * uCam.z * 1.15 + 20.0;
  vec3 wp = vec3(uCam.x + position.x * hw, mix(1.2, -48.0, position.y), aLayer);
  vWorld = wp;
  vLayer = aLayer;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;
const SHAFT_FRAG = /* glsl */ `
varying vec3 vWorld;
varying float vLayer;
uniform vec3 uShaftColor;
uniform vec2 uSlant;     // dx/dy of the light travel direction in the X–Y plane, strength
${ENV_COMMON_GLSL}
float h11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float n1(float x) {
  float i = floor(x); float f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(h11(i), h11(i + 1.0), f);
}
void main() {
  float eta = envWaterHeight(vWorld.xz);
  float depth = eta - vWorld.y;
  if (depth <= 0.0) discard;
  float x = vWorld.x - vWorld.y * uSlant.x + vLayer * 7.31;
  float t = uEnvTime;
  float s = 0.0;
  s += pow(n1(x * 0.11 + t * 0.045), 5.0) * 1.0;
  s += pow(n1(x * 0.27 - t * 0.07 + 13.0), 7.0) * 0.8;
  s += pow(n1(x * 0.6 + t * 0.11 + 41.0), 9.0) * 0.5;
  float flick = 0.75 + 0.25 * n1(x * 0.05 + t * 0.3);
  float fade = exp(-depth * 0.055) * smoothstep(0.0, 2.5, depth);
  float layerFade = 0.55 + 0.45 * smoothstep(-30.0, 6.0, vLayer);
  vec3 c = uShaftColor * s * flick * fade * layerFade * uSlant.y;
  c = envFogTransmit(c, vWorld);
  gl_FragColor = vec4(c, 1.0);
}
`;

const SNOW_VERT = /* glsl */ `
uniform float uEnvTime;
uniform float uEnvZFront;
attribute vec4 aSeed;
uniform vec3 uCam;      // camera x, z, halfTan
uniform float uPx;      // projection scale (pixels per unit at distance 1)
varying vec3 vWorld;
varying float vA;
void main() {
  float t = uEnvTime;
  float z = uEnvZFront - 0.6 - aSeed.z * 46.0;
  float d = max(uCam.y - z, 5.0);
  float W = d * uCam.z * 2.3 + 30.0;
  float x = uCam.x + (fract(aSeed.x + t * 0.0021 * (0.5 + aSeed.w) - uCam.x / W) - 0.5) * W;
  float y = -0.6 - fract(aSeed.y + t * 0.0025 * (0.6 + aSeed.w)) * 44.0;
  x += sin(t * 0.3 + aSeed.w * 30.0) * 0.4;
  vec3 wp = vec3(x, y, z);
  vWorld = wp;
  vA = 0.35 + 0.65 * aSeed.w;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  gl_PointSize = clamp(uPx * (0.07 + 0.09 * aSeed.w) / -mv.z, 1.0, 4.0);
  gl_Position = projectionMatrix * mv;
}
`;
const SNOW_FRAG = /* glsl */ `
varying vec3 vWorld;
varying float vA;
uniform vec3 uSnowColor;
${ENV_COMMON_GLSL}
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r = dot(c, c);
  if (r > 1.0) discard;
  float eta = envWaterHeight(vWorld.xz);
  float depth = eta - vWorld.y;
  if (depth <= 0.2) discard;
  float a = (1.0 - r) * vA * exp(-depth * 0.05);
  vec3 col = envFogTransmit(uSnowColor * a, vWorld);
  gl_FragColor = vec4(col, 1.0);
}
`;

export class Underwater {
  readonly group = new THREE.Group();
  readonly shaftMaterial: THREE.ShaderMaterial;
  readonly snowMaterial: THREE.ShaderMaterial;
  private readonly snowGeo: THREE.BufferGeometry;
  private readonly shaftGeo: THREE.BufferGeometry;
  readonly cam = { value: new THREE.Vector3() };
  readonly px = { value: 600 };

  constructor(shared: SharedUniforms, snowCount: number) {
    this.group.name = 'env.underwater';
    const shared_ = shared as unknown as Record<string, THREE.IUniform>;
    // shafts: stacked curtains
    const segX = 1;
    const positions: number[] = [];
    const layers: number[] = [];
    const index: number[] = [];
    let base = 0;
    for (const z of LAYERS) {
      for (let j = 0; j <= 1; j++) {
        for (let i = 0; i <= segX; i++) {
          positions.push((i / segX) * 2 - 1, j, 0);
          layers.push(z);
        }
      }
      index.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      base += 4;
    }
    this.shaftGeo = new THREE.BufferGeometry();
    this.shaftGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.shaftGeo.setAttribute('aLayer', new THREE.Float32BufferAttribute(layers, 1));
    this.shaftGeo.setIndex(index);
    this.shaftGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.shaftMaterial = new THREE.ShaderMaterial({
      name: 'env.shafts',
      vertexShader: SHAFT_VERT,
      fragmentShader: SHAFT_FRAG,
      uniforms: {
        ...shared_,
        uCam: this.cam,
        uShaftColor: { value: new THREE.Vector3(0.1, 0.2, 0.22) },
        uSlant: { value: new THREE.Vector2(0.3, 1) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const shafts = new THREE.Mesh(this.shaftGeo, this.shaftMaterial);
    shafts.name = 'env.shafts';
    shafts.frustumCulled = false;
    shafts.renderOrder = 5;
    this.group.add(shafts);

    // marine snow
    this.snowGeo = new THREE.BufferGeometry();
    const r = rng(777);
    const seeds = new Float32Array(snowCount * 4);
    for (let i = 0; i < snowCount * 4; i++) seeds[i] = r();
    this.snowGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(snowCount * 3), 3));
    this.snowGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    this.snowGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.snowMaterial = new THREE.ShaderMaterial({
      name: 'env.snow',
      vertexShader: SNOW_VERT,
      fragmentShader: SNOW_FRAG,
      uniforms: {
        ...shared_,
        uCam: this.cam,
        uPx: this.px,
        uSnowColor: { value: new THREE.Vector3(0.3, 0.4, 0.42) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const snow = new THREE.Points(this.snowGeo, this.snowMaterial);
    snow.name = 'env.snow';
    snow.frustumCulled = false;
    snow.renderOrder = 6;
    this.group.add(snow);
  }

  setSnowCount(n: number): void {
    this.snowGeo.setDrawRange(0, Math.min(n, this.snowGeo.getAttribute('aSeed').count));
  }

  dispose(): void {
    this.shaftGeo.dispose();
    this.snowGeo.dispose();
    this.shaftMaterial.dispose();
    this.snowMaterial.dispose();
  }
}
