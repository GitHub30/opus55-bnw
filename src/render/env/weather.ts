/**
 * Storm weather: camera-relative rain streaks (instanced screen-aligned quads, one draw call) and
 * lightning (random strikes with flickering flash intensity that drives the sky, clouds, haze and the
 * hemisphere fill, plus a branching HDR bolt rebuilt in a preallocated buffer on each strike).
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  ShaderMaterial,
  Sphere,
  Vector3,
  Vector4,
} from '../../gpu';
import type { EnvUniforms } from './shared';
import { rng } from './waves';

const RAIN_WGSL = /* wgsl */ `
struct VIn { @location(0) position: vec3f, @location(1) seed: vec4f }
struct VOut { @builtin(position) clip: vec4f, @location(0) a: f32, @location(1) world: vec3f, @location(2) u: f32 }
@vertex fn vs(in: VIn) -> VOut {
  let cam = material.rainCam;
  let wind = material.rainWind;
  let res = frame.viewport.xy;
  let t = cam.w;
  let depth = 14.0 + in.seed.z * in.seed.z * 220.0;
  let z = cam.y - depth;
  let W = depth * cam.z * 2.4 + 8.0;
  let H = 70.0;
  let fall = wind.y * (0.85 + 0.3 * in.seed.w);
  let ph = in.seed.y * H + t * fall;
  let y = 58.0 - (ph - H * floor(ph / H));
  let x = cam.x + (fract(in.seed.x - cam.x / W + t * wind.x / W) - 0.5) * W;
  let head = vec3f(x, y, z);
  let vel = vec3f(wind.x, -fall, 0.0);
  let tail = head - vel * wind.z;
  let ch = frame.viewProj * vec4f(head, 1.0);
  let ct = frame.viewProj * vec4f(tail, 1.0);
  let sh = ch.xy / ch.w;
  let st = ct.xy / ct.w;
  let dir = normalize((sh - st) * res + 1e-5);
  let perp = vec2f(-dir.y, dir.x) / res * (1.1 + in.seed.w * 0.8);
  var c = mix(ct, ch, in.position.y);
  c = vec4f(c.xy + perp * in.position.x * c.w, c.zw);
  var o: VOut;
  o.u = in.position.x;
  o.world = mix(tail, head, in.position.y);
  o.a = (0.35 + 0.65 * in.seed.w) * smoothstep(240.0, 30.0, depth);
  o.clip = c;
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  if (in.world.y < envWaterHeight(in.world.xz)) { discard; }
  let a = in.a * (1.0 - in.u * in.u) * material.rainColor.w;
  let c = (material.rainColor.rgb + env.hazeTint.w * vec3f(0.5, 0.55, 0.7)) * a;
  return vec4f(envFogTransmit(c, in.world), 1.0);
}
`;

const BOLT_WGSL = /* wgsl */ `
struct VIn { @location(0) position: vec3f, @location(1) other: vec3f, @location(2) side: f32, @location(3) width: f32 }
struct VOut { @builtin(position) clip: vec4f, @location(0) side: f32, @location(1) world: vec3f }
@vertex fn vs(in: VIn) -> VOut {
  let res = frame.viewport.xy;
  var a = frame.viewProj * vec4f(in.position, 1.0);
  let b = frame.viewProj * vec4f(in.other, 1.0);
  let d = normalize((b.xy / b.w - a.xy / a.w) * res + 1e-5);
  let n = vec2f(-d.y, d.x) / res * in.width;
  a = vec4f(a.xy + n * in.side * a.w, a.zw);
  var o: VOut;
  o.side = in.side;
  o.world = in.position;
  o.clip = a;
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let core = 1.0 - smoothstep(0.0, 1.0, abs(in.side));
  return vec4f(envFogTransmit(material.boltColor.rgb * (0.35 + core * core * 1.6), in.world), 1.0);
}
`;

const MAX_BOLT_SEG = 160;

export class Weather {
  readonly group = new Group();
  readonly rain: Mesh;
  readonly rainMaterial: ShaderMaterial;
  private readonly rainGeo: InstancedBufferGeometry;
  readonly bolt: Mesh;
  private readonly boltGeo: BufferGeometry;
  private readonly boltMat: ShaderMaterial;
  readonly rainCam = { value: new Vector4() };
  /** wind x, fall speed, streak length (s) */
  readonly rainWind = { value: new Vector4(-9, 46, 0.03, 0) };
  /** rgb: streak colour, w: amount */
  readonly rainColor = { value: new Vector4(0.22, 0.24, 0.27, 1) };
  readonly boltColor = { value: new Vector4(14, 15, 22, 0) };
  /** Lightning state. */
  flash = 0;
  readonly flashDir = new Vector3(0, 0.1, -1);
  private next = 3;
  private strikeT = -1;
  private pulses: number[] = [];
  private readonly rand = rng(9133);
  lightning = false;

  constructor(private readonly env: EnvUniforms, maxDrops: number) {
    this.group.name = 'env.weather';
    this.rainGeo = new InstancedBufferGeometry();
    this.rainGeo.setAttribute('position', new BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0]), 3));
    this.rainGeo.setIndex(new BufferAttribute(new Uint16Array([0, 2, 1, 1, 2, 3]), 1));
    const r = rng(31337);
    const seeds = new Float32Array(maxDrops * 4);
    for (let i = 0; i < seeds.length; i++) seeds[i] = r();
    this.rainGeo.setAttribute('seed', new InstancedBufferAttribute(seeds, 4));
    this.rainGeo.instanceCount = maxDrops;
    this.rainGeo.boundingSphere = new Sphere(new Vector3(), 1e9);
    this.rainMaterial = new ShaderMaterial({
      name: 'env.rain',
      code: RAIN_WGSL,
      uniforms: { rainCam: this.rainCam, rainWind: this.rainWind, rainColor: this.rainColor },
      attributes: ['position', 'seed'],
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      premultipliedAlpha: true,
      side: 2,
      fog: false,
    });
    this.rain = new Mesh(this.rainGeo, this.rainMaterial);
    this.rain.name = 'env.rain';
    this.rain.frustumCulled = false;
    this.rain.renderOrder = 20;
    this.group.add(this.rain);

    // bolt ribbon (two vertices per segment end, quads expanded in screen space)
    this.boltGeo = new BufferGeometry();
    const n = MAX_BOLT_SEG * 4;
    this.boltGeo.setAttribute('position', new BufferAttribute(new Float32Array(n * 3), 3).setUsage(DynamicDrawUsage));
    this.boltGeo.setAttribute('other', new BufferAttribute(new Float32Array(n * 3), 3).setUsage(DynamicDrawUsage));
    this.boltGeo.setAttribute('side', new BufferAttribute(new Float32Array(n), 1).setUsage(DynamicDrawUsage));
    this.boltGeo.setAttribute('width', new BufferAttribute(new Float32Array(n), 1).setUsage(DynamicDrawUsage));
    const idx = new Uint16Array(MAX_BOLT_SEG * 6);
    for (let i = 0; i < MAX_BOLT_SEG; i++) {
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b + 2, b + 1, b + 3], i * 6);
    }
    this.boltGeo.setIndex(new BufferAttribute(idx, 1));
    this.boltGeo.setDrawRange(0, 0);
    this.boltGeo.boundingSphere = new Sphere(new Vector3(), 1e9);
    this.boltMat = new ShaderMaterial({
      name: 'env.bolt',
      code: BOLT_WGSL,
      uniforms: { boltColor: this.boltColor },
      attributes: ['position', 'other', 'side', 'width'],
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      premultipliedAlpha: true,
      side: 2,
      fog: false,
    });
    this.bolt = new Mesh(this.boltGeo, this.boltMat);
    this.bolt.name = 'env.bolt';
    this.bolt.frustumCulled = false;
    this.bolt.visible = false;
    this.bolt.renderOrder = 19;
    this.group.add(this.bolt);
  }

  setDrops(n: number): void {
    const max = (this.rainGeo.getAttribute('seed') as InstancedBufferAttribute).count;
    this.rainGeo.instanceCount = Math.max(0, Math.min(max, n));
  }

  private buildBolt(camX: number, camZ: number, halfTan: number): void {
    const r = this.rand;
    const d = 700 + r() * 1700;
    const z = camZ - d;
    const x = camX + (r() * 2 - 1) * d * halfTan * 0.85;
    const top = 70 + r() * 25;
    const pos = this.boltGeo.getAttribute('position') as BufferAttribute;
    const oth = this.boltGeo.getAttribute('other') as BufferAttribute;
    const side = this.boltGeo.getAttribute('side') as BufferAttribute;
    const wid = this.boltGeo.getAttribute('width') as BufferAttribute;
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
    this.rainCam.value.set(camX, camZ, halfTan, time);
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
    this.boltColor.value.set(14, 15, 22, 0).multiplyScalar(Math.min(1, f * 1.4));
    this.env.hazeTint.value.w = f;
  }

  dispose(): void {
    this.rainGeo.dispose();
    this.rainMaterial.dispose();
    this.boltGeo.dispose();
    this.boltMat.dispose();
  }
}
