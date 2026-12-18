/**
 * Water height field around the visible lane, recomputed by a compute pass every frame with exactly the
 * Gerstner inversion the CPU uses (waves.ts: WaveSet.height ⇔ wvAt). The environment chunk samples it
 * (envWaterHeight) to decide which fragments are submerged and where the view ray enters the cutaway
 * front plane. Texels: r = height, g/b = normal x/z, a = Jacobian.
 */
import { Vector4, type Renderer, type RenderTarget, type ComputeKernel } from '../../gpu';
import { gerstnerWGSL, type WaveSet } from './waves';
import { Params, kernel, storageTarget, storageView } from './gpu';

export class HeightField {
  readonly target: RenderTarget;
  private readonly texel: number;
  readonly width: number;
  readonly depth: number;
  private readonly W: Params<WaveSet['uniforms']>;
  private readonly H: Params<{ rect: { value: Vector4 } }>;
  private readonly k: ComputeKernel;
  private bg: GPUBindGroup | null = null;
  /** World rectangle of the last render: x0, z0, 1/width, 1/depth (texel centres map back to the same points). */
  readonly rect = new Vector4();

  constructor(
    private readonly renderer: Renderer,
    waves: WaveSet,
    lowSpec: boolean,
  ) {
    const nx = lowSpec ? 512 : 1024;
    const nz = lowSpec ? 64 : 128;
    this.texel = lowSpec ? 1 : 0.5;
    this.width = nx * this.texel;
    this.depth = nz * this.texel;
    this.target = storageTarget(nx, nz, 'rgba16float', { label: 'env.heightField' });
    const dev = renderer.device;
    this.W = new Params(dev, 'WaveU', waves.uniforms);
    this.H = new Params(dev, 'HFU', { rect: { value: new Vector4() } });
    this.k = kernel(
      renderer,
      /* wgsl */ `
${this.W.decl(0, 0, 'W')}
${this.H.decl(0, 1, 'HF')}
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;
${gerstnerWGSL('W')}
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = textureDimensions(dst);
  if (id.x >= sz.x || id.y >= sz.y) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(sz);
  let p = HF.rect.xy + uv * HF.rect.zw;
  let e = wvAt(p);
  let n = wvNormal(e);
  textureStore(dst, id.xy, vec4f(e.D.y, n.x, n.z, wvJacobian(e)));
}`,
      'main',
      'env.heightField',
    );
  }

  /** Position the field for the view centred at camX (call before the frame's env uniforms are uploaded). */
  place(camX: number, zFront: number): void {
    const tx = this.texel;
    const x0 = Math.round(camX / tx) * tx - this.width / 2;
    const zTop = zFront + 4 * tx;
    const z0 = zTop - this.depth;
    // rows are sampled at texel centres: shift so that z = zFront falls on a centre
    const zShift = (((zFront - (z0 + tx * 0.5)) % tx) + tx) % tx;
    const zz0 = z0 + zShift;
    this.H.u.rect.value.set(x0, zz0, this.width, this.depth);
    this.rect.set(x0, zz0, 1 / this.width, 1 / this.depth);
  }

  /** Record the height-field compute (at the rectangle set by place()). */
  render(enc: GPUCommandEncoder): void {
    this.W.upload();
    this.H.upload();
    if (!this.bg) {
      this.bg = this.k.bindGroup([
        { binding: 0, resource: { buffer: this.W.buffer } },
        { binding: 1, resource: { buffer: this.H.buffer } },
        { binding: 2, resource: storageView(this.target, this.renderer.device) },
      ]);
    }
    this.k.dispatch(enc, [this.bg], [Math.ceil(this.target.width / 16), Math.ceil(this.target.height / 4)]);
  }

  dispose(): void {
    this.target.dispose();
    this.W.destroy();
    this.H.destroy();
  }
}
