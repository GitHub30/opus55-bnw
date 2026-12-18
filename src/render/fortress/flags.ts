/**
 * National flags flown on the two fortresses, drawn procedurally (no image assets) from the official
 * construction sheets onto a 3:2 canvas. Canvas x = 0 is the hoist (pole side) and y = 0 the top edge,
 * i.e. the obverse as seen with the pole on the viewer's left.
 *
 *  team 0 (left base)   Republic of China (Taiwan), "Blue Sky, White Sun, and a Wholly Red Earth":
 *    red field; blue canton = upper-hoist quarter (half the length, half the hoist); centred in it a
 *    white sun of twelve triangular rays. Construction (ROC national flag law): the ray tips lie on a
 *    circle whose diameter is 3/4 of the canton's height, one ray pointing straight up; each tip is joined
 *    to the fifth tip on either side (a {12/5} star polygon), which gives the ray flanks; the white disc
 *    has 1/2 the diameter of the tip circle and is separated from the rays by a blue ring whose width is
 *    1/15 of the disc's diameter.
 *  team 1 (right base)  People's Republic of China, "Five-star Red Flag" (GB 12982):
 *    red field; the upper-hoist quarter is a 15 × 10 grid (unit = hoist / 20). Large star: centre (5, 5),
 *    circumradius 3, one point straight up. Four small stars, circumradius 1, centres (10, 2), (12, 4),
 *    (12, 7), (10, 9), each with one point aimed at the large star's centre.
 */
import { CanvasTexture, ClampToEdgeWrapping, LinearFilter, LinearMipmapLinearFilter, SRGBColorSpace } from '../../gpu';
import type { Team } from '../../game/ids';

type G2D = CanvasRenderingContext2D;

/** Length : hoist of both flags. */
export const FLAG_ASPECT = 3 / 2;

export const ROC_COLORS = { red: '#fe0000', blue: '#000095', white: '#ffffff' } as const;
export const PRC_COLORS = { red: '#ee1c25', yellow: '#ffff00' } as const;

/** Republic of China (Taiwan) flag filling (0, 0)–(w, h). */
export function drawRocFlag(g: G2D, w: number, h: number): void {
  g.fillStyle = ROC_COLORS.red;
  g.fillRect(0, 0, w, h);
  const cw = w / 2;
  const ch = h / 2;
  g.fillStyle = ROC_COLORS.blue;
  g.fillRect(0, 0, cw, ch);

  const cx = cw / 2;
  const cy = ch / 2;
  const R = (ch * 3) / 8; // ray-tip circle: diameter 3/4 of the canton height
  // twelve rays = the {12/5} star polygon through the tips (nonzero fill keeps the core solid)
  g.fillStyle = ROC_COLORS.white;
  g.beginPath();
  for (let i = 0; i < 12; i++) {
    const a = -Math.PI / 2 + (((i * 5) % 12) * Math.PI) / 6;
    const x = cx + R * Math.cos(a);
    const y = cy + R * Math.sin(a);
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.closePath();
  g.fill('nonzero');
  // blue ring (width = 1/15 of the disc diameter), then the white disc (diameter = 1/2 of the tip circle)
  const rSun = R / 2;
  g.fillStyle = ROC_COLORS.blue;
  g.beginPath();
  g.arc(cx, cy, rSun * (1 + 2 / 15), 0, Math.PI * 2);
  g.fill();
  g.fillStyle = ROC_COLORS.white;
  g.beginPath();
  g.arc(cx, cy, rSun, 0, Math.PI * 2);
  g.fill();
}

/** Regular five-pointed star, circumradius r, first point in direction `dir` (radians, canvas axes). */
function star(g: G2D, x: number, y: number, r: number, dir: number): void {
  const ri = r * ((3 - Math.sqrt(5)) / 2); // pentagram inner radius = r·cos72°/cos36°
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = dir + (i * Math.PI) / 5;
    const rr = i % 2 === 0 ? r : ri;
    if (i === 0) g.moveTo(x + rr * Math.cos(a), y + rr * Math.sin(a));
    else g.lineTo(x + rr * Math.cos(a), y + rr * Math.sin(a));
  }
  g.closePath();
  g.fill();
}

/** People's Republic of China flag filling (0, 0)–(w, h). */
export function drawPrcFlag(g: G2D, w: number, h: number): void {
  g.fillStyle = PRC_COLORS.red;
  g.fillRect(0, 0, w, h);
  const u = h / 20; // grid unit (the length is 30 units)
  g.fillStyle = PRC_COLORS.yellow;
  star(g, 5 * u, 5 * u, 3 * u, -Math.PI / 2);
  for (const [sx, sy] of [
    [10, 2],
    [12, 4],
    [12, 7],
    [10, 9],
  ] as const) {
    star(g, sx * u, sy * u, u, Math.atan2(5 - sy, 5 - sx));
  }
}

export function drawNationalFlag(g: G2D, team: Team, w: number, h: number): void {
  if (team === 0) drawRocFlag(g, w, h);
  else drawPrcFlag(g, w, h);
}

/** Texture height per model LOD (the width is 1.5×): crisp in close-ups, mipmapped for distance. */
export function flagTextureHeight(lod: 0 | 1 | 2): number {
  return lod === 0 ? 1024 : lod === 1 ? 640 : 320;
}

/** sRGB, mipmapped, anisotropic canvas texture of the team's national flag (u = 0 at the hoist, v = 1 at the top). */
export function nationalFlagTexture(team: Team, height: number): CanvasTexture {
  const h = Math.round(height);
  const w = Math.round(h * FLAG_ASPECT);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  drawNationalFlag(g, team, w, h);
  const t = new CanvasTexture(c);
  t.name = team === 0 ? 'fortress.flag.roc' : 'fortress.flag.prc';
  t.colorSpace = SRGBColorSpace;
  t.wrapS = t.wrapT = ClampToEdgeWrapping;
  t.generateMipmaps = true;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.anisotropy = 16; // WebGPU caps at 16
  return t;
}
