import type { Color } from '../math/Color';
import { Euler } from '../math/Euler';
import type { Material } from '../materials/Material';
import { Object3D } from './Object3D';

/**
 * Root of a renderable graph. `background` (a Color) is the default clear color; image-based lighting comes
 * from the renderer's environment, so `environment` is only carried for API compatibility.
 */
export class Scene extends Object3D {
  declare readonly isScene: true;
  background: Color | null = null;
  /** Kept for three.js API compatibility; the renderer ignores it (see PORTING.md). */
  environment: unknown = null;
  backgroundBlurriness = 0;
  backgroundIntensity = 1;
  backgroundRotation = new Euler();
  environmentIntensity = 1;
  environmentRotation = new Euler();
  /** Forces every mesh to render with this material. */
  overrideMaterial: Material | null = null;

  constructor() {
    super();
    this.type = 'Scene';
  }
  override copy(source: Scene, recursive?: boolean): this {
    super.copy(source, recursive);
    this.background = source.background !== null ? source.background.clone() : null;
    this.environment = source.environment;
    this.backgroundBlurriness = source.backgroundBlurriness;
    this.backgroundIntensity = source.backgroundIntensity;
    this.backgroundRotation.copy(source.backgroundRotation);
    this.environmentIntensity = source.environmentIntensity;
    this.environmentRotation.copy(source.environmentRotation);
    this.overrideMaterial = source.overrideMaterial;
    this.matrixAutoUpdate = source.matrixAutoUpdate;
    return this;
  }
}
(Scene.prototype as { isScene: boolean }).isScene = true;
