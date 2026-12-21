/**
 * GLSL for the analytic GPU particle pools.
 *
 * Every particle is one instance of a 4-vertex quad. Its whole life is described by the spawn attributes
 * (8 × vec4, see ParticlePool) and evaluated in closed form in the vertex shader:
 *   position: x(t) = x0 + (v0 − a/k)(1 − e^{−kt})/k + (a/k)·t     (linear drag k, constant accel a incl. wind·k)
 *   size:     s(t) = mix(s0, s1, 1 − (1 − t)^grow)                    (fast-then-slow expansion)
 *   rotation: r(t) = r0 + spin·(1 − e^{−kt})/k                         (spin slows with drag)
 *   emission: E(t) = E0·e^{−cool·age}                                  (fire temperature / glow intensity)
 * No CPU work per particle per frame.
 *
 * Lighting (LIT particles) is evaluated per vertex into sprite-space vectors and per fragment with the
 * atlas normal: wrapped sun diffuse with thickness self-shadowing, forward scattering (silver lining when
 * back-lit), image-based + hemisphere ambient (scene.environment sampled at max roughness, the same
 * convolution PBR materials use), and the six pooled flash lights. Fire uses a blackbody ramp with HDR
 * intensity. The environment's envFog() is applied per fragment as transmittance + in-scatter (affine
 * decomposition), so premultiplied smoke gets haze / underwater absorption and additive glows only lose
 * energy (they never add fog colour on their quad).
 */
import { ATLAS_GRID } from './atlas';

/** Particle flags (bit field stored in a float attribute). */
export const PF = {
  /** Velocity-aligned, stretched by speed (sparks, droplets, streaks). */
  STRETCH: 1,
  /** Lies flat in the XZ plane (rings / foam on the water). */
  HORIZONTAL: 2,
  /** Receives sun / ambient / flash lighting (normal-mapped). */
  LIT: 4,
  /** Hidden below the local water surface. */
  ABOVE: 8,
  /** Hidden above the local water surface. */
  BELOW: 16,
  /** Blackbody emission from temperature (emit = Kelvin) × atlas aux. */
  FIRE: 32,
  /** Water shading: sun glint + translucency (spray, columns, mist). */
  WATER: 64,
  /** Oriented along velocity, anchored at its base (muzzle cones). */
  ALIGN: 128,
  /** Ignores wind. */
  NOWIND: 256,
  /** Air bubble shading (rim + highlight). */
  BUBBLE: 512,
  /** Unlit emissive: colour × emit × shape (glows, sparks, rings). */
  EMISSIVE: 1024,
} as const;

export const MAX_FLASH = 6;

const COMMON = /* glsl */ `
#define PF_STRETCH 1
#define PF_HORIZONTAL 2
#define PF_LIT 4
#define PF_ABOVE 8
#define PF_BELOW 16
#define PF_FIRE 32
#define PF_WATER 64
#define PF_ALIGN 128
#define PF_NOWIND 256
#define PF_BUBBLE 512
#define PF_EMISSIVE 1024
#define FX_PI 3.14159265
`;

export const PARTICLE_VERT = /* glsl */ `
${COMMON}
attribute vec4 a0; // pos.xyz, birth
attribute vec4 a1; // vel.xyz, life
attribute vec4 a2; // acc.xyz, drag
attribute vec4 a3; // size0, size1, rot0, spin
attribute vec4 a4; // rgb, opacity
attribute vec4 a5; // frame, flags, emit, cool
attribute vec4 a6; // grow, fadeIn, erode, aspect
attribute vec4 a7; // fadeOut, stretch, wobble, wobbleFreq

uniform float uTime;
uniform vec3 uWind;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHemiSky;
uniform vec3 uHemiGround;
uniform samplerCube uEnvMap;
uniform float uEnvMaxLod;
uniform float uEnvIntensity;
uniform mat3 uEnvRot;
uniform vec4 uFlashPos[${MAX_FLASH}];
uniform vec3 uFlashCol[${MAX_FLASH}];
uniform vec3 uWaterKd;
uniform vec3 uWaterTint;

varying vec4 vUv;      // atlas uv, local corner
varying vec3 vWorld;
varying vec4 vColor;   // rgb, alpha multiplier
varying vec3 vMisc;    // emission (K or intensity), erosion threshold, life fraction
flat varying int vFlags;
varying vec3 vSunCol;
varying vec3 vSunS;    // sun direction in sprite space
varying vec3 vUpS;     // world up in sprite space
varying vec3 vAmbUp;
varying vec3 vAmbDn;

void main() {
  float age = uTime - a0.w;
  float life = a1.w;
  float t = age / max(life, 1e-4);
  vFlags = int(a5.y + 0.5);
  if (t < 0.0 || t >= 1.0 || life <= 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vColor = vec4(0.0);
    return;
  }
  int fl = vFlags;
  float k = a2.w;
  vec3 acc = a2.xyz;
  if ((fl & PF_NOWIND) == 0) acc += uWind * k;
  vec3 pos;
  vec3 vel;
  float g;
  if (k > 1e-3) {
    float e = exp(-k * age);
    g = (1.0 - e) / k;
    vec3 term = acc / k;
    pos = a0.xyz + (a1.xyz - term) * g + term * age;
    vel = (a1.xyz - term) * e + term;
  } else {
    g = age;
    pos = a0.xyz + a1.xyz * age + 0.5 * acc * age * age;
    vel = a1.xyz + acc * age;
  }
  // wobble (bubbles, embers): sideways oscillation in the view plane
  if (a7.z > 0.0) {
    float ph = age * a7.w + a3.z * 7.0;
    pos.x += a7.z * sin(ph);
    pos.z += a7.z * 0.6 * cos(ph * 1.3);
  }
  float size = mix(a3.x, a3.y, 1.0 - pow(max(1.0 - t, 0.0), a6.x));
  float rot = a3.z + a3.w * g;

  // fades: fade-in fraction, fade-out from a7.x to the end, erosion grows with life
  float fin = a6.y > 0.0 ? smoothstep(0.0, a6.y, t) : 1.0;
  float fout = 1.0 - smoothstep(a7.x, 1.0, t);
  float erodeT = a6.z * smoothstep(0.0, 1.0, t);

  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camB = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec3 X;
  vec3 Y;
  vec3 Z;
  vec2 ext = vec2(size, size * a6.w);
  vec3 center = pos;
  if ((fl & (PF_STRETCH | PF_ALIGN)) != 0) {
    vec3 vv = mat3(viewMatrix) * vel;
    float l2 = length(vv.xy);
    vec2 dir = l2 > 1e-5 ? vv.xy / l2 : vec2(1.0, 0.0);
    X = camR * dir.x + camU * dir.y;
    Y = -camR * dir.y + camU * dir.x;
    Z = camB;
    if ((fl & PF_STRETCH) != 0) {
      float halfLen = size + 0.5 * l2 * a7.y;
      ext = vec2(halfLen, size * a6.w);
      center = pos - X * (halfLen - size);
    } else {
      center = pos + X * size * 0.85;
    }
  } else if ((fl & PF_HORIZONTAL) != 0) {
    float cr = cos(rot);
    float sr = sin(rot);
    X = vec3(cr, 0.0, sr);
    Y = vec3(sr, 0.0, -cr);
    Z = vec3(0.0, 1.0, 0.0);
  } else {
    float cr = cos(rot);
    float sr = sin(rot);
    X = camR * cr + camU * sr;
    Y = -camR * sr + camU * cr;
    Z = camB;
  }
  vec3 wp = center + X * (position.x * ext.x) + Y * (position.y * ext.y);
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);

  float frame = a5.x;
  vec2 cell = vec2(mod(frame, ${ATLAS_GRID}.0), floor(frame / ${ATLAS_GRID}.0));
  vUv = vec4((cell + position.xy * 0.5 + 0.5) / ${ATLAS_GRID}.0, position.xy);
  vColor = vec4(a4.rgb, a4.a * fin * fout);
  float emit = a5.z * exp(-a5.w * age);
  vMisc = vec3(emit, erodeT, t);

  vSunCol = vec3(0.0);
  vSunS = vec3(0.0, 0.0, 1.0);
  vUpS = vec3(0.0, 1.0, 0.0);
  vAmbUp = vec3(0.0);
  vAmbDn = vec3(0.0);
  if ((fl & (PF_LIT | PF_WATER | PF_BUBBLE)) != 0) {
    vSunS = vec3(dot(uSunDir, X), dot(uSunDir, Y), dot(uSunDir, Z));
    vUpS = vec3(X.y, Y.y, Z.y);
    float depth = max(0.0, -pos.y);
    vec3 att = exp(-uWaterKd * depth * 1.25);
    vec3 eUp = uEnvIntensity * textureLod(uEnvMap, uEnvRot * vec3(0.0, 1.0, 0.0), uEnvMaxLod).rgb;
    vec3 eDn = uEnvIntensity * textureLod(uEnvMap, uEnvRot * vec3(0.0, -1.0, 0.0), uEnvMaxLod).rgb;
    vec3 up = eUp + uHemiSky * (1.0 / FX_PI);
    vec3 dn = eDn + uHemiGround * (1.0 / FX_PI);
    vec3 fsum = vec3(0.0);
    for (int i = 0; i < ${MAX_FLASH}; i++) {
      vec3 d = uFlashPos[i].xyz - pos;
      float d2 = dot(d, d);
      float r = max(uFlashPos[i].w, 1e-3);
      float x = d2 / (r * r);
      float win = clamp(1.0 - x * x, 0.0, 1.0);
      fsum += uFlashCol[i] * (win * win) / max(d2, 0.5);
    }
    fsum *= 0.55 / FX_PI;
    if (depth > 0.0) {
      vec3 uw = att * uWaterTint;
      vSunCol = uSunColor * att;
      vAmbUp = up * uw + fsum;
      vAmbDn = dn * uw + fsum;
    } else {
      vSunCol = uSunColor;
      vAmbUp = up + fsum;
      vAmbDn = dn + fsum;
    }
  }
}
`;

/** Fragment shader; `ADDITIVE` / `UNDER` defines select the pool flavour. */
export function particleFrag(fogGlsl: string): string {
  return /* glsl */ `
${COMMON}
uniform sampler2D uAtlas;
uniform float uFireGain;
${fogGlsl}

varying vec4 vUv;
varying vec3 vWorld;
varying vec4 vColor;
varying vec3 vMisc;
flat varying int vFlags;
varying vec3 vSunCol;
varying vec3 vSunS;
varying vec3 vUpS;
varying vec3 vAmbUp;
varying vec3 vAmbDn;

// blackbody chroma (linear sRGB, max channel = 1) — piecewise fit of the Planckian locus
vec3 bbChroma(float T) {
  float g;
  float b;
  if (T < 1200.0) { g = mix(0.012, 0.086, clamp((T - 800.0) / 400.0, 0.0, 1.0)); b = 0.0; }
  else if (T < 2000.0) { g = mix(0.086, 0.25, (T - 1200.0) / 800.0); b = mix(0.0, 0.006, (T - 1200.0) / 800.0); }
  else if (T < 3000.0) { g = mix(0.25, 0.456, (T - 2000.0) / 1000.0); b = mix(0.006, 0.147, (T - 2000.0) / 1000.0); }
  else if (T < 4000.0) { g = mix(0.456, 0.637, (T - 3000.0) / 1000.0); b = mix(0.147, 0.366, (T - 3000.0) / 1000.0); }
  else { g = mix(0.637, 0.955, clamp((T - 4000.0) / 2500.0, 0.0, 1.0)); b = mix(0.366, 0.99, clamp((T - 4000.0) / 2500.0, 0.0, 1.0)); }
  return vec3(1.0, g, b);
}
// HDR radiance of incandescent gas (artistic fit of the steep Planck growth in the visible band)
vec3 blackbody(float T) {
  float x = max(T - 650.0, 0.0) / 850.0;
  return bbChroma(T) * (x * x * x) * uFireGain;
}

void main() {
  int fl = vFlags;
  vec4 tex = texture2D(uAtlas, vUv.xy);
  float cov = tex.b;
  float aux = tex.a;
  float e = vMisc.y;
  float a = clamp((cov - e) / max(1.0 - e, 0.05), 0.0, 1.0) * vColor.a;
  if (a < 0.002) discard;
  if ((fl & (PF_ABOVE | PF_BELOW)) != 0) {
    float uw = envUnderwater(vWorld);
    if ((fl & PF_ABOVE) != 0 && uw > 0.5) discard;
    if ((fl & PF_BELOW) != 0 && uw < 0.5) discard;
  }

  vec3 lit = vec3(0.0);
  vec3 em = vec3(0.0);
  float occ = a;

  if ((fl & (PF_LIT | PF_WATER | PF_BUBBLE)) != 0) {
    vec3 n = vec3(tex.rg * 2.0 - 1.0, 0.0);
    n.z = sqrt(max(1.0 - dot(n.xy, n.xy), 0.0));
    float ndl = dot(n, vSunS);
    float ny = dot(n, vUpS);
    vec3 amb = mix(vAmbDn, vAmbUp, clamp(ny * 0.5 + 0.5, 0.0, 1.0));
    if ((fl & PF_BUBBLE) != 0) {
      // air bubble: bright rim (total internal reflection) + sun / sky highlight
      vec3 h = normalize(vSunS + vec3(0.0, 0.0, 1.0));
      float spec = pow(max(dot(n, h), 0.0), 60.0);
      lit = vColor.rgb * (amb * 2.2 + vSunCol * (0.15 + spec * 3.0) / FX_PI) + vSunCol * aux * 0.12;
    } else if ((fl & PF_WATER) != 0) {
      float wrap = 0.6;
      float diff = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
      float back = clamp(-vSunS.z, 0.0, 1.0);
      float trans = pow(back, 3.0) * (1.0 - cov * 0.6) * 0.9;
      vec3 h = normalize(vSunS + vec3(0.0, 0.0, 1.0));
      float spec = pow(max(dot(n, h), 0.0), 48.0) * (0.05 + aux * 0.6);
      lit = vColor.rgb * (vSunCol * (diff * 0.8 + trans) / FX_PI + amb * 1.1) + vSunCol * spec * 0.35;
    } else {
      float wrap = 0.55;
      float diff = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
      float th = aux;
      // thick parts facing away from the sun are self-shadowed by the puff's own body
      float shadow = exp(-th * 2.4 * clamp(0.6 - ndl, 0.0, 1.6));
      // forward scattering through thin edges when the sun is behind the smoke
      float back = clamp(-vSunS.z, 0.0, 1.0);
      float fwd = pow(back, 5.0) * (1.0 - th) * 2.2;
      float ao = 1.0 - 0.38 * th;
      lit = vColor.rgb * (vSunCol * (diff * shadow + fwd) / FX_PI + amb * ao);
    }
  }
  if ((fl & PF_FIRE) != 0) {
    float T = vMisc.x * (0.42 + 0.78 * aux);
    em = blackbody(T) * (0.35 + 0.65 * cov);
    if ((fl & PF_LIT) == 0) {
      // flames: pure emission, a little occlusion from soot at the cool fringe
      occ = a * 0.25 * (1.0 - aux);
    }
  } else if ((fl & PF_EMISSIVE) != 0) {
    em = mix(vColor.rgb, vec3(1.0), aux * 0.7) * vMisc.x * (cov + aux * 1.5);
    occ = 0.0;
  }

  vec3 f0 = envFog(vec3(0.0), vWorld);
  vec3 tr = envFog(vec3(1.0), vWorld) - f0;
  #ifdef ADDITIVE
    gl_FragColor = vec4(em * tr * a, 0.0);
  #else
    vec3 col = (lit * tr + f0) * occ + em * tr * a;
    gl_FragColor = vec4(col, occ);
  #endif
}
`;
}
