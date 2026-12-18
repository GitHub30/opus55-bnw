import { Vector3 } from '../math/Vector3';
import { BoxGeometry } from './primitives';

type Axis = 'x' | 'y' | 'z';
const _flat = new Vector3();

/**
 * Position along a face's u or v direction for a vertex on the rounded surface: the arc part covers its share
 * of the total (arc + flat) length so textures do not stretch around the rounded edges.
 */
function roundedUv(faceDir: Vector3, normal: Vector3, uvAxis: Axis, projAxis: Axis, radius: number, side: number): number {
  const arc = (2 * Math.PI * radius) / 4;
  const flat = Math.max(side - 2 * radius, 0);
  _flat.copy(normal);
  _flat[projAxis] = 0;
  _flat.normalize();
  const arcUv = (0.5 * arc) / (arc + flat);
  const arcAngle = 1.0 - _flat.angleTo(faceDir) / (Math.PI / 4);
  if (Math.sign(_flat[uvAxis]) === 1) return arcAngle * arcUv;
  return flat / (arc + flat) + arcUv + arcUv * (1.0 - arcAngle);
}

/**
 * Box with edges rounded by `radius` (`segments` per quarter circle). Non-indexed, keeps BoxGeometry's six
 * material groups. Same output as three's addons RoundedBoxGeometry.
 */
export class RoundedBoxGeometry extends BoxGeometry {
  declare parameters: BoxGeometry['parameters'] & { segments: number; radius: number };

  constructor(width = 1, height = 1, depth = 1, segments = 2, radius = 0.1) {
    const total = segments * 2 + 1;
    radius = Math.min(width / 2, height / 2, depth / 2, radius);
    super(1, 1, 1, total, total, total);
    this.type = 'RoundedBoxGeometry';
    this.parameters = {
      width,
      height,
      depth,
      segments,
      radius,
      widthSegments: total,
      heightSegments: total,
      depthSegments: total,
    };
    if (total === 1) return;

    const flat = this.toNonIndexed();
    this.index = null;
    this.attributes.position = flat.attributes.position;
    this.attributes.normal = flat.attributes.normal;
    this.attributes.uv = flat.attributes.uv;

    // Unit box vertices are pushed onto a rounded box: inner box corner + radius * (direction from the
    // nearest half-segment-inset point).
    const pos = this.attributes.position.array;
    const nor = this.attributes.normal.array;
    const uv = this.attributes.uv.array;
    const inner = new Vector3(width, height, depth).divideScalar(2).subScalar(radius);
    const p = new Vector3();
    const n = new Vector3();
    const dir = new Vector3();
    const perFace = pos.length / 6;
    const half = 0.5 / total;
    for (let i = 0, j = 0; i < pos.length; i += 3, j += 2) {
      p.fromArray(pos, i);
      n.copy(p);
      n.x -= Math.sign(n.x) * half;
      n.y -= Math.sign(n.y) * half;
      n.z -= Math.sign(n.z) * half;
      n.normalize();
      pos[i] = inner.x * Math.sign(p.x) + n.x * radius;
      pos[i + 1] = inner.y * Math.sign(p.y) + n.y * radius;
      pos[i + 2] = inner.z * Math.sign(p.z) + n.z * radius;
      nor[i] = n.x;
      nor[i + 1] = n.y;
      nor[i + 2] = n.z;
      switch (Math.floor(i / perFace)) {
        case 0: // +x
          dir.set(1, 0, 0);
          uv[j] = roundedUv(dir, n, 'z', 'y', radius, depth);
          uv[j + 1] = 1.0 - roundedUv(dir, n, 'y', 'z', radius, height);
          break;
        case 1: // -x
          dir.set(-1, 0, 0);
          uv[j] = 1.0 - roundedUv(dir, n, 'z', 'y', radius, depth);
          uv[j + 1] = 1.0 - roundedUv(dir, n, 'y', 'z', radius, height);
          break;
        case 2: // +y
          dir.set(0, 1, 0);
          uv[j] = 1.0 - roundedUv(dir, n, 'x', 'z', radius, width);
          uv[j + 1] = roundedUv(dir, n, 'z', 'x', radius, depth);
          break;
        case 3: // -y
          dir.set(0, -1, 0);
          uv[j] = 1.0 - roundedUv(dir, n, 'x', 'z', radius, width);
          uv[j + 1] = 1.0 - roundedUv(dir, n, 'z', 'x', radius, depth);
          break;
        case 4: // +z
          dir.set(0, 0, 1);
          uv[j] = 1.0 - roundedUv(dir, n, 'x', 'y', radius, width);
          uv[j + 1] = 1.0 - roundedUv(dir, n, 'y', 'x', radius, height);
          break;
        case 5: // -z
          dir.set(0, 0, -1);
          uv[j] = roundedUv(dir, n, 'x', 'y', radius, width);
          uv[j + 1] = 1.0 - roundedUv(dir, n, 'y', 'x', radius, height);
          break;
      }
    }
  }
}
