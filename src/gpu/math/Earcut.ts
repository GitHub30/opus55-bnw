/**
 * Polygon triangulation by ear clipping with hole elimination and z-order hashing (the "earcut" algorithm by
 * Vladimir Agafonkin / mapbox). This is an independent implementation: polygon rings live in a pooled
 * struct-of-arrays linked list (typed arrays, integer node ids, -1 = none), so a call allocates nothing once
 * the pool has grown.
 */

const NIL = -1;

let cap = 0;
let used = 0;
let VI = new Int32Array(0); // vertex index
let PX = new Float64Array(0);
let PY = new Float64Array(0);
let PREV = new Int32Array(0);
let NEXT = new Int32Array(0);
let PREVZ = new Int32Array(0);
let NEXTZ = new Int32Array(0);
let ZV = new Int32Array(0); // z-order value
let STEINER = new Uint8Array(0);

function grow(min: number): void {
  const n = Math.max(min, cap * 2, 64);
  const vi = new Int32Array(n);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const prev = new Int32Array(n);
  const next = new Int32Array(n);
  const prevz = new Int32Array(n);
  const nextz = new Int32Array(n);
  const zv = new Int32Array(n);
  const st = new Uint8Array(n);
  vi.set(VI.subarray(0, used));
  px.set(PX.subarray(0, used));
  py.set(PY.subarray(0, used));
  prev.set(PREV.subarray(0, used));
  next.set(NEXT.subarray(0, used));
  prevz.set(PREVZ.subarray(0, used));
  nextz.set(NEXTZ.subarray(0, used));
  zv.set(ZV.subarray(0, used));
  st.set(STEINER.subarray(0, used));
  VI = vi;
  PX = px;
  PY = py;
  PREV = prev;
  NEXT = next;
  PREVZ = prevz;
  NEXTZ = nextz;
  ZV = zv;
  STEINER = st;
  cap = n;
}

function createNode(i: number, x: number, y: number): number {
  if (used >= cap) grow(used + 1);
  const p = used++;
  VI[p] = i;
  PX[p] = x;
  PY[p] = y;
  PREV[p] = NIL;
  NEXT[p] = NIL;
  PREVZ[p] = NIL;
  NEXTZ[p] = NIL;
  ZV[p] = 0;
  STEINER[p] = 0;
  return p;
}

/** Insert a node after `last` in its ring (or start a new ring). */
function insertNode(i: number, x: number, y: number, last: number): number {
  const p = createNode(i, x, y);
  if (last === NIL) {
    PREV[p] = p;
    NEXT[p] = p;
  } else {
    const n = NEXT[last];
    NEXT[p] = n;
    PREV[p] = last;
    PREV[n] = p;
    NEXT[last] = p;
  }
  return p;
}

/** Unlink p from its ring and z-list (p keeps its own links, callers rely on that). */
function removeNode(p: number): void {
  NEXT[PREV[p]] = NEXT[p];
  PREV[NEXT[p]] = PREV[p];
  if (PREVZ[p] !== NIL) NEXTZ[PREVZ[p]] = NEXTZ[p];
  if (NEXTZ[p] !== NIL) PREVZ[NEXTZ[p]] = PREVZ[p];
}

/** Twice the signed area of triangle p, q, r (negative = counter-clockwise in a y-up frame). */
function area(p: number, q: number, r: number): number {
  return (PY[q] - PY[p]) * (PX[r] - PX[q]) - (PX[q] - PX[p]) * (PY[r] - PY[q]);
}

function equals(a: number, b: number): boolean {
  return PX[a] === PX[b] && PY[a] === PY[b];
}

function signedArea(data: ArrayLike<number>, start: number, end: number, dim: number): number {
  let sum = 0;
  for (let i = start, j = end - dim; i < end; i += dim) {
    sum += (data[j] - data[i]) * (data[i + 1] + data[j + 1]);
    j = i;
  }
  return sum;
}

/** Ring from data[start..end) in the requested winding; returns its last node (or NIL). */
function linkedList(data: ArrayLike<number>, start: number, end: number, dim: number, clockwise: boolean): number {
  let last = NIL;
  if (clockwise === signedArea(data, start, end, dim) > 0) {
    for (let i = start; i < end; i += dim) last = insertNode((i / dim) | 0, data[i], data[i + 1], last);
  } else {
    for (let i = end - dim; i >= start; i -= dim) last = insertNode((i / dim) | 0, data[i], data[i + 1], last);
  }
  if (last !== NIL && equals(last, NEXT[last])) {
    removeNode(last);
    last = NEXT[last];
  }
  return last;
}

/** Drop duplicate and collinear points. */
function filterPoints(start: number, end = NIL): number {
  if (start === NIL) return start;
  if (end === NIL) end = start;
  let p = start;
  let again: boolean;
  do {
    again = false;
    if (!STEINER[p] && (equals(p, NEXT[p]) || area(PREV[p], p, NEXT[p]) === 0)) {
      removeNode(p);
      p = end = PREV[p];
      if (p === NEXT[p]) break;
      again = true;
    } else {
      p = NEXT[p];
    }
  } while (again || p !== end);
  return end;
}

function pointInTriangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, px: number, py: number): boolean {
  return (
    (cx - px) * (ay - py) >= (ax - px) * (cy - py) &&
    (ax - px) * (by - py) >= (bx - px) * (ay - py) &&
    (bx - px) * (cy - py) >= (cx - px) * (by - py)
  );
}

function pointInTriangleExceptFirst(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, px: number, py: number): boolean {
  return !(ax === px && ay === py) && pointInTriangle(ax, ay, bx, by, cx, cy, px, py);
}

function isEar(ear: number): boolean {
  const a = PREV[ear];
  const c = NEXT[ear];
  if (area(a, ear, c) >= 0) return false; // reflex
  const ax = PX[a], ay = PY[a], bx = PX[ear], by = PY[ear], cx = PX[c], cy = PY[c];
  const x0 = Math.min(ax, bx, cx), y0 = Math.min(ay, by, cy);
  const x1 = Math.max(ax, bx, cx), y1 = Math.max(ay, by, cy);
  let p = NEXT[c];
  while (p !== a) {
    const px = PX[p];
    const py = PY[p];
    if (px >= x0 && px <= x1 && py >= y0 && py <= y1 && pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, px, py) && area(PREV[p], p, NEXT[p]) >= 0) {
      return false;
    }
    p = NEXT[p];
  }
  return true;
}

/** 15-bit x/y interleaved into a 30-bit Morton code. */
function zOrder(x: number, y: number, minX: number, minY: number, invSize: number): number {
  let ix = ((x - minX) * invSize) | 0;
  let iy = ((y - minY) * invSize) | 0;
  ix = (ix | (ix << 8)) & 0x00ff00ff;
  ix = (ix | (ix << 4)) & 0x0f0f0f0f;
  ix = (ix | (ix << 2)) & 0x33333333;
  ix = (ix | (ix << 1)) & 0x55555555;
  iy = (iy | (iy << 8)) & 0x00ff00ff;
  iy = (iy | (iy << 4)) & 0x0f0f0f0f;
  iy = (iy | (iy << 2)) & 0x33333333;
  iy = (iy | (iy << 1)) & 0x55555555;
  return ix | (iy << 1);
}

function earInside(p: number, a: number, c: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number, x0: number, y0: number, x1: number, y1: number): boolean {
  const px = PX[p];
  const py = PY[p];
  return (
    px >= x0 && px <= x1 && py >= y0 && py <= y1 && p !== a && p !== c &&
    pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, px, py) && area(PREV[p], p, NEXT[p]) >= 0
  );
}

function isEarHashed(ear: number, minX: number, minY: number, invSize: number): boolean {
  const a = PREV[ear];
  const c = NEXT[ear];
  if (area(a, ear, c) >= 0) return false;
  const ax = PX[a], ay = PY[a], bx = PX[ear], by = PY[ear], cx = PX[c], cy = PY[c];
  const x0 = Math.min(ax, bx, cx), y0 = Math.min(ay, by, cy);
  const x1 = Math.max(ax, bx, cx), y1 = Math.max(ay, by, cy);
  const minZ = zOrder(x0, y0, minX, minY, invSize);
  const maxZ = zOrder(x1, y1, minX, minY, invSize);
  let p = PREVZ[ear];
  let n = NEXTZ[ear];
  // walk the z-list both ways while inside the bbox's z range
  while (p !== NIL && ZV[p] >= minZ && n !== NIL && ZV[n] <= maxZ) {
    if (earInside(p, a, c, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) return false;
    p = PREVZ[p];
    if (earInside(n, a, c, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) return false;
    n = NEXTZ[n];
  }
  while (p !== NIL && ZV[p] >= minZ) {
    if (earInside(p, a, c, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) return false;
    p = PREVZ[p];
  }
  while (n !== NIL && ZV[n] <= maxZ) {
    if (earInside(n, a, c, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) return false;
    n = NEXTZ[n];
  }
  return true;
}

function sign(v: number): number {
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/** For collinear p, q, r: is q within the bbox of segment pr? */
function onSegment(p: number, q: number, r: number): boolean {
  const qx = PX[q];
  const qy = PY[q];
  return qx <= Math.max(PX[p], PX[r]) && qx >= Math.min(PX[p], PX[r]) && qy <= Math.max(PY[p], PY[r]) && qy >= Math.min(PY[p], PY[r]);
}

function intersects(p1: number, q1: number, p2: number, q2: number): boolean {
  const o1 = sign(area(p1, q1, p2));
  const o2 = sign(area(p1, q1, q2));
  const o3 = sign(area(p2, q2, p1));
  const o4 = sign(area(p2, q2, q1));
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function locallyInside(a: number, b: number): boolean {
  return area(PREV[a], a, NEXT[a]) < 0
    ? area(a, b, NEXT[a]) >= 0 && area(a, PREV[a], b) >= 0
    : area(a, b, PREV[a]) < 0 || area(a, NEXT[a], b) < 0;
}

function cureLocalIntersections(start: number, triangles: number[]): number {
  let p = start;
  do {
    const a = PREV[p];
    const b = NEXT[NEXT[p]];
    if (!equals(a, b) && intersects(a, p, NEXT[p], b) && locallyInside(a, b) && locallyInside(b, a)) {
      triangles.push(VI[a], VI[p], VI[b]);
      removeNode(p);
      removeNode(NEXT[p]);
      p = start = b;
    }
    p = NEXT[p];
  } while (p !== start);
  return filterPoints(p);
}

function intersectsPolygon(a: number, b: number): boolean {
  const ia = VI[a];
  const ib = VI[b];
  let p = a;
  do {
    const n = NEXT[p];
    if (VI[p] !== ia && VI[n] !== ia && VI[p] !== ib && VI[n] !== ib && intersects(p, n, a, b)) return true;
    p = n;
  } while (p !== a);
  return false;
}

/** Even-odd test of the diagonal's midpoint. */
function middleInside(a: number, b: number): boolean {
  let p = a;
  let inside = false;
  const px = (PX[a] + PX[b]) / 2;
  const py = (PY[a] + PY[b]) / 2;
  do {
    const n = NEXT[p];
    const y = PY[p];
    const ny = PY[n];
    if (y > py !== ny > py && ny !== y && px < ((PX[n] - PX[p]) * (py - y)) / (ny - y) + PX[p]) inside = !inside;
    p = n;
  } while (p !== a);
  return inside;
}

function isValidDiagonal(a: number, b: number): boolean {
  if (VI[NEXT[a]] === VI[b] || VI[PREV[a]] === VI[b] || intersectsPolygon(a, b)) return false;
  if (locallyInside(a, b) && locallyInside(b, a) && middleInside(a, b) && (!!area(PREV[a], a, PREV[b]) || !!area(a, PREV[b], b))) {
    return true;
  }
  // zero-length diagonal between two coincident vertices
  return equals(a, b) && area(PREV[a], a, NEXT[a]) > 0 && area(PREV[b], b, NEXT[b]) > 0;
}

/** Connect a and b with a double edge; returns the copy of b on the new ring. */
function splitPolygon(a: number, b: number): number {
  const a2 = createNode(VI[a], PX[a], PY[a]);
  const b2 = createNode(VI[b], PX[b], PY[b]);
  const an = NEXT[a];
  const bp = PREV[b];
  NEXT[a] = b;
  PREV[b] = a;
  NEXT[a2] = an;
  PREV[an] = a2;
  NEXT[b2] = a2;
  PREV[a2] = b2;
  NEXT[bp] = b2;
  PREV[b2] = bp;
  return b2;
}

function splitEarcut(start: number, triangles: number[], minX: number, minY: number, invSize: number): void {
  let a = start;
  do {
    let b = NEXT[NEXT[a]];
    while (b !== PREV[a]) {
      if (VI[a] !== VI[b] && isValidDiagonal(a, b)) {
        let c = splitPolygon(a, b);
        a = filterPoints(a, NEXT[a]);
        c = filterPoints(c, NEXT[c]);
        earcutLinked(a, triangles, minX, minY, invSize, 0);
        earcutLinked(c, triangles, minX, minY, invSize, 0);
        return;
      }
      b = NEXT[b];
    }
    a = NEXT[a];
  } while (a !== start);
}

function earcutLinked(ear: number, triangles: number[], minX: number, minY: number, invSize: number, pass: number): void {
  if (ear === NIL) return;
  if (pass === 0 && invSize !== 0) indexCurve(ear, minX, minY, invSize);
  let stop = ear;
  while (PREV[ear] !== NEXT[ear]) {
    const prev = PREV[ear];
    const next = NEXT[ear];
    if (invSize !== 0 ? isEarHashed(ear, minX, minY, invSize) : isEar(ear)) {
      triangles.push(VI[prev], VI[ear], VI[next]);
      removeNode(ear);
      // skipping the next vertex gives fewer sliver triangles
      ear = NEXT[next];
      stop = ear;
      continue;
    }
    ear = next;
    if (ear === stop) {
      // a full lap without an ear: filter, then cure self-intersections, then split
      if (pass === 0) {
        earcutLinked(filterPoints(ear), triangles, minX, minY, invSize, 1);
      } else if (pass === 1) {
        ear = cureLocalIntersections(filterPoints(ear), triangles);
        earcutLinked(ear, triangles, minX, minY, invSize, 2);
      } else if (pass === 2) {
        splitEarcut(ear, triangles, minX, minY, invSize);
      }
      break;
    }
  }
}

function getLeftmost(start: number): number {
  let p = start;
  let leftmost = start;
  do {
    if (PX[p] < PX[leftmost] || (PX[p] === PX[leftmost] && PY[p] < PY[leftmost])) leftmost = p;
    p = NEXT[p];
  } while (p !== start);
  return leftmost;
}

function compareXYSlope(a: number, b: number): number {
  let r = PX[a] - PX[b];
  if (r === 0) {
    r = PY[a] - PY[b];
    if (r === 0) {
      // holes touching at their leftmost vertex: order counter-clockwise
      const na = NEXT[a];
      const nb = NEXT[b];
      r = (PY[na] - PY[a]) / (PX[na] - PX[a]) - (PY[nb] - PY[b]) / (PX[nb] - PX[b]);
    }
  }
  return r;
}

function sectorContainsSector(m: number, p: number): boolean {
  return area(PREV[m], m, PREV[p]) < 0 && area(NEXT[p], m, NEXT[m]) < 0;
}

/** Eberly's bridge search: a visible outer vertex for the hole's leftmost point. */
function findHoleBridge(hole: number, outerNode: number): number {
  let p = outerNode;
  const hx = PX[hole];
  const hy = PY[hole];
  let qx = -Infinity;
  let m = NIL;
  if (equals(hole, p)) return p;
  do {
    const n = NEXT[p];
    if (equals(hole, n)) return n;
    const py = PY[p];
    const ny = PY[n];
    if (hy <= py && hy >= ny && ny !== py) {
      const x = PX[p] + ((hy - py) * (PX[n] - PX[p])) / (ny - py);
      if (x <= hx && x > qx) {
        qx = x;
        m = PX[p] < PX[n] ? p : n;
        if (x === hx) return m; // hole touches the outer edge
      }
    }
    p = n;
  } while (p !== outerNode);
  if (m === NIL) return NIL;

  const stop = m;
  const mx = PX[m];
  const my = PY[m];
  let tanMin = Infinity;
  p = m;
  do {
    const px = PX[p];
    const py = PY[p];
    if (hx >= px && px >= mx && hx !== px && pointInTriangle(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, px, py)) {
      const tan = Math.abs(hy - py) / (hx - px);
      if (locallyInside(p, hole) && (tan < tanMin || (tan === tanMin && (px > PX[m] || (px === PX[m] && sectorContainsSector(m, p)))))) {
        m = p;
        tanMin = tan;
      }
    }
    p = NEXT[p];
  } while (p !== stop);
  return m;
}

function eliminateHole(hole: number, outerNode: number): number {
  const bridge = findHoleBridge(hole, outerNode);
  if (bridge === NIL) return outerNode;
  const bridgeReverse = splitPolygon(bridge, hole);
  filterPoints(bridgeReverse, NEXT[bridgeReverse]);
  return filterPoints(bridge, NEXT[bridge]);
}

function eliminateHoles(data: ArrayLike<number>, holeIndices: ArrayLike<number>, outerNode: number, dim: number): number {
  const queue: number[] = [];
  for (let i = 0, len = holeIndices.length; i < len; i++) {
    const start = holeIndices[i] * dim;
    const end = i < len - 1 ? holeIndices[i + 1] * dim : data.length;
    const list = linkedList(data, start, end, dim, false);
    if (list === NIL) continue;
    if (list === NEXT[list]) STEINER[list] = 1;
    queue.push(getLeftmost(list));
  }
  queue.sort(compareXYSlope);
  for (let i = 0; i < queue.length; i++) outerNode = eliminateHole(queue[i], outerNode);
  return outerNode;
}

/** Link nodes in z-order (merge sort on the z-list). */
function indexCurve(start: number, minX: number, minY: number, invSize: number): void {
  let p = start;
  do {
    if (ZV[p] === 0) ZV[p] = zOrder(PX[p], PY[p], minX, minY, invSize);
    PREVZ[p] = PREV[p];
    NEXTZ[p] = NEXT[p];
    p = NEXT[p];
  } while (p !== start);
  NEXTZ[PREVZ[p]] = NIL;
  PREVZ[p] = NIL;
  sortLinked(p);
}

function sortLinked(list: number): number {
  let inSize = 1;
  let numMerges: number;
  do {
    let p = list;
    let tail = NIL;
    list = NIL;
    numMerges = 0;
    while (p !== NIL) {
      numMerges++;
      let q = p;
      let pSize = 0;
      for (let i = 0; i < inSize; i++) {
        pSize++;
        q = NEXTZ[q];
        if (q === NIL) break;
      }
      let qSize = inSize;
      while (pSize > 0 || (qSize > 0 && q !== NIL)) {
        let e: number;
        if (pSize !== 0 && (qSize === 0 || q === NIL || ZV[p] <= ZV[q])) {
          e = p;
          p = NEXTZ[p];
          pSize--;
        } else {
          e = q;
          q = NEXTZ[q];
          qSize--;
        }
        if (tail !== NIL) NEXTZ[tail] = e;
        else list = e;
        PREVZ[e] = tail;
        tail = e;
      }
      p = q;
    }
    NEXTZ[tail] = NIL;
    inSize *= 2;
  } while (numMerges > 1);
  return list;
}

/**
 * Triangulate a flat coordinate array. `holeIndices` are the vertex indices where each hole ring starts.
 * Returns vertex-index triples (outer ring is processed clockwise-insensitive; output winding follows earcut).
 */
export function earcut(data: ArrayLike<number>, holeIndices?: ArrayLike<number> | null, dim = 2): number[] {
  used = 0;
  const hasHoles = !!holeIndices && holeIndices.length > 0;
  const outerLen = hasHoles ? holeIndices![0] * dim : data.length;
  let outerNode = linkedList(data, 0, outerLen, dim, true);
  const triangles: number[] = [];
  if (outerNode === NIL || NEXT[outerNode] === PREV[outerNode]) return triangles;
  if (hasHoles) outerNode = eliminateHoles(data, holeIndices!, outerNode, dim);

  let minX = 0;
  let minY = 0;
  let invSize = 0;
  // z-order hashing pays off for larger polygons
  if (data.length > 80 * dim) {
    minX = data[0];
    minY = data[1];
    let maxX = minX;
    let maxY = minY;
    for (let i = dim; i < outerLen; i += dim) {
      const x = data[i];
      const y = data[i + 1];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    invSize = Math.max(maxX - minX, maxY - minY);
    invSize = invSize !== 0 ? 32767 / invSize : 0;
  }
  earcutLinked(outerNode, triangles, minX, minY, invSize, 0);
  return triangles;
}
