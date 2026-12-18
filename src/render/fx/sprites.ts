/**
 * Per-frame sprite batch: instanced quads rewritten by the CPU every frame (tracers, projectile glows,
 * rocket motors, jet engine glows). One draw call; only [0, count) is uploaded. Emissive / blackbody
 * shading identical to the particle pools, with env fog transmittance; HDR output feeds the bloom.
 */
import {
  AddEquation,
  BufferAttribute,
  CustomBlending,
  DynamicDrawUsage,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  ShaderMaterial,
} from '../../gpu';
import type { Renderer } from '../../gpu';
import type { FxUniforms } from './materials';
import { ATLAS_GRID, FX_BLACKBODY_WGSL } from './shaders';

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

const SPRITE_WGSL = /* wgsl */ `
${FX_BLACKBODY_WGSL}
const SF_EMISSIVE: u32 = 1u;
const SF_FIRE: u32 = 2u;
const SF_BASE: u32 = 4u;
const SF_ABOVE: u32 = 16u;
const FX_GRID: f32 = ${ATLAS_GRID}.0;

struct SIn {
  @location(0) position: vec3f,
  @location(1) b0: vec4f, // pos, size (half width)
  @location(2) b1: vec4f, // axis (world, length = full length), aspect
  @location(3) b2: vec4f, // rgb, alpha (occlusion)
  @location(4) b3: vec4f, // frame, flags, emit, rot
}
struct SOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) wp: vec3f,
  @location(2) color: vec4f,
  @location(3) emit: f32,
  @location(4) @interpolate(flat) flags: u32,
}

@vertex fn vs(in: SIn) -> SOut {
  var o: SOut;
  let fl = u32(in.b3.y + 0.5);
  o.flags = fl;
  let camR = frame.invView[0].xyz;
  let camU = frame.invView[1].xyz;
  var X: vec3f;
  var Y: vec3f;
  var ext = vec2f(in.b0.w, in.b0.w * in.b1.w);
  var center = in.b0.xyz;
  let al = length(in.b1.xyz);
  if (al > 1e-6) {
    let av = (frame.view * vec4f(in.b1.xyz, 0.0)).xyz;
    let l = length(av.xy);
    var d = vec2f(1.0, 0.0);
    if (l > 1e-6) { d = av.xy / l; }
    X = camR * d.x + camU * d.y;
    Y = -camR * d.y + camU * d.x;
    let halfLen = 0.5 * l + in.b0.w;
    ext = vec2f(halfLen, in.b0.w * in.b1.w);
    if ((fl & SF_BASE) != 0u) { center = in.b0.xyz + X * halfLen * 0.85; }
    else { center = in.b0.xyz - X * (halfLen - in.b0.w); }
  } else {
    let c = cos(in.b3.w);
    let s = sin(in.b3.w);
    X = camR * c + camU * s;
    Y = -camR * s + camU * c;
  }
  let wp = center + X * in.position.x * ext.x + Y * in.position.y * ext.y;
  o.wp = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  let fr = in.b3.x;
  let cell = vec2f(fr - FX_GRID * floor(fr / FX_GRID), floor(fr / FX_GRID));
  o.uv = (cell + vec2f(in.position.x * 0.5 + 0.5, 0.5 - in.position.y * 0.5)) / FX_GRID;
  o.color = in.b2;
  o.emit = in.b3.z;
  return o;
}

@fragment fn fs(in: SOut) -> @location(0) vec4f {
  let tex = textureSample(fxAtlas, fxAtlas_s, in.uv);
  let cov = tex.b;
  let aux = tex.a;
  var a = cov;
  if ((in.flags & SF_ABOVE) != 0u && envUnderwater(in.wp) > 0.5) { a = 0.0; }
  if (a < 0.002) { discard; }
  var em: vec3f;
  if ((in.flags & SF_FIRE) != 0u) {
    let T = in.emit * (0.42 + 0.78 * aux);
    em = fxBlackbody(T, material.fireGain) * (0.35 + 0.65 * cov) * in.color.rgb;
  } else {
    em = mix(in.color.rgb, vec3f(1.0), aux * 0.7) * in.emit * (cov + aux * 1.5);
  }
  let occ = in.color.a * a;
  let f0 = envFog(vec3f(0.0), in.wp);
  let full = envFog(em * a, in.wp);
  // fog(em·a) − fog(0) = em·a·T; in-scatter only behind the occluding part
  return vec4f(full - f0 + f0 * occ, occ);
}
`;

export class SpriteBatch {
  readonly mesh: Mesh;
  readonly material: ShaderMaterial;
  private geometry: InstancedBufferGeometry;
  private buffer!: InstancedInterleavedBuffer;
  private data!: Float32Array;
  private capacity = 0;
  private n = 0;

  constructor(
    name: string,
    u: FxUniforms,
    capacity = 1024,
    private readonly renderer: Renderer | null = null,
  ) {
    this.geometry = new InstancedBufferGeometry();
    this.geometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.geometry.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
    this.allocate(capacity);
    this.material = new ShaderMaterial({
      name: 'fx.sprites.' + name,
      code: SPRITE_WGSL,
      uniforms: { fireGain: u.fireGain, fxAtlas: u.atlas },
      attributes: ['position', 'b0', 'b1', 'b2', 'b3'],
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: CustomBlending,
      blendEquation: AddEquation,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor,
    });
    this.mesh = new Mesh(this.geometry, this.material);
    this.mesh.name = 'fx.sprites.' + name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    // one degenerate (zero-size) sprite until the first frame, so renderer.compile() builds the pipeline
    this.geometry.instanceCount = 1;
  }

  /** Draw one invisible sprite until the next end() (pipeline warm-up through renderer.compile). */
  warmup(): void {
    this.data.fill(0, 0, STRIDE);
    this.buffer.addUpdateRange(0, STRIDE);
    this.buffer.needsUpdate = true;
    if (this.geometry.instanceCount === 0) this.geometry.instanceCount = 1;
  }

  private allocate(cap: number): void {
    const old = this.data;
    this.capacity = cap;
    this.data = new Float32Array(cap * STRIDE);
    if (old) this.data.set(old.subarray(0, Math.min(old.length, this.data.length)));
    if (this.buffer) this.renderer?.resources.releaseBuffer(this.buffer);
    this.buffer = new InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(DynamicDrawUsage);
    for (let i = 0; i < 4; i++) this.geometry.setAttribute('b' + i, new InterleavedBufferAttribute(this.buffer, 4, i * 4));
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

  /** Upload this frame's sprites (an empty frame draws nothing). */
  end(): void {
    if (this.ended) this.n = 0;
    this.ended = true;
    this.geometry.instanceCount = this.n;
    if (this.n > 0) {
      this.buffer.clearUpdateRanges();
      this.buffer.addUpdateRange(0, this.n * STRIDE);
      this.buffer.needsUpdate = true;
    }
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.renderer?.resources.releaseBuffer(this.buffer);
  }
}
