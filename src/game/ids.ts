/**
 * Canonical identifiers shared by every module (simulation, rendering, UI, i18n, audio).
 * This file is a CONTRACT: do not rename or remove ids without updating every module.
 */

export const UNIT_IDS = [
  // surface (shipyard)
  'patrol',
  'corvette',
  'destroyer',
  'cruiser',
  'battleship',
  'carrier',
  // subsurface (sub pen)
  'attackSub',
  'missileSub',
  // air (airfield)
  'helicopter',
  'fighter',
  'patrolPlane',
  'bomber',
  // spawned by carriers only (not buildable)
  'drone',
] as const;
export type UnitTypeId = (typeof UNIT_IDS)[number];

export const DOMAINS = ['surface', 'sub', 'air'] as const;
export type Domain = (typeof DOMAINS)[number];

/** Production line that builds each domain. */
export const LINE_OF_DOMAIN: Record<Domain, 'shipyard' | 'subpen' | 'airfield'> = {
  surface: 'shipyard',
  sub: 'subpen',
  air: 'airfield',
};

export const UPGRADE_IDS = ['refinery', 'logistics', 'dockyard', 'armor', 'defense', 'tech'] as const;
export type UpgradeId = (typeof UPGRADE_IDS)[number];

export const SPECIAL_IDS = ['barrage', 'missileStrike', 'sonar', 'repair'] as const;
export type SpecialId = (typeof SPECIAL_IDS)[number];
/** Specials that need a target x chosen by the player (repair is global). */
export const TARGETED_SPECIALS: readonly SpecialId[] = ['barrage', 'missileStrike', 'sonar'];

export const PROJECTILE_KINDS = [
  'bullet', // autocannon / CIWS tracer round (fast, straight)
  'shell', // medium gun shell (ballistic arc)
  'heavyShell', // battleship / coastal heavy gun shell (ballistic arc, big splash)
  'rocket', // unguided rocket (helicopter)
  'missile', // anti-ship / air-to-surface missile (homing, smoke trail)
  'sam', // surface-to-air / air-to-air missile (fast homing, thin trail)
  'cruiseMissile', // long range missile (pops up then dives)
  'torpedo', // underwater, straight / homing, bubble trail
  'bomb', // free-fall bomb
  'depthCharge', // sinks slowly, detonates at depth
] as const;
export type ProjectileKind = (typeof PROJECTILE_KINDS)[number];

export const FORTRESS_TURRET_KINDS = [
  'coastalGun', // medium twin gun turret, anti-surface
  'heavyGun', // big triple gun, anti-surface + long range
  'aaGun', // twin rapid-fire AA gun
  'ciws', // close-in weapon system (anti-air + anti-missile)
  'missileBattery', // SAM + anti-ship missile launcher box
  'torpedoTube', // underwater tube at the cliff/caisson foot, anti-sub/surface
] as const;
export type FortressTurretKind = (typeof FORTRESS_TURRET_KINDS)[number];

export const ENV_PRESETS = ['dawn', 'noon', 'overcast', 'golden', 'dusk', 'storm', 'night'] as const;
export type EnvPresetId = (typeof ENV_PRESETS)[number];

/** Campaign stages. English names are canonical; translations live in src/i18n/game/*. */
export const STAGES = [
  { id: 1, key: 'firstLight', name: 'First Light', env: 'dawn' },
  { id: 2, key: 'openWater', name: 'Open Water', env: 'noon' },
  { id: 3, key: 'greySquall', name: 'Grey Squall', env: 'overcast' },
  { id: 4, key: 'silentHunters', name: 'Silent Hunters', env: 'noon' },
  { id: 5, key: 'goldenHour', name: 'Golden Hour', env: 'golden' },
  { id: 6, key: 'ironRain', name: 'Iron Rain', env: 'overcast' },
  { id: 7, key: 'redHorizon', name: 'Red Horizon', env: 'dusk' },
  { id: 8, key: 'wolfpack', name: 'Wolfpack', env: 'storm' },
  { id: 9, key: 'carrierStrike', name: 'Carrier Strike', env: 'noon' },
  { id: 10, key: 'stormFront', name: 'Storm Front', env: 'storm' },
  { id: 11, key: 'nightfall', name: 'Nightfall', env: 'night' },
  { id: 12, key: 'citadel', name: 'The Citadel', env: 'golden' },
] as const satisfies readonly { id: number; key: string; name: string; env: EnvPresetId }[];
export type StageKey = (typeof STAGES)[number]['key'];

export const TEAM_PLAYER = 0 as const;
export const TEAM_ENEMY = 1 as const;
export type Team = 0 | 1;

/** Fictional factions (never real nations). */
export const FACTIONS = {
  0: { key: 'azure', name: 'Azure Fleet', color: '#2dd4bf' },
  1: { key: 'ember', name: 'Ember Armada', color: '#f59e0b' },
} as const;

/** Keyboard shortcuts (KeyboardEvent.code). Original layout for this game. */
export const HOTKEYS = {
  units: {
    patrol: 'Digit1',
    corvette: 'Digit2',
    destroyer: 'Digit3',
    cruiser: 'Digit4',
    battleship: 'Digit5',
    carrier: 'Digit6',
    attackSub: 'Digit7',
    missileSub: 'Digit8',
    helicopter: 'KeyQ',
    fighter: 'KeyW',
    patrolPlane: 'KeyE',
    bomber: 'KeyR',
  } as Partial<Record<UnitTypeId, string>>,
  upgrades: {
    refinery: 'KeyA',
    logistics: 'KeyS',
    dockyard: 'KeyD',
    armor: 'KeyF',
    defense: 'KeyG',
    tech: 'KeyH',
  } as Record<UpgradeId, string>,
  specials: {
    barrage: 'KeyZ',
    missileStrike: 'KeyX',
    sonar: 'KeyC',
    repair: 'KeyV',
  } as Record<SpecialId, string>,
  pause: ['Space', 'KeyP'],
  menu: ['Escape'],
  speed: ['KeyT'],
  panLeft: ['ArrowLeft'],
  panRight: ['ArrowRight'],
  zoomIn: ['Equal', 'NumpadAdd'],
  zoomOut: ['Minus', 'NumpadSubtract'],
  homeFortress: ['Home'],
  enemyFortress: ['End'],
} as const;

/** Human label for a KeyboardEvent.code, for hotkey badges. */
export function keyLabel(code: string): string {
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Key')) return code.slice(3);
  return code;
}
