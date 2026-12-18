/**
 * Targeting reticle for specials: an animated ring lying on the water surface (vertices follow the
 * CPU wave function every frame, so it rides the swell) + a soft vertical light column.
 * Teal when the target is valid, red when not. HDR additive (blooms gently), dimmed by the env haze.
 * Fixed geometry, 2 draws (none while hidden: the draw ranges collapse to 0 but the pipelines stay warm).
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector3,
} from '../../gpu';
import type { Environment } from '../contracts';

const SEG = 128;
const RINGS = 5; // radial rows: 0 (centre) … 1.2 (outer glow skirt)
const RADII = [0.0, 0.55, 0.86, 1.0, 1.2];

const RING_WGSL = /* wgsl */ `
struct RIn {
  @builtin(instance_index) inst: u32,
  @location(0) position: vec3f,
  @location(1) polar: vec2f, // angle (0..1), radius (0..1.2)
}
struct ROut {
  @builtin(position) clip: vec4f,
  @location(0) polar: vec2f,
  @location(1) wp: vec3f,
}
@vertex fn vs(in: RIn) -> ROut {
  var o: ROut;
  let wp = (instanceModel(in.inst) * vec4f(in.position, 1.0)).xyz;
  o.polar = in.polar;
  o.wp = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
fn band(r: f32, c: f32, w: f32) -> f32 { let x = (r - c) / w; return exp(-x * x); }
@fragment fn fs(in: ROut) -> @location(0) vec4f {
  if (clipDiscard(in.wp)) { discard; }
  let a = in.polar.x;
  let r = in.polar.y;
  let time = material.time;
  // generous radial widths: seen at a grazing angle from the side camera
  let lw = clamp(0.45 / material.radius, 0.02, 0.09);
  let outer = band(r, 1.0, lw);
  // rotating dashed inner ring
  let dashes = step(0.45, fract(a * 36.0 - time * 0.35));
  let inner = band(r, 0.86, lw * 0.8) * dashes * 0.8;
  // four brackets on the outer ring (rotate the other way)
  let br = fract(a * 4.0 + time * 0.08);
  let brackets = band(r, 1.07, lw * 1.2) * step(br, 0.12);
  // expanding sonar-like pulse
  let ph = fract(time * 0.7);
  let pulse = band(r, mix(0.15, 1.0, ph), lw * 2.5) * (1.0 - ph) * 0.7;
  // soft fill + centre pip
  let fill = (1.0 - smoothstep(0.2, 1.0, r)) * 0.07;
  let pip = band(r, 0.0, 0.05) * 0.8;
  // outer glow skirt
  let skirt = (1.0 - smoothstep(1.0, 1.2, r)) * step(1.0, r) * 0.12;
  let k = outer + inner + brackets + pulse + fill + pip + skirt;
  let breathe = 0.85 + 0.15 * sin(time * 4.0);
  // haze dims it with distance like everything else (transmittance only: additive light)
  let f0 = envFog(vec3f(0.0), in.wp);
  let tr = envFog(vec3f(1.0), in.wp) - f0;
  return vec4f(material.color * k * breathe * material.fade * tr, 1.0);
}
`;

const COLUMN_WGSL = /* wgsl */ `
struct CIn {
  @location(0) position: vec3f,
}
struct COut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) x: f32,
  @location(2) wp: vec3f,
}
@vertex fn vs(in: CIn) -> COut {
  var o: COut;
  o.uv = in.position.xy * 0.5 + 0.5;
  // cylindrical billboard: always faces the camera around the vertical axis
  let toCam = frame.cameraPos.xyz - material.base;
  var side = vec3f(toCam.z, 0.0, -toCam.x);
  side = side / max(length(side), 1e-4);
  o.x = in.position.x * material.width;
  let wp = material.base + side * o.x + vec3f(0.0, o.uv.y * material.height, 0.0);
  o.wp = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
@fragment fn fs(in: COut) -> @location(0) vec4f {
  if (clipDiscard(in.wp)) { discard; }
  let time = material.time;
  // MSAA evaluates varyings at the pixel centre, which can lie just outside the quad: keep h in 0..1
  // (pow of a negative base is NaN, and one NaN pixel used to bloom into a white screen)
  let h = clamp(in.uv.y, 0.0, 1.0);
  let y = h * material.height;
  let ax = abs(in.x);
  // central beam
  let core = exp(-in.x * in.x * 9.0);
  let soft = exp(-in.x * in.x * 0.35);
  let fall = pow(1.0 - h, 2.2) * smoothstep(0.0, 0.02, h);
  let bands = 0.75 + 0.25 * sin(h * 40.0 - time * 6.0);
  let beam = (core * 0.9 + soft * 0.18) * fall * bands;
  // edge curtains marking the strike width (short, fading upward)
  let ex = (ax - material.radius) / 0.18;
  let e = exp(-ex * ex);
  let edgeFall = exp(-y / 2.6) * smoothstep(0.0, 0.15, y);
  let march = 0.7 + 0.3 * sin(y * 3.0 - time * 5.0);
  let edges = e * edgeFall * march * 0.9;
  // faint light curtain between the edges, hugging the water
  let fill = step(ax, material.radius) * exp(-y / 1.2) * 0.07;
  let k = beam + edges + fill;
  let f0 = envFog(vec3f(0.0), in.wp);
  let tr = envFog(vec3f(1.0), in.wp) - f0;
  return vec4f(material.color * k * material.fade * tr, 1.0);
}
`;

export class Reticle {
  readonly group = new Group();
  private ring: Mesh;
  private column: Mesh;
  private ringGeo: BufferGeometry;
  private colGeo: PlaneGeometry;
  private positions: Float32Array;
  private ringMat: ShaderMaterial;
  private colMat: ShaderMaterial;
  private x: number | null = null;
  private radius = 10;
  private valid = true;
  private fade = 0;
  private color = new Vector3();
  private readonly teal = new Vector3(0.18, 0.95, 0.82).multiplyScalar(2.2);
  private readonly red = new Vector3(1.0, 0.16, 0.12).multiplyScalar(2.4);
  private readonly u = {
    time: { value: 0 },
    color: { value: this.color },
    radius: { value: 10 },
    fade: { value: 0 },
  };
  private readonly cu = {
    time: this.u.time,
    color: this.u.color,
    fade: this.u.fade,
    radius: this.u.radius,
    base: { value: new Vector3() },
    height: { value: 34 },
    width: { value: 2 },
  };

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
    const idx = new Uint16Array((RINGS - 1) * SEG * 6);
    let w = 0;
    for (let j = 0; j < RINGS - 1; j++) {
      for (let i = 0; i < SEG; i++) {
        const a = j * (SEG + 1) + i;
        const b = a + 1;
        const c = a + SEG + 1;
        const d = c + 1;
        idx[w++] = a;
        idx[w++] = c;
        idx[w++] = b;
        idx[w++] = b;
        idx[w++] = c;
        idx[w++] = d;
      }
    }
    this.ringGeo = new BufferGeometry();
    const pa = new BufferAttribute(this.positions, 3);
    pa.setUsage(DynamicDrawUsage);
    this.ringGeo.setAttribute('position', pa);
    this.ringGeo.setAttribute('polar', new BufferAttribute(polar, 2));
    this.ringGeo.setIndex(new BufferAttribute(idx, 1));
    const common = {
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      side: DoubleSide,
    } as const;
    this.ringMat = new ShaderMaterial({
      name: 'fx.reticle.ring',
      code: RING_WGSL,
      attributes: ['position', 'polar'],
      uniforms: this.u,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      ...common,
    });
    this.ring = new Mesh(this.ringGeo, this.ringMat);
    this.ring.name = 'fx.reticle.ring';
    this.ring.frustumCulled = false;
    this.ring.matrixAutoUpdate = false;
    this.ring.renderOrder = 11;

    this.colGeo = new PlaneGeometry(2, 2);
    this.colMat = new ShaderMaterial({
      name: 'fx.reticle.column',
      code: COLUMN_WGSL,
      attributes: ['position'],
      uniforms: this.cu,
      ...common,
    });
    this.column = new Mesh(this.colGeo, this.colMat);
    this.column.name = 'fx.reticle.column';
    this.column.frustumCulled = false;
    this.column.matrixAutoUpdate = false;
    this.column.renderOrder = 11;
    this.group.add(this.ring, this.column);
    // stays "visible" (pipelines are built by renderer.compile) but draws nothing until used
    this.ringGeo.setDrawRange(0, 0);
    this.colGeo.setDrawRange(0, 0);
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
      this.colGeo.setDrawRange(0, 0);
      return;
    }
    this.ringGeo.setDrawRange(0, Infinity);
    this.colGeo.setDrawRange(0, Infinity);
    const goal = this.valid ? this.teal : this.red;
    this.color.lerp(goal, Math.min(1, dt * 12));
    const u = this.u;
    u.time.value = time;
    u.fade.value = this.fade;
    u.radius.value = this.radius;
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
    const attr = this.ringGeo.getAttribute('position') as BufferAttribute;
    attr.needsUpdate = true;
    this.cu.base.value.set(cx, this.env.waterHeight(cx, cz), cz);
    this.cu.width.value = R + 1.2;
  }

  materials(): ShaderMaterial[] {
    return [this.ringMat, this.colMat];
  }

  dispose(): void {
    this.ringGeo.dispose();
    this.colGeo.dispose();
    this.ringMat.dispose();
    this.colMat.dispose();
  }
}
