/**
 * Clouds.
 *  - CloudPass: volumetric ray-marched cloud slab (weather-map coverage + tiling 3D Perlin–Worley noise,
 *    sun light march with multiple-scattering octaves, dual-lobe phase, powder, height-graded ambient,
 *    aerial perspective) rendered into a reduced-resolution screen-space buffer. Because the game camera
 *    never rotates and clouds drift slowly, the buffer is refreshed in interleaved row bands over a few
 *    frames (full refresh when the projection changes).
 *  - CLOUD_GLSL: uniforms + a cheap 2D cloud layer (envCloud2D) used by the PMREM bake, low quality and
 *    for reflection directions outside the buffer.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

export function createCloudUniforms() {
  return {
    uWeather: { value: null as THREE.Texture | null },
    uNoise3D: { value: null as THREE.Data3DTexture | null },
    /** cover, density, base (m), thickness (m) */
    uCloudA: { value: new THREE.Vector4(0.4, 1, 1500, 1500) },
    /** layer (0 cumulus..1 stratus), scale, ambient, darkness */
    uCloudB: { value: new THREE.Vector4(0, 1, 1, 0.5) },
    /** wind offset x, z (m), cirrus amount, seed */
    uCloudC: { value: new THREE.Vector4(0, 0, 0, 0) },
    /** sun light reaching the clouds (irradiance colour) */
    uCloudSun: { value: new THREE.Vector3(3, 3, 3) },
    /** ambient sky light at the top / bottom of the layer */
    uCloudAmb: { value: new THREE.Vector3(0.6, 0.7, 0.9) },
    uCloudAmbLow: { value: new THREE.Vector3(0.3, 0.33, 0.4) },
    /** lightning: xyz direction of the bolt, w: intensity */
    uCloudFlash: { value: new THREE.Vector4(0, 0.2, -1, 0) },
    /** aerial-perspective distance (m) over which clouds dissolve into the horizon haze */
    uCloudFade: { value: 55000 },
  };
}
export type CloudUniforms = ReturnType<typeof createCloudUniforms>;

/** Requires ENV_COMMON_GLSL (uEnvSunDir, envSkyColor). */
export const CLOUD_GLSL = /* glsl */ `
uniform sampler2D uWeather;
uniform vec4 uCloudA;
uniform vec4 uCloudB;
uniform vec4 uCloudC;
uniform vec3 uCloudSun;
uniform vec3 uCloudAmb;
uniform vec3 uCloudAmbLow;
uniform vec4 uCloudFlash;
uniform float uCloudFade;

#define CL_R 6360000.0
float clShell(vec3 dir, float h) {
  // distance from a viewer at sea level to the sphere of radius R + h
  float b = CL_R * dir.y;
  return -b + sqrt(b * b + (2.0 * CL_R + h) * h);
}
float clHG(float mu, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
}
float clRemap(float v, float a, float b, float c, float d) {
  return c + (v - a) / max(b - a, 1e-4) * (d - c);
}
/**
 * x: coverage 0..1 (fraction of sky ≈ uCloudA.x), y: cell field (for deck undulation). lod: weather-map
 * mip (pre-filtered coverage for wide footprints, e.g. reflections off a rough sea).
 */
vec2 clCoverageL(vec2 xz, float lod) {
  vec2 uv = (xz + uCloudC.xy) / (26000.0 * uCloudB.y) + uCloudC.w * 0.173;
  vec4 w = textureLod(uWeather, uv, lod);
  vec4 w2 = textureLod(uWeather, uv * 3.3 + 0.41, lod + 1.7);
  float raw = w.r * 0.45 + w.g * 0.42 + w2.g * 0.08 + w2.b * 0.05;
  float c = uCloudA.x;
  float th = 0.66 - 0.34 * c - smoothstep(0.92, 1.0, c) * 0.2;
  // a wide ramp: the density model erodes cells progressively toward their rim (rounded, noise-shaped flanks)
  return vec2(smoothstep(th - 0.05, th + 0.17 + 0.02 * uCloudB.x, raw), w.g);
}
vec2 clCoverage(vec2 xz) { return clCoverageL(xz, 0.0); }

/**
 * Cheap single-layer clouds: premultiplied colour + transmittance. spread: angular radius (rad) of the
 * direction cone to average over (0 for a single ray): selects a pre-filtered weather-map mip.
 */
vec4 envCloud2DL(vec3 dir, float spread) {
  if (dir.y <= 0.002 || uCloudA.x <= 0.001) return vec4(0.0, 0.0, 0.0, 1.0);
  float hMid = uCloudA.z + uCloudA.w * 0.45;
  float t = clShell(dir, hMid);
  vec2 xz = dir.xz * t;
  // footprint on the layer (stretched along the view by 1/sin(elevation)) in weather-map texels
  float lod = 0.0;
  if (spread > 0.0) {
    float texelW = 26000.0 * uCloudB.y / float(textureSize(uWeather, 0).x);
    lod = log2(max(t * spread / max(dir.y, 0.06) / texelW, 1.0));
  }
  float d = clCoverageL(xz, lod).x;
  // self shadowing toward the sun (projected offset in the layer)
  vec2 so = uEnvSunDir.xz / max(uEnvSunDir.y, 0.08);
  float ds = clCoverageL(xz + so * (uCloudA.w * 0.35), lod).x;
  float slant = 1.0 / max(dir.y, 0.12);
  float od = d * uCloudA.y * (2.5 + 2.0 * uCloudB.x) * mix(1.0, slant, 0.35);
  float T = exp(-od);
  float mu = dot(dir, uEnvSunDir);
  float phase = mix(clHG(mu, 0.7), clHG(mu, -0.2), 0.4) * 4.0 * 3.14159265;
  float shade = exp(-ds * uCloudA.y * 3.0) * 0.8 + 0.2;
  vec3 amb = mix(uCloudAmbLow, uCloudAmb, 0.65 - 0.35 * d) * uCloudB.z * (1.0 - uCloudB.w * d * 0.6);
  vec3 col = uCloudSun * (0.16 * shade * phase + 0.06) + amb;
  // high cirrus veil
  float cirrus = 0.0;
  if (uCloudC.z > 0.0) {
    float tc = clShell(dir, 8500.0);
    vec2 cuv = (dir.xz * tc + uCloudC.xy * 2.5) / 60000.0 + 0.31;
    float c = texture2D(uWeather, cuv).a;
    float c2 = texture2D(uWeather, cuv * 2.3 + 0.2).a;
    cirrus = smoothstep(0.52, 0.85, c * 0.7 + c2 * 0.3) * uCloudC.z;
  }
  float fade = exp(-t / uCloudFade) * smoothstep(0.0, 0.03, dir.y);
  vec3 cirCol = (uCloudSun * (0.08 * phase + 0.05) + uCloudAmb * 0.9) * cirrus * 0.35;
  float a = (1.0 - T) * fade;
  float ac = cirrus * 0.35 * smoothstep(0.0, 0.06, dir.y);
  vec3 rgb = col * (1.0 - T) * fade;
  rgb = rgb + cirCol * smoothstep(0.0, 0.06, dir.y) * (1.0 - a);
  return vec4(rgb, (1.0 - a) * (1.0 - ac));
}
vec4 envCloud2D(vec3 dir) { return envCloud2DL(dir, 0.0); }
`;

// ─────────────────────────────────────────────────────────────── 3D noise volume

const NOISE3D_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform float uZ;
vec3 h33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float pworley3(vec3 p, float per) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  float d = 9.0;
  for (int z = -1; z <= 1; z++)
    for (int y = -1; y <= 1; y++)
      for (int x = -1; x <= 1; x++) {
        vec3 o = vec3(float(x), float(y), float(z));
        vec3 r = o + h33(mod(i + o, per)) - f;
        d = min(d, dot(r, r));
      }
  return 1.0 - sqrt(d);
}
vec3 pgrad3(vec3 c, float per) { return normalize(h33(mod(c, per)) * 2.0 - 1.0 + 1e-4); }
float pperlin3(vec3 p, float per) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = dot(pgrad3(i, per), f);
  float n100 = dot(pgrad3(i + vec3(1, 0, 0), per), f - vec3(1, 0, 0));
  float n010 = dot(pgrad3(i + vec3(0, 1, 0), per), f - vec3(0, 1, 0));
  float n110 = dot(pgrad3(i + vec3(1, 1, 0), per), f - vec3(1, 1, 0));
  float n001 = dot(pgrad3(i + vec3(0, 0, 1), per), f - vec3(0, 0, 1));
  float n101 = dot(pgrad3(i + vec3(1, 0, 1), per), f - vec3(1, 0, 1));
  float n011 = dot(pgrad3(i + vec3(0, 1, 1), per), f - vec3(0, 1, 1));
  float n111 = dot(pgrad3(i + vec3(1, 1, 1), per), f - vec3(1, 1, 1));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}
void main() {
  vec3 p = vec3(vUv, uZ);
  float pf = 0.0;
  float amp = 0.5;
  float per = 4.0;
  float norm = 0.0;
  for (int i = 0; i < 4; i++) {
    pf += amp * pperlin3(p * per, per);
    norm += amp;
    amp *= 0.5;
    per *= 2.0;
  }
  pf = pf / norm * 0.5 + 0.5;
  float w1 = pworley3(p * 4.0, 4.0);
  float w2 = pworley3(p * 8.0, 8.0);
  float w3 = pworley3(p * 16.0, 16.0);
  float w4 = pworley3(p * 32.0, 32.0);
  float wf = w1 * 0.625 + w2 * 0.25 + w3 * 0.125;
  // Perlin–Worley: Perlin remapped by the Worley FBM (billowy, connected)
  float pw = clamp((pf - (wf - 1.0)) / (1.0 - (wf - 1.0)), 0.0, 1.0);
  pw = clamp((pw - 0.35) / 0.65, 0.0, 1.0);
  gl_FragColor = vec4(pw, w2 * 0.625 + w3 * 0.25 + w4 * 0.125, w3, w4);
}
`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export function createNoise3D(renderer: THREE.WebGLRenderer, size: number): THREE.WebGL3DRenderTarget {
  const rt = new THREE.WebGL3DRenderTarget(size, size, size, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  rt.texture.wrapS = rt.texture.wrapT = rt.texture.wrapR = THREE.RepeatWrapping;
  rt.texture.name = 'env.cloudNoise3D';
  const mat = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: NOISE3D_FRAG,
    uniforms: { uZ: { value: 0 } },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(mat);
  const prev = renderer.getRenderTarget();
  for (let z = 0; z < size; z++) {
    mat.uniforms.uZ.value = (z + 0.5) / size;
    renderer.setRenderTarget(rt, z);
    quad.render(renderer);
  }
  renderer.setRenderTarget(prev);
  quad.dispose();
  mat.dispose();
  return rt;
}

// ─────────────────────────────────────────────────────────────── volumetric pass

const MARCH_FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;
varying vec2 vUv;
uniform sampler3D uNoise3D;
uniform mat4 uProjInv;
uniform mat4 uCamWorld;
uniform float uSteps;
uniform float uTimeC;
uniform vec2 uBufSize;
#include <envcommon>
#include <cloudcommon>

// colH (out): normalised height of the cloud column above the sample × coverage (→ diffuse occlusion)
//
// Density model (Schneider-style): the 3D Perlin–Worley noise SHAPES the cloud everywhere and the weather-map
// coverage ERODES it (remap(shape · profile, 1 − coverage, 1) · coverage). The previous model extruded the
// 2D coverage map with a height profile and only let the noise nibble at the edges: inside covered areas the
// density saturated at 1, so cells rendered as solid columns with vertical walls and flat lids at the slab
// top — seen side-on from sea level they read as soft rectangles with straight vertical / horizontal edges.
float clDensityC(vec3 p, float hf, float lod, out float colH) {
  colH = 0.0;
  vec2 cv = clCoverage(p.xz);
  float cov = cv.x;
  if (cov <= 0.002) return 0.0;
  float layer = uCloudB.x;
  // stratiform decks: undulating base, thickness following the cell field (dark thick rolls, lighter seams);
  // cumulus: domed tops whose height follows coverage and the cell field (never one flat lid)
  float h = clamp(hf - (0.5 - cv.y) * 0.22 * layer, 0.0, 1.0);
  float topH = mix(0.2 + 0.8 * cov * (0.5 + 0.5 * cv.y), 0.16 + 0.84 * cv.y * cv.y, layer);
  colH = max(topH - h, 0.0) * cov;
  // rounded base, anvil-free dome toward the top
  float prof = smoothstep(0.0, mix(0.1, 0.14, layer), h) * (1.0 - smoothstep(topH * mix(0.3, 0.62, layer), topH, h));
  if (prof <= 0.002) return 0.0;
  vec3 q = (p + vec3(uCloudC.x, 0.0, uCloudC.y) * 1.15 + vec3(0.0, uTimeC * 0.4, 0.0)) / (4200.0 * uCloudB.y);
  vec4 n = texture(uNoise3D, q);
  float shape = clamp(clRemap(n.r, -(1.0 - n.g), 1.0, 0.0, 1.0), 0.0, 1.0);
  // decks keep a continuous (patchy) sheet; cumulus may break up completely
  shape = mix(shape, 0.45 + 0.55 * shape, layer);
  float base = shape * prof;
  float d = clamp(clRemap(base, 1.0 - cov, 1.0, 0.0, 1.0), 0.0, 1.0) * cov;
  if (lod < 0.5 && d > 0.0 && d < 0.45) {
    // fine erosion of the wispy edges (skipped for far / light samples): billowy at the top, wispy at the base
    vec4 n2 = texture(uNoise3D, q * 4.7 + 0.17);
    float hfreq = mix(n2.g, 1.0 - n2.g, clamp(h * 4.0, 0.0, 1.0));
    d = clamp(clRemap(d, hfreq * 0.32, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return d;
}
float clDensity(vec3 p, float hf, float lod) {
  float c;
  return clDensityC(p, hf, lod, c);
}

void main() {
  // world direction for this buffer texel
  vec4 vp = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(vp.xyz / vp.w);
  vec3 dir = normalize(mat3(uCamWorld) * vd);
  if (dir.y < -0.002 || uCloudA.x <= 0.001) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  float yb = uCloudA.z;
  float yt = uCloudA.z + uCloudA.w;
  float t0 = clShell(dir, yb);
  float tMaxV = uCloudFade * 3.2;
  if (t0 > tMaxV) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  float t1 = min(min(clShell(dir, yt), t0 + 30000.0), tMaxV);
  float steps = uSteps;
  float seg = t1 - t0;
  // white-noise start jitter (integer hash; uncorrelated, so the composite's tent filter averages it out —
  // ordered / gradient-noise patterns alias against the upsampling into visible stripes)
  uvec2 fc = uvec2(gl_FragCoord.xy);
  uint hh = fc.x * 1973u + fc.y * 9277u + 26699u;
  hh = (hh ^ 61u) ^ (hh >> 16u);
  hh *= 9u;
  hh = hh ^ (hh >> 4u);
  hh *= 0x27d4eb2du;
  hh = hh ^ (hh >> 15u);
  float jit = float(hh) * (1.0 / 4294967296.0);
  vec3 sun = uEnvSunDir;
  float mu = dot(dir, sun);
  // multiple-scattering octaves (a = b = 0.5): forward + back lobes, softened per octave
  float ph0 = mix(clHG(mu, 0.8), clHG(mu, -0.25), 0.3);
  float ph1 = mix(clHG(mu, 0.4), clHG(mu, -0.12), 0.3);
  float ph2 = mix(clHG(mu, 0.2), clHG(mu, -0.06), 0.3);
  float sigmaS = uCloudA.y * 0.006;
  vec3 L = vec3(0.0);
  float T = 1.0;
  float tw = 0.0;
  float ww = 0.0;
  float lod = smoothstep(16000.0, 36000.0, t0);
  float lightStep = mix(55.0, 140.0, uCloudB.x) * (1.0 + lod * 2.0);
  vec3 flashDir = normalize(uCloudFlash.xyz);
  // non-uniform steps: denser where the ray enters the slab
  for (int i = 0; i < 64; i++) {
    if (float(i) >= steps) break;
    float u0 = (float(i) + jit) / steps;
    float u1 = (float(i) + 1.0 + jit) / steps;
    float t = t0 + seg * u0 * u0;
    float dt = seg * (u1 * u1 - u0 * u0);
    vec3 p = dir * t;
    p.y = length(vec3(p.x, p.y + CL_R, p.z)) - CL_R;
    float hf = clamp((p.y - yb) / max(yt - yb, 1.0), 0.0, 1.0);
    float colH;
    float d = clDensityC(p, hf, lod, colH);
    if (d > 0.003) {
      float sig = d * sigmaS;
      // light march toward the sun: 3 samples (near, mid, far)
      float od = 0.0;
      vec3 lp = p + sun * lightStep;
      od += clDensity(lp, clamp((lp.y - yb) / (yt - yb), 0.0, 1.0), 1.0) * lightStep;
      lp = p + sun * (lightStep * 3.5);
      od += clDensity(lp, clamp((lp.y - yb) / (yt - yb), 0.0, 1.0), 1.0) * lightStep * 3.0;
      lp = p + sun * (lightStep * 9.0);
      od += clDensity(lp, clamp((lp.y - yb) / (yt - yb), 0.0, 1.0), 1.0) * lightStep * 7.0;
      lp = p + sun * (lightStep * 21.0);
      od += clDensity(lp, clamp((lp.y - yb) / (yt - yb), 0.0, 1.0), 1.0) * lightStep * 13.0;
      float tau = od * sigmaS;
      float beer = exp(-tau) * ph0 + 0.5 * exp(-tau * 0.5) * ph1 + 0.25 * exp(-tau * 0.25) * ph2;
      // powder: dark edges where little light has been in-scattered yet (seen away from the sun)
      float powder = 1.0 - exp(-d * 6.0);
      beer *= mix(1.0, powder, 0.7 * (1.0 - clamp(mu * 0.6 + 0.4, 0.0, 1.0)));
      // sky light from above, diffusely transmitted through the column overhead (two-stream estimate):
      // thick cells get dark bases, thin seams stay light; plus bounce light from the sea below
      float colOD = sigmaS * colH * (yt - yb) * 0.55;
      float T2 = 1.0 / (1.0 + (0.1 + 0.35 * uCloudB.w) * colOD);
      vec3 amb = (uCloudAmb * T2 + uCloudAmbLow * mix(0.55, 0.25, uCloudB.w) * (1.0 - T2 * 0.5)) * uCloudB.z;
      // sunlight that diffuses through the column beyond the scattering octaves
      amb += uCloudSun * max(sun.y, 0.0) * T2 * 0.12;
      vec3 S = uCloudSun * beer * 4.0 * 3.14159265 * 0.5 + amb;
      // lightning lights the cloud from inside around the bolt direction
      S += uCloudFlash.w * vec3(0.7, 0.75, 1.0) * 6.0 * pow(max(dot(dir, flashDir), 0.0), 40.0);
      float Ts = exp(-sig * dt);
      // energy-conserving integration of the in-scattered light over the step
      L += T * S * (1.0 - Ts);
      tw += t * T * (1.0 - Ts);
      ww += T * (1.0 - Ts);
      T *= Ts;
      if (T < 0.01) break;
    }
  }
  float tm = ww > 1e-4 ? tw / ww : t0;
  // aerial perspective: distant clouds dissolve into the horizon haze (same colour as the sky / fog)
  float fade = exp(-tm / uCloudFade) * smoothstep(-0.002, 0.03, dir.y);
  vec3 hz = envSkyColor(dir) * envHorizonTint(dir);
  L = mix(hz * (1.0 - T), L, fade);
  float a = 1.0 - T;
  // cirrus veil (2D, very high)
  vec4 cir = vec4(0.0, 0.0, 0.0, 1.0);
  if (uCloudC.z > 0.0) {
    float tc = clShell(dir, 8500.0);
    vec2 cuv = (dir.xz * tc + uCloudC.xy * 2.5) / 60000.0 + 0.31;
    float c = texture2D(uWeather, cuv).a;
    float c2 = texture2D(uWeather, cuv * 2.3 + 0.2).a;
    float cv = smoothstep(0.52, 0.85, c * 0.7 + c2 * 0.3) * uCloudC.z * smoothstep(0.0, 0.06, dir.y);
    float phase = mix(clHG(mu, 0.7), clHG(mu, -0.2), 0.4) * 4.0 * 3.14159265;
    cir.rgb = (uCloudSun * (0.08 * phase + 0.05) + uCloudAmb * 0.9) * cv * 0.35;
    cir.a = 1.0 - cv * 0.35;
  }
  // cirrus sits behind the cumulus layer
  vec3 rgb = L + cir.rgb * (1.0 - a);
  gl_FragColor = vec4(rgb, (1.0 - a) * cir.a);
}
`;

export class CloudPass {
  readonly target: THREE.WebGLRenderTarget;
  private readonly quad: FullScreenQuad;
  readonly material: THREE.ShaderMaterial;
  private readonly lastProj = new THREE.Matrix4();
  private readonly lastRot = new THREE.Matrix4();
  private lastTime = -1e9;
  private band = 0;
  private bands = 3;
  private scale = 0.5;
  private dirty = true;

  constructor(shared: Record<string, THREE.IUniform>, cloud: CloudUniforms, commonGlsl: string, cloudGlsl: string) {
    this.target = new THREE.WebGLRenderTarget(4, 4, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: true,
    });
    this.target.texture.name = 'env.clouds';
    this.material = new THREE.ShaderMaterial({
      name: 'env.cloudMarch',
      vertexShader: VERT,
      fragmentShader: MARCH_FRAG.replace('#include <envcommon>', commonGlsl).replace('#include <cloudcommon>', cloudGlsl),
      uniforms: {
        ...shared,
        ...cloud,
        uProjInv: { value: new THREE.Matrix4() },
        uCamWorld: { value: new THREE.Matrix4() },
        uSteps: { value: 36 },
        uTimeC: { value: 0 },
        uBufSize: { value: new THREE.Vector2(1, 1) },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  configure(scale: number, steps: number, bands: number): void {
    this.scale = scale;
    this.material.uniforms.uSteps.value = steps;
    this.bands = Math.max(1, bands);
    this.dirty = true;
  }

  invalidate(): void {
    this.dirty = true;
  }

  /** Render (part of) the cloud buffer for the camera. `full` forces a complete refresh. */
  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, time: number, full = false): void {
    const size = renderer.getDrawingBufferSize(_v2);
    const w = Math.max(16, Math.round(size.x * this.scale));
    const h = Math.max(16, Math.round(size.y * this.scale));
    if (this.target.width !== w || this.target.height !== h) {
      this.target.setSize(w, h);
      this.dirty = true;
    }
    // projection changes, rotations larger than a fraction of a buffer texel (the handheld camera sway is
    // far below that) and time jumps (captures fast-forwarding the battle, resumed tabs) invalidate the
    // whole buffer; otherwise only one interleaved band is refreshed per frame
    _rot.extractRotation(camera.matrixWorld);
    const texelAngle = (2 * Math.atan(1 / Math.max(camera.projectionMatrix.elements[5], 1e-6))) / h;
    const maxAngle = 0.35 * texelAngle;
    if (!_eq(this.lastProj, camera.projectionMatrix) || _angle(this.lastRot, _rot) > maxAngle || Math.abs(time - this.lastTime) > 0.25) {
      this.lastProj.copy(camera.projectionMatrix);
      this.lastRot.copy(_rot);
      this.dirty = true;
    }
    this.lastTime = time;
    const u = this.material.uniforms;
    u.uProjInv.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(_rot);
    u.uTimeC.value = time;
    u.uBufSize.value.set(w, h);
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    if (this.dirty || full || this.bands <= 1) {
      this.quad.render(renderer);
      this.dirty = false;
      this.band = 0;
    } else {
      // refresh one horizontal band per frame
      const bh = Math.ceil(h / this.bands);
      const y0 = this.band * bh;
      this.target.scissorTest = true;
      this.target.scissor.set(0, y0, w, Math.min(bh, h - y0));
      renderer.setRenderTarget(this.target);
      this.quad.render(renderer);
      this.target.scissorTest = false;
      this.band = (this.band + 1) % this.bands;
    }
    renderer.setRenderTarget(prev);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

const _v2 = new THREE.Vector2();
const _rot = new THREE.Matrix4();
/** Largest angle (rad) between the corresponding basis vectors of two rotation matrices. */
function _angle(a: THREE.Matrix4, b: THREE.Matrix4): number {
  const x = a.elements;
  const y = b.elements;
  let c = 1;
  for (let k = 0; k < 3; k++) {
    const o = k * 4;
    c = Math.min(c, x[o] * y[o] + x[o + 1] * y[o + 1] + x[o + 2] * y[o + 2]);
  }
  return Math.acos(Math.min(1, Math.max(-1, c)));
}
function _eq(a: THREE.Matrix4, b: THREE.Matrix4): boolean {
  const x = a.elements;
  const y = b.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6) return false;
  return true;
}
