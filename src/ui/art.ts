/**
 * Environment-themed gradient art (pure CSS backgrounds, no images): sky → horizon → sea surface →
 * underwater cutaway, echoing the game's side-view camera. Used by campaign stage cards, the skirmish
 * environment picker and the HUD sandbox backdrop.
 */
import type { EnvPresetId } from '../game/ids';

interface Palette {
  sky: [string, string, string];
  sun: { x: number; y: number; color: string; size: number };
  sea: [string, string];
  deep: [string, string];
  glint: string;
  /** Extra layer (stars, rain, lightning). */
  extra?: string;
}

const P: Record<EnvPresetId, Palette> = {
  dawn: {
    sky: ['#26355f', '#9c6b8c', '#f4b183'],
    sun: { x: 72, y: 50, color: 'rgba(255,214,170,0.95)', size: 26 },
    sea: ['#6f6f93', '#2d3b62'],
    deep: ['#16365a', '#06152a'],
    glint: 'rgba(255,200,160,0.55)',
  },
  noon: {
    sky: ['#2f7ec7', '#6fb3e6', '#cfe8f7'],
    sun: { x: 30, y: 8, color: 'rgba(255,255,240,0.95)', size: 18 },
    sea: ['#2b7fae', '#0f4c79'],
    deep: ['#0b4f78', '#031a33'],
    glint: 'rgba(255,255,255,0.45)',
  },
  overcast: {
    sky: ['#5f6b77', '#8d98a3', '#c2c9d0'],
    sun: { x: 60, y: 22, color: 'rgba(235,240,245,0.55)', size: 40 },
    sea: ['#5b6a76', '#33434f'],
    deep: ['#1f3a4a', '#08161f'],
    glint: 'rgba(230,236,240,0.25)',
  },
  golden: {
    sky: ['#34507f', '#c98a5a', '#fbc777'],
    sun: { x: 24, y: 46, color: 'rgba(255,220,150,1)', size: 24 },
    sea: ['#9a6a45', '#35405a'],
    deep: ['#17405e', '#061629'],
    glint: 'rgba(255,205,130,0.7)',
  },
  dusk: {
    sky: ['#161a43', '#6a3568', '#e0704c'],
    sun: { x: 80, y: 56, color: 'rgba(255,150,100,0.9)', size: 20 },
    sea: ['#4d3150', '#1a1d3a'],
    deep: ['#112847', '#040b1c'],
    glint: 'rgba(255,140,100,0.5)',
  },
  storm: {
    sky: ['#20272e', '#3a454f', '#58646e'],
    sun: { x: 50, y: 20, color: 'rgba(160,175,190,0.35)', size: 50 },
    sea: ['#33414b', '#18232b'],
    deep: ['#132c38', '#040c12'],
    glint: 'rgba(200,215,225,0.2)',
    extra:
      'repeating-linear-gradient(104deg, transparent 0 7px, rgba(200,215,230,0.10) 7px 8px),' +
      'linear-gradient(115deg, transparent 47%, rgba(230,240,255,0.55) 47.6%, transparent 48.4%) 0 0 / 100% 46% no-repeat',
  },
  night: {
    sky: ['#03060f', '#0b1530', '#1c2c55'],
    sun: { x: 74, y: 18, color: 'rgba(225,235,255,0.95)', size: 8 },
    sea: ['#16233f', '#060b18'],
    deep: ['#071a30', '#01050c'],
    glint: 'rgba(190,210,255,0.35)',
    extra:
      'radial-gradient(1px 1px at 12% 14%, #fff 60%, transparent 100%),radial-gradient(1px 1px at 33% 8%, #dfe8ff 60%, transparent 100%),' +
      'radial-gradient(1.2px 1.2px at 52% 22%, #fff 60%, transparent 100%),radial-gradient(1px 1px at 86% 30%, #cfe0ff 60%, transparent 100%),' +
      'radial-gradient(1px 1px at 22% 34%, #fff 60%, transparent 100%),radial-gradient(1.3px 1.3px at 64% 10%, #fff 60%, transparent 100%)',
  },
};

/**
 * CSS `background` value for an environment. `horizon` is the % height of the horizon line,
 * `waterline` the % height where the cutaway (underwater) section starts.
 */
export function envBackground(env: EnvPresetId, horizon = 52, waterline = 74): string {
  const p = P[env] ?? P.noon;
  const s = p.sun;
  const layers = [
    // sun / moon disc + glow
    `radial-gradient(circle at ${s.x}% ${s.y}%, ${s.color} 0, ${s.color} ${s.size * 0.12}%, transparent ${s.size * 0.5}%)`,
    `radial-gradient(ellipse at ${s.x}% ${Math.min(s.y + 4, horizon)}%, ${s.color.replace(/[\d.]+\)$/, '0.35)')} 0, transparent ${s.size * 1.8}%)`,
    // glint path on the sea under the sun
    `radial-gradient(ellipse ${s.size * 0.9}% 9% at ${s.x}% ${horizon + 5}%, ${p.glint} 0, transparent 70%)`,
    // underwater light shafts
    `linear-gradient(100deg, transparent 20%, rgba(150,210,255,0.06) 24%, transparent 28%, transparent 54%, rgba(150,210,255,0.05) 58%, transparent 63%) 0 ${waterline}% / 100% ${100 - waterline}% no-repeat`,
    // cutaway: surface line + deep water
    `linear-gradient(180deg, rgba(255,255,255,0.18) 0, rgba(255,255,255,0) 1.4%, ${p.deep[0]} 2%, ${p.deep[1]} 100%) 0 100% / 100% ${100 - waterline}% no-repeat`,
    // sea surface seen in perspective
    `linear-gradient(180deg, ${p.sea[0]} 0, ${p.sea[1]} 100%) 0 ${horizon}% / 100% ${waterline - horizon + 1}% no-repeat`,
    // sky
    `linear-gradient(180deg, ${p.sky[0]} 0, ${p.sky[1]} ${horizon * 0.62}%, ${p.sky[2]} ${horizon}%, ${p.sky[2]} 100%)`,
  ];
  if (p.extra) layers.unshift(p.extra);
  return layers.join(',');
}

/** Dominant colour of an environment (accents, minimap tint). */
export function envAccent(env: EnvPresetId): string {
  return (P[env] ?? P.noon).sky[2];
}
