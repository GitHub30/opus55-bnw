/**
 * Storm weather: camera-relative rain streaks (instanced screen-aligned quads, one draw call) and
 * lightning (random strikes with flickering flash intensity that drives the sky, clouds, haze and the
 * hemisphere fill, plus a branching HDR bolt rebuilt in a preallocated buffer on each strike).
 */
import * as THREE from 'three';
import { ENV_COMMON_GLSL, type SharedUniforms } from './shared';
import { rng } from './waves';

const RAIN_VERT = /* glsl */ `
attribute vec4 aSeed;
uniform vec4 uRainCam;    // camera x, z, halfTan, time
uniform vec3 uRainWind;   // wind x, fall speed, streak length (s)
uniform vec2 uRes;
varying float vA;
varying vec3 vWorld;
varying float vU;
void main() {
  float t = uRainCam.w;
  float depth = 14.0 + aSeed.z * aSeed.z * 220.0;
  float z = uRainCam.y - depth;
  float W = depth * uRainCam.z * 2.4 + 8.0;
  float H = 70.0;
  float fall = uRainWind.y * (0.85 + 0.3 * aSeed.w);
  float ph = aSeed.y * H + t * fall;
  float y = 58.0 - mod(ph, H);
  float x = uRainCam.x + (fract(aSeed.x - uRainCam.x / W + t * uRainWind.x / W) - 0.5) * W;
  vec3 head = vec3(x, y, z);
  vec3 vel = vec3(uRainWind.x, -fall, 0.0);
  vec3 tail = head - vel * uRainWind.z;
  vec4 ch = projectionMatrix * viewMatrix * vec4(head, 1.0);
  vec4 ct = projectionMatrix * viewMatrix * vec4(tail, 1.0);
  vec2 sh = ch.xy / ch.w;
  vec2 st = ct.xy / ct.w;
  vec2 dir = normalize((sh - st) * uRes + 1e-5);
  vec2 perp = vec2(-dir.y, dir.x) / uRes * (1.1 + aSeed.w * 0.8);
  vec4 c = mix(ct, ch, position.y);
  c.xy += perp * position.x * c.w;
  vU = position.x;
  vWorld = mix(tail, head, position.y);
  vA = (0.35 + 0.65 * aSeed.w) * smoothstep(240.0, 30.0, depth);
  gl_Position = c;
}
`;
const RAIN_FRAG = /* glsl */ `
varying float vA;
varying vec3 vWorld;
varying float vU;
uniform vec3 uRainColor;
uniform float uRainAmount;
${ENV_COMMON_GLSL}
void main() {
  if (vWorld.y < envWaterHeight(vWorld.xz)) discard;
  float a = vA * (1.0 - vU * vU) * uRainAmount;
  vec3 c = (uRainColor + uEnvFlash * vec3(0.5, 0.55, 0.7)) * a;
  c = envFogTransmit(c, vWorld);
  gl_FragColor = vec4(c, 1.0);
}
`;

const BOLT_VERT = /* glsl */ `
attribute vec3 aOther;
attribute float aSide;
attribute float aWidth;
uniform vec2 uRes;
varying float vSide;
void main() {
  vec4 a = projectionMatrix * viewMatrix * vec4(position, 1.0);
  vec4 b = projectionMatrix * viewMatrix * vec4(aOther, 1.0);
  vec2 d = normalize((b.xy / b.w - a.xy / a.w) * uRes + 1e-5);
  vec2 n = vec2(-d.y, d.x) / uRes * aWidth;
  a.xy += n * aSide * a.w;
  vSide = aSide;
  gl_Position = a;
}
`;
const BOLT_FRAG = /* glsl */ `
varying float vSide;
uniform vec3 uBoltColor;
void main() {
  float core = 1.0 - smoothstep(0.0, 1.0, abs(vSide));
  gl_FragColor = vec4(uBoltColor * (0.35 + core * core * 1.6), 1.0);
}
`;

const MAX_BOLT_SEG = 160;

export class Weather {
  readonly group = new THREE.Group();
  readonly rain: THREE.Mesh;
  readonly rainMaterial: THREE.ShaderMaterial;
  private readonly rainGeo: THREE.InstancedBufferGeometry;
  readonly bolt: THREE.Mesh;
  private readonly boltGeo: THREE.BufferGeometry;
  private readonly boltMat: THREE.ShaderMaterial;
  readonly res = { value: new THREE.Vector2(1280, 720) };
  /** Lightning state. */
  flash = 0;
  readonly flashDir = new THREE.Vector3(0, 0.1, -1);
  private next = 3;
  private strikeT = -1;
  private pulses: number[] = [];
  private readonly rand = rng(9133);
  lightning = false;

  constructor(private readonly shared: SharedUniforms, maxDrops: number) {
    this.group.name = 'env.weather';
    const shared_ = shared as unknown as Record<string, THREE.IUniform>;
    const quad = new THREE.BufferGeometry();
    quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0], 3));
    quad.setIndex([0, 2, 1, 1, 2, 3]);
    this.rainGeo = new THREE.InstancedBufferGeometry();
    this.rainGeo.index = quad.index;
    this.rainGeo.setAttribute('position', quad.getAttribute('position'));
    const r = rng(31337);
    const seeds = new Float32Array(maxDrops * 4);
    for (let i = 0; i < seeds.length; i++) seeds[i] = r();
    this.rainGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    this.rainGeo.instanceCount = maxDrops;
    this.rainGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.rainMaterial = new THREE.ShaderMaterial({
      name: 'env.rain',
      vertexShader: RAIN_VERT,
      fragmentShader: RAIN_FRAG,
      uniforms: {
        ...shared_,
        uRainCam: { value: new THREE.Vector4() },
        uRainWind: { value: new THREE.Vector3(-9, 46, 0.03) },
        uRes: this.res,
        uRainColor: { value: new THREE.Vector3(0.22, 0.24, 0.27) },
        uRainAmount: { value: 1 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.rain = new THREE.Mesh(this.rainGeo, this.rainMaterial);
    this.rain.name = 'env.rain';
    this.rain.frustumCulled = false;
    this.rain.renderOrder = 20;
    this.group.add(this.rain);

    // bolt ribbon (two vertices per segment end, quads expanded in screen space)
    this.boltGeo = new THREE.BufferGeometry();
    const n = MAX_BOLT_SEG * 4;
    this.boltGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.boltGeo.setAttribute('aOther', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.boltGeo.setAttribute('aSide', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    this.boltGeo.setAttribute('aWidth', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    const idx = new Uint16Array(MAX_BOLT_SEG * 6);
    for (let i = 0; i < MAX_BOLT_SEG; i++) {
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b + 2, b + 1, b + 3], i * 6);
    }
    this.boltGeo.setIndex(new THREE.BufferAttribute(idx, 1));
    this.boltGeo.setDrawRange(0, 0);
    this.boltGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.boltMat = new THREE.ShaderMaterial({
      name: 'env.bolt',
      vertexShader: BOLT_VERT,
      fragmentShader: BOLT_FRAG,
      uniforms: { uRes: this.res, uBoltColor: { value: new THREE.Vector3(14, 15, 22) } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.bolt = new THREE.Mesh(this.boltGeo, this.boltMat);
    this.bolt.name = 'env.bolt';
    this.bolt.frustumCulled = false;
    this.bolt.visible = false;
    this.bolt.renderOrder = 19;
    this.group.add(this.bolt);
  }

  setDrops(n: number): void {
    const max = (this.rainGeo.getAttribute('aSeed') as THREE.InstancedBufferAttribute).count;
    this.rainGeo.instanceCount = Math.max(0, Math.min(max, n));
  }

  private buildBolt(camX: number, camZ: number, halfTan: number): void {
    const r = this.rand;
    const d = 700 + r() * 1700;
    const z = camZ - d;
    const x = camX + (r() * 2 - 1) * d * halfTan * 0.85;
    const top = 70 + r() * 25;
    const pos = this.boltGeo.getAttribute('position') as THREE.BufferAttribute;
    const oth = this.boltGeo.getAttribute('aOther') as THREE.BufferAttribute;
    const side = this.boltGeo.getAttribute('aSide') as THREE.BufferAttribute;
    const wid = this.boltGeo.getAttribute('aWidth') as THREE.BufferAttribute;
    let seg = 0;
    const pushSeg = (ax: number, ay: number, bx: number, by: number, w: number) => {
      if (seg >= MAX_BOLT_SEG) return;
      const b = seg * 4;
      const pts = [
        [ax, ay, bx, by, -1],
        [ax, ay, bx, by, 1],
        [bx, by, ax, ay, 1],
        [bx, by, ax, ay, -1],
      ];
      for (let k = 0; k < 4; k++) {
        const [px, py, ox, oy, s] = pts[k];
        pos.setXYZ(b + k, px, py, z);
        oth.setXYZ(b + k, ox, oy, z);
        // second pair is built from the other end, so flip its side to keep the quad consistent
        side.setX(b + k, k < 2 ? s : -s);
        wid.setX(b + k, w);
      }
      seg++;
    };
    const walk = (x0: number, y0: number, y1: number, w: number, depth: number) => {
      let px = x0;
      let py = y0;
      const steps = depth === 0 ? 46 : 14;
      const dy = (y0 - y1) / steps;
      for (let i = 0; i < steps; i++) {
        const nx = px + (r() * 2 - 1) * dy * 1.1 + (depth ? (r() - 0.3) * dy : 0);
        const ny = py - dy * (0.6 + r() * 0.8);
        pushSeg(px, py, nx, ny, w * (1 - (i / steps) * 0.45));
        if (depth === 0 && r() < 0.12 && ny > y1 + 10) walk(nx, ny, ny - (10 + r() * 25), w * 0.5, 1);
        px = nx;
        py = ny;
        if (py <= y1) break;
      }
    };
    walk(x, top, -1, 2.2, 0);
    this.boltGeo.setDrawRange(0, seg * 6);
    pos.needsUpdate = true;
    oth.needsUpdate = true;
    side.needsUpdate = true;
    wid.needsUpdate = true;
    this.flashDir.set(x - camX, top * 0.6, z - camZ).normalize();
  }

  update(time: number, dt: number, camX: number, camZ: number, halfTan: number): void {
    const u = this.rainMaterial.uniforms;
    u.uRainCam.value.set(camX, camZ, halfTan, time);
    if (!this.lightning) {
      this.flash = 0;
      this.bolt.visible = false;
      return;
    }
    this.next -= dt;
    if (this.next <= 0) {
      this.next = 4 + this.rand() * 9;
      this.strikeT = 0;
      // 2–4 return strokes
      this.pulses = [];
      const n = 2 + Math.floor(this.rand() * 3);
      let t = 0;
      for (let i = 0; i < n; i++) {
        this.pulses.push(t);
        t += 0.06 + this.rand() * 0.12;
      }
      this.buildBolt(camX, camZ, halfTan);
    }
    let f = 0;
    if (this.strikeT >= 0) {
      this.strikeT += dt;
      for (const p of this.pulses) {
        const k = this.strikeT - p;
        if (k >= 0) f = Math.max(f, Math.exp(-k * 18) * (p === 0 ? 1 : 0.75));
      }
      if (this.strikeT > 1.2) this.strikeT = -1;
    }
    this.flash = f;
    this.bolt.visible = f > 0.05;
    (this.boltMat.uniforms.uBoltColor.value as THREE.Vector3).set(14, 15, 22).multiplyScalar(Math.min(1, f * 1.4));
    this.shared.uEnvFlash.value = f;
  }

  dispose(): void {
    this.rainGeo.dispose();
    this.rainMaterial.dispose();
    this.boltGeo.dispose();
    this.boltMat.dispose();
  }
}
