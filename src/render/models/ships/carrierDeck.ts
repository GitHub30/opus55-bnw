/**
 * Flight-deck layout of the carrier (pure data, shared by the carrier model and the flight-deck texture).
 * Model space: bow +X, starboard +Z, y up. The flight-deck texture maps u = (x − x0)/(x1 − x0),
 * v = (z − z0)/(z1 − z0) (v = 1 at the starboard edge).
 */
export const CARRIER_DECK = {
  /** Flight deck top surface height. */
  y: 2.05,
  /** Deck plate thickness (the gallery deck edge). */
  thick: 0.09,
  /** Texture mapping rectangle. */
  x0: -15.9,
  x1: 16.1,
  z0: -4.35,
  z1: 3.55,
  /** Flight deck outline [x, z, …] (any orientation). */
  outline: [
    -15.8, -2.85, -15.8, 3.0, -12.5, 3.2, -6.2, 3.38, 8.0, 3.34, 12.3, 2.55, 14.9, 1.4, 16.0, 0.45, 16.0, -0.55, 14.6, -1.85,
    10.2, -2.55, 5.5, -3.15, -0.5, -4.05, -6.0, -4.25, -11.6, -4.05, -14.6, -3.45,
  ] as readonly number[],
  /** Angled landing area: start point, length, width, direction angle (radians, x → −z is negative). */
  landing: { x0: -14.6, z0: -0.35, len: 19.2, width: 2.5 },
  angle: -0.158,
  /** Bow catapults (track along +X). Catapult 0 is the drone launch point (mount 2). */
  catapults: [
    { x0: 6.2, x1: 15.3, z: 0.6 },
    { x0: 5.0, x1: 14.6, z: -1.15 },
  ],
  /** Deck-edge elevators (rectangles in x/z). */
  elevators: [
    { x0: 5.6, x1: 7.3, z0: 2.25, z1: 3.32 },
    { x0: -7.6, x1: -5.9, z0: 2.25, z1: 3.36 },
    { x0: -10.9, x1: -9.2, z0: -4.1, z1: -3.0 },
  ],
  /** Island footprint (starboard). */
  island: { x0: -4.6, x1: 1.4, z0: 2.05, z1: 3.08 },
} as const;
