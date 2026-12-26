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

const AO_FORMAT: GPUTextureFormat = 'rgba16float';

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
const SLICES: i32 = 3;
const STEPS: i32 = 2;
const PI: f32 = 3.141592653589793;
const HALF_PI: f32 = 1.5707963267948966;
const FAR_DEPTH: f32 = 60000.0;

/** Analytical perspective unprojection (2 muls + 1 div instead of mat4 * vec4), with ortho fallback. */
fn viewPos(px: vec2i) -> vec3f {
  let full = vec2i(frame.viewport.xy);
  let c = clamp(px, vec2i(0), full - 1);
  let d = textureLoad(src, c, 0).r;
  let uv = (vec2f(c) + 0.5) * frame.viewport.zw;
  let ndcXY = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  if (frame.ambientGround.w > 0.5) {
    let v = frame.invProj * vec4f(ndcXY, d, 1.0);
    return v.xyz / v.w;
  }
  let z = frame.proj[3][2] / max(d + frame.proj[2][2], 1e-7);
  return vec3f(ndcXY.x * z / frame.proj[0][0], ndcXY.y * z / frame.proj[1][1], -z);
}

fn linearZAt(px: vec2i) -> f32 {
  let full = vec2i(frame.viewport.xy);
  let c = clamp(px, vec2i(0), full - 1);
  let d = textureLoad(src, c, 0).r;
  if (d <= 0.0) { return FAR_DEPTH; }
  if (frame.ambientGround.w > 0.5) {
    let n = frame.cameraDir.w;
    let f = frame.params.x;
    return f - d * (f - n);
  }
  return frame.proj[3][2] / max(d + frame.proj[2][2], 1e-7);
}

@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let full = vec2i(frame.viewport.xy);
  let px = min(vec2i(fc.xy) * 2, full - 1);
  let d = textureLoad(src, px, 0).r;
  if (d <= 0.0) { return vec4f(1.0, FAR_DEPTH, 1.0, 1.0); }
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
  let V = normalize(-C);
  if (dot(n, V) < 0.0) { n = -n; }

  let radius = P.a.x;
  let isOrtho = frame.ambientGround.w > 0.5;
  let pxPerUnit = select(frame.proj[1][1] * 0.5 * frame.viewport.y / max(z, 1e-3), frame.proj[1][1] * 0.5 * frame.viewport.y, isOrtho);
  let sr = min(radius * pxPerUnit, P.a.w);
  let ign1 = fract(52.9829189 * fract(dot(fc.xy, vec2f(0.06711056, 0.00583715))));
  let ign2 = fract(52.9829189 * fract(dot(fc.xy + vec2f(19.7, 37.3), vec2f(0.06711056, 0.00583715))));

  // ── 1) Horizon-Based GTAO (3 IGN-rotated slices × 2 sides × 2 steps = 12 taps)
  var vis = 1.0;
  if (sr >= 1.5) {
    let invR = 1.0 / max(radius, 1e-4);
    let thickness = max(radius * 1.15, 0.25 + z * 0.006);
    var sumVis = 0.0;
    for (var s = 0; s < SLICES; s++) {
      let phi = (f32(s) + ign1) * (PI / f32(SLICES));
      let dir2 = vec2f(cos(phi), sin(phi));
      // Slice plane basis in view space (view-aligned tangent along screen direction)
      let dirV = vec3f(dir2.x, -dir2.y, 0.0);
      let orthoDir = dirV - dot(dirV, V) * V;
      let axis = normalize(cross(V, orthoDir));
      let projN = n - axis * dot(n, axis);
      let projLen = length(projN);
      if (projLen < 1e-4) {
        sumVis += 1.0;
        continue;
      }
      let cosN = clamp(dot(projN, V) / projLen, -1.0, 1.0);
      let signN = select(-1.0, 1.0, dot(orthoDir, projN) >= 0.0);
      let nAngle = signN * acos(cosN);
      let sinN = sin(nAngle);

      // Integrate both +dir and -dir horizons with thin-object falloff so masts/barrels never halo
      var cosH1 = -1.0;
      var cosH2 = -1.0;
      for (var st = 0; st < STEPS; st++) {
        let frac = (f32(st) + 0.35 + 0.55 * ign2) / f32(STEPS);
        let distPx = max(1.5, frac * frac * sr);
        let stepOff = vec2i(round(dir2 * distPx));

        let q1 = viewPos(px + stepOff) - C;
        let len1 = length(q1);
        if (len1 > 1e-4) {
          let h1 = dot(q1, V) / len1;
          let fall1 = clamp(1.0 - len1 * invR, 0.0, 1.0) * smoothstep(thickness * 2.2, thickness * 0.45, abs(q1.z));
          cosH1 = max(cosH1, mix(-1.0, h1, fall1));
        }

        let q2 = viewPos(px - stepOff) - C;
        let len2 = length(q2);
        if (len2 > 1e-4) {
          let h2 = dot(q2, V) / len2;
          let fall2 = clamp(1.0 - len2 * invR, 0.0, 1.0) * smoothstep(thickness * 2.2, thickness * 0.45, abs(q2.z));
          cosH2 = max(cosH2, mix(-1.0, h2, fall2));
        }
      }
      let h1 = nAngle + max(-acos(clamp(cosH2, -1.0, 1.0)) - nAngle, -HALF_PI);
      let h2 = nAngle + min(acos(clamp(cosH1, -1.0, 1.0)) - nAngle, HALF_PI);
      let arc1 = 0.25 * (-cos(2.0 * h1 - nAngle) + cosN + 2.0 * h1 * sinN);
      let arc2 = 0.25 * (-cos(2.0 * h2 - nAngle) + cosN + 2.0 * h2 * sinN);
      sumVis += projLen * clamp(arc1 + arc2, 0.0, 1.0);
    }
    let rawVis = clamp(sumVis / f32(SLICES), 0.0, 1.0);
    // Calibrate contrast with settings.intensity (default 2.5 → exponent ~1.25)
    vis = pow(rawVis, clamp(P.a.y * 0.5, 0.4, 2.5));
  }

  // ── 2) Zero-extra-fetch Screen-Space Sun Contact Shadows (packed in .b)
  // Eliminates shadow-map Peter-Panning on gun barrels, radar masts, deck railings, hatches, and parapets.
  var contact = 1.0;
  if (frame.sunDir.w > 0.5 && !isOrtho && z < 260.0) {
    let sunV = normalize((frame.view * vec4f(frame.sunDir.xyz, 0.0)).xyz);
    let ndl = dot(n, sunV);
    if (ndl > 0.03) {
      let rayLen = clamp(z * 0.013, 0.28, 2.1);
      let biasV = clamp(z * 0.0018, 0.02, 0.22);
      let maxThick = clamp(z * 0.0055, 0.08, 0.85);
      let origin = C + n * biasV;
      var occ = 0.0;
      for (var k = 0; k < 6; k++) {
        let t = (f32(k) + 0.3 + 0.65 * ign2) / 6.0;
        let sampleV = origin + sunV * (rayLen * t);
        if (sampleV.z >= -0.1) { break; }
        let clip = frame.proj * vec4f(sampleV, 1.0);
        let suv = vec2f(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
        if (any(suv < vec2f(0.01)) || any(suv > vec2f(0.99))) { break; }
        let spx = vec2i(suv * frame.viewport.xy);
        let zBuf = linearZAt(spx);
        let diff = (-sampleV.z) - zBuf;
        if (diff > biasV * 0.8 && diff < maxThick) {
          let edgeFade = smoothstep(maxThick, biasV, diff) * (1.0 - t * 0.45);
          occ = max(occ, edgeFade);
        }
      }
      let distFade = 1.0 - smoothstep(185.0, 260.0, z);
      contact = 1.0 - occ * distFade * 0.82;
    }
  }
  return vec4f(vis, z, contact, 1.0);
}
`;

const BLUR_WGSL = /* wgsl */ `
${COMMON_WGSL}
const GAUSS = array<f32, 4>(0.1846, 0.1452, 0.0974, 0.0558);
const GAUSS_CS = array<f32, 4>(0.16, 0.07, 0.02, 0.0);

@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let size = vec2i(P.b.xy);
  let c = vec2i(fc.xy);
  let center = textureLoad(src, c, 0).xyz;
  let z = center.y;
  let stepv = vec2i(P.b.zw);
  var sumAO = center.x * 0.2;
  var wAO = 0.2;
  var sumCS = center.z * 0.5;
  var wCS = 0.5;
  let invTol = 1.0 / max(z * 0.022, 1e-3);
  for (var k = 1; k <= 4; k++) {
    let g = GAUSS[k - 1];
    let gc = GAUSS_CS[k - 1];
    for (var s = -1; s <= 1; s += 2) {
      let t = textureLoad(src, clamp(c + stepv * (k * s), vec2i(0), size - 1), 0).xyz;
      let bil = max(0.0, 1.0 - abs(t.y - z) * invTol);
      let w = g * bil;
      sumAO += t.x * w;
      wAO += w;
      if (gc > 0.0) {
        let wc = gc * bil;
        sumCS += t.z * wc;
        wCS += wc;
      }
    }
  }
  return vec4f(sumAO / wAO, z, sumCS / wCS, 1.0);
}
`;

export class SSAO {
  readonly settings: AOSettings = { enabled: false, radius: 1.0, intensity: 2.5, strength: 0.9, bias: 0.03, maxPixels: 140 };
  private device: GPUDevice;
  private layout: GPUBindGroupLayout;
  private pipelineLayout: GPUPipelineLayout;
  private aoModule: GPUShaderModule;
  private blurModule: GPUShaderModule;
  private aoPipe: GPURenderPipeline | null = null;
  private blurPipe: GPURenderPipeline | null = null;
  private warmJob: Promise<void> | null = null;
  private params: GPUBuffer[];
  private scratch = new Float32Array(8);
  private lastParamKey = '';
  private raw: GPUTexture | null = null;
  private tmp: GPUTexture | null = null;
  private history: GPUTexture | null = null;
  private rawView: GPUTextureView | null = null;
  private tmpView: GPUTextureView | null = null;
  private historyView: GPUTextureView | null = null;
  private placeholder: GPUTexture;
  private placeholderView: GPUTextureView;
  private depthTex: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private bgCache = new WeakMap<GPUBuffer, { depth: GPUTexture; raw: GPUTexture; ao: GPUBindGroup; blurH: GPUBindGroup; blurV: GPUBindGroup }>();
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
    this.pipelineLayout = device.createPipelineLayout({ label: 'ssao', bindGroupLayouts: [this.layout] });
    this.aoModule = device.createShaderModule({ label: 'ssao', code: AO_WGSL });
    this.blurModule = device.createShaderModule({ label: 'ssao-blur', code: BLUR_WGSL });
    this.params = [0, 1, 2].map((i) => makeUniformBuffer(device, new Float32Array(8), `ssao-params-${i}`));
    this.placeholder = device.createTexture({ label: 'ssao-none', size: [1, 1], format: AO_FORMAT, usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
    this.placeholderView = this.placeholder.createView();
  }

  private pipeDesc(label: string, module: GPUShaderModule): GPURenderPipelineDescriptor {
    return {
      label,
      layout: this.pipelineLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: AO_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    };
  }

  /** True once both SSAO pipelines are compiled and ready to draw. */
  get ready(): boolean {
    return this.aoPipe !== null && this.blurPipe !== null;
  }

  /** Compile SSAO pipelines off the GPU queue (safe to call repeatedly). */
  warm(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.warmJob) return this.warmJob;
    this.warmJob = Promise.all([
      this.aoPipe
        ? Promise.resolve()
        : this.device
            .createRenderPipelineAsync(this.pipeDesc('ssao', this.aoModule))
            .then((p) => {
              this.aoPipe ??= p;
            })
            .catch(() => {}),
      this.blurPipe
        ? Promise.resolve()
        : this.device
            .createRenderPipelineAsync(this.pipeDesc('ssao-blur', this.blurModule))
            .then((p) => {
              this.blurPipe ??= p;
            })
            .catch(() => {}),
    ])
      .then(() => undefined)
      .finally(() => {
        this.warmJob = null;
      });
    return this.warmJob;
  }

  private ensurePipes(): void {
    if (!this.aoPipe) this.aoPipe = this.device.createRenderPipeline(this.pipeDesc('ssao', this.aoModule));
    if (!this.blurPipe) this.blurPipe = this.device.createRenderPipeline(this.pipeDesc('ssao-blur', this.blurModule));
  }

  /** The texture lighting samples (a 1×1 placeholder until the first run). */
  get view(): GPUTextureView {
    return this.historyView ?? this.placeholderView;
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
    this.rawView = this.raw.createView();
    this.tmpView = this.tmp.createView();
    this.historyView = this.history.createView();
    this.valid = false;
  }

  /** Compute this frame's occlusion and sun contact shadows from `sceneDepth` (full-res r32float) into history. */
  run(encoder: GPUCommandEncoder, frameUBO: GPUBuffer, sceneDepth: GPUTexture): void {
    this.ensurePipes();
    for (const t of this.trash) t.destroy();
    this.trash = [];
    const w = Math.max(1, Math.ceil(sceneDepth.width / 2));
    const h = Math.max(1, Math.ceil(sceneDepth.height / 2));
    this.ensure(w, h);
    if (this.depthTex !== sceneDepth) {
      this.depthTex = sceneDepth;
      this.depthView = sceneDepth.createView();
    }
    const s = this.settings;
    const pKey = `${s.radius}|${s.intensity}|${s.bias}|${s.maxPixels}|${w}|${h}`;
    if (pKey !== this.lastParamKey) {
      this.lastParamKey = pKey;
      const q = this.device.queue;
      const buf = this.scratch;
      buf[0] = s.radius;
      buf[1] = s.intensity;
      buf[2] = s.bias;
      buf[3] = s.maxPixels;
      buf[4] = w;
      buf[5] = h;
      buf[6] = 0;
      buf[7] = 0;
      q.writeBuffer(this.params[0], 0, buf.buffer, 0, 32);
      buf[6] = 1;
      buf[7] = 0;
      q.writeBuffer(this.params[1], 0, buf.buffer, 0, 32);
      buf[6] = 0;
      buf[7] = 1;
      q.writeBuffer(this.params[2], 0, buf.buffer, 0, 32);
    }

    let bgs = this.bgCache.get(frameUBO);
    if (!bgs || bgs.depth !== sceneDepth || bgs.raw !== this.raw) {
      const mkBG = (params: GPUBuffer, inputView: GPUTextureView): GPUBindGroup =>
        this.device.createBindGroup({
          layout: this.layout,
          entries: [
            { binding: 0, resource: { buffer: frameUBO } },
            { binding: 1, resource: { buffer: params } },
            { binding: 2, resource: inputView },
          ],
        });
      bgs = {
        depth: sceneDepth,
        raw: this.raw!,
        ao: mkBG(this.params[0], this.depthView!),
        blurH: mkBG(this.params[1], this.rawView!),
        blurV: mkBG(this.params[2], this.tmpView!),
      };
      this.bgCache.set(frameUBO, bgs);
    }

    const pass = (pipe: GPURenderPipeline, bg: GPUBindGroup, outView: GPUTextureView, label: string): void => {
      const p = encoder.beginRenderPass({ label, colorAttachments: [{ view: outView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 1, 1] }] });
      p.setPipeline(pipe);
      p.setBindGroup(0, bg);
      p.draw(3);
      p.end();
    };
    pass(this.aoPipe!, bgs.ao, this.rawView!, 'ssao');
    pass(this.blurPipe!, bgs.blurH, this.tmpView!, 'ssao-blur-h');
    pass(this.blurPipe!, bgs.blurV, this.historyView!, 'ssao-blur-v');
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
    this.rawView = this.tmpView = this.historyView = null;
    this.depthTex = null;
    this.depthView = null;
    this.valid = false;
  }
}
