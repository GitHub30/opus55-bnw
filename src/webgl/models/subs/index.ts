/**
 * Submarine models (original designs): attackSub (~11 units, X-form stern + pump-jet) and missileSub
 * (~16 units, turtleback missile deck with 12 vertical hatches, cruciform stern + 7-blade skewed propeller).
 *
 * Myring-profile hulls of revolution lofted at very high segment counts, airfoil-section sails with root
 * fillets, sail / bow planes, anechoic tile coating ('subHull' normal map), limber holes, flank array panels,
 * escape hatches, masts, towed-array fairing, tube shutters and a faction emblem on the sail.
 *
 * Rest pose: bow toward +X, origin on the hull axis at the centre of buoyancy (y = 0 is the hull axis).
 * Mounts (src/game/mounts.ts): attackSub [tube×4]; missileSub [vls×12, tube×4].
 * Locators: exhausts[0] = propulsor (−X), wake = stern, fires on sail / casing / hull.
 */
import '../materials-extra';
import type { ModelDesc } from '../../contracts';
import { ModelAssembler, type NodeCtx } from '../geom/model';
import type { Detail, Lod } from '../geom/lod';
import { cylY, ellipsoid, lathe, quad, rbox, tube } from '../geom/prims';
import { atlasUV } from '../textures';
import { registerModel } from '../registry';
import { body, foil, nacaT, onSurface, revNormal, revPoint, ring, wing, type Fn, type FoilStation, type V3 } from '../air/kit';

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Myring body: elliptic-power bow of length a, parallel middle body, cubic tail of length c ending at 0. */
function myring(xN: number, a: number, nN: number, xTs: number, c: number, tanT: number, R: number): Fn {
  return (x) => {
    if (x >= xN) return 0;
    if (x > xN - a) {
      const t = (x - (xN - a)) / a;
      return R * Math.pow(Math.max(0, 1 - Math.pow(t, nN)), 1 / nN);
    }
    if (x >= xTs) return R;
    const xi = xTs - x;
    if (xi >= c) return 0;
    return Math.max(0, R - ((3 * R) / (c * c) - tanT / c) * xi * xi + ((2 * R) / (c * c * c) - tanT / (c * c)) * xi * xi * xi);
  };
}

/** Sail: airfoil section with a flared root fillet, nearly flat rounded top. */
function sail(N: NodeCtx, D: Detail, xLE: number, chord: number, yBase: number, h: number, mat: string): void {
  wing(
    N.m(mat),
    [
      { x: xLE + 0.2, y: yBase - 0.14, z: 0, c: chord + 0.34, tc: 0.25 },
      { x: xLE + 0.05, y: yBase + 0.02, z: 0, c: chord + 0.07, tc: 0.205 },
      { x: xLE, y: yBase + 0.12, z: 0, c: chord, tc: 0.19 },
      { x: xLE - 0.06, y: yBase + h, z: 0, c: chord - 0.1, tc: 0.185 },
    ],
    { nc: D.pick(44, 18, 9), ns: D.pick(6, 3, 1), tipR: 0.18, tipSteps: D.pick(6, 3, 2), blunt: 1.25 },
  );
}

/** Mast cluster on top of the sail (periscopes, ESM, radar, snorkel). */
function masts(N: NodeCtx, D: Detail, xLE: number, chord: number, yTop: number): void {
  const s = D.pick(18, 10, 6);
  const raised = (x: number, z: number, r: number, h: number, head: boolean) => {
    N.push();
    N.translate(x, yTop - 0.02, z);
    cylY(N.m('darkSteel'), r, r, h, s, 2);
    if (head) {
      N.translate(0, h, 0);
      cylY(N.m('darkSteel'), r * 1.35, r * 1.1, r * 3.2, s, 2);
      if (D.mid) {
        N.translate(r * 1.25, r * 1.6, 0);
        N.rotZ(-Math.PI / 2);
        cylY(N.m('glass'), r * 0.55, r * 0.55, r * 0.15, s, 2);
      }
    }
    N.pop();
  };
  raised(xLE - chord * 0.22, 0, 0.022, 0.38, true); // attack periscope (raised)
  raised(xLE - chord * 0.36, 0.035, 0.028, 0.22, true); // search periscope / optronic
  if (D.mid) {
    // ESM mast with radome
    N.push();
    N.translate(xLE - chord * 0.5, yTop - 0.02, -0.03);
    cylY(N.m('darkSteel'), 0.018, 0.016, 0.3, s, 2);
    N.translate(0, 0.3, 0);
    ellipsoid(N.m('radome'), 0, 0.03, 0, 0.03, 0.045, 0.03, s, D.pick(8, 5, 3));
    N.pop();
    // snorkel head (lowered, faired)
    rbox(N.m('darkSteel'), xLE - chord * 0.68, yTop + 0.03, 0, 0.16, 0.06, 0.06, 0.02, D.bev(2));
  }
  // retracted mast caps flush with the top
  if (D.hi) for (const fx of [0.12, 0.3, 0.45, 0.6]) rbox(N.m('grating'), xLE - chord * fx, yTop + 0.004, 0, 0.07, 0.01, 0.05, 0.004, 1);
  // navigation light
  if (D.mid) rbox(N.m('navWhite'), xLE - chord * 0.08, yTop + 0.012, 0, 0.02, 0.016, 0.02, 0.004, 1);
}

/** Emblem decal on both sides of the sail at its max-thickness chord station, height yBase + dy. */
function sailEmblem(N: NodeCtx, xLE: number, chord: number, yBase: number, h: number, dy: number, s: number): void {
  // interpolate the sail station between y = yBase + 0.12 (chord, tc 0.19) and the top (chord − 0.1, tc 0.185)
  const t = Math.min(1, Math.max(0, (dy - 0.12) / (h - 0.12)));
  const c = chord - 0.1 * t;
  const le = xLE - 0.06 * t;
  const tc = 0.19 - 0.005 * t;
  const xc = le - 0.3 * c;
  const zHalf = nacaT(0.3, tc) * c + 0.0025;
  const y = yBase + dy;
  const [u0, v0, u1, v1] = atlasUV('emblem');
  N.mirrorZ(() => {
    quad(N.m('markings'), [xc - s / 2, y - s / 2, zHalf], [xc + s / 2, y - s / 2, zHalf], [xc + s / 2, y + s / 2, zHalf], [xc - s / 2, y + s / 2, zHalf], [u0, v0, u1, v0, u1, v1, u0, v1]);
  });
}

/** Limber holes / free-flood slots along the casing. */
function limberHoles(N: NodeCtx, r: Fn, x0: number, x1: number, turns: number, n: number, w: number, h: number): void {
  for (let i = 0; i < n; i++) {
    const x = x0 + ((x1 - x0) * (i + 0.5)) / n;
    for (const t of [turns, 1 - turns]) {
      onSurface(N, revPoint(r, x, t, -0.004), revNormal(r, x, t));
      rbox(N.m('soot'), 0, 0, 0, w, 0.014, h, Math.min(w, h) * 0.45, 1);
      N.pop();
    }
  }
}

/** Flank / wide-aperture array panels (raised slightly from the hull). */
function flankArrays(N: NodeCtx, D: Detail, r: Fn, segs: [number, number][], center: number, half: number): void {
  for (const [xa, xb] of segs) {
    for (const side of [center, 1 - center]) {
      body(N.m('subHull'), {
        x0: xa,
        x1: xb,
        yc: () => 0,
        hw: (x) => r(x) + 0.014,
        ht: (x) => r(x) + 0.014,
        hb: (x) => r(x) + 0.014,
        nu: D.pick(16, 6, 2),
        nv: D.pick(10, 4, 2),
        cluster: 0,
        arc: [side - half, side + half],
      });
    }
  }
}

/** Torpedo-tube shutters (flush dark ovals) + muzzles: 2 per side on the bow. */
function bowTubes(A: ModelAssembler, N: NodeCtx, D: Detail, r: Fn, mount: number, x: number): void {
  for (const [dx, t] of [
    [0, 0.66],
    [-0.28, 0.6],
    [0, 0.34],
    [-0.28, 0.4],
  ] as const) {
    const xx = x + dx;
    const p = revPoint(r, xx, t, 0.002);
    const n = revNormal(r, xx, t);
    onSurface(N, p, n);
    ellipsoid(N.m('soot'), 0, 0, 0, 0.13, 0.008, 0.075, D.pick(16, 8, 6), D.pick(4, 3, 2));
    N.pop();
    A.muzzle(mount, N, [xx + 0.25, p[1] * 0.85, p[2] * 0.85], [1, n[1] * 0.12, n[2] * 0.12]);
  }
}

function escapeHatch(N: NodeCtx, D: Detail, r: Fn, x: number, rad: number): void {
  const p = revPoint(r, x, 0, 0.001);
  N.push();
  N.translate(p[0], p[1], p[2]);
  // domed lid facing +Y (lathe profile bottom → top) + dark seam ring
  lathe(N.m('subHull'), [rad, -0.01, rad, 0.004, rad * 0.92, 0.011, 0, 0.013], D.pick(32, 16, 8), { crease: 50 });
  lathe(N.m('soot'), [rad + 0.012, -0.008, rad + 0.012, -0.004, rad, -0.004], D.pick(32, 16, 8), { crease: 50 });
  N.pop();
}

/** Seven-blade highly skewed propeller (spin node frame: axis +X, hub at origin). */
function skewProp(P: NodeCtx, D: Detail, rh: number, rt: number, blades: number, mat: string): void {
  const ns = D.pick(10, 6, 3);
  const nc = D.pick(14, 7, 4);
  for (let k = 0; k < blades; k++) {
    P.push();
    P.rotX((k / blades) * Math.PI * 2);
    const st: FoilStation[] = [];
    for (let i = 0; i <= ns; i++) {
      const t = i / ns;
      const rr = rh * 0.85 + (rt - rh * 0.85) * t;
      const chord = (0.17 + 0.16 * Math.sin(Math.PI * Math.min(1, t * 0.85 + 0.15))) * rt * (1 - 0.35 * t * t * t);
      const beta = Math.atan2(rt * 1.1, Math.PI * 2 * rr) * 0.9; // pitch angle
      const skew = -0.75 * t * t; // radians, skew back against rotation
      const dpsi = (chord * 0.5 * Math.cos(beta)) / rr;
      const rake = -0.06 * rt * t;
      const le: V3 = [rake + chord * 0.5 * Math.sin(beta), rr * Math.cos(skew + dpsi), rr * Math.sin(skew + dpsi)];
      const te: V3 = [rake - chord * 0.5 * Math.sin(beta), rr * Math.cos(skew - dpsi), rr * Math.sin(skew - dpsi)];
      st.push({ le, te, tc: 0.13 - 0.1 * t });
    }
    foil(P.m(mat), st, { nc, tipSteps: D.pick(4, 2, 1), tipR: 1.5 });
    P.pop();
  }
}

// ───────────────────────────────────────────────────────── attack submarine

function buildAttackSub(lod: Lod): ModelDesc {
  const A = new ModelAssembler('attackSub', lod);
  const D = A.D;
  const N = A.node('hull', -1, 'static', [0, 0, 0]);
  const R = 0.52;
  const xN = 5.55;
  const xTs = -1.4;
  const c = 3.95;
  const r = myring(xN, 2.05, 2.35, xTs, c, 0.3, R);
  const xCut = xTs - c * 0.93; // ≈ −5.07
  body(N.m('subHull'), { x0: xCut, x1: xN, yc: () => 0, hw: r, ht: r, hb: r, nu: D.pick(300, 190, 96), nv: D.pick(168, 108, 56), cluster: 0.35 });
  // hub cone closing the tail inside the pump-jet
  ring(N.m('subHull'), [0, xCut - 0.5, 0.05, xCut - 0.45, r(xCut) * 0.9, xCut - 0.12, r(xCut), xCut], D.pick(48, 24, 12), 50);

  // sail
  const sx = 2.55;
  const sc = 1.45;
  const sh = 0.86;
  sail(N, D, sx, sc, R, sh, 'subHull');
  masts(N, D, sx - 0.06, sc - 0.1, R + sh + 0.02);
  // sail planes
  N.mirrorZ(() => {
    wing(
      N.m('subHull'),
      [
        { x: sx - 0.18, y: R + 0.56, z: 0, c: 0.44, tc: 0.13 },
        { x: sx - 0.24, y: R + 0.56, z: 0.66, c: 0.32, tc: 0.11 },
      ],
      { nc: D.pick(20, 10, 5), ns: D.pick(6, 3, 1), tipSteps: D.pick(5, 3, 1) },
    );
  });
  sailEmblem(N, sx, sc, R, sh, 0.44, 0.2);

  // X-form stern planes
  for (let k = 0; k < 4; k++) {
    N.push();
    N.rotX(Math.PI / 4 + (k * Math.PI) / 2);
    wing(
      N.m('subHull'),
      [
        { x: -3.95, y: 0.12, z: 0, c: 0.86, tc: 0.14 },
        { x: -4.05, y: 0.3, z: 0, c: 0.8, tc: 0.13 },
        { x: -4.35, y: 0.98, z: 0, c: 0.52, tc: 0.1 },
      ],
      { nc: D.pick(22, 10, 5), ns: D.pick(6, 3, 1), tipSteps: D.pick(5, 3, 1) },
    );
    N.pop();
  }
  // pump-jet duct (airfoil-section ring) + stators
  const dx0 = -5.62;
  const dx1 = -4.98;
  ring(
    N.m('subHull'),
    [0.3, dx0, 0.322, dx0 + 0.08, 0.345, dx0 + 0.3, 0.348, dx1 - 0.12, 0.338, dx1 - 0.03, 0.315, dx1, 0.292, dx1 - 0.04, 0.272, dx1 - 0.2, 0.262, dx0 + 0.15, 0.27, dx0 + 0.02, 0.3, dx0],
    D.pick(96, 40, 18),
    55,
  );
  for (let k = 0; k < 9; k++) {
    N.push();
    N.rotX((k / 9) * Math.PI * 2 + 0.1);
    wing(
      N.m('subHull'),
      [
        { x: dx1 - 0.02, y: 0.06, z: 0, c: 0.16, tc: 0.12, tw: 0.12 },
        { x: dx1 - 0.05, y: 0.28, z: 0, c: 0.14, tc: 0.1, tw: 0.18 },
      ],
      { nc: D.pick(8, 4, 3), ns: 1, tip: false },
    );
    N.pop();
  }
  // towed-array fairing along the starboard hull + dispenser on the lower starboard plane
  if (D.mid) {
    const pts: number[] = [];
    const n = D.pick(48, 16, 8);
    for (let i = 0; i <= n; i++) {
      const x = 0.8 - ((0.8 + 3.9) * i) / n;
      const p = revPoint(r, x, 0.69, 0.028);
      pts.push(p[0], p[1], p[2]);
    }
    tube(N.m('subHull'), pts, 0.03, D.pick(14, 8, 6), { caps: true });
  }
  // flank arrays, limber holes, hatches
  if (D.mid) flankArrays(N, D, r, [[-0.6, 0.6], [-2.2, -1.0]], 0.76, 0.045);
  if (D.mid) limberHoles(N, r, -0.6, 1.8, 0.14, D.pick(18, 8, 4), 0.09, 0.03);
  if (D.hi) limberHoles(N, r, 3.1, 4.0, 0.12, 6, 0.08, 0.028);
  if (D.mid) {
    escapeHatch(N, D, r, 3.55, 0.085);
    escapeHatch(N, D, r, -0.9, 0.085);
  }
  bowTubes(A, N, D, r, 0, 4.25);

  // pump-jet rotor (spin)
  const P = A.node('pumpjet', N.index, 'spin', [-5.33, 0, 0], { axis: [1, 0, 0], spinSpeed: 7 });
  ring(P.m('gunmetal'), [0.075, -0.06, 0.07, 0.06, 0.055, 0.1], D.pick(24, 12, 8), 40);
  for (let k = 0; k < 11; k++) {
    P.push();
    P.rotX((k / 11) * Math.PI * 2);
    foil(
      P.m('gunmetal'),
      [
        { le: [0.04, 0.06, 0.03], te: [-0.04, 0.06, -0.03], tc: 0.1 },
        { le: [0.035, 0.255, 0.05], te: [-0.035, 0.255, -0.035], tc: 0.06 },
      ],
      { nc: D.pick(6, 3, 2), tip: false },
    );
    P.pop();
  }

  A.exhaust(N, [-5.7, 0, 0], [-1, 0, 0]);
  A.setWake(N, [-5.7, 0, 0], [-1, 0, 0]);
  A.fire(N, [sx - 0.6, R + sh, 0]);
  A.fire(N, [3.6, R * 0.9, 0]);
  A.fire(N, [0.2, R * 0.95, 0]);
  A.fire(N, [-2.4, R * 0.8, 0]);
  A.fire(N, [1.4, 0, R * 0.95]);
  return A.build();
}

// ───────────────────────────────────────────────────────── ballistic / cruise missile submarine

function buildMissileSub(lod: Lod): ModelDesc {
  const A = new ModelAssembler('missileSub', lod);
  const D = A.D;
  const N = A.node('hull', -1, 'static', [0, 0, 0]);
  const R = 0.7;
  const xN = 8.05;
  const xTs = -3.55;
  const c = 4.4;
  const r = myring(xN, 2.6, 2.3, xTs, c, 0.34, R);
  const xCut = xTs - c * 0.9;
  // turtleback missile deck behind the sail: taller, flatter top
  const hx0 = -3.75;
  const hx1 = 2.2;
  const w = (x: number) => smooth(hx0, hx0 + 1.1, x) * (1 - smooth(hx1 - 0.9, hx1, x));
  const hump = 0.16;
  const ht: Fn = (x) => r(x) + hump * w(x);
  const nTop: Fn = (x) => 2 + 1.15 * w(x);
  body(N.m('subHull'), { x0: xCut, x1: xN, yc: () => 0, hw: r, ht, hb: r, n: nTop, nb: 2, nu: D.pick(320, 200, 100), nv: D.pick(176, 112, 60), cluster: 0.35 });
  ring(N.m('subHull'), [0.11, xCut - 0.42, 0.13, xCut - 0.38, r(xCut) * 0.92, xCut - 0.08, r(xCut), xCut], D.pick(48, 24, 12), 50);
  // deck height on the turtleback at lateral offset z
  const deckY = (x: number, z: number) => {
    const hw = r(x);
    const n = nTop(x);
    const t = Math.min(1, Math.abs(z) / hw);
    return ht(x) * Math.pow(Math.max(0, 1 - Math.pow(t, n)), 1 / n);
  };

  // sail (forward), bow planes
  const sx = 4.35;
  const sc = 1.75;
  const sh = 0.92;
  sail(N, D, sx, sc, R, sh, 'subHull');
  masts(N, D, sx - 0.06, sc - 0.1, R + sh + 0.02);
  sailEmblem(N, sx, sc, R, sh, 0.5, 0.24);
  N.mirrorZ(() => {
    wing(
      N.m('subHull'),
      [
        { x: 6.42, y: 0.18, z: 0.4, c: 0.5, tc: 0.13 },
        { x: 6.35, y: 0.16, z: 1.12, c: 0.36, tc: 0.11 },
      ],
      { nc: D.pick(20, 10, 5), ns: D.pick(6, 3, 1), tipSteps: D.pick(5, 3, 1) },
    );
  });

  // 12 vertical missile hatches (2 × 6) on the turtleback + muzzles
  const seg = D.pick(36, 18, 10);
  for (let i = 0; i < 12; i++) {
    const cx = 1.32 - Math.floor(i / 2) * 0.82;
    const cz = (i % 2 ? 1 : -1) * 0.245;
    const y = deckY(cx, cz);
    const dzs = (deckY(cx, cz + 0.01) - deckY(cx, cz - 0.01)) / 0.02;
    const tilt = Math.atan(dzs);
    N.push();
    N.translate(cx, y, cz);
    N.rotX(tilt);
    N.rotZ(Math.PI / 2);
    // hatch lid (slightly domed) + seam ring + hinge
    ring(N.m('subHull'), [0.168, -0.012, 0.16, 0.006, 0.13, 0.014, 0, 0.018], seg, 40);
    ring(N.m('soot'), [0.182, -0.014, 0.182, -0.004, 0.168, -0.004], seg, 40);
    N.pop();
    if (D.mid) rbox(N.m('darkSteel'), cx, y + 0.008, cz - Math.sign(cz) * 0.17, 0.12, 0.022, 0.035, 0.008, D.bev(1));
    A.muzzle(0, N, [cx, y + 0.03, cz], [0, 1, 0]);
  }
  // missile deck walkway edge rails (low, flush) — fairing strakes along the turtleback
  if (D.mid) {
    for (const z of [-0.52, 0.52]) {
      const pts: number[] = [];
      for (let i = 0; i <= 24; i++) {
        const x = 1.95 - (5.3 * i) / 24;
        pts.push(x, deckY(x, z) + 0.004, z);
      }
      tube(N.m('subHull'), pts, 0.012, 8, { caps: true });
    }
  }

  // cruciform stern: upper / lower rudders, horizontal planes with end-plate stabilisers
  const stern = (rot: number, span: number, endPlate: boolean) => {
    N.push();
    N.rotX(rot);
    wing(
      N.m('subHull'),
      [
        { x: -5.95, y: 0.15, z: 0, c: 1.05, tc: 0.14 },
        { x: -6.05, y: 0.42, z: 0, c: 0.98, tc: 0.13 },
        { x: -6.4, y: span, z: 0, c: 0.6, tc: 0.1 },
      ],
      { nc: D.pick(22, 10, 5), ns: D.pick(6, 3, 1), tipSteps: D.pick(5, 3, 1), tip: !endPlate },
    );
    if (endPlate) {
      // vertical stabiliser fins at the plane tips
      wing(
        N.m('subHull'),
        [
          { x: -6.38, y: span, z: -0.26, c: 0.66, tc: 0.09 },
          { x: -6.38, y: span, z: 0.26, c: 0.66, tc: 0.09 },
        ],
        { nc: D.pick(18, 8, 4), ns: D.pick(4, 2, 1), root: true, tipSteps: D.pick(4, 2, 1) },
      );
    }
    N.pop();
  };
  stern(0, 1.25, false);
  stern(Math.PI, 1.0, false);
  stern(Math.PI / 2, 1.18, true);
  stern(-Math.PI / 2, 1.18, true);

  // towed-array fairing along starboard
  if (D.mid) {
    const pts: number[] = [];
    const n = D.pick(56, 18, 8);
    for (let i = 0; i <= n; i++) {
      const x = 2.2 - ((2.2 + 5.6) * i) / n;
      const p = revPoint(r, x, 0.69, 0.034);
      pts.push(p[0], p[1], p[2]);
    }
    tube(N.m('subHull'), pts, 0.036, D.pick(14, 8, 6), { caps: true });
  }
  if (D.mid) flankArrays(N, D, r, [[-2.9, -1.2], [-0.8, 1.0], [1.4, 2.9]], 0.77, 0.042);
  if (D.mid) limberHoles(N, r, 4.9, 6.2, 0.15, D.pick(10, 5, 3), 0.1, 0.032);
  if (D.mid) limberHoles(N, r, -4.4, -3.4, 0.15, D.pick(6, 3, 2), 0.1, 0.032);
  if (D.mid) {
    escapeHatch(N, D, r, 5.6, 0.1);
    escapeHatch(N, D, r, -3.95, 0.1);
  }
  bowTubes(A, N, D, r, 1, 6.55);

  // seven-blade skewed propeller (spin)
  const P = A.node('propeller', N.index, 'spin', [xCut - 0.52, 0, 0], { axis: [1, 0, 0], spinSpeed: 5 });
  ring(P.m('bronze'), [0, -0.21, 0.05, -0.19, 0.1, -0.13, 0.13, -0.05, 0.125, 0.06, 0.11, 0.12], D.pick(32, 16, 8), 50);
  skewProp(P, D, 0.12, 0.62, 7, 'bronze');

  A.exhaust(N, [xCut - 0.75, 0, 0], [-1, 0, 0]);
  A.setWake(N, [xCut - 0.75, 0, 0], [-1, 0, 0]);
  A.fire(N, [sx - 0.7, R + sh, 0]);
  A.fire(N, [0.4, R + hump, 0]);
  A.fire(N, [-2.4, R + hump * 0.8, 0]);
  A.fire(N, [6.2, R * 0.8, 0]);
  A.fire(N, [-5.0, R * 0.7, 0]);
  A.fire(N, [2.6, 0, R]);
  return A.build();
}

registerModel('attackSub', (_l, lod) => buildAttackSub(lod));
registerModel('missileSub', (_l, lod) => buildMissileSub(lod));

