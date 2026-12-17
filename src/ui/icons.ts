/**
 * STEELWAKE original icon set — inline SVG strings (24×24 line icons, filled glyphs where noted),
 * faction emblems and side-profile unit silhouettes (fallback thumbnails for production cards).
 * Every icon is decorative (`aria-hidden`); controls carry their own accessible names.
 */
import type { Domain, SpecialId, UnitTypeId, UpgradeId } from '../game/ids';

const r2 = (n: number): string => String(Math.round(n * 100) / 100);

/** Gear outline with 8 trapezoid teeth (computed once). */
function gearPath(): string {
  const teeth = 8;
  const step = (Math.PI * 2) / teeth;
  const ro = 10.2;
  const ri = 7.7;
  const pts: string[] = [];
  for (let i = 0; i < teeth; i++) {
    const c = i * step - Math.PI / 2;
    for (const [rad, a] of [
      [ri, c - step * 0.3],
      [ro, c - step * 0.15],
      [ro, c + step * 0.15],
      [ri, c + step * 0.3],
    ] as const) {
      pts.push(`${r2(12 + rad * Math.cos(a))},${r2(12 + rad * Math.sin(a))}`);
    }
  }
  return `M${pts.join('L')}Z`;
}

/** Five-pointed star polygon. */
function starPath(cx: number, cy: number, ro: number, ri: number): string {
  let d = '';
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 ? ri : ro;
    d += `${i ? 'L' : 'M'}${r2(cx + rad * Math.cos(a))},${r2(cy + rad * Math.sin(a))}`;
  }
  return d + 'Z';
}

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';

/** Line icons: inner SVG markup (stroke unless the element sets fill). */
const ICONS = {
  gear: `<path d="${gearPath()}"/><circle cx="12" cy="12" r="3.1"/>`,
  pause: `<rect x="6.3" y="5" width="3.8" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.9" y="5" width="3.8" height="14" rx="1.2" fill="currentColor" stroke="none"/>`,
  play: `<path d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10.1-6.4a1 1 0 0 0 0-1.7L9.53 4.75A1 1 0 0 0 8 5.6z" fill="currentColor" stroke="none"/>`,
  speed: `<path d="M4.5 6.5l5.5 5.5-5.5 5.5M12.5 6.5l5.5 5.5-5.5 5.5"/>`,
  fullscreen: `<path d="M4 9V5.2C4 4.5 4.5 4 5.2 4H9M15 4h3.8c.7 0 1.2.5 1.2 1.2V9M20 15v3.8c0 .7-.5 1.2-1.2 1.2H15M9 20H5.2C4.5 20 4 19.5 4 18.8V15"/>`,
  exitFullscreen: `<path d="M9 4v3.8C9 8.5 8.5 9 7.8 9H4M20 9h-3.8C15.5 9 15 8.5 15 7.8V4M15 20v-3.8c0-.7.5-1.2 1.2-1.2H20M4 15h3.8c.7 0 1.2.5 1.2 1.2V20"/>`,
  sound: `<path d="M4 9.4h3.3L12 5.6v12.8l-4.7-3.8H4z" fill="currentColor" stroke="none"/><path d="M15.4 9.2a4 4 0 0 1 0 5.6M18 6.6a7.6 7.6 0 0 1 0 10.8"/>`,
  mute: `<path d="M4 9.4h3.3L12 5.6v12.8l-4.7-3.8H4z" fill="currentColor" stroke="none"/><path d="M15.8 9.6l4.8 4.8M20.6 9.6l-4.8 4.8"/>`,
  close: `<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`,
  lock: `<rect x="5.2" y="10.6" width="13.6" height="9.8" rx="2.2"/><path d="M8.3 10.6V8.2a3.7 3.7 0 0 1 7.4 0v2.4"/>`,
  supply: `<path d="M12 3.2l7.8 4.4v8.8L12 20.8l-7.8-4.4V7.6z"/><path d="M4.4 7.7L12 12l7.6-4.3M12 12v8.6"/>`,
  check: `<path d="M5 12.6l4.4 4.4L19 7.4"/>`,
  star: `<path d="${starPath(12, 12.6, 9.6, 4.1)}" fill="currentColor" stroke="none"/>`,
  back: `<path d="M14.5 5.5L8 12l6.5 6.5"/>`,
  next: `<path d="M9.5 5.5L16 12l-6.5 6.5"/>`,
  up: `<path d="M6 14.5l6-6 6 6"/>`,
  info: `<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.1"/>`,
  warn: `<path d="M10.3 4.5L2.9 17.6A2 2 0 0 0 4.6 20.6h14.8a2 2 0 0 0 1.7-3L13.7 4.5a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.4M12 17.1v.1"/>`,
  success: `<circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.8 2.8L16.2 9.8"/>`,
  hint: `<path d="M9 17.5h6M10 20.5h4M12 3.5a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1 2V17h5.2v-.7c0-.8.4-1.5 1-2A6 6 0 0 0 12 3.5z"/>`,
  clock: `<circle cx="12" cy="12" r="8.6"/><path d="M12 7.2V12l3.2 2"/>`,
  restart: `<path d="M4.6 12a7.4 7.4 0 1 0 2.2-5.3"/><path d="M4.4 4.6v4.6H9"/>`,
  menu: `<path d="M4.5 7h15M4.5 12h15M4.5 17h15"/>`,
  book: `<path d="M12 6.6C10.2 5.1 7.6 4.6 4 4.8v13.4c3.6-.2 6.2.3 8 1.8 1.8-1.5 4.4-2 8-1.8V4.8c-3.6-.2-6.2.3-8 1.8zM12 6.6V20"/>`,
  route: `<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8.2 18h6.3a3.2 3.2 0 0 0 0-6.4h-5a3.2 3.2 0 0 1 0-6.4h6.3"/>`,
  target: `<circle cx="12" cy="12" r="7.6"/><circle cx="12" cy="12" r="2.4"/><path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2"/>`,
  exit: `<path d="M14 4.5h3.8c.7 0 1.2.5 1.2 1.2v12.6c0 .7-.5 1.2-1.2 1.2H14M10 8l-4 4 4 4M6 12h9"/>`,
  keyboard: `<rect x="2.8" y="6.2" width="18.4" height="11.6" rx="2"/><path d="M6.5 9.8h.1M9.5 9.8h.1M12.5 9.8h.1M15.5 9.8h.1M8 14.2h8"/>`,
  touch: `<path d="M9.5 11.5V5.8a1.6 1.6 0 0 1 3.2 0v5.4l4.6.9c1 .2 1.7 1.1 1.6 2.1l-.5 4.2a2.6 2.6 0 0 1-2.6 2.3h-3.7c-.8 0-1.5-.4-2-1l-3.2-4.3a1.5 1.5 0 0 1 2.3-1.9l.3.3"/>`,
  palette: `<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.2 0 1.8-.9 1.4-1.9-.4-1 .3-2.1 1.4-2.1h1.9a3.8 3.8 0 0 0 3.8-3.8c0-5.1-3.8-9.2-8.5-9.2z"/><circle cx="7.8" cy="11.2" r="1" fill="currentColor"/><circle cx="10.6" cy="7.4" r="1" fill="currentColor"/><circle cx="15.2" cy="8" r="1" fill="currentColor"/>`,
  trash: `<path d="M4.5 7h15M9.5 7V4.8h5V7M6.8 7l.9 12.2c.1.7.6 1.3 1.4 1.3h5.8c.8 0 1.3-.6 1.4-1.3L17.2 7"/>`,

  // upgrades
  refinery: `<path d="M3.5 20.4h17M5 20.4v-8.6l4.4 2.8v-2.8l4.4 2.8V6.2h4.4v14.2"/><path d="M15.4 9.6h-.01M15.4 12.6h-.01"/>`,
  logistics: `<rect x="3.6" y="12.2" width="7.8" height="7.8" rx="1.2"/><rect x="12.6" y="12.2" width="7.8" height="7.8" rx="1.2"/><rect x="8.1" y="3.6" width="7.8" height="7.8" rx="1.2"/><path d="M7.5 12.2v2.6M16.5 12.2v2.6M12 3.6v2.6"/>`,
  dockyard: `<path d="M6 20.6V3.6M3.4 20.6h6.8M6 5.2h14.2M6 9.6l4.4-4.4M16.8 5.2v5.6"/><path d="M16.8 10.8a1.9 1.9 0 1 1-1.9 1.9"/>`,
  armor: `<path d="M12 3.2l7.4 2.9v5.4c0 4.6-3.1 8-7.4 9.4-4.3-1.4-7.4-4.8-7.4-9.4V6.1z"/><path d="M12 7v10M8 10.5h8"/>`,
  defense: `<path d="M3.6 20.6h16.8M6 20.6l1.5-5.2h9l1.5 5.2M8.2 15.4a3.8 3.8 0 0 1 7.6 0M14.4 12.6l6-3.6"/>`,
  tech: `<rect x="6.4" y="6.4" width="11.2" height="11.2" rx="2"/><rect x="9.6" y="9.6" width="4.8" height="4.8" rx="1"/><path d="M9.4 3.4v3M14.6 3.4v3M9.4 17.6v3M14.6 17.6v3M3.4 9.4h3M3.4 14.6h3M17.6 9.4h3M17.6 14.6h3"/>`,

  // specials
  barrage: `<path d="M5 3.5l2.6 6.4M11.4 2.6l1.3 6.9M18.4 3.6l-1.6 6.3"/><circle cx="8.2" cy="11.6" r="1.4" fill="currentColor" stroke="none"/><circle cx="13" cy="11.2" r="1.4" fill="currentColor" stroke="none"/><circle cx="16.4" cy="12.1" r="1.4" fill="currentColor" stroke="none"/><path d="M3.5 19c1.4-1.2 2.9-1.2 4.3 0s2.9 1.2 4.3 0 2.9-1.2 4.3 0 2.5 1 3.5.3M12 14.6v1.6M8.4 15.4l1 1.1M15.6 15.4l-1 1.1"/>`,
  missileStrike: `<path d="M13.6 5.3l5.6-1.5-1.5 5.6-7.6 7.6-4.1-4.1z"/><path d="M8.6 10.9l-3.4.6 1.6 1.6M13.1 15.4l-.6 3.4-1.6-1.6M6.6 17.4l-3 3M9 19.3l-1.4 1.4M4.7 15l-1.4 1.4"/>`,
  sonar: `<circle cx="12" cy="13" r="1.8" fill="currentColor" stroke="none"/><path d="M8.6 16.4a4.8 4.8 0 0 1 0-6.8M15.4 9.6a4.8 4.8 0 0 1 0 6.8M5.8 19.2a8.8 8.8 0 0 1 0-12.4M18.2 6.8a8.8 8.8 0 0 1 0 12.4"/>`,
  repair: `<path d="M13.8 4.2a4.4 4.4 0 0 0-4.6 5.9L3.9 15.4a1.8 1.8 0 0 0 2.6 2.6l5.3-5.3a4.4 4.4 0 0 0 5.9-4.6l-2.6 2.6-2.5-.7-.7-2.5z"/><path d="M18.6 14.6v5.6M15.8 17.4h5.6"/>`,

  // domains
  surface: `<path d="M2.8 14.6h18.4l-2.6 4.6H5.6zM7 14.6v-3.8h6v3.8M13 10.8V7.6h3.4v7M9.4 10.8V7.8"/>`,
  sub: `<path d="M3.4 14.6c0-2 2.6-3.4 6-3.4h6.8c2.8 0 4.4 1.5 4.4 3.4S19 18 16.2 18H9.4c-3.4 0-6-1.4-6-3.4zM9.8 11.2V8.2h3.6l.8 3"/>`,
  air: `<path d="M12 2.6l1.5 5.8 6.9 5.1v1.9l-6.9-2.2-.4 4.8 2.4 1.9v1.4L12 20.3l-3.5 1v-1.4l2.4-1.9-.4-4.8-6.9 2.2v-1.9l6.9-5.1z" fill="currentColor" stroke="none"/>`,
} as const;

export type IconName = keyof typeof ICONS;

/** SVG markup for an icon. `cls` is added to the svg's class list. */
export function icon(name: IconName, cls = ''): string {
  return `<svg class="swi swi-${name}${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" ${STROKE} aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

export const UPGRADE_ICON: Record<UpgradeId, IconName> = {
  refinery: 'refinery',
  logistics: 'logistics',
  dockyard: 'dockyard',
  armor: 'armor',
  defense: 'defense',
  tech: 'tech',
};
export const SPECIAL_ICON: Record<SpecialId, IconName> = {
  barrage: 'barrage',
  missileStrike: 'missileStrike',
  sonar: 'sonar',
  repair: 'repair',
};
export const DOMAIN_ICON: Record<Domain, IconName> = { surface: 'surface', sub: 'sub', air: 'air' };

// ───────────────────────────────────────────────────────────── faction emblems

/** Azure Fleet emblem — a wave chevron. Ember Armada — a stylised flame over an anchor. */
export function emblem(team: 0 | 1, cls = ''): string {
  const inner =
    team === 0
      ? `<path d="M4.2 13.6L12 6.4l7.8 7.2" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>` +
        `<path d="M3.6 18.3c1.4-1.3 2.9-1.3 4.3 0s2.9 1.3 4.3 0 2.9-1.3 4.3 0 2.6 1.1 3.9.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>`
      : `<path d="M12 2.8c1.9 2.2 3.1 3.8 3.1 5.6a3.1 3.1 0 0 1-6.2 0c0-1 .5-1.8 1.1-2.5.2 1 .8 1.5 1.4 1.6-.1-1.6.1-3 .6-4.7z" fill="currentColor"/>` +
        `<path d="M12 12v8.6M8.6 14.6h6.8M4.9 15.6c.3 3 3.2 5 7.1 5s6.8-2 7.1-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<svg class="swi swi-emblem${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${inner}</svg>`;
}

/** STEELWAKE brand mark — the same wake-arrow mark as the landing page (src/landing, index.html). */
export function logoMark(cls = ''): string {
  return (
    `<svg class="swi swi-logo${cls ? ' ' + cls : ''}" viewBox="0 0 64 64" aria-hidden="true" focusable="false">` +
    `<path class="m1" d="M32 5Q22.5 29 3 57h13Q26 39 32 27q6 12 16 30h13Q41.5 29 32 5Z"/>` +
    `<path class="m2" d="M32 36q-4.5 10-11 21h7q2.6-5.6 4-9 1.4 3.4 4 9h7q-6.5-11-11-21Z"/>` +
    `</svg>`
  );
}

// ───────────────────────────────────────────────────────────── unit silhouettes (120×48, side view, bow → +x)

const SIL: Record<UnitTypeId, string> = {
  patrol:
    'M30 28L88 28L95 23.5L90 33.5L34 33.5L30 30.5Z M49 28L52 20.5H66L70 28Z M59 20.5V13.5H60.6V20.5Z M75 24.6H80.6V28H75Z M80.6 25.4H88.4V26.7H80.6Z',
  corvette:
    'M18 27L98 27L106.5 21.5L101 34.5L24 34.5L18 30.5Z M43 27V17.8H71L75.5 27Z M56 17.8V7.5H58V17.8Z M51.5 10.5H62.5V12.1H51.5Z M83.5 24.2H90V27H83.5Z M90 24.8H98.5V26.1H90Z M28 27V23.6H36V27Z',
  destroyer:
    'M10 27L104 27L112.5 20.5L106 35.5L16 35.5L10 30.5Z M39 27V17H61V12.6H69.5V27Z M60.4 12.6V4.5H62.4V12.6Z M56 7.2H67V8.8H56Z M73.5 27V18.6H81.5L82.6 27Z M87.5 23.8H95V27H87.5Z M95 24.4H104.5V25.7H95Z M22 27V22.8H33V27Z',
  cruiser:
    'M8 26L106 26L114.5 19.8L108 35.5L14 35.5L8 29.5Z M35 26V14H59.5V8.8H66V26Z M62 8.8V2.8H64V8.8Z M43.5 14V7.8H45.5V14Z M69.5 26V17.6H77.8L79 26Z M80.5 26L84.8 20.8H93L88.7 26Z M94 23.6H100.5V26H94Z M100.5 24.1H108.5V25.4H100.5Z M18 26V21.8H29V26Z',
  battleship:
    'M4 25L108 25L116.5 18.6L110 36.5L10 36.5L4 28Z M83 25V21H93L95 25Z M93 21.6H104.5V22.9H93Z M69 25V20.8H84V25Z M71 20.8V17H80.5L82.5 20.8Z M80.5 17.6H92V18.9H80.5Z M17 25V21H27L29 25Z M6.5 21.6H17V22.9H6.5Z M43 25V11.5H53V5.5H57V25Z M53.6 5.5V1.5H55.2V5.5Z M59.5 25V15H67.5L68.5 25Z M32 25V22.3H40V25Z',
  carrier:
    'M6 22.5L110 22.5L115 19.6L108 33.5L13 33.5L6 27.5Z M2 19.2H113.8V22.6H2Z M68.5 19.2V8.6H81.5V19.2Z M74.4 8.6V2.6H76V8.6Z M70.5 11H79.5V12.8H70.5Z M24 17.2H38V19.2H24Z M88 17.2H100V19.2H88Z',
  attackSub:
    'M14 24C14 19.2 21.6 17 33.5 17H90C102 17 110 20 110 24S102 31 90 31H33.5C21.6 31 14 28.8 14 24Z M56 17L58.2 8.6H70.4L72.6 17Z M60.6 8.6V4.4H62V8.6Z M8.4 19.4L15.6 24L8.4 28.6Z M60 15.4H68V16.4H60Z',
  missileSub:
    'M6 24C6 18.6 14 16.4 28 16.4H96C108 16.4 116 20 116 24S108 31.6 96 31.6H28C14 31.6 6 29.4 6 24Z M66 16.4L68 7.6H80L82 16.4Z M70.6 7.6V3.2H72V7.6Z M32 16.4V13.4H61V16.4Z M1.6 19.4L8.4 24L1.6 28.6Z',
  helicopter:
    'M40 26C40 20.4 47.6 17.4 57.6 17.4H69.6C77.8 17.4 82.4 21.2 82.4 26S78 32.4 69.6 32.4H54C46 32.4 40 30.2 40 26Z M41 23.6L14 21.6V25L41 28.4Z M11.6 15.4H16.2L18.4 24.4H13.2Z M59.6 17.4V12.6H62V17.4Z M28 11.2H94V12.8H28Z M48 35.6H82V37H48Z M53 32.4L52 35.6H54L55 32.4Z M74 32.4L75 35.6H77L76 32.4Z M70 19.8C73.5 19.8 77.6 21.6 79 24.6H70Z',
  fighter:
    'M16 26L30 21.6H84L106 25L84 28.4H30Z M66.5 21.6C68.5 17.6 77 17 82.5 21.6Z M21 21.6L14.6 9H23.4L34.6 21.6Z M42 26H71L61 30.4H48Z M30 28.4L24 33H32L37 28.4Z',
  patrolPlane:
    'M8 25C8 21 14 20 22 20H96C104 20 110 22 112.6 25C110 28 104 29.6 96 29.6H22C14 29.6 8 29 8 25Z M12 20L6 5.2H14.6L27.6 20Z M46 25H80L68 30.8H54Z M56 28H68V31.6H56Z M102 21.8C104.5 21.8 107 22.6 108.4 24H102Z M10 26.4H26V28H10Z',
  bomber:
    'M5 25C5 20.4 13 18.8 25 18.8H100C108 18.8 116 21.4 118.4 25C116 28.6 108 30.4 100 30.4H25C13 30.4 5 28.6 5 25Z M9 18.8L3 3.8H13.6L26 18.8Z M42 25H88L72 32H54Z M50 29.4H62V33.4H50Z M66 29.4H78V33.4H66Z M104 20.8C107 20.8 111 22 113 24H104Z',
  drone:
    'M34 25L43 21.8H74L88 25L74 28.2H43Z M39 21.8L32.4 13H39.4L48 21.8Z M53 25H70L63.6 28.6H56Z M74 23.6C77 23.6 80 24 82 25H74Z',
};

/** Side-profile silhouette of a unit (fallback thumbnail). Uses currentColor. */
export function unitSilhouette(type: UnitTypeId, cls = ''): string {
  return `<svg class="swi swi-unit${cls ? ' ' + cls : ''}" viewBox="0 0 120 40" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false"><path fill="currentColor" d="${SIL[type]}"/></svg>`;
}

/** Raw silhouette path data (sandbox thumbnails / minimap legend). */
export function unitSilhouettePath(type: UnitTypeId): string {
  return SIL[type];
}
