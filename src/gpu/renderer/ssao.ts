/**
 * Screen-space ambient occlusion for the main view.
 *
 * After the opaque pass the renderer copies the depth buffer (sceneDepth, raw reversed-Z in r32float);
 * this module turns it into a half-resolution obscurance texture (R = ambient visibility, G = linear
 * view depth) with a normal-oriented, distance-weighted hemisphere estimator (SAO-style spiral taps)
 * and a separable depth-aware blur.
 *
 * The result is consumed by the *next* frame's lighting through reprojection (frame.prevViewProj is
 * the view-projection the history was computed with), so occlusion darkens only the indirect terms —
 * sunlit surfaces keep their direct light, which is what makes the effect read as contact shading
 * rather than dirt. Disoccluded / mismatched pixels (depth test in screenAO) fall back to 1.
 */
import { ShaderStage, TextureUsage } from '../core/flags';
import { FRAME_STRUCT_WGSL } from '../shaders/frame';
import { makeUniformBuffer } from '../post/fullscreen';

export interface AOSettings {
  /** Master switch (also requires a render with `opaqueCopy` and `ao` on). */
  enabled: boolean;
  /** World-space sampling radius. */
  radius: number;
  /** Obscurance strength (0 = none). */
  intensity: number;
  /** Fraction of the occlusion applied to lighting (0..1). */
  strength: number;
  /** Ignore tiny depth differences (world units, scaled with distance). */
  bias: number;
  /** Largest screen-space radius in pixels at full resolution (keeps close-ups fast). */
  maxPixels: number;
  /** Show the ambient visibility instead of lit color (lit materials only). */
  debug?: boolean;
}

const AO_FORMAT: GPUTextureFormat = 'rg16float';

const COMMON_WGSL = /* wgsl */ `
${FRAME_STRUCT_WGSL}
struct AOParams {
  a: vec4f, // radius, intensity, bias, maxPixels
  b: vec4f, // aoW, aoH, step.x, step.y (blur direction)
}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<uniform> P: AOParams;
@group(0) @binding(2) var src: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const AO_WGSL = /* wgsl */ `
${COMMON_WGSL}
const TAPS: i32 = 12;
const SPIRAL_TURNS: f32 = 7.0;
const FAR_DEPTH: f32 = 60000.0;

fn viewPos(px: vec2i) -> vec3f {
  let full = vec2i(frame.viewport.xy);
  let c = clamp(px, vec2i(0), full - 1);
  let d = textureLoad(src, c, 0).r;
  let uv = (vec2f(c) + 0.5) * frame.viewport.zw;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let v = frame.invProj * ndc;
  return v.xyz / v.w;
}

@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let full = vec2i(frame.viewport.xy);
  let px = min(vec2i(fc.xy) * 2, full - 1);
  let d = textureLoad(src, px, 0).r;
  if (d <= 0.0) { return vec4f(1.0, FAR_DEPTH, 0.0, 1.0); }
  let C = viewPos(px);
  let z = -C.z;
  // normal from the flatter neighbour on each axis (avoids smearing across silhouettes)
  let l = viewPos(px - vec2i(1, 0));
  let r = viewPos(px + vec2i(1, 0));
  let u = viewPos(px - vec2i(0, 1));
  let dn = viewPos(px + vec2i(0, 1));
  let dx = select(C - l, r - C, abs(r.z - C.z) < abs(C.z - l.z));
  let dy = select(C - u, dn - C, abs(dn.z - C.z) < abs(C.z - u.z));
  var n = normalize(cross(dy, dx));
  if (dot(n, -C) < 0.0) { n = -n; }

  let radius = P.a.x;
  let isOrtho = frame.ambientGround.w > 0.5;
  // projected radius in full-res pixels
  let pxPerUnit = select(frame.proj[1][1] * 0.5 * frame.viewport.y / max(z, 1e-3), frame.proj[1][1] * 0.5 * frame.viewport.y, isOrtho);
  let sr = min(radius * pxPerUnit, P.a.w);
  if (sr < 1.5) { return vec4f(1.0, z, 0.0, 1.0); }

  // interleaved gradient noise rotates the spiral per pixel; the blur removes the pattern
  let ign = fract(52.9829189 * fract(dot(fc.xy, vec2f(0.06711056, 0.00583715))));
  let phi = ign * 6.2831853;
  let r2 = radius * radius;
  let bias = P.a.z * (1.0 + z * 0.01);
  var occ = 0.0;
  for (var i = 0; i < TAPS; i++) {
    let alpha = (f32(i) + 0.5) / f32(TAPS);
    let ang = alpha * SPIRAL_TURNS * 6.2831853 + phi;
    let off = vec2f(cos(ang), sin(ang)) * (alpha * sr);
    let Q = viewPos(px + vec2i(round(off)));
    let v = Q - C;
    let vv = dot(v, v);
    let vn = dot(v, n);
    let fall = max(r2 - vv, 0.0) / r2;
    occ += fall * fall * max((vn - bias) / sqrt(vv + 1e-4 * r2), 0.0);
  }
  let vis = clamp(1.0 - occ * P.a.y * (2.0 / f32(TAPS)), 0.0, 1.0);
  return vec4f(vis, z, 0.0, 1.0);
}
`;

const BLUR_WGSL = /* wgsl */ `
${COMMON_WGSL}
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let size = vec2i(P.b.xy);
  let c = vec2i(fc.xy);
  let center = textureLoad(src, c, 0).xy;
  let z = center.y;
  let stepv = vec2i(P.b.zw);
  var sum = center.x * 0.2;
  var wsum = 0.2;
  // 9-tap gaussian weights (sigma ~ 2.5 texels) times depth similarity
  for (var k = 1; k <= 4; k++) {
    let g = exp(-f32(k * k) / 12.5) * 0.2;
    for (var s = -1; s <= 1; s += 2) {
      let t = textureLoad(src, clamp(c + stepv * (k * s), vec2i(0), size - 1), 0).xy;
      let w = g * max(0.0, 1.0 - abs(t.y - z) / max(z * 0.03, 1e-3));
      sum += t.x * w;
      wsum += w;
    }
  }
  return vec4f(sum / wsum, z, 0.0, 1.0);
}
`;

export class SSAO {
  readonly settings: AOSettings = { enabled: false, radius: 1.0, intensity: 2.5, strength: 0.9, bias: 0.03, maxPixels: 140 };
  private device: GPUDevice;
  private layout: GPUBindGroupLayout;
  private aoPipe: GPURenderPipeline;
  private blurPipe: GPURenderPipeline;
  private params: GPUBuffer[];
  private raw: GPUTexture | null = null;
  private tmp: GPUTexture | null = null;
  private history: GPUTexture | null = null;
  private placeholder: GPUTexture;
  private trash: GPUTexture[] = [];
  /** True once `history` holds a result that matches its view-projection. */
  valid = false;

  constructor(device: GPUDevice) {
    this.device = device;
    // explicit layout: the blur does not read the frame uniforms, and 'auto' would drop that binding
    const F = ShaderStage.FRAGMENT;
    this.layout = device.createBindGroupLayout({
      label: 'ssao',
      entries: [
        { binding: 0, visibility: F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, buffer: { type: 'uniform' } },
        { binding: 2, visibility: F, texture: { sampleType: 'unfilterable-float' } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ label: 'ssao', bindGroupLayouts: [this.layout] });
    const mk = (label: string, code: string): GPURenderPipeline => {
      const module = device.createShaderModule({ label, code });
      return device.createRenderPipeline({
        label,
        layout: pipelineLayout,
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: AO_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      });
    };
    this.aoPipe = mk('ssao', AO_WGSL);
    this.blurPipe = mk('ssao-blur', BLUR_WGSL);
    this.params = [0, 1, 2].map((i) => makeUniformBuffer(device, new Float32Array(8), `ssao-params-${i}`));
    this.placeholder = device.createTexture({ label: 'ssao-none', size: [1, 1], format: AO_FORMAT, usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
  }

  /** The texture lighting samples (a 1×1 placeholder until the first run). */
  get view(): GPUTextureView {
    return (this.history ?? this.placeholder).createView();
  }

  private ensure(w: number, h: number): void {
    if (this.history && this.history.width === w && this.history.height === h) return;
    // the old history may already be bound by this frame's (unsubmitted) opaque pass: destroy next run
    for (const t of [this.raw, this.tmp, this.history]) if (t) this.trash.push(t);
    const mk = (label: string): GPUTexture =>
      this.device.createTexture({ label, size: [w, h], format: AO_FORMAT, usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING });
    this.raw = mk('ssao-raw');
    this.tmp = mk('ssao-tmp');
    this.history = mk('ssao-history');
    this.valid = false;
  }

  /** Compute this frame's occlusion from `sceneDepth` (full-res r32float) into the history texture. */
  run(encoder: GPUCommandEncoder, frameUBO: GPUBuffer, sceneDepth: GPUTexture): void {
    for (const t of this.trash) t.destroy();
    this.trash = [];
    const w = Math.max(1, Math.ceil(sceneDepth.width / 2));
    const h = Math.max(1, Math.ceil(sceneDepth.height / 2));
    this.ensure(w, h);
    const s = this.settings;
    const q = this.device.queue;
    const base = [s.radius, s.intensity, s.bias, s.maxPixels];
    q.writeBuffer(this.params[0], 0, new Float32Array([...base, w, h, 0, 0]));
    q.writeBuffer(this.params[1], 0, new Float32Array([...base, w, h, 1, 0]));
    q.writeBuffer(this.params[2], 0, new Float32Array([...base, w, h, 0, 1]));
    const pass = (pipe: GPURenderPipeline, params: GPUBuffer, input: GPUTexture, out: GPUTexture, label: string): void => {
      const bg = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: frameUBO } },
          { binding: 1, resource: { buffer: params } },
          { binding: 2, resource: input.createView() },
        ],
      });
      const p = encoder.beginRenderPass({ label, colorAttachments: [{ view: out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] }] });
      p.setPipeline(pipe);
      p.setBindGroup(0, bg);
      p.draw(3);
      p.end();
    };
    pass(this.aoPipe, this.params[0], sceneDepth, this.raw!, 'ssao');
    pass(this.blurPipe, this.params[1], this.raw!, this.tmp!, 'ssao-blur-h');
    pass(this.blurPipe, this.params[2], this.tmp!, this.history!, 'ssao-blur-v');
    this.valid = true;
  }

  destroy(): void {
    for (const t of this.trash) t.destroy();
    this.trash = [];
    this.raw?.destroy();
    this.tmp?.destroy();
    this.history?.destroy();
    this.placeholder.destroy();
    for (const p of this.params) p.destroy();
    this.raw = this.tmp = this.history = null;
    this.valid = false;
  }
}
