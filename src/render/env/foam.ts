/**
 * Dynamic foam map over the battle lane (x ∈ [-460, 460], z ∈ [-40, 14]).
 * One pass per frame does   dst' = whitecapInjection + dst · decay   (blend ONE, SRC_ALPHA), then all
 * queued addFoam() splats are drawn as instanced soft discs with additive blending (a tiny raw pipeline:
 * one instanced draw). Foam therefore persists and slowly dissolves (~6 s) behind wakes, impacts and
 * breaking crests.
 */
import { BufferUsage, FullscreenPass, Vector4, type Renderer, type RenderTarget } from '../../gpu';
import { gerstnerWGSL, type WaveSet } from './waves';
import { storageTarget } from './gpu';

export const FOAM_RECT = { x0: -460, z0: -40, x1: 460, z1: 14 };
const MAX_SPLATS = 1024;

const SPLAT_WGSL = /* wgsl */ `
struct SU { rect: vec4f }
@group(0) @binding(0) var<uniform> U: SU;
struct VIn { @location(0) splat: vec4f, @builtin(vertex_index) vi: u32 }
struct VOut { @builtin(position) pos: vec4f, @location(0) local: vec2f, @location(1) amount: f32, @location(2) world: vec2f }
@vertex fn vs(in: VIn) -> VOut {
  var corners = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0));
  let q = corners[in.vi];
  let c = in.splat.xy + q * in.splat.z;
  var o: VOut;
  o.local = q;
  o.amount = in.splat.w;
  o.world = c;
  let uv = (c - U.rect.xy) / U.rect.zw;
  // uv.y = 0 is texel row 0 (top of the target)
  o.pos = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  return o;
}
fn h12(p: vec2f) -> f32 { var p3 = fract(vec3f(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
fn vn(p: vec2f) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2f(1.0, 0.0)), f.x), mix(h12(i + vec2f(0.0, 1.0)), h12(i + vec2f(1.0, 1.0)), f.x), f.y);
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let r = length(in.local);
  if (r > 1.0) { discard; }
  let n = vn(in.world * 0.9) * 0.6 + vn(in.world * 2.3) * 0.4;
  let fall = exp(-r * r * 2.6) * (1.0 - smoothstep(0.8, 1.0, r));
  let a = in.amount * fall * (0.55 + 0.9 * n);
  return vec4f(a, a, a, 1.0);
}`;

export class FoamMap {
  readonly target: RenderTarget;
  private readonly decay: FullscreenPass;
  private readonly decayU: { decay: { value: number }; inject: { value: number }; rect: { value: Vector4 } };
  private readonly splatPipe: GPURenderPipeline;
  private readonly splatBuf: GPUBuffer;
  private readonly splatUBO: GPUBuffer;
  private readonly splatBG: GPUBindGroup;
  private readonly upload = new Float32Array(MAX_SPLATS * 4);
  /** Ring buffer of pending splats: x, z, radius, amount + the foam clock when each was added. */
  private readonly queue = new Float32Array(MAX_SPLATS * 4);
  private readonly born = new Float64Array(MAX_SPLATS);
  private queued = 0;
  private head = 0;
  private clock = 0;
  private pendingDt = 0;
  private cleared = false;
  /** Decay time constant (s): foam fades to ~2 % in ≈ 6 s. */
  readonly tau = 1.55;
  whitecaps = 0;
  readonly rect = new Vector4(FOAM_RECT.x0, FOAM_RECT.z0, 1 / (FOAM_RECT.x1 - FOAM_RECT.x0), 1 / (FOAM_RECT.z1 - FOAM_RECT.z0));

  constructor(
    private readonly renderer: Renderer,
    waves: WaveSet,
    lowSpec: boolean,
  ) {
    const dev = renderer.device;
    const nx = lowSpec ? 1024 : 2048;
    const nz = lowSpec ? 64 : 128;
    this.target = storageTarget(nx, nz, 'rgba16float', { label: 'env.foamMap' });
    const rect = new Vector4(FOAM_RECT.x0, FOAM_RECT.z0, FOAM_RECT.x1 - FOAM_RECT.x0, FOAM_RECT.z1 - FOAM_RECT.z0);
    this.decayU = { decay: { value: 1 }, inject: { value: 0 }, rect: { value: rect } };
    this.decay = new FullscreenPass(dev, renderer.resources, {
      name: 'env.foamDecay',
      uniforms: { ...waves.uniforms, ...this.decayU } as never,
      fragment: /* wgsl */ `
${gerstnerWGSL('u')}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  var add = 0.0;
  if (u.inject > 0.0) {
    let p = u.rect.xy + in.uv * u.rect.zw;
    let e = wvGerstner(p);
    add = smoothstep(0.62, 0.28, wvJacobian(e)) * u.inject;
  }
  return vec4f(add, add, add, u.decay);
}`,
      blend: {
        color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
        alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
      },
    });

    const module = dev.createShaderModule({ label: 'env.foamSplat', code: SPLAT_WGSL });
    this.splatPipe = dev.createRenderPipeline({
      label: 'env.foamSplat',
      layout: 'auto',
      vertex: {
        module,
        entryPoint: 'vs',
        buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }],
      },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{ format: 'rgba16float', blend: { color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' }, alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' } } }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.splatBuf = dev.createBuffer({ label: 'env.foamSplats', size: MAX_SPLATS * 16, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });
    this.splatUBO = dev.createBuffer({ label: 'env.foamSplatU', size: 16, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
    dev.queue.writeBuffer(this.splatUBO, 0, new Float32Array([rect.x, rect.y, rect.z, rect.w]));
    this.splatBG = dev.createBindGroup({ layout: this.splatPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: this.splatUBO } }] });
  }

  add(x: number, z: number, radius: number, amount: number): void {
    if (x < FOAM_RECT.x0 - radius || x > FOAM_RECT.x1 + radius || z < FOAM_RECT.z0 - radius || z > FOAM_RECT.z1 + radius) return;
    if (!(radius > 0) || !(amount > 0)) return;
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

  /** Record decay + splats into the encoder. */
  render(enc: GPUCommandEncoder): void {
    const dt = Math.min(this.pendingDt, 60);
    this.pendingDt = 0;
    if (!this.cleared) {
      this.decayU.decay.value = 0;
      this.decayU.inject.value = 0;
      this.decay.render(this.target, { encoder: enc, clear: true });
      this.cleared = true;
    } else if (dt > 0) {
      // exact over any interval: existing foam decays, whitecap injection is integrated with decay
      this.decayU.decay.value = Math.exp(-dt / this.tau);
      this.decayU.inject.value = this.whitecaps * 2.2 * this.tau * (1 - Math.exp(-dt / this.tau));
      this.decay.render(this.target, { encoder: enc, clear: false });
    }
    if (this.queued > 0) {
      // each splat is decayed by its own age, so foam is identical whatever the render cadence
      const arr = this.upload;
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
        this.renderer.device.queue.writeBuffer(this.splatBuf, 0, arr.buffer, 0, n * 16);
        const pass = enc.beginRenderPass({
          label: 'env.foamSplat',
          colorAttachments: [{ view: this.target.attachmentView(0, 0, 0), loadOp: 'load', storeOp: 'store' }],
        });
        pass.setPipeline(this.splatPipe);
        pass.setBindGroup(0, this.splatBG);
        pass.setVertexBuffer(0, this.splatBuf);
        pass.draw(6, n);
        pass.end();
      }
    }
  }

  dispose(): void {
    this.target.dispose();
    this.decay.dispose();
    this.splatBuf.destroy();
    this.splatUBO.destroy();
  }
}
