/**
 * Targeting reticle for specials: an animated ring lying on the water surface (vertices follow the
 * CPU wave function every frame, so it rides the swell) + a soft vertical light column.
 * Teal when the target is valid, red when not. HDR additive (blooms gently). Fixed geometry, one material.
 */
import * as THREE from 'three';
import type { Environment } from '../contracts';

const SEG = 128;
const RINGS = 5; // radial rows: 0 (centre) … 1.2 (outer glow skirt)
const RADII = [0.0, 0.55, 0.86, 1.0, 1.2];

const RING_VERT = /* glsl */ `
attribute vec2 polar; // angle (0..1), radius (0..1.2)
varying vec2 vPolar;
varying vec3 vWorld;
void main() {
  vPolar = polar;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const RING_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uRadius;
uniform float uFade;
varying vec2 vPolar;
varying vec3 vWorld;
float band(float r, float c, float w) { return exp(-pow((r - c) / w, 2.0)); }
void main() {
  float a = vPolar.x;
  float r = vPolar.y;
  // pixel-ish widths in world units → constant-looking line weight for any radius
  // seen at a grazing angle from the side camera: generous radial widths
  float lw = clamp(0.45 / uRadius, 0.02, 0.09);
  float outer = band(r, 1.0, lw);
  // rotating dashed inner ring
  float dashes = step(0.45, fract(a * 36.0 - uTime * 0.35));
  float inner = band(r, 0.86, lw * 0.8) * dashes * 0.8;
  // four brackets on the outer ring (rotate the other way)
  float br = fract(a * 4.0 + uTime * 0.08);
  float brackets = band(r, 1.07, lw * 1.2) * step(br, 0.12);
  // expanding sonar-like pulse
  float ph = fract(uTime * 0.7);
  float pulse = band(r, mix(0.15, 1.0, ph), lw * 2.5) * (1.0 - ph) * 0.7;
  // soft fill + centre pip
  float fill = (1.0 - smoothstep(0.2, 1.0, r)) * 0.07;
  float pip = band(r, 0.0, 0.05) * 0.8;
  // outer glow skirt
  float skirt = (1.0 - smoothstep(1.0, 1.2, r)) * step(1.0, r) * 0.12;
  float k = outer + inner + brackets + pulse + fill + pip + skirt;
  float breathe = 0.85 + 0.15 * sin(uTime * 4.0);
  gl_FragColor = vec4(uColor * k * breathe * uFade, 1.0);
}
`;

const COL_VERT = /* glsl */ `
varying vec2 vUv;
varying float vX;
uniform vec3 uBase;
uniform float uHeight;
uniform float uWidth;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  // cylindrical billboard: always faces the camera around the vertical axis
  vec3 toCam = cameraPosition - uBase;
  vec3 side = normalize(vec3(toCam.z, 0.0, -toCam.x));
  vX = position.x * uWidth;
  vec3 wp = uBase + side * vX + vec3(0.0, vUv.y * uHeight, 0.0);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const COL_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uFade;
uniform float uRadius;
uniform float uHeight;
varying vec2 vUv;
varying float vX;
void main() {
  // MSAA can extrapolate varyings slightly outside 0..1; pow of negative base produces NaN
  float h = clamp(vUv.y, 0.0, 1.0);
  float y = h * uHeight;
  float ax = abs(vX);
  // central beam
  float core = exp(-vX * vX * 9.0);
  float soft = exp(-vX * vX * 0.35);
  float fall = pow(max(1.0 - h, 0.0), 2.2) * smoothstep(0.0, 0.02, h);
  float bands = 0.75 + 0.25 * sin(h * 40.0 - uTime * 6.0);
  float beam = (core * 0.9 + soft * 0.18) * fall * bands;
  // edge curtains marking the strike width (short, fading upward)
  float e = exp(-pow((ax - uRadius) / 0.18, 2.0));
  float edgeFall = exp(-y / 2.6) * smoothstep(0.0, 0.15, y);
  float march = 0.7 + 0.3 * sin(y * 3.0 - uTime * 5.0);
  float edges = e * edgeFall * march * 0.9;
  // faint light curtain between the edges, hugging the water
  float fill = step(ax, uRadius) * exp(-y / 1.2) * 0.07;
  float k = beam + edges + fill;
  gl_FragColor = vec4(uColor * k * uFade, 1.0);
}
`;

export class Reticle {
  readonly group = new THREE.Group();
  private ring: THREE.Mesh;
  private column: THREE.Mesh;
  private ringGeo: THREE.BufferGeometry;
  private positions: Float32Array;
  private ringMat: THREE.ShaderMaterial;
  private colMat: THREE.ShaderMaterial;
  private x: number | null = null;
  private radius = 10;
  private valid = true;
  private fade = 0;
  private color = new THREE.Vector3();
  private readonly teal = new THREE.Vector3(0.18, 0.95, 0.82).multiplyScalar(2.2);
  private readonly red = new THREE.Vector3(1.0, 0.16, 0.12).multiplyScalar(2.4);

  constructor(private readonly env: Environment) {
    this.group.name = 'fx.reticle';
    const nv = (SEG + 1) * RINGS;
    this.positions = new Float32Array(nv * 3);
    const polar = new Float32Array(nv * 2);
    for (let j = 0; j < RINGS; j++) {
      for (let i = 0; i <= SEG; i++) {
        const k = j * (SEG + 1) + i;
        polar[k * 2] = i / SEG;
        polar[k * 2 + 1] = RADII[j];
      }
    }
    const idx: number[] = [];
    for (let j = 0; j < RINGS - 1; j++) {
      for (let i = 0; i < SEG; i++) {
        const a = j * (SEG + 1) + i;
        const b = a + 1;
        const c = a + SEG + 1;
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    this.ringGeo = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(this.positions, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    this.ringGeo.setAttribute('position', pa);
    this.ringGeo.setAttribute('polar', new THREE.BufferAttribute(polar, 2));
    this.ringGeo.setIndex(idx);
    const common = {
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    };
    this.ringMat = new THREE.ShaderMaterial({
      name: 'fx.reticle.ring',
      vertexShader: RING_VERT,
      fragmentShader: RING_FRAG,
      uniforms: { uTime: { value: 0 }, uColor: { value: this.color }, uRadius: { value: 10 }, uFade: { value: 0 } },
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      ...common,
    });
    this.ring = new THREE.Mesh(this.ringGeo, this.ringMat);
    this.ring.name = 'fx.reticle.ring';
    this.ring.frustumCulled = false;
    this.ring.matrixAutoUpdate = false;
    this.ring.renderOrder = 11;

    const colGeo = new THREE.PlaneGeometry(2, 2);
    this.colMat = new THREE.ShaderMaterial({
      name: 'fx.reticle.column',
      vertexShader: COL_VERT,
      fragmentShader: COL_FRAG,
      uniforms: {
        uTime: this.ringMat.uniforms.uTime,
        uColor: { value: this.color },
        uFade: this.ringMat.uniforms.uFade,
        uBase: { value: new THREE.Vector3() },
        uHeight: { value: 34 },
        uWidth: { value: 2 },
        uRadius: this.ringMat.uniforms.uRadius,
      },
      side: THREE.DoubleSide,
      ...common,
    });
    this.column = new THREE.Mesh(colGeo, this.colMat);
    this.column.name = 'fx.reticle.column';
    this.column.frustumCulled = false;
    this.column.matrixAutoUpdate = false;
    this.column.renderOrder = 11;
    this.group.add(this.ring, this.column);
    // stays "visible" (for shader precompile) but draws nothing until used
    this.ringGeo.setDrawRange(0, 0);
    colGeo.setDrawRange(0, 0);
  }

  set(x: number | null, radius: number, valid: boolean): void {
    if (x !== null && Number.isFinite(x)) {
      this.x = x;
      this.radius = Math.max(0.5, radius);
      this.valid = valid;
    } else this.x = null;
  }

  update(time: number, dt: number): void {
    const target = this.x !== null ? 1 : 0;
    this.fade += (target - this.fade) * Math.min(1, dt * 10);
    if (this.fade < 0.004 && target === 0) {
      this.fade = 0;
      this.ringGeo.setDrawRange(0, 0);
      this.column.geometry.setDrawRange(0, 0);
      return;
    }
    this.ringGeo.setDrawRange(0, Infinity);
    this.column.geometry.setDrawRange(0, Infinity);
    const goal = this.valid ? this.teal : this.red;
    this.color.lerp(goal, Math.min(1, dt * 12));
    const u = this.ringMat.uniforms;
    u.uTime.value = time;
    u.uFade.value = this.fade;
    u.uRadius.value = this.radius;
    const cx = this.x ?? 0;
    const cz = 0;
    const p = this.positions;
    const R = this.radius;
    for (let j = 0; j < RINGS; j++) {
      const r = RADII[j] * R;
      for (let i = 0; i <= SEG; i++) {
        const k = (j * (SEG + 1) + i) * 3;
        // the centre row is a degenerate fan apex: sample only once
        const a = (i / SEG) * Math.PI * 2;
        const x = cx + Math.cos(a) * r;
        const z = cz + Math.sin(a) * r;
        p[k] = x;
        p[k + 2] = z;
        p[k + 1] = j === 0 && i > 0 ? p[1] : this.env.waterHeight(x, z) + 0.12;
      }
    }
    const attr = this.ringGeo.getAttribute('position') as THREE.BufferAttribute;
    attr.needsUpdate = true;
    const base = this.colMat.uniforms.uBase.value as THREE.Vector3;
    base.set(cx, this.env.waterHeight(cx, cz), cz);
    this.colMat.uniforms.uWidth.value = R + 1.2;
  }

  dispose(): void {
    this.ringGeo.dispose();
    this.column.geometry.dispose();
    this.ringMat.dispose();
    this.colMat.dispose();
  }
}
