/**
 * Aircraft models (original designs, drawn ~1.8× real scale): helicopter, fighter, patrolPlane, bomber,
 * drone. Each builder lives in its own file; geometry is lofted with ./kit.ts and ./parts.ts.
 *
 * Rest pose: nose toward +X, +Y up, origin ≈ centre of mass. Materials: airSkin (team paint with panel
 * lines), airDark, canopy, nozzle, blade (see ../materials-extra.ts) plus built-ins (panel, accent,
 * markings, soot, gunmetal, darkSteel, white, yellow, radome, rubber, nav lights).
 * Mounts per src/game/mounts.ts; exhausts = engine nozzles / exhaust stubs; rotors = rotor / prop discs.
 */
import '../materials-extra';
import { registerModel } from '../registry';
import { buildBomber } from './bomber';
import { buildDrone } from './drone';
import { buildFighter } from './fighter';
import { buildHelicopter } from './helicopter';
import { buildPatrolPlane } from './patrolPlane';

registerModel('helicopter', (_l, lod) => buildHelicopter(lod));
registerModel('fighter', (_l, lod) => buildFighter(lod));
registerModel('patrolPlane', (_l, lod) => buildPatrolPlane(lod));
registerModel('bomber', (_l, lod) => buildBomber(lod));
registerModel('drone', (_l, lod) => buildDrone(lod));
