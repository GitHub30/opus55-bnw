import { Vector3 } from '../math/Vector3';
import { Float32BufferAttribute } from './BufferAttribute';
import { BufferGeometry } from './BufferGeometry';
import type { Curve } from './curves/Curve';
import { QuadraticBezierCurve3 } from './curves/curves';

/**
 * Tube of `radius` swept along a 3D curve using parallel-transport frames; rings are sampled at uniform arc
 * length. `closed` reuses the first ring's frame for the last ring. Output matches three r187.
 */
export class TubeGeometry extends BufferGeometry {
  parameters: { path: Curve<Vector3>; tubularSegments: number; radius: number; radialSegments: number; closed: boolean };
  tangents: Vector3[];
  normals: Vector3[];
  binormals: Vector3[];

  constructor(
    path: Curve<Vector3> = new QuadraticBezierCurve3(new Vector3(-1, -1, 0), new Vector3(-1, 1, 0), new Vector3(1, 1, 0)),
    tubularSegments = 64,
    radius = 1,
    radialSegments = 8,
    closed = false,
  ) {
    super();
    this.type = 'TubeGeometry';
    this.parameters = { path, tubularSegments, radius, radialSegments, closed };
    const frames = path.computeFrenetFrames(tubularSegments, closed);
    this.tangents = frames.tangents;
    this.normals = frames.normals;
    this.binormals = frames.binormals;

    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const P = new Vector3();
    const n = new Vector3();
    const ring = (i: number): void => {
      path.getPointAt(i / tubularSegments, P);
      const N = frames.normals[i];
      const B = frames.binormals[i];
      for (let j = 0; j <= radialSegments; j++) {
        const v = (j / radialSegments) * Math.PI * 2;
        const s = Math.sin(v);
        const c = -Math.cos(v);
        n.set(c * N.x + s * B.x, c * N.y + s * B.y, c * N.z + s * B.z).normalize();
        normals.push(n.x, n.y, n.z);
        positions.push(P.x + radius * n.x, P.y + radius * n.y, P.z + radius * n.z);
      }
    };
    for (let i = 0; i < tubularSegments; i++) ring(i);
    ring(closed === false ? tubularSegments : 0);
    for (let i = 0; i <= tubularSegments; i++) {
      for (let j = 0; j <= radialSegments; j++) uvs.push(i / tubularSegments, j / radialSegments);
    }
    const row = radialSegments + 1;
    for (let j = 1; j <= tubularSegments; j++) {
      for (let i = 1; i <= radialSegments; i++) {
        const a = row * (j - 1) + (i - 1);
        const b = row * j + (i - 1);
        const c = row * j + i;
        const d = row * (j - 1) + i;
        indices.push(a, b, d, b, c, d);
      }
    }
    this.setIndex(indices);
    this.setAttribute('position', new Float32BufferAttribute(positions, 3));
    this.setAttribute('normal', new Float32BufferAttribute(normals, 3));
    this.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as TubeGeometry).parameters };
    return this;
  }
}
