/**
 * Per-frame sprite batch: instanced quads rewritten by the CPU every frame (tracers, projectile glows,
 * rocket motors, jet engine glows). One draw call; only [0, count) is uploaded. Emissive / blackbody
 * shading identical to the particle pools, with env fog transmittance.
 */
import * as THREE from 'three';
import type { Environment } from '../contracts';
import { ATLAS_GRID } from './atlas';
import type { FxUniforms } from './materials';

const STRIDE = 16;

export const SF = {
  /** Emissive glow: colour × emit × shape. */
  EMISSIVE: 1,
  /** Blackbody flame: emit = Kelvin. */
  FIRE: 2,
  /** Axis given: quad anchored at its base on `pos`, extending along the axis (plumes). */
  BASE: 4,
  /** Axis given: quad head at `pos`, tail extending backwards along −axis (tracers). */
  HEAD: 8,
  /** Hidden below the water surface. */
  ABOVE: 16,
} as const;

const VERT = /* glsl */ `
attribute vec4 b0; // pos, size (half width)
attribute vec4 b1; // axis (world, length = full length), aspect
attribute vec4 b2; // rgb, alpha (occlusion)
attribute vec4 b3; // frame, flags, emit, rot
varying vec2 vUv;
varying vec3 vWorld;
varying vec4 vColor;
varying float vEmit;
flat varying int vFlags;
void main() {
  int fl = int(b3.y + 0.5);
  vFlags = fl;
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 X;
  vec3 Y;
  vec2 ext = vec2(b0.w, b0.w * b1.w);
  vec3 center = b0.xyz;
  float al = length(b1.xyz);
  if (al > 1e-6) {
    vec3 av = mat3(viewMatrix) * b1.xyz;
    float l = length(av.xy);
    vec2 d = l > 1e-6 ? av.xy / l : vec2(1.0, 0.0);
    X = camR * d.x + camU * d.y;
    Y = -camR * d.y + camU * d.x;
    float halfLen = 0.5 * l + b0.w;
    ext = vec2(halfLen, b0.w * b1.w);
    if ((fl & 4) != 0) center = b0.xyz + X * halfLen * 0.85;
    else center = b0.xyz - X * (halfLen - b0.w);
  } else {
    float c = cos(b3.w);
    float s = sin(b3.w);
    X = camR * c + camU * s;
    Y = -camR * s + camU * c;
  }
  vec3 wp = center + X * position.x * ext.x + Y * position.y * ext.y;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  float frame = b3.x;
  vec2 cell = vec2(mod(frame, ${ATLAS_GRID}.0), floor(frame / ${ATLAS_GRID}.0));
  vUv = (cell + position.xy * 0.5 + 0.5) / ${ATLAS_GRID}.0;
  vColor = b2;
  vEmit = b3.z;
}
`;

function frag(fog: string): string {
  return /* glsl */ `
uniform sampler2D uAtlas;
uniform float uFireGain;
${fog}
varying vec2 vUv;
varying vec3 vWorld;
varying vec4 vColor;
varying float vEmit;
flat varying int vFlags;
vec3 bbChroma(float T) {
  float g;
  float b;
  if (T < 1200.0) { g = mix(0.012, 0.086, clamp((T - 800.0) / 400.0, 0.0, 1.0)); b = 0.0; }
  else if (T < 2000.0) { g = mix(0.086, 0.25, (T - 1200.0) / 800.0); b = mix(0.0, 0.006, (T - 1200.0) / 800.0); }
  else if (T < 3000.0) { g = mix(0.25, 0.456, (T - 2000.0) / 1000.0); b = mix(0.006, 0.147, (T - 2000.0) / 1000.0); }
  else { g = mix(0.456, 0.955, clamp((T - 3000.0) / 3500.0, 0.0, 1.0)); b = mix(0.147, 0.99, clamp((T - 3000.0) / 3500.0, 0.0, 1.0)); }
  return vec3(1.0, g, b);
}
void main() {
  vec4 tex = texture2D(uAtlas, vUv);
  float cov = tex.b;
  float aux = tex.a;
  if (cov < 0.002) discard;
  if ((vFlags & 16) != 0 && envUnderwater(vWorld) > 0.5) discard;
  vec3 em;
  if ((vFlags & 2) != 0) {
    float T = vEmit * (0.42 + 0.78 * aux);
    float x = max(T - 650.0, 0.0) / 850.0;
    em = bbChroma(T) * (x * x * x) * uFireGain * (0.35 + 0.65 * cov) * vColor.rgb;
  } else {
    em = mix(vColor.rgb, vec3(1.0), aux * 0.7) * vEmit * (cov + aux * 1.5);
  }
  vec3 f0 = envFog(vec3(0.0), vWorld);
  vec3 tr = envFog(vec3(1.0), vWorld) - f0;
  float occ = vColor.a * cov;
  gl_FragColor = vec4(em * tr * cov + f0 * occ, occ);
}
`;
}

export class SpriteBatch {
  readonly mesh: THREE.Mesh;
  private geometry: THREE.InstancedBufferGeometry;
  private buffer!: THREE.InstancedInterleavedBuffer;
  private data!: Float32Array;
  private capacity = 0;
  private n = 0;

  constructor(name: string, u: FxUniforms, env: Environment, capacity = 1024) {
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.allocate(capacity);
    const uniforms: Record<string, THREE.IUniform> = {};
    const envU = env.fogShader.uniforms;
    for (const k in envU) uniforms[k] = envU[k];
    uniforms.uAtlas = u.uAtlas;
    uniforms.uFireGain = u.uFireGain;
    const material = new THREE.ShaderMaterial({
      name: 'fx.sprites.' + name,
      vertexShader: VERT,
      fragmentShader: frag(env.fogShader.glsl),
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.name = 'fx.sprites.' + name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.geometry.instanceCount = 0;
  }

  private allocate(cap: number): void {
    const old = this.data;
    this.capacity = cap;
    this.data = new Float32Array(cap * STRIDE);
    if (old) this.data.set(old.subarray(0, Math.min(old.length, this.data.length)));
    if (this.buffer) this.geometry.dispose();
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 4; i++) this.geometry.setAttribute('b' + i, new THREE.InterleavedBufferAttribute(this.buffer, 4, i * 4));
  }

  /** true after end(): the next add() starts a new frame. */
  private ended = true;

  begin(): void {
    this.n = 0;
    this.ended = false;
  }

  get count(): number {
    return this.n;
  }

  /**
   * Add a sprite. axis = (0,0,0) → camera-facing billboard rotated by `rot`.
   * Colour is HDR; alpha is occlusion (0 = purely additive).
   */
  add(
    x: number, y: number, z: number, size: number,
    ax: number, ay: number, az: number, aspect: number,
    r: number, g: number, b: number, alpha: number,
    frame: number, flags: number, emit: number, rot: number,
  ): void {
    if (this.ended) this.begin();
    if (this.n >= this.capacity) {
      if (this.capacity >= 16384) return;
      this.allocate(this.capacity * 2);
    }
    const o = this.n * STRIDE;
    const d = this.data;
    d[o] = x;
    d[o + 1] = y;
    d[o + 2] = z;
    d[o + 3] = size;
    d[o + 4] = ax;
    d[o + 5] = ay;
    d[o + 6] = az;
    d[o + 7] = aspect;
    d[o + 8] = r;
    d[o + 9] = g;
    d[o + 10] = b;
    d[o + 11] = alpha;
    d[o + 12] = frame;
    d[o + 13] = flags;
    d[o + 14] = emit;
    d[o + 15] = rot;
    this.n++;
  }

  /** Upload this frame's sprites (an empty frame draws nothing; the mesh stays visible for precompile). */
  end(): void {
    if (this.ended) this.n = 0;
    this.ended = true;
    this.geometry.instanceCount = this.n;
    if (this.n > 0) {
      this.buffer.addUpdateRange(0, this.n * STRIDE);
      this.buffer.needsUpdate = true;
    }
  }

  dispose(): void {
    this.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
