/**
 * Dynamic foam map over the battle lane (x ∈ [-460, 460], z ∈ [-40, 14]).
 * One pass per frame does   dst' = whitecapInjection + dst · decay   (blend ONE, SRC_ALPHA), then all
 * queued addFoam() splats are drawn as instanced soft discs with additive blending. Foam therefore
 * persists and slowly dissolves (~6 s) behind wakes, impacts and breaking crests.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GERSTNER_GLSL, type WaveSet } from './waves';

export const FOAM_RECT = { x0: -460, z0: -40, x1: 460, z1: 14 };
const MAX_SPLATS = 1024;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
const DECAY_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec4 uRect;
uniform float uDecay;
uniform float uInject;
${GERSTNER_GLSL}
void main() {
  float add = 0.0;
  if (uInject > 0.0) {
    vec2 p = uRect.xy + vUv * uRect.zw;
    vec3 D; vec3 S; vec2 Hg; float lv;
    float edge = envGerstner(p, D, S, Hg, lv);
    float jac = (1.0 - S.x) * (1.0 - S.y * edge) - S.z * S.z * edge;
    add = smoothstep(0.62, 0.28, jac) * uInject;
  }
  gl_FragColor = vec4(add, add, add, uDecay);
}
`;
const SPLAT_VERT = /* glsl */ `
attribute vec4 aSplat; // x, z, radius, amount
uniform vec4 uRect;
varying vec2 vLocal;
varying float vAmount;
varying vec2 vWorld;
void main() {
  vec2 c = aSplat.xy + position.xy * aSplat.z;
  vLocal = position.xy;
  vAmount = aSplat.w;
  vWorld = c;
  vec2 uv = (c - uRect.xy) / uRect.zw;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}
`;
const SPLAT_FRAG = /* glsl */ `
varying vec2 vLocal;
varying float vAmount;
varying vec2 vWorld;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vn(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2(1, 0)), f.x), mix(h12(i + vec2(0, 1)), h12(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float r = length(vLocal);
  if (r > 1.0) discard;
  float n = vn(vWorld * 0.9) * 0.6 + vn(vWorld * 2.3) * 0.4;
  float fall = exp(-r * r * 2.6) * (1.0 - smoothstep(0.8, 1.0, r));
  float a = vAmount * fall * (0.55 + 0.9 * n);
  gl_FragColor = vec4(a, a, a, 1.0);
}
`;

export class FoamMap {
  readonly target: THREE.WebGLRenderTarget;
  private readonly decayQuad: FullScreenQuad;
  private readonly decayMat: THREE.ShaderMaterial;
  private readonly splatMesh: THREE.Mesh;
  private readonly splatGeo: THREE.InstancedBufferGeometry;
  private readonly splatAttr: THREE.InstancedBufferAttribute;
  /** Ring buffer of pending splats: x, z, radius, amount + the foam clock when each was added. */
  private readonly queue = new Float32Array(MAX_SPLATS * 4);
  private readonly born = new Float64Array(MAX_SPLATS);
  private queued = 0;
  private head = 0;
  private clock = 0;
  private readonly cam = new THREE.Camera();
  private pendingDt = 0;
  private cleared = false;
  /** Decay time constant (s): foam fades to ~2 % in ≈ 6 s. */
  readonly tau = 1.55;
  whitecaps = 0;

  constructor(waves: WaveSet, lowSpec: boolean) {
    const nx = lowSpec ? 1024 : 2048;
    const nz = lowSpec ? 64 : 128;
    this.target = new THREE.WebGLRenderTarget(nx, nz, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.target.texture.name = 'env.foamMap';
    const rect = new THREE.Vector4(FOAM_RECT.x0, FOAM_RECT.z0, FOAM_RECT.x1 - FOAM_RECT.x0, FOAM_RECT.z1 - FOAM_RECT.z0);
    this.decayMat = new THREE.ShaderMaterial({
      name: 'env.foamDecay',
      vertexShader: VERT,
      fragmentShader: DECAY_FRAG,
      uniforms: {
        ...(waves.uniforms as unknown as Record<string, THREE.IUniform>),
        uRect: { value: rect },
        uDecay: { value: 1 },
        uInject: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.SrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    this.decayQuad = new FullScreenQuad(this.decayMat);

    const base = new THREE.PlaneGeometry(2, 2);
    this.splatGeo = new THREE.InstancedBufferGeometry();
    this.splatGeo.index = base.index;
    this.splatGeo.setAttribute('position', base.getAttribute('position'));
    this.splatAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPLATS * 4), 4);
    this.splatAttr.setUsage(THREE.DynamicDrawUsage);
    this.splatGeo.setAttribute('aSplat', this.splatAttr);
    this.splatGeo.instanceCount = 0;
    const splatMat = new THREE.ShaderMaterial({
      name: 'env.foamSplat',
      vertexShader: SPLAT_VERT,
      fragmentShader: SPLAT_FRAG,
      uniforms: { uRect: { value: rect } },
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      transparent: true,
      side: THREE.DoubleSide,
    });
    this.splatMesh = new THREE.Mesh(this.splatGeo, splatMat);
    this.splatMesh.frustumCulled = false;
  }

  get rect(): THREE.Vector4 {
    return new THREE.Vector4(FOAM_RECT.x0, FOAM_RECT.z0, 1 / (FOAM_RECT.x1 - FOAM_RECT.x0), 1 / (FOAM_RECT.z1 - FOAM_RECT.z0));
  }

  add(x: number, z: number, radius: number, amount: number): void {
    if (x < FOAM_RECT.x0 - radius || x > FOAM_RECT.x1 + radius || z < FOAM_RECT.z0 - radius || z > FOAM_RECT.z1 + radius) return;
    if (!(radius > 0) || !(amount > 0)) return;
    // ring buffer: when more splats arrive between two renders than fit, the oldest are dropped
    const slot = this.head;
    this.head = (this.head + 1) % MAX_SPLATS;
    if (this.queued < MAX_SPLATS) this.queued++;
    const o = slot * 4;
    this.queue[o] = x;
    this.queue[o + 1] = z;
    this.queue[o + 2] = Math.min(radius, 60);
    this.queue[o + 3] = Math.min(amount, 4) * 1.6;
    this.born[slot] = this.clock;
  }

  advance(dt: number): void {
    if (!(dt > 0)) return;
    this.pendingDt += dt;
    this.clock += dt;
  }

  clear(): void {
    this.cleared = false;
  }

  render(renderer: THREE.WebGLRenderer): void {
    const prev = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.target);
    if (!this.cleared) {
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
      this.cleared = true;
    }
    const dt = Math.min(this.pendingDt, 60);
    this.pendingDt = 0;
    if (dt > 0) {
      // exact over any interval: existing foam decays, whitecap injection is integrated with decay
      this.decayMat.uniforms.uDecay.value = Math.exp(-dt / this.tau);
      this.decayMat.uniforms.uInject.value = this.whitecaps * 2.2 * this.tau * (1 - Math.exp(-dt / this.tau));
      this.decayQuad.render(renderer);
    }
    if (this.queued > 0) {
      // each splat is decayed by its own age, so foam is identical whatever the render cadence
      const arr = this.splatAttr.array as Float32Array;
      const start = (this.head - this.queued + MAX_SPLATS) % MAX_SPLATS;
      let n = 0;
      for (let i = 0; i < this.queued; i++) {
        const slot = (start + i) % MAX_SPLATS;
        const k = Math.exp(-(this.clock - this.born[slot]) / this.tau);
        if (k < 0.01) continue;
        const o = slot * 4;
        arr[n * 4] = this.queue[o];
        arr[n * 4 + 1] = this.queue[o + 1];
        arr[n * 4 + 2] = this.queue[o + 2];
        arr[n * 4 + 3] = this.queue[o + 3] * k;
        n++;
      }
      this.queued = 0;
      this.head = 0;
      if (n > 0) {
        this.splatAttr.clearUpdateRanges();
        this.splatAttr.addUpdateRange(0, n * 4);
        this.splatAttr.needsUpdate = true;
        this.splatGeo.instanceCount = n;
        renderer.render(this.splatMesh, this.cam);
      }
    }
    renderer.autoClear = prevAuto;
    renderer.setRenderTarget(prev);
  }

  dispose(): void {
    this.target.dispose();
    this.decayMat.dispose();
    this.decayQuad.dispose();
    this.splatGeo.dispose();
    (this.splatMesh.material as THREE.Material).dispose();
  }
}
