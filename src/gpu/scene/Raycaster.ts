import { Ray } from '../math/Ray';
import type { Vector3 } from '../math/Vector3';
import { Layers } from './Layers';
import type { Camera, OrthographicCamera, PerspectiveCamera } from './cameras';

/**
 * Ray construction helper (three.js-compatible subset): `ray`, `near`/`far`, `set`, `setFromCamera`.
 * Object intersection (intersectObject/s) is not implemented — intersect `raycaster.ray` with planes, spheres,
 * boxes or triangles directly.
 */
export class Raycaster {
  ray: Ray;
  declare near: number;
  declare far: number;
  camera: Camera | null = null;
  layers = new Layers();
  params = { Mesh: {}, Line: { threshold: 1 }, LOD: {}, Points: { threshold: 1 }, Sprite: {} };

  constructor(origin?: Vector3, direction?: Vector3, near = 0, far = Infinity) {
    this.ray = new Ray(origin, direction);
    this.near = near;
    this.far = far;
  }
  /** `direction` must be normalized. */
  set(origin: Vector3, direction: Vector3): void {
    this.ray.set(origin, direction);
  }
  /** Ray through normalized device coordinates `coords` (x, y in [-1, 1]). */
  setFromCamera(coords: { x: number; y: number }, camera: Camera): void {
    const ray = this.ray;
    if ((camera as PerspectiveCamera).isPerspectiveCamera) {
      ray.origin.setFromMatrixPosition(camera.matrixWorld);
      ray.direction.set(coords.x, coords.y, 0.5).unproject(camera).sub(ray.origin).normalize();
      this.camera = camera;
    } else if ((camera as OrthographicCamera).isOrthographicCamera) {
      // elements[14] is the clip z of the camera plane (z_view = 0), so the origin lies on that plane.
      ray.origin.set(coords.x, coords.y, camera.projectionMatrix.elements[14]).unproject(camera);
      ray.direction.set(0, 0, -1).transformDirection(camera.matrixWorld);
      this.camera = camera;
    } else {
      console.error('Raycaster: unsupported camera type: ' + camera.type);
    }
  }
}
