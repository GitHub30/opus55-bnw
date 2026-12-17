/**
 * Surface ship models — ORIGINAL designs (not copies of any real ship class or of any other game's units):
 *   patrol (6 u) · corvette (10 u) · destroyer (15 u) · cruiser (19 u) · battleship (27 u) · carrier (32 u)
 * 1 unit ≈ 10 m. Each builder is deterministic and LOD-aware; see ./kit for the shared ship toolkit.
 */
import { registerModel } from '../registry';
import { buildPatrol } from './patrol';
import { buildCorvette } from './corvette';
import { buildDestroyer } from './destroyer';
import { buildCruiser } from './cruiser';
import { buildBattleship } from './battleship';
import { buildCarrier } from './carrier';

registerModel('patrol', (_lib, lod) => buildPatrol(lod));
registerModel('corvette', (_lib, lod) => buildCorvette(lod));
registerModel('destroyer', (_lib, lod) => buildDestroyer(lod));
registerModel('cruiser', (_lib, lod) => buildCruiser(lod));
registerModel('battleship', (_lib, lod) => buildBattleship(lod));
registerModel('carrier', (_lib, lod) => buildCarrier(lod));

export { buildPatrol, buildCorvette, buildDestroyer, buildCruiser, buildBattleship, buildCarrier };
export { CARRIER_DECK } from './carrierDeck';
