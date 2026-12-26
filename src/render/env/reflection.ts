/**
 * Planar reflection of the scene in the sea (y = 0): a camera at the mirrored eye point (a proper rotation, so
 * no winding flip) renders the scene with the engine's clip plane (y >= bias) at reduced resolution into an HDR
 * target with a sampleable depth buffer. A resolve pass then writes a 2-layer array texture:
 *   layer 0: rgb = reflected radiance, a = coverage (mip-mapped: the sea samples it with a roughness footprint)
 *   layer 1: r = 1 / (distance from the mirror point on the sea plane to the reflected object), 0 for empty sky
 * so the ocean gets colour, coverage and parallax depth from one binding. The ocean maps world positions with
 * `textureMatrix` (bias · P · V of the mirror camera).
 */
import {
  FullscreenPass,
  Matrix4,
  PerspectiveCamera,
  Plane,
  RenderTarget,
  Vector3,
  Vector4,
  Color,
  type Object3D,
  type Renderer,
  type Scene,
} from '../../gpu';
import { storageTarget } from './gpu';

const _pos = new Vector3();
const _target = new Vector3();
const _lookAt = new Vector3();
const _rot = new Matrix4();
const _normal = new Vector3(0, 1, 0);
const _black = new Color(0, 0, 0);

export class PlanarReflection {
  private readonly raw: RenderTarget;
  /** 2-layer array: radiance + coverage (mips), inverse reflected distance. */
  readonly target: RenderTarget;
  readonly camera = new PerspectiveCamera();
  /** Maps world positions to reflection texture coordinates (WebGPU uv, row 0 at the top). */
  readonly textureMatrix = new Matrix4();
  scale = 0.5;
  clipBias = 0.04;
  private readonly plane = new Plane(new Vector3(0, 1, 0), 0);
  private readonly resolveColor: FullscreenPass;
  private readonly resolveDepth: FullscreenPass;
  private readonly invVP = { value: new Matrix4() };
  private readonly camPos = { value: new Vector4() };
  valid = false;

  constructor(private readonly renderer: Renderer) {
    this.raw = new RenderTarget(16, 16, { formats: ['rgba16float'], depth: 'depth32float', depthTexture: true, label: 'env.reflectionRaw' });
    this.target = storageTarget(16, 16, 'rgba16float', { mips: true, label: 'env.reflection', layers: 2 });
    const dev = renderer.device;
    const uniforms = {
      tColor: { value: this.raw.texture },
      tDepth: { value: this.raw.depthTexture, type: 'texture_depth_2d' as const },
      invVP: this.invVP,
      camPos: this.camPos,
    };
    const common = /* wgsl */ `
fn texel(in: FSIn) -> vec2i { return vec2i(in.uv * vec2f(textureDimensions(tColor))); }`;
    this.resolveColor = new FullscreenPass(dev, renderer.resources, {
      name: 'env.reflResolveColor',
      uniforms: { tColor: uniforms.tColor },
      fragment: /* wgsl */ `${common}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let c = textureLoad(tColor, texel(in), 0);
  return vec4f(c.rgb, clamp(c.a, 0.0, 1.0));
}`,
    });
    this.resolveDepth = new FullscreenPass(dev, renderer.resources, {
      name: 'env.reflResolveDepth',
      uniforms: uniforms as never,
      fragment: /* wgsl */ `${common}
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  let z = textureLoad(tDepth, texel(in), 0);
  if (z <= 0.0) { return vec4f(0.0); }
  let w = u.invVP * vec4f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0, z, 1.0);
  let X = w.xyz / w.w;
  let C = u.camPos.xyz;
  // the mirror point: where the eye ray from the mirrored camera crosses the sea plane
  let t = clamp(-C.y / max(X.y - C.y, 1e-4), 0.0, 1.0);
  let Pf = C + (X - C) * t;
  return vec4f(1.0 / max(length(X - Pf), 1.0), 0.0, 0.0, 1.0);
}`,
    });
  }

  render(scene: Scene, camera: PerspectiveCamera, drawW: number, drawH: number, filter: (o: Object3D) => boolean): void {
    const r = this.renderer;
    const w = Math.max(16, Math.round(drawW * this.scale));
    const h = Math.max(16, Math.round(drawH * this.scale));
    if (this.raw.width !== w || this.raw.height !== h) {
      this.raw.setSize(w, h);
      this.target.setSize(w, h);
    }
    camera.updateMatrixWorld();
    _pos.setFromMatrixPosition(camera.matrixWorld);
    if (_pos.y <= 0.05) {
      this.valid = false;
      return;
    }
    _rot.extractRotation(camera.matrixWorld);
    _lookAt.set(0, 0, -1).applyMatrix4(_rot).add(_pos);
    const cam = this.camera;
    cam.position.set(_pos.x, -_pos.y, _pos.z);
    _target.set(_lookAt.x, -_lookAt.y, _lookAt.z);
    cam.up.set(0, 1, 0).applyMatrix4(_rot).reflect(_normal);
    cam.lookAt(_target);
    cam.near = camera.near;
    cam.far = camera.far;
    cam.updateMatrixWorld();
    cam.projectionMatrix.copy(camera.projectionMatrix);
    // the mirrored frame flips its x axis: mirror the horizontal lens shift so the frusta coincide
    cam.projectionMatrix.elements[8] = -cam.projectionMatrix.elements[8];
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    this.textureMatrix.set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);
    this.textureMatrix.multiply(cam.projectionMatrix);
    this.textureMatrix.multiply(cam.matrixWorldInverse);
    this.invVP.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).invert();
    this.camPos.value.set(cam.position.x, cam.position.y, cam.position.z, 0);
    this.plane.constant = -this.clipBias;
    // Skip shadow PCF & transparent particle re-render in rippled water reflections, and avoid redundant world update
    r.render(scene, cam, { target: this.raw, clipPlane: this.plane, filter, clearColor: _black, clearAlpha: 0, opaqueCopy: false, shadows: false, transparent: false, skipWorldUpdate: true });
    const enc = r.encoder;
    this.resolveColor.render(this.target, { encoder: enc, layer: 0 });
    this.resolveDepth.render(this.target, { encoder: enc, layer: 1 });
    // Layer 1 (inverse depth) is sampled at mip 0 only; cap color mips to 6 levels (20 passes → 5 passes)
    r.generateMipmaps(this.target, { baseLayer: 0, layers: 1, maxLevels: 6 });
    this.valid = true;
  }

  dispose(): void {
    this.raw.dispose();
    this.target.dispose();
    this.resolveColor.dispose();
    this.resolveDepth.dispose();
  }
}
