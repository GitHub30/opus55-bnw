import { clamp } from '../math/MathUtils';
import { Vector2 } from '../math/Vector2';
import { Float32BufferAttribute } from './BufferAttribute';
import { BufferGeometry } from './BufferGeometry';

/**
 * Parametric primitives. Vertex order, index order, UV layout and groups match three.js r187 exactly, so
 * per-vertex data and material groups line up with assets/tooling written against three.
 */

/** Growable output buffers shared by the builders below. */
class Builder {
  indices: number[] = [];
  positions: number[] = [];
  normals: number[] = [];
  uvs: number[] = [];

  vertex(px: number, py: number, pz: number, nx: number, ny: number, nz: number, u: number, v: number): void {
    this.positions.push(px, py, pz);
    this.normals.push(nx, ny, nz);
    this.uvs.push(u, v);
  }
  get vertexCount(): number {
    return this.positions.length / 3;
  }
  apply(g: BufferGeometry): void {
    g.setIndex(this.indices);
    g.setAttribute('position', new Float32BufferAttribute(this.positions, 3));
    g.setAttribute('normal', new Float32BufferAttribute(this.normals, 3));
    g.setAttribute('uv', new Float32BufferAttribute(this.uvs, 2));
  }
}

/** Grid quad (a, b, c, d) emitted as triangles (a, b, d) and (b, c, d). */
function quad(out: number[], a: number, b: number, c: number, d: number): void {
  out.push(a, b, d, b, c, d);
}

// ---------------------------------------------------------------------------------------------------------------

export class PlaneGeometry extends BufferGeometry {
  parameters: { width: number; height: number; widthSegments: number; heightSegments: number };

  constructor(width = 1, height = 1, widthSegments = 1, heightSegments = 1) {
    super();
    this.type = 'PlaneGeometry';
    this.parameters = { width, height, widthSegments, heightSegments };
    const gx = Math.floor(widthSegments);
    const gy = Math.floor(heightSegments);
    const out = new Builder();
    const sw = width / gx;
    const sh = height / gy;
    for (let iy = 0; iy <= gy; iy++) {
      const y = iy * sh - height / 2;
      for (let ix = 0; ix <= gx; ix++) {
        out.vertex(ix * sw - width / 2, -y, 0, 0, 0, 1, ix / gx, 1 - iy / gy);
      }
    }
    const row = gx + 1;
    for (let iy = 0; iy < gy; iy++) {
      for (let ix = 0; ix < gx; ix++) {
        quad(out.indices, ix + row * iy, ix + row * (iy + 1), ix + 1 + row * (iy + 1), ix + 1 + row * iy);
      }
    }
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as PlaneGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export class BoxGeometry extends BufferGeometry {
  parameters: {
    width: number;
    height: number;
    depth: number;
    widthSegments: number;
    heightSegments: number;
    depthSegments: number;
  };

  constructor(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1) {
    super();
    this.type = 'BoxGeometry';
    this.parameters = { width, height, depth, widthSegments, heightSegments, depthSegments };
    const ws = Math.floor(widthSegments);
    const hs = Math.floor(heightSegments);
    const ds = Math.floor(depthSegments);
    const out = new Builder();
    let groupStart = 0;
    const p = [0, 0, 0];
    const n = [0, 0, 0];

    // One face: axes u/v span the face, w is the face normal axis (0 = x, 1 = y, 2 = z).
    const face = (
      u: number,
      v: number,
      w: number,
      udir: number,
      vdir: number,
      fw: number,
      fh: number,
      fd: number,
      gx: number,
      gy: number,
      materialIndex: number,
    ): void => {
      const base = out.vertexCount;
      const sw = fw / gx;
      const sh = fh / gy;
      n[u] = 0;
      n[v] = 0;
      n[w] = fd > 0 ? 1 : -1;
      for (let iy = 0; iy <= gy; iy++) {
        const y = iy * sh - fh / 2;
        for (let ix = 0; ix <= gx; ix++) {
          const x = ix * sw - fw / 2;
          p[u] = x * udir;
          p[v] = y * vdir;
          p[w] = fd / 2;
          out.vertex(p[0], p[1], p[2], n[0], n[1], n[2], ix / gx, 1 - iy / gy);
        }
      }
      const row = gx + 1;
      for (let iy = 0; iy < gy; iy++) {
        for (let ix = 0; ix < gx; ix++) {
          quad(
            out.indices,
            base + ix + row * iy,
            base + ix + row * (iy + 1),
            base + ix + 1 + row * (iy + 1),
            base + ix + 1 + row * iy,
          );
        }
      }
      const count = gx * gy * 6;
      this.addGroup(groupStart, count, materialIndex);
      groupStart += count;
    };

    face(2, 1, 0, -1, -1, depth, height, width, ds, hs, 0); // +x
    face(2, 1, 0, 1, -1, depth, height, -width, ds, hs, 1); // -x
    face(0, 2, 1, 1, 1, width, depth, height, ws, ds, 2); // +y
    face(0, 2, 1, 1, -1, width, depth, -height, ws, ds, 3); // -y
    face(0, 1, 2, 1, -1, width, height, depth, ws, hs, 4); // +z
    face(0, 1, 2, -1, -1, width, height, -depth, ws, hs, 5); // -z
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as BoxGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export class CircleGeometry extends BufferGeometry {
  parameters: { radius: number; segments: number; thetaStart: number; thetaLength: number };

  constructor(radius = 1, segments = 32, thetaStart = 0, thetaLength = Math.PI * 2) {
    super();
    this.type = 'CircleGeometry';
    this.parameters = { radius, segments, thetaStart, thetaLength };
    segments = Math.max(3, segments);
    const out = new Builder();
    out.vertex(0, 0, 0, 0, 0, 1, 0.5, 0.5);
    for (let s = 0; s <= segments; s++) {
      const a = thetaStart + (s / segments) * thetaLength;
      const x = radius * Math.cos(a);
      const y = radius * Math.sin(a);
      out.vertex(x, y, 0, 0, 0, 1, (x / radius + 1) / 2, (y / radius + 1) / 2);
    }
    for (let i = 1; i <= segments; i++) out.indices.push(i, i + 1, 0);
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as CircleGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export class CylinderGeometry extends BufferGeometry {
  parameters: {
    radiusTop: number;
    radiusBottom: number;
    height: number;
    radialSegments: number;
    heightSegments: number;
    openEnded: boolean;
    thetaStart: number;
    thetaLength: number;
  };

  constructor(
    radiusTop = 1,
    radiusBottom = 1,
    height = 1,
    radialSegments = 32,
    heightSegments = 1,
    openEnded = false,
    thetaStart = 0,
    thetaLength = Math.PI * 2,
  ) {
    super();
    this.type = 'CylinderGeometry';
    this.parameters = {
      radiusTop,
      radiusBottom,
      height,
      radialSegments,
      heightSegments,
      openEnded,
      thetaStart,
      thetaLength,
    };
    const rs = Math.floor(radialSegments);
    const hs = Math.floor(heightSegments);
    const out = new Builder();
    const half = height / 2;
    let groupStart = 0;

    // Side wall: rows top -> bottom, (rs + 1) vertices each.
    const slope = (radiusBottom - radiusTop) / height;
    for (let y = 0; y <= hs; y++) {
      const v = y / hs;
      const r = v * (radiusBottom - radiusTop) + radiusTop;
      for (let x = 0; x <= rs; x++) {
        const u = x / rs;
        const t = u * thetaLength + thetaStart;
        const s = Math.sin(t);
        const c = Math.cos(t);
        const len = Math.sqrt(s * s + slope * slope + c * c) || 1;
        out.vertex(r * s, -v * height + half, r * c, s / len, slope / len, c / len, u, 1 - v);
      }
    }
    let count = 0;
    const row = rs + 1;
    for (let x = 0; x < rs; x++) {
      for (let y = 0; y < hs; y++) {
        const a = y * row + x;
        const b = (y + 1) * row + x;
        const c = (y + 1) * row + x + 1;
        const d = y * row + x + 1;
        if (radiusTop > 0 || y !== 0) {
          out.indices.push(a, b, d);
          count += 3;
        }
        if (radiusBottom > 0 || y !== hs - 1) {
          out.indices.push(b, c, d);
          count += 3;
        }
      }
    }
    this.addGroup(groupStart, count, 0);
    groupStart += count;

    const cap = (top: boolean): void => {
      const r = top ? radiusTop : radiusBottom;
      const sign = top ? 1 : -1;
      const centerStart = out.vertexCount;
      for (let x = 1; x <= rs; x++) out.vertex(0, half * sign, 0, 0, sign, 0, 0.5, 0.5);
      const ringStart = out.vertexCount;
      for (let x = 0; x <= rs; x++) {
        const t = (x / rs) * thetaLength + thetaStart;
        const c = Math.cos(t);
        const s = Math.sin(t);
        out.vertex(r * s, half * sign, r * c, 0, sign, 0, c * 0.5 + 0.5, s * 0.5 * sign + 0.5);
      }
      for (let x = 0; x < rs; x++) {
        const c = centerStart + x;
        const i = ringStart + x;
        if (top) out.indices.push(i, i + 1, c);
        else out.indices.push(i + 1, i, c);
      }
      this.addGroup(groupStart, rs * 3, top ? 1 : 2);
      groupStart += rs * 3;
    };
    if (!openEnded) {
      if (radiusTop > 0) cap(true);
      if (radiusBottom > 0) cap(false);
    }
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as CylinderGeometry).parameters };
    return this;
  }
}

export class ConeGeometry extends CylinderGeometry {
  declare parameters: CylinderGeometry['parameters'] & { radius: number };

  constructor(
    radius = 1,
    height = 1,
    radialSegments = 32,
    heightSegments = 1,
    openEnded = false,
    thetaStart = 0,
    thetaLength = Math.PI * 2,
  ) {
    super(0, radius, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength);
    this.type = 'ConeGeometry';
    this.parameters = { ...this.parameters, radius };
  }
}

// ---------------------------------------------------------------------------------------------------------------

export class SphereGeometry extends BufferGeometry {
  parameters: {
    radius: number;
    widthSegments: number;
    heightSegments: number;
    phiStart: number;
    phiLength: number;
    thetaStart: number;
    thetaLength: number;
  };

  constructor(
    radius = 1,
    widthSegments = 32,
    heightSegments = 16,
    phiStart = 0,
    phiLength = Math.PI * 2,
    thetaStart = 0,
    thetaLength = Math.PI,
  ) {
    super();
    this.type = 'SphereGeometry';
    this.parameters = { radius, widthSegments, heightSegments, phiStart, phiLength, thetaStart, thetaLength };
    const ws = Math.max(3, Math.floor(widthSegments));
    const hs = Math.max(2, Math.floor(heightSegments));
    const thetaEnd = Math.min(thetaStart + thetaLength, Math.PI);
    const out = new Builder();
    for (let iy = 0; iy <= hs; iy++) {
      const v = iy / hs;
      const y = radius * Math.cos(thetaStart + v * thetaLength);
      const ring = Math.sqrt(radius * radius - y * y);
      // Pole rows shift u by half a segment so each pole triangle samples the middle of its texel column.
      let uOffset = 0;
      if (iy === 0 && thetaStart === 0) uOffset = 0.5 / ws;
      else if (iy === hs && thetaEnd === Math.PI) uOffset = -0.5 / ws;
      for (let ix = 0; ix <= ws; ix++) {
        const u = ix / ws;
        const phi = phiStart + u * phiLength;
        const x = -ring * Math.cos(phi);
        const z = ring * Math.sin(phi);
        const len = Math.sqrt(x * x + y * y + z * z) || 1;
        out.vertex(x, y, z, x / len, y / len, z / len, u + uOffset, 1 - v);
      }
    }
    const row = ws + 1;
    for (let iy = 0; iy < hs; iy++) {
      for (let ix = 0; ix < ws; ix++) {
        const a = iy * row + ix + 1;
        const b = iy * row + ix;
        const c = (iy + 1) * row + ix;
        const d = (iy + 1) * row + ix + 1;
        if (iy !== 0 || thetaStart > 0) out.indices.push(a, b, d);
        if (iy !== hs - 1 || thetaEnd < Math.PI) out.indices.push(b, c, d);
      }
    }
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as SphereGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export class TorusGeometry extends BufferGeometry {
  parameters: {
    radius: number;
    tube: number;
    radialSegments: number;
    tubularSegments: number;
    arc: number;
    thetaStart: number;
    thetaLength: number;
  };

  constructor(
    radius = 1,
    tube = 0.4,
    radialSegments = 12,
    tubularSegments = 48,
    arc = Math.PI * 2,
    thetaStart = 0,
    thetaLength = Math.PI * 2,
  ) {
    super();
    this.type = 'TorusGeometry';
    this.parameters = { radius, tube, radialSegments, tubularSegments, arc, thetaStart, thetaLength };
    const rs = Math.floor(radialSegments);
    const ts = Math.floor(tubularSegments);
    const out = new Builder();
    for (let j = 0; j <= rs; j++) {
      const v = thetaStart + (j / rs) * thetaLength;
      for (let i = 0; i <= ts; i++) {
        const u = (i / ts) * arc;
        const cu = Math.cos(u);
        const su = Math.sin(u);
        const x = (radius + tube * Math.cos(v)) * cu;
        const y = (radius + tube * Math.cos(v)) * su;
        const z = tube * Math.sin(v);
        const nx = x - radius * cu;
        const ny = y - radius * su;
        const len = Math.sqrt(nx * nx + ny * ny + z * z) || 1;
        out.vertex(x, y, z, nx / len, ny / len, z / len, i / ts, j / rs);
      }
    }
    const row = ts + 1;
    for (let j = 1; j <= rs; j++) {
      for (let i = 1; i <= ts; i++) {
        quad(out.indices, row * j + i - 1, row * (j - 1) + i - 1, row * (j - 1) + i, row * j + i);
      }
    }
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as TorusGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

/** Revolves a 2D profile (x = radius, y = height) around the Y axis. Attribute insertion order: position, uv, normal. */
export class LatheGeometry extends BufferGeometry {
  parameters: { points: Vector2[]; segments: number; phiStart: number; phiLength: number };

  constructor(
    points: Vector2[] = [new Vector2(0, -0.5), new Vector2(0.5, 0), new Vector2(0, 0.5)],
    segments = 12,
    phiStart = 0,
    phiLength = Math.PI * 2,
  ) {
    super();
    this.type = 'LatheGeometry';
    this.parameters = { points, segments, phiStart, phiLength };
    segments = Math.floor(segments);
    phiLength = clamp(phiLength, 0, Math.PI * 2);
    const np = points.length;

    // Profile normals: perpendicular of each segment, averaged with the previous segment's at interior points.
    const profN = new Float64Array(np * 2);
    let prevX = 0;
    let prevY = 0;
    for (let j = 0; j < np; j++) {
      if (j === np - 1) {
        const l = Math.sqrt(prevX * prevX + prevY * prevY) || 1;
        profN[j * 2] = prevX / l;
        profN[j * 2 + 1] = prevY / l;
        continue;
      }
      const dx = points[j + 1].x - points[j].x;
      const dy = points[j + 1].y - points[j].y;
      // Segment normal (dy, -dx).
      let nx = dy;
      let ny = -dx;
      if (j > 0) {
        nx += prevX;
        ny += prevY;
      }
      const l = Math.sqrt(nx * nx + ny * ny) || 1;
      profN[j * 2] = nx / l;
      profN[j * 2 + 1] = ny / l;
      prevX = dy;
      prevY = -dx;
    }

    const positions: number[] = [];
    const uvs: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    for (let i = 0; i <= segments; i++) {
      const phi = phiStart + i * (1 / segments) * phiLength;
      const s = Math.sin(phi);
      const c = Math.cos(phi);
      for (let j = 0; j < np; j++) {
        positions.push(points[j].x * s, points[j].y, points[j].x * c);
        uvs.push(i / segments, j / (np - 1));
        normals.push(profN[j * 2] * s, profN[j * 2 + 1], profN[j * 2] * c);
      }
    }
    for (let i = 0; i < segments; i++) {
      for (let j = 0; j < np - 1; j++) {
        const a = j + i * np;
        const b = a + np;
        const c = a + np + 1;
        const d = a + 1;
        indices.push(a, b, d, c, d, b);
      }
    }
    this.setIndex(indices);
    this.setAttribute('position', new Float32BufferAttribute(positions, 3));
    this.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
    this.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as LatheGeometry).parameters };
    return this;
  }
}

// ---------------------------------------------------------------------------------------------------------------

/** Capsule along Y: hemispherical caps of `radius` joined by a cylinder of `height` (total height + 2 * radius). */
export class CapsuleGeometry extends BufferGeometry {
  parameters: { radius: number; height: number; capSegments: number; radialSegments: number; heightSegments: number };

  constructor(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1) {
    super();
    this.type = 'CapsuleGeometry';
    this.parameters = { radius, height, capSegments, radialSegments, heightSegments };
    height = Math.max(0, height);
    const cs = Math.max(1, Math.floor(capSegments));
    const rs = Math.max(3, Math.floor(radialSegments));
    const hs = Math.max(1, Math.floor(heightSegments));
    const out = new Builder();
    const half = height / 2;
    const capArc = (Math.PI / 2) * radius;
    const totalArc = 2 * capArc + height;
    const rows = cs * 2 + hs;
    const row = rs + 1;
    for (let iy = 0; iy <= rows; iy++) {
      let y: number;
      let r: number;
      let ny: number;
      let arc: number;
      if (iy <= cs) {
        const t = iy / cs;
        const a = (t * Math.PI) / 2;
        y = -half - radius * Math.cos(a);
        r = radius * Math.sin(a);
        ny = -radius * Math.cos(a);
        arc = t * capArc;
      } else if (iy <= cs + hs) {
        const t = (iy - cs) / hs;
        y = -half + t * height;
        r = radius;
        ny = 0;
        arc = capArc + t * height;
      } else {
        const t = (iy - cs - hs) / cs;
        const a = (t * Math.PI) / 2;
        y = half + radius * Math.sin(a);
        r = radius * Math.cos(a);
        ny = radius * Math.sin(a);
        arc = capArc + height + t * capArc;
      }
      const v = Math.max(0, Math.min(1, arc / totalArc));
      const uOffset = iy === 0 ? 0.5 / rs : iy === rows ? -0.5 / rs : 0;
      for (let ix = 0; ix <= rs; ix++) {
        const u = ix / rs;
        const t = u * Math.PI * 2;
        const x = -r * Math.cos(t);
        const z = r * Math.sin(t);
        const len = Math.sqrt(x * x + ny * ny + z * z) || 1;
        out.vertex(x, y, z, x / len, ny / len, z / len, u + uOffset, v);
      }
      if (iy > 0) {
        const prev = (iy - 1) * row;
        const cur = iy * row;
        for (let ix = 0; ix < rs; ix++) {
          out.indices.push(prev + ix, prev + ix + 1, cur + ix, prev + ix + 1, cur + ix + 1, cur + ix);
        }
      }
    }
    out.apply(this);
  }
  override copy(source: BufferGeometry): this {
    super.copy(source);
    this.parameters = { ...(source as CapsuleGeometry).parameters };
    return this;
  }
}
