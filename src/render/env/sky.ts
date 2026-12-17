/**
 * Sky dome: a camera-attached full-screen triangle drawn at the far plane after the opaque scene
 * (only uncovered pixels are shaded). Composites the baked atmosphere LUT, the HDR sun disc (limb
 * darkened, reddened by the atmosphere), the moon (phase, maria, glow), stable procedural stars,
 * the volumetric cloud buffer (or the 2D layer), and lightning. With uEnvPass = 1 it renders the
 * environment-map version (no sun disc, 2D clouds, sea colour below the horizon) for the PMREM bake.
 */
import * as THREE from 'three';
import { ENV_COMMON_GLSL, type SharedUniforms } from './shared';
import { CLOUD_GLSL, type CloudUniforms } from './clouds';

const VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vec2 ndc = position.xy;
  vec3 vd = vec3((ndc.x + projectionMatrix[2][0]) / projectionMatrix[0][0],
                 (ndc.y + projectionMatrix[2][1]) / projectionMatrix[1][1], -1.0);
  vDir = transpose(mat3(viewMatrix)) * vd;
  gl_Position = vec4(ndc, 1.0, 1.0);
}
`;

const FRAG = /* glsl */ `
varying vec3 vDir;
uniform sampler2D uCloudTex;
uniform float uCloudMode;
uniform vec2 uDrawSize;
uniform vec4 uSunDisc;      // x: angular radius (rad), y: enable, z: night (moon), w: unused
uniform vec3 uSunDiscColor; // HDR radiance at the disc centre
uniform float uStars;
uniform float uEnvPass;
uniform vec3 uSeaColor;
${ENV_COMMON_GLSL}
${CLOUD_GLSL}

float h13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = h13(vec3(i, 1.0));
  float b = h13(vec3(i + vec2(1.0, 0.0), 1.0));
  float c = h13(vec3(i + vec2(0.0, 1.0), 1.0));
  float d = h13(vec3(i + vec2(1.0, 1.0), 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

vec3 starField(vec3 dir, float px) {
  vec3 col = vec3(0.0);
  for (int layer = 0; layer < 2; layer++) {
    float density = layer == 0 ? 170.0 : 340.0;
    vec3 p = dir * density;
    vec3 cell = floor(p);
    float h = h13(cell + float(layer) * 17.0);
    float thr = layer == 0 ? 0.93 : 0.86;
    if (h > thr) {
      vec3 sp = cell + vec3(h13(cell + 1.7), h13(cell + 3.1), h13(cell + 5.3)) * 0.8 + 0.1;
      vec3 sd = normalize(sp);
      float ang = length(dir - sd);
      float sigma = max(px * 0.75, 1e-5);
      float m = pow((h - thr) / (1.0 - thr), layer == 0 ? 3.0 : 5.0);
      float b = exp(-ang * ang / (sigma * sigma)) * m * (layer == 0 ? 1.6 : 0.6);
      float tw = 0.85 + 0.15 * sin(uEnvTime * (2.0 + h * 7.0) + h * 40.0);
      vec3 tint = mix(vec3(0.75, 0.83, 1.0), vec3(1.0, 0.86, 0.68), h13(cell + 9.1));
      col += tint * b * tw;
    }
  }
  return col;
}

void main() {
  vec3 dir = normalize(vDir);
  vec3 col = envSkyColor(dir) * envHorizonTint(dir);
  float px = length(fwidth(dir));
  if (uEnvPass > 0.5 && dir.y < 0.0) {
    // environment map: the sea below the horizon (dim reflection of the horizon + water body)
    float k = clamp(-dir.y * 3.0, 0.0, 1.0);
    vec3 hz = envSkyColor(vec3(dir.x, 0.0, dir.z)) * envHorizonTint(vec3(dir.x, 0.0, dir.z));
    gl_FragColor = vec4(mix(hz * 0.55, uSeaColor, k), 1.0);
    return;
  }
  // night extras (behind clouds)
  vec3 night = vec3(0.0);
  float elev = dir.y;
  if (uStars > 0.0 && elev > 0.0) {
    float ext = smoothstep(0.0, 0.18, elev);
    night += starField(dir, px) * uStars * ext * 0.08;
  }
  // sun / moon disc
  vec3 disc = vec3(0.0);
  vec3 sd = uEnvSunDir;
  float ang = length(dir - sd);
  float R = uSunDisc.x;
  if (uSunDisc.y > 0.5 && uEnvPass < 0.5) {
    float r = ang / R;
    float aa = max(px / R, 0.02) * 1.2;
    float inside = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
    if (uSunDisc.z < 0.5) {
      float mu = sqrt(max(0.0, 1.0 - min(r * r, 1.0)));
      float limb = 1.0 - 0.55 * (1.0 - mu) - 0.15 * (1.0 - mu * mu);
      disc = uSunDiscColor * limb * inside;
      // small bright aureole for bloom
      disc += uSunDiscColor * 0.012 * exp(-max(r - 1.0, 0.0) * 1.6) * (1.0 - inside);
    } else {
      // moon: sphere shading with phase, maria, soft glow
      vec3 up = abs(sd.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      vec3 tx = normalize(cross(up, sd));
      vec3 ty = cross(sd, tx);
      vec2 q = vec2(dot(dir - sd, tx), dot(dir - sd, ty)) / R;
      float rr = dot(q, q);
      if (rr < 1.0) {
        vec3 n = vec3(q, sqrt(1.0 - rr));
        vec3 lightDir = normalize(vec3(-0.62, 0.22, 0.75));
        float lam = clamp(dot(n, lightDir) * 1.1 + 0.05, 0.0, 1.0);
        float mar = vnoise(q * 2.3 + 4.1) * 0.6 + vnoise(q * 5.1 + 1.3) * 0.3 + vnoise(q * 11.0) * 0.1;
        float albedo = mix(0.62, 1.0, smoothstep(0.38, 0.62, mar));
        float crater = smoothstep(0.75, 0.95, vnoise(q * 17.0 + 7.0)) * 0.15;
        disc = uSunDiscColor * lam * (albedo - crater) * inside;
      }
      float glow = exp(-ang / (R * 2.2)) * 0.06 + exp(-ang / (R * 9.0)) * 0.012;
      disc += uSunDiscColor * glow;
    }
  }
  // clouds
  vec4 cl;
  if (uCloudMode > 0.5 && uEnvPass < 0.5) {
    // 4-tap tent over the reduced-resolution buffer: hides the march dither and the upsampling steps
    vec2 uv = gl_FragCoord.xy / uDrawSize;
    vec2 ts = 0.75 / vec2(textureSize(uCloudTex, 0));
    cl = 0.25 * (textureLod(uCloudTex, uv + ts, 0.0) + textureLod(uCloudTex, uv - ts, 0.0)
               + textureLod(uCloudTex, uv + vec2(ts.x, -ts.y), 0.0) + textureLod(uCloudTex, uv + vec2(-ts.x, ts.y), 0.0));
  } else {
    cl = envCloud2D(dir);
  }
  col = (col + night + disc) * cl.a + cl.rgb;
  // lightning: whole-sky flicker + glow around the bolt
  if (uEnvFlash > 0.0) {
    float g = pow(max(dot(dir, normalize(uCloudFlash.xyz)), 0.0), 18.0);
    col += uEnvFlash * vec3(0.6, 0.66, 0.85) * (0.35 + 2.5 * g * (1.0 - cl.a * 0.6));
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

export class SkyDome {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;

  constructor(shared: SharedUniforms, cloud: CloudUniforms) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.material = new THREE.ShaderMaterial({
      name: 'env.sky',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        ...(shared as unknown as Record<string, THREE.IUniform>),
        ...(cloud as unknown as Record<string, THREE.IUniform>),
        uCloudTex: { value: null },
        uCloudMode: { value: 0 },
        uDrawSize: { value: new THREE.Vector2(1, 1) },
        uSunDisc: { value: new THREE.Vector4(0.006, 1, 0, 0) },
        uSunDiscColor: { value: new THREE.Vector3(50, 45, 40) },
        uStars: { value: 0 },
        uEnvPass: { value: 0 },
        uSeaColor: { value: new THREE.Vector3(0.02, 0.05, 0.08) },
      },
      depthWrite: false,
      depthTest: true,
      depthFunc: THREE.LessEqualDepth,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'env.sky';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1_000_000;
    this.mesh.matrixAutoUpdate = false;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
