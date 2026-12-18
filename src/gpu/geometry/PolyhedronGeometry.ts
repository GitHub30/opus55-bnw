import { Vector3 } from '../math/Vector3';
import { Float32BufferAttribute } from './BufferAttribute';
import { BufferGeometry } from './BufferGeometry';

const azimuth = (v: Vector3): number => Math.atan2(v.z, -v.x);
const inclination = (v: Vector3): number => Math.atan2(-v.y, Math.sqrt(v.x * v.x + v.z * v.z));

/**
 * Non-indexed polyhedron projected onto a sphere of `radius`, each face subdivided `detail` times.
 * detail 0 gets flat normals, otherwise smooth (normalized position) normals. Output matches three r187,
 * including its spherical UVs with seam/pole correction.
 */
export class PolyhedronGeometry extends BufferGeometry {
  parameters: { vertices: number[]; indices: number[]; radius: number; detail: number };

  constructor(vertices: number[] = [], indices: number[] = [], radius = 1, detail = 0) {
    super();
    this.type = 'PolyhedronGeometry';
    this.parameters = { vertices, indices, radius, detail };
    const pos: number[] = [];
    const uv: number[] = [];

    // 1. Subdivide each face into a triangular grid of (detail + 1)^2 triangles.
    const a = new Vector3();
    const b = new Vector3();
    const c = new Vector3();
    const cols = detail + 1;
    const grid: Vector3[][] = [];
    for (let f = 0; f < indices.length; f += 3) {
      a.fromArray(vertices, indices[f] * 3);
      b.fromArray(vertices, indices[f + 1] * 3);
      c.fromArray(vertices, indices[f + 2] * 3);
      for (let i = 0; i <= cols; i++) {
        const left = a.clone().lerp(c, i / cols);
        const right = b.clone().lerp(c, i / cols);
        const rows = cols - i;
        const line: Vector3[] = (grid[i] = []);
        for (let j = 0; j <= rows; j++) {
          line[j] = j === 0 && i === cols ? left : left.clone().lerp(right, j / rows);
        }
      }
      const push = (v: Vector3): void => {
        pos.push(v.x, v.y, v.z);
      };
      for (let i = 0; i < cols; i++) {
        for (let j = 0, n = 2 * (cols - i) - 1; j < n; j++) {
          const k = j >> 1;
          if ((j & 1) === 0) {
            push(grid[i][k + 1]);
            push(grid[i + 1][k]);
            push(grid[i][k]);
          } else {
            push(grid[i][k + 1]);
            push(grid[i + 1][k + 1]);
            push(grid[i + 1][k]);
          }
        }
      }
    }

    // 2. Project onto the sphere.
    const v = new Vector3();
    for (let i = 0; i < pos.length; i += 3) {
      v.fromArray(pos, i).normalize().multiplyScalar(radius);
      pos[i] = v.x;
      pos[i + 1] = v.y;
      pos[i + 2] = v.z;
    }

    // 3. Spherical UVs.
    for (let i = 0; i < pos.length; i += 3) {
      v.fromArray(pos, i);
      uv.push(azimuth(v) / 2 / Math.PI + 0.5, 1 - (inclination(v) / Math.PI + 0.5));
    }
    // Per triangle: fix u = 1 on the wrong side of the seam and give pole vertices the face's azimuth.
    const centroid = new Vector3();
    for (let i = 0, j = 0; i < pos.length; i += 9, j += 6) {
      a.fromArray(pos, i);
      b.fromArray(pos, i + 3);
      c.fromArray(pos, i + 6);
      centroid.copy(a).add(b).add(c).divideScalar(3);
      const azi = azimuth(centroid);
      const fix = (p: Vector3, k: number): void => {
        const u = uv[k];
        if (azi < 0 && u === 1) uv[k] = u - 1;
        if (p.x === 0 && p.z === 0) uv[k] = azi / 2 / Math.PI + 0.5;
      };
      fix(a, j);
      fix(b, j + 2);
      fix(c, j + 4);
    }
    // Triangles straddling the u seam: lift the small-u vertices by 1.
    for (let i = 0; i < uv.length; i += 6) {
      const x0 = uv[i];
      const x1 = uv[i + 2];
      const x2 = uv[i + 4];
      if (Math.max(x0, x1, x2) > 0.9 && Math.min(x0, x1, x2) < 0.1) {
        if (x0 < 0.2) uv[i] += 1;
        if (x1 < 0.2) uv[i + 2] += 1;
        if (x2 < 0.2) uv[i + 4] += 1;
      }
    }

    this.setAttribute('position', new Float32BufferAttribute(pos, 3));
    this.setAttribute('normal', new Float32BufferAttribute(pos, 3));
    this.setAttribute('uv', new Float32BufferAttribute(uv, 2));
    if (detail === 0) this.computeVertexNormals();
    else this.normalizeNormals();
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as PolyhedronGeometry).parameters };
    return this;
  }
}

export class IcosahedronGeometry extends PolyhedronGeometry {
  declare parameters: PolyhedronGeometry['parameters'];

  constructor(radius = 1, detail = 0) {
    const t = (1 + Math.sqrt(5)) / 2;
    // 12 vertices: the cyclic permutations of (0, +-1, +-t).
    const vertices = [
      -1, t, 0, 1, t, 0, -1, -t, 0, 1, -t, 0,
      0, -1, t, 0, 1, t, 0, -1, -t, 0, 1, -t,
      t, 0, -1, t, 0, 1, -t, 0, -1, -t, 0, 1,
    ];
    const indices = [
      0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11,
      1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
      3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9,
      4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
    ];
    super(vertices, indices, radius, detail);
    this.type = 'IcosahedronGeometry';
    this.parameters = { vertices, indices, radius, detail };
  }
}
