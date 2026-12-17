/**
 * Planar reflection of the scene in the sea (y = 0): a mirrored camera with an oblique near plane
 * (clips everything below the water without changing any material program), rendered at reduced
 * resolution into an HDR target with alpha = coverage. The ocean samples it with projective texture
 * coordinates distorted by the surface normal, and falls back to its own sky reflection where alpha = 0.
 */
import * as THREE from 'three';

const _pos = new THREE.Vector3();
const _target = new THREE.Vector3();
const _lookAt = new THREE.Vector3();
const _rot = new THREE.Matrix4();
const _normal = new THREE.Vector3(0, 1, 0);
const _plane = new THREE.Plane();
const _clip = new THREE.Vector4();
const _q = new THREE.Vector4();
const _v2 = new THREE.Vector2();
const _clear = new THREE.Color();

export class PlanarReflection {
  readonly target: THREE.WebGLRenderTarget;
  readonly camera = new THREE.PerspectiveCamera();
  /** Maps world positions to reflection texture coordinates. */
  readonly textureMatrix = new THREE.Matrix4();
  /** Inverse of the mirror camera's (oblique) view-projection: NDC (from uv / depth) → world. */
  readonly inverseMatrix = new THREE.Matrix4();
  scale = 0.5;
  clipBias = 0.04;

  constructor() {
    // mip-mapped: the sea samples it with a roughness-dependent footprint (vertical-streak filtering);
    // the depth texture gives the distance of the reflected object (parallax of perturbed lookups)
    this.target = new THREE.WebGLRenderTarget(4, 4, {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.target.texture.name = 'env.reflection';
    const depth = new THREE.DepthTexture(4, 4);
    depth.type = THREE.UnsignedIntType;
    depth.minFilter = THREE.NearestFilter;
    depth.magFilter = THREE.NearestFilter;
    depth.name = 'env.reflectionDepth';
    this.target.depthTexture = depth;
    this.camera.matrixAutoUpdate = true;
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, hidden: THREE.Object3D[], onBefore: () => void, onAfter: () => void): void {
    const size = renderer.getDrawingBufferSize(_v2);
    const w = Math.max(16, Math.round(size.x * this.scale));
    const h = Math.max(16, Math.round(size.y * this.scale));
    if (this.target.width !== w || this.target.height !== h) this.target.setSize(w, h);

    camera.updateMatrixWorld();
    _pos.setFromMatrixPosition(camera.matrixWorld);
    if (_pos.y <= 0.05) return;
    _rot.extractRotation(camera.matrixWorld);
    _lookAt.set(0, 0, -1).applyMatrix4(_rot).add(_pos);
    // mirror position, look target and up vector about the plane y = 0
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

    // texture matrix: bias · P · V
    this.textureMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    this.textureMatrix.multiply(cam.projectionMatrix);
    this.textureMatrix.multiply(cam.matrixWorldInverse);

    // oblique near plane = water plane (Lengyel)
    _plane.setFromNormalAndCoplanarPoint(_normal, _target.set(0, this.clipBias, 0));
    _plane.applyMatrix4(cam.matrixWorldInverse);
    _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
    const p = cam.projectionMatrix.elements;
    _q.x = (Math.sign(_clip.x) + p[8]) / p[0];
    _q.y = (Math.sign(_clip.y) + p[9]) / p[5];
    _q.z = -1.0;
    _q.w = (1.0 + p[10]) / p[14];
    _clip.multiplyScalar(2.0 / _clip.dot(_q));
    p[2] = _clip.x;
    p[6] = _clip.y;
    p[10] = _clip.z + 1.0;
    p[14] = _clip.w;
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    this.inverseMatrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).invert();

    // render
    const vis: boolean[] = [];
    for (const o of hidden) {
      vis.push(o.visible);
      o.visible = false;
    }
    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.shadowMap.autoUpdate;
    const prevBg = scene.background;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(_clear);
    const prevXr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    scene.background = null;
    onBefore();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);
    renderer.render(scene, cam);
    onAfter();
    renderer.setClearColor(_clear, prevClearAlpha);
    renderer.setRenderTarget(prevTarget);
    renderer.shadowMap.autoUpdate = prevAuto;
    renderer.xr.enabled = prevXr;
    scene.background = prevBg;
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = vis[i];
  }

  dispose(): void {
    this.target.depthTexture?.dispose();
    this.target.dispose();
  }
}
