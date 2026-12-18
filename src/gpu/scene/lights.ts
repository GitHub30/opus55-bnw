import { Color, type ColorRepresentation } from '../math/Color';
import { Frustum } from '../math/Frustum';
import { Matrix4 } from '../math/Matrix4';
import { Vector2 } from '../math/Vector2';
import { Vector3 } from '../math/Vector3';
import { Vector4 } from '../math/Vector4';
import { Object3D } from './Object3D';
import { OrthographicCamera, PerspectiveCamera, type Camera } from './cameras';

/** Light base: `color` is linear (hex/CSS inputs are converted from sRGB), `intensity` multiplies it. */
export class Light extends Object3D {
  declare readonly isLight: true;
  color: Color;
  declare intensity: number;

  constructor(color?: ColorRepresentation, intensity = 1) {
    super();
    this.type = 'Light';
    this.color = new Color(color);
    this.intensity = intensity;
  }
  dispose(): void {}
  override copy(source: Light, recursive?: boolean): this {
    super.copy(source, recursive);
    this.color.copy(source.color);
    this.intensity = source.intensity;
    return this;
  }
}
(Light.prototype as { isLight: boolean }).isLight = true;

/** Shadow-map settings of a light. The renderer owns the GPU map; `map` only needs dispose(). */
export class LightShadow<TCamera extends Camera = Camera> {
  camera: TCamera;
  intensity = 1;
  /** Depth bias (positive pushes the comparison away from the light, in shadow-camera depth units). */
  bias = 0;
  /** Offset along the surface normal in world units. */
  normalBias = 0;
  /** PCF filter radius in texels. */
  radius = 1;
  blurSamples = 8;
  mapSize = new Vector2(2048, 2048);
  map: { dispose(): void } | null = null;
  /** World -> shadow-map transform (uv in [0,1] with y down, depth z as the shadow camera's clip z). */
  matrix = new Matrix4();
  /** Re-render the shadow map every frame. */
  autoUpdate = true;
  /** Re-render once (when autoUpdate is false). */
  needsUpdate = false;
  private _frustum = new Frustum();

  constructor(camera: TCamera) {
    this.camera = camera;
  }
  getFrustum(): Frustum {
    return this._frustum;
  }
  getViewportCount(): number {
    return 1;
  }
  getViewport(_index: number): Vector4 {
    return _viewport;
  }
  /** Places the shadow camera at the light looking at its target and refreshes `matrix` and the frustum. */
  updateMatrices(light: Light & { target?: Object3D }): void {
    const cam = this.camera;
    _lightPos.setFromMatrixPosition(light.matrixWorld);
    cam.position.copy(_lightPos);
    if (light.target) {
      _lookTarget.setFromMatrixPosition(light.target.matrixWorld);
      cam.lookAt(_lookTarget);
    }
    cam.updateMatrixWorld();
    _viewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(_viewProj);
    // NDC x,y in [-1,1] -> uv in [0,1] with v pointing down (WebGPU texture space); z kept.
    this.matrix.set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);
    this.matrix.multiply(_viewProj);
  }
  dispose(): void {
    if (this.map) this.map.dispose();
    this.map = null;
  }
  copy(source: LightShadow<TCamera>): this {
    this.camera = source.camera.clone() as TCamera;
    this.intensity = source.intensity;
    this.bias = source.bias;
    this.normalBias = source.normalBias;
    this.radius = source.radius;
    this.blurSamples = source.blurSamples;
    this.mapSize.copy(source.mapSize);
    this.autoUpdate = source.autoUpdate;
    this.needsUpdate = source.needsUpdate;
    return this;
  }
  clone(): LightShadow<TCamera> {
    return new (this.constructor as new (c: TCamera) => LightShadow<TCamera>)(this.camera).copy(this);
  }
}

export class DirectionalLightShadow extends LightShadow<OrthographicCamera> {
  declare readonly isDirectionalLightShadow: true;
  constructor() {
    super(new OrthographicCamera(-5, 5, 5, -5, 0.5, 500));
  }
}
(DirectionalLightShadow.prototype as { isDirectionalLightShadow: boolean }).isDirectionalLightShadow = true;

export class PointLightShadow extends LightShadow<PerspectiveCamera> {
  declare readonly isPointLightShadow: true;
  constructor() {
    super(new PerspectiveCamera(90, 1, 0.5, 500));
  }
}
(PointLightShadow.prototype as { isPointLightShadow: boolean }).isPointLightShadow = true;

/** Parallel light shining from `position` toward `target` (default origin). Position defaults to (0, 1, 0). */
export class DirectionalLight extends Light {
  declare readonly isDirectionalLight: true;
  target = new Object3D();
  shadow = new DirectionalLightShadow();

  constructor(color?: ColorRepresentation, intensity = 1) {
    super(color, intensity);
    this.type = 'DirectionalLight';
    this.position.copy(Object3D.DEFAULT_UP);
    this.updateMatrix();
  }
  override dispose(): void {
    this.shadow.dispose();
  }
  override copy(source: DirectionalLight, recursive?: boolean): this {
    super.copy(source, recursive);
    this.target = source.target.clone();
    this.shadow = source.shadow.clone() as DirectionalLightShadow;
    return this;
  }
}
(DirectionalLight.prototype as { isDirectionalLight: boolean }).isDirectionalLight = true;

/** Omnidirectional light; `distance` 0 = no cutoff, physically based falloff with `decay` (2). */
export class PointLight extends Light {
  declare readonly isPointLight: true;
  declare distance: number;
  declare decay: number;
  shadow = new PointLightShadow();

  constructor(color?: ColorRepresentation, intensity = 1, distance = 0, decay = 2) {
    super(color, intensity);
    this.type = 'PointLight';
    this.distance = distance;
    this.decay = decay;
  }
  /** Luminous power (lm): intensity * 4 pi. */
  get power(): number {
    return this.intensity * 4 * Math.PI;
  }
  set power(power: number) {
    this.intensity = power / (4 * Math.PI);
  }
  override dispose(): void {
    this.shadow.dispose();
  }
  override copy(source: PointLight, recursive?: boolean): this {
    super.copy(source, recursive);
    this.distance = source.distance;
    this.decay = source.decay;
    this.shadow = source.shadow.clone() as PointLightShadow;
    return this;
  }
}
(PointLight.prototype as { isPointLight: boolean }).isPointLight = true;

/** Sky (`color`) / ground gradient ambient light, blended by the normal's direction relative to `position`. */
export class HemisphereLight extends Light {
  declare readonly isHemisphereLight: true;
  groundColor: Color;

  constructor(skyColor?: ColorRepresentation, groundColor?: ColorRepresentation, intensity = 1) {
    super(skyColor, intensity);
    this.type = 'HemisphereLight';
    this.position.copy(Object3D.DEFAULT_UP);
    this.updateMatrix();
    this.groundColor = new Color(groundColor);
  }
  override copy(source: HemisphereLight, recursive?: boolean): this {
    super.copy(source, recursive);
    this.groundColor.copy(source.groundColor);
    return this;
  }
}
(HemisphereLight.prototype as { isHemisphereLight: boolean }).isHemisphereLight = true;

export class AmbientLight extends Light {
  declare readonly isAmbientLight: true;
  constructor(color?: ColorRepresentation, intensity = 1) {
    super(color, intensity);
    this.type = 'AmbientLight';
  }
}
(AmbientLight.prototype as { isAmbientLight: boolean }).isAmbientLight = true;

const _lightPos = /*@__PURE__*/ new Vector3();
const _lookTarget = /*@__PURE__*/ new Vector3();
const _viewProj = /*@__PURE__*/ new Matrix4();
const _viewport = /*@__PURE__*/ new Vector4(0, 0, 1, 1);
