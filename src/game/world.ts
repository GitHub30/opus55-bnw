/**
 * World layout constants — CONTRACT shared by simulation and rendering.
 *
 * Coordinate system (right-handed, three.js convention):
 *   +X  along the battle lane. Player (team 0) fortress on the LEFT (-X), enemy (team 1) on the RIGHT (+X).
 *   +Y  up. Mean sea level is y = 0. Air units fly at y > 0, submarines cruise at y < 0.
 *   +Z  toward the camera. The camera sits at z ≈ +100 looking toward -Z.
 * Units: 1 world unit ≈ 10 m for ships. Aircraft are drawn at ~1.8x real scale for readability.
 *
 * The ocean is rendered as a "cutaway": the water body exists for z < WORLD.zFront, so the camera
 * sees the waves above the waterline AND a cross-section of the sea below it (submarines, hull bottoms,
 * torpedoes, seabed) through the front plane z = zFront.
 */
export const WORLD = {
  /** Battle lane limits for units (units never go past these). */
  laneMinX: -300,
  laneMaxX: 300,
  /** Fortress footprint: team 0 occupies x in [-430, -300], team 1 mirrors to [300, 430]. */
  fortressFrontX: 300, // abs value: front face of each fortress (projectiles reaching it hit the fortress)
  fortressBackX: 430,
  /** Lane depth band (z) used by units for visual spread. */
  laneMinZ: -8,
  laneMaxZ: 3,
  /** Cutaway front plane of the water body. */
  zFront: 12,
  /** Seabed depth in the middle of the lane (rises toward the fortresses). */
  seabedY: -34,
  /** Domain altitude bands (y). */
  air: { minY: 9, maxY: 40 },
  sub: { minY: -20, maxY: -6 },
  /** Camera pan limits (camera target x). */
  cameraMinX: -350,
  cameraMaxX: 350,
  /** Vertical band the default camera framing must keep visible at z = 0. */
  frameMinY: -22,
  frameMaxY: 42,
} as const;

/** Spawn points for team 0. Mirror x (x -> -x) for team 1. */
export const SPAWN = {
  surface: { x: -296, y: 0, z: -2 },
  sub: { x: -297, y: -11, z: -3 },
  air: { x: -322, y: 26, z: 0 },
} as const;

/** Mirror helper: team 1 positions are the x-mirror of team 0 positions. */
export function mirrorX(team: 0 | 1, x: number): number {
  return team === 0 ? x : -x;
}

/**
 * Fortress turret slots for team 0 (mirror x for team 1). `unlock` is the `defense` upgrade level
 * at which the slot becomes active (0 = always present). The fortress art MUST place a turret of the
 * given kind at exactly this position (the sim fires projectiles from here).
 * Positions are the turret base pivot (where the turret ring sits on its emplacement).
 */
export const FORTRESS_TURRET_SLOTS = [
  { slot: 0, kind: 'coastalGun', x: -309, y: 9, z: 1, unlock: 0 },
  { slot: 1, kind: 'aaGun', x: -318, y: 17, z: -3, unlock: 0 },
  { slot: 2, kind: 'aaGun', x: -331, y: 24, z: 2, unlock: 1 },
  { slot: 3, kind: 'coastalGun', x: -304, y: 4, z: -6, unlock: 2 },
  { slot: 4, kind: 'torpedoTube', x: -301, y: -7, z: -1, unlock: 2 },
  { slot: 5, kind: 'missileBattery', x: -340, y: 29, z: -2, unlock: 3 },
  { slot: 6, kind: 'ciws', x: -312, y: 14, z: 4, unlock: 4 },
  { slot: 7, kind: 'heavyGun', x: -352, y: 33, z: 0, unlock: 5 },
] as const;
export type FortressTurretSlot = (typeof FORTRESS_TURRET_SLOTS)[number];

/** Simulation tick (fixed step). */
export const SIM_DT = 1 / 60;
/**
 * Wrecks: a dead ship, submarine or aircraft (aircraft first fall into the sea) sinks all the way down to the
 * seabed, lies there `rest` seconds, then settles into the sand over `settle` seconds and is removed.
 * `maxTime` bounds the whole dying phase (a wreck that never reaches the floor is removed anyway).
 * Descent speed (world units / s) at t seconds after death (aircraft: after hitting the water) keeps the pace
 * of the earlier short sinking animation: `start` + `accel` × t, held at `max` from then on.
 */
export const WRECK = {
  rest: 10,
  settle: 1.5,
  maxTime: 90,
  sink: {
    surface: { start: 0.25, accel: 0.12, max: 1.33 },
    sub: { start: 1.6, accel: 0.5, max: 5.1 },
    air: { start: 1.2, accel: 0, max: 1.2 },
  },
} as const;
