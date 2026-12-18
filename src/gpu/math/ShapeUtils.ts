import { earcut } from './Earcut';

interface Point2 {
  x: number;
  y: number;
}

/** Drop a closing point that repeats the first one (mutates, like three.js). */
function removeDupEndPts(points: Point2[]): void {
  const l = points.length;
  if (l > 2 && points[l - 1].x === points[0].x && points[l - 1].y === points[0].y) points.pop();
}

/** 2D polygon helpers (three.js-compatible API). */
export const ShapeUtils = {
  /** Signed area (positive = counter-clockwise). */
  area(contour: readonly Point2[]): number {
    const n = contour.length;
    let a = 0;
    for (let p = n - 1, q = 0; q < n; p = q++) a += contour[p].x * contour[q].y - contour[q].x * contour[p].y;
    return a * 0.5;
  },

  isClockWise(pts: readonly Point2[]): boolean {
    return ShapeUtils.area(pts) < 0;
  },

  /**
   * Triangulate a contour with holes (ear clipping). Returns index triples into the concatenation
   * [...contour, ...holes[0], ...holes[1], ...]. Closing duplicate points are removed from the inputs.
   */
  triangulateShape(contour: Point2[], holes: Point2[][]): number[][] {
    removeDupEndPts(contour);
    for (let i = 0; i < holes.length; i++) removeDupEndPts(holes[i]);
    let total = contour.length;
    for (let i = 0; i < holes.length; i++) total += holes[i].length;
    const vertices = new Float64Array(total * 2);
    const holeIndices: number[] = [];
    let k = 0;
    for (let i = 0; i < contour.length; i++) {
      vertices[k++] = contour[i].x;
      vertices[k++] = contour[i].y;
    }
    for (let h = 0; h < holes.length; h++) {
      holeIndices.push(k / 2);
      const hole = holes[h];
      for (let i = 0; i < hole.length; i++) {
        vertices[k++] = hole[i].x;
        vertices[k++] = hole[i].y;
      }
    }
    const tris = earcut(vertices, holeIndices);
    const faces: number[][] = [];
    for (let i = 0; i < tris.length; i += 3) faces.push([tris[i], tris[i + 1], tris[i + 2]]);
    return faces;
  },
};
