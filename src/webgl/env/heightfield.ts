/**
 * Water height field around the visible lane, recomputed on the GPU every frame with exactly the
 * Gerstner inversion the CPU uses. Patched materials and fogShader sample it to decide which
 * fragments are submerged and where the view ray enters the cutaway front plane.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GERSTNER_GLSL, type WaveSet } from './waves';
import type { SharedUniforms } from './shared';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
const FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec4 uRect; // x0, z0, width, depth
${GERSTNER_GLSL}
void main() {
  vec2 p = uRect.xy + vUv * uRect.zw;
  vec3 n;
  float jac;
  float h = envWaveHeightAt(p, n, jac);
  gl_FragColor = vec4(h, n.x, n.z, jac);
}
`;

export class HeightField {
  readonly target: THREE.WebGLRenderTarget;
  private readonly quad: FullScreenQuad;
  private readonly material: THREE.ShaderMaterial;
  private readonly texel: number;
  readonly width: number;
  readonly depth: number;

  constructor(
    private readonly waves: WaveSet,
    private readonly shared: SharedUniforms,
    lowSpec: boolean,
  ) {
    const nx = lowSpec ? 512 : 1024;
    const nz = lowSpec ? 64 : 128;
    this.texel = lowSpec ? 1 : 0.5;
    this.width = nx * this.texel;
    this.depth = nz * this.texel;
    this.target = new THREE.WebGLRenderTarget(nx, nz, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.target.texture.name = 'env.heightField';
    this.material = new THREE.ShaderMaterial({
      name: 'env.heightField',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { ...(waves.uniforms as unknown as Record<string, THREE.IUniform>), uRect: { value: new THREE.Vector4() } },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.material);
    shared.uEnvHeightTex.value = this.target.texture;
  }

  render(renderer: THREE.WebGLRenderer, camX: number, zFront: number): void {
    // texel centres snapped to the grid; one texel row exactly on the front plane
    const tx = this.texel;
    const x0 = Math.round(camX / tx) * tx - this.width / 2;
    const zTop = zFront + 4 * tx; // a few rows in front of the cut
    const z0 = zTop - this.depth;
    // rows are sampled at texel centres: shift so that z = zFront falls on a centre
    const zShift = ((zFront - (z0 + tx * 0.5)) % tx + tx) % tx;
    const zz0 = z0 + zShift;
    const xShift = 0;
    this.material.uniforms.uRect.value.set(x0 + xShift, zz0, this.width, this.depth);
    // uv = (xz - rect.xy) / rect.zw maps texel centres back to the same world points
    this.shared.uEnvHeightRect.value.set(x0 + xShift, zz0, 1 / this.width, 1 / this.depth);
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    renderer.setRenderTarget(prev);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}
