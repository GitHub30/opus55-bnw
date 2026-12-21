/**
 * FortressVisual runtime shared by both teams: materials, merged static batches (one mesh per
 * material), the skinned rig (turrets, radar antennas, lighthouse optic), damage state (scorch growth,
 * failing lights, breaking parts), night factor and the FX anchors.
 *
 * Draw calls: one per material batch (~12), three skinned rig meshes sharing ONE skeleton (all turrets and
 * spinners), the terrain and the flag. Every material's WGSL vertex stage also runs in the shadow pass.
 */
import { Color, Group, Mesh, PlaneGeometry, Vector3, type Material } from '../../gpu';
import type { Environment, FortressVisual, FrameInfo, RenderDeps } from '../contracts';
import type { Team } from '../../game/ids';
import { FORTRESS_TURRET_SLOTS } from '../../game/world';
import { acquireTextures, releaseTextures, textureSizeFor } from './textures';
import { N_FALL, N_SCORCH, createUniforms, fallBucket } from './materials';
import { LIVERY, createMaterialSet, type MatKey, type MaterialSet } from './matset';
import { FLAG_ASPECT } from './flags';
import { Batch, clearPrimitiveCache, releaseGeometry, setGeomLod, type ExtraAttr } from './geom';
import { Rig } from './rig';
import { TurretSet, buildTurret, quality } from './turrets';
import { emplacement, type Kit, type Spinner } from './props';
import { buildAzure, type SiteResult } from './azure';
import { buildEmber } from './ember';
import { rng, smoothstep } from './noise';
import { NightProbe } from './night';
import { lastHeadlandBackend } from './headland';
import { azureCuts, azureFlats } from './headlandCore';
import { startHeadlandPrebuild } from './headlandWorker';
import { initWasm } from '../../wasm';

const EXTRAS: Partial<Record<MatKey, ExtraAttr[]>> = {
  lights: [{ name: 'aLight', size: 4, def: [0, 0, 0.9, 1] }],
  beams: [{ name: 'aLight', size: 4, def: [1, 0, 0.8, 1] }],
  glass: [{ name: 'aWin', size: 1, def: [0] }],
  kelp: [{ name: 'aKelp', size: 2, def: [0, 0] }],
  rock: [{ name: 'aRock', size: 2, def: [0, 0.8] }],
};
const NO_SHADOW = new Set<MatKey>(['lights', 'beams', 'glass', 'kelp']);

/**
 * Async part of the fortress setup, awaited by the integration during loading, BEFORE createFortress():
 * builds the team 0 headland in a Web Worker using the Rust/WebAssembly generator (falling back to TS
 * inside the worker, or to main-thread WASM/TS when Workers are unavailable). Never rejects.
 */
export async function prepareFortressAssets(lod?: 0 | 1 | 2): Promise<void> {
  if (lod !== undefined && typeof Worker !== 'undefined') {
    try {
      const prebuilt = await startHeadlandPrebuild({ lod, flats: azureFlats(), cuts: azureCuts() });
      if (prebuilt) return;
    } catch {
      /* fall through to main-thread WASM init */
    }
  }
  try {
    await initWasm();
  } catch (e) {
    console.warn('[fortress] WebAssembly terrain generator unavailable, using the TypeScript one', e);
  }
}

/** FortressVisual + engine-specific extras (optional for the integration). */
export interface FortressVisualExt extends FortressVisual {
  /**
   * Derive the night factor (window glow, floodlights, light cones) from the environment's exposure and
   * sun like the old renderer did. Without it a weak shadow-casting sun in the scene reads as night.
   */
  useEnvironment(env: Environment | null): void;
  /** Force the night factor 0..1 (null = automatic). */
  setNight(k: number | null): void;
}

export function createFortress(deps: RenderDeps, team: Team): FortressVisualExt {
  const t0 = performance.now();
  const lod = deps.quality.modelLod;
  setGeomLod(lod);
  const texSize = textureSizeFor(lod, deps.quality.level);
  const tex = acquireTextures(deps.renderer, texSize);
  const renderer = deps.renderer;
  const u = createUniforms();
  const mats: MaterialSet = createMaterialSet(u, tex, team, lod, { detail: deps.quality.level === 'high' || deps.quality.level === 'ultra' });
  const group = new Group();
  group.name = team === 0 ? 'fortress.azure' : 'fortress.ember';

  const batches = new Map<MatKey, Batch>();
  const rig = new Rig();
  const acc = new Color(LIVERY[team].accent);
  const kit: Kit = {
    b(k: MatKey) {
      let b = batches.get(k);
      if (!b) {
        b = new Batch(EXTRAS[k] ?? []);
        batches.set(k, b);
      }
      return b;
    },
    q: quality(lod),
    rig,
    team,
    fx: team === 0 ? 1 : -1,
    accent: [acc.r, acc.g, acc.b],
    spinners: [],
    damage: [],
    collapse: [],
    scorch: [],
    smoke: [],
    falls: [],
    rnd: rng(team === 0 ? 0xa2017 : 0xe3b19),
  };

  const site: SiteResult = team === 0 ? buildAzure({ lod, mats, group, kit }) : buildEmber({ lod, mats, group, kit });

  // turrets + their emplacements at the exact slots (mirrored for team 1)
  const turrets = new TurretSet(rig, team === 0 ? -1 : 1);
  const facing = team === 0 ? 0 : Math.PI;
  const tctx = { rig, q: kit.q, accent: kit.accent, team };
  for (const s of FORTRESS_TURRET_SLOTS) {
    const x = team === 0 ? s.x : -s.x;
    emplacement(kit, s.kind, x, s.y, s.z, facing, s.slot, team === 0);
    turrets.add(buildTurret(tctx, s.slot, s.kind, new Vector3(x, s.y, s.z), facing, site.torpedoFace));
  }

  // national flag (own mesh: cloth wave in local space). 2:3 like both national flags; the hoist edge is
  // at the pole and the cloth flies toward +x, so the obverse (front face, normal +z) faces the camera
  // with the canton next to the pole, the reverse (back face) shows the mirror image like a real flag.
  {
    const FH = 2.8;
    const FL = FH * FLAG_ASPECT;
    const g = new PlaneGeometry(FL, FH, lod === 0 ? 42 : lod === 1 ? 24 : 12, lod === 0 ? 28 : lod === 1 ? 16 : 8);
    g.translate(FL / 2, -FH / 2, 0);
    const flag = new Mesh(g, mats.flag);
    flag.name = 'fortress.flag';
    flag.position.copy(site.flagTop);
    flag.castShadow = true;
    flag.updateMatrix();
    flag.matrixAutoUpdate = false;
    group.add(flag);
  }

  // merge batches → one mesh per material
  let tris = 0;
  let calls = 0;
  for (const [k, b] of batches) {
    const g = b.build();
    if (!g) continue;
    const m = new Mesh(g, mats.get(k));
    m.name = 'fortress.' + k;
    m.matrixAutoUpdate = false;
    m.castShadow = !NO_SHADOW.has(k);
    m.receiveShadow = k !== 'lights' && k !== 'beams';
    if (k === 'beams') m.renderOrder = 2;
    group.add(m);
    tris += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
    calls++;
  }
  group.add(rig.root);
  const rigTris = rig.triangles;
  for (const m of rig.build((k) => mats.get(k))) {
    group.add(m);
    calls++;
  }
  tris += rigTris + site.stats.terrainTris;
  calls += 2; // terrain + flag
  clearPrimitiveCache();
  const genMs = performance.now() - t0;
  // FX locators beyond the contract (flare-stack smoke): world points, read by integration if wanted
  group.userData.smokeLocators = kit.smoke;
  group.userData.stats = { genMs: Math.round(genMs), terrainMs: Math.round(site.stats.terrainMs), terrainTris: site.stats.terrainTris, terrain: team === 0 ? lastHeadlandBackend : 'none', tris, rigTris, calls, bones: rig.bones.length };

  // ───────────────────────────────────────── collapse registry → uniforms
  const fallTh: number[] = []; // bucket → threshold (−1 = unused)
  for (let i = 0; i < N_FALL; i++) fallTh.push(0.85 + i * 0.01);
  for (const [th, px, py, pz, mode] of kit.falls) u.uFallPivot.value[fallBucket(th)].set(px, py, pz, mode);
  const fallT = u.uFallT.value;
  /** Rest world position of every breakable rig bone (radar heads ride their mast down). */
  const boneRest = site.breakBones.map(([bi]) => rig.bones[bi].position.clone());
  const _r = new Vector3();

  // ───────────────────────────────────────── runtime state
  const scorch = kit.scorch.slice(0, N_SCORCH);
  const spinners: Spinner[] = kit.spinners;
  let damage = 0;
  let started = false;
  const night = new NightProbe(deps.scene);
  const applyDamage = () => {
    u.uDamage.value = damage;
    const arr = u.uScorch.value;
    for (let i = 0; i < N_SCORCH; i++) {
      const s = scorch[i];
      if (!s) {
        arr[i].set(0, -999, 0, 0);
        continue;
      }
      const t = 0.06 + i * 0.055;
      arr[i].set(s.x, s.y, s.z, s.w * smoothstep(t, t + 0.3, damage));
    }
    for (let i = 0; i < N_FALL; i++) {
      if (damage < fallTh[i] - 1e-4) fallT[i] = 0;
      else if (!started) fallT[i] = 99; // set before the first frame: already down
    }
    turrets.setDead(damage >= 0.999);
    poseBones();
  };
  /** Breakable rig bones follow their bucket's fall (same motion as the shader), then hide. */
  const poseBones = () => {
    for (let k = 0; k < site.breakBones.length; k++) {
      const [bi, th] = site.breakBones[k];
      const b = rig.bones[bi];
      const rest = boneRest[k];
      const bu = fallBucket(th);
      const pv = u.uFallPivot.value[bu];
      const t = fallT[bu];
      if (damage < th - 1e-4) {
        b.position.copy(rest);
        b.rotation.z = 0;
        b.scale.setScalar(1);
        continue;
      }
      if (pv.w === 0 || t > 3.4) {
        b.scale.setScalar(1e-4);
        continue;
      }
      const top = Math.abs(pv.w) < 1.5;
      const a = top ? Math.sign(pv.w) * Math.min(1.35, 0.62 * t * t) : 0;
      const td = Math.max(t - (top ? 1.25 : 0.15), 0);
      const c = Math.cos(a);
      const s = Math.sin(a);
      _r.set(rest.x - pv.x, rest.y - pv.y, rest.z - pv.z);
      b.position.set(pv.x + c * _r.x - s * _r.y, pv.y + s * _r.x + c * _r.y - 4.9 * td * td - (top ? 0 : 0.6 * t), pv.z + _r.z);
      b.rotation.z = a;
      b.scale.setScalar(1);
    }
  };
  applyDamage();
  // sandbox / capture hook: freeze the collapse clock of every passed bucket at t seconds
  group.userData.debugCollapse = (t: number) => {
    for (let i = 0; i < N_FALL; i++) if (damage >= fallTh[i] - 1e-4) fallT[i] = t;
    poseBones();
  };

  const visual: FortressVisualExt = {
    group,
    team,
    setTurretActive(slot: number, active: boolean) {
      turrets.setActive(slot, active);
    },
    setTurretAim(slot: number, aim: number, fired: number) {
      turrets.setAim(slot, aim, fired);
    },
    turretMuzzle(slot: number, index: number, outPos: Vector3, outDir?: Vector3) {
      return turrets.muzzle(slot, index, outPos, outDir);
    },
    setDamage(frac: number) {
      damage = Math.min(1, Math.max(0, frac || 0));
      applyDamage();
    },
    damageAnchors: kit.damage,
    collapseAnchors: kit.collapse,
    update(frame: FrameInfo) {
      const dt = Math.min(0.1, Math.max(0, frame.dt));
      u.uTime.value = frame.time;
      started = true;
      // collapse: advance the fall clock of every bucket whose threshold has been passed
      let falling = false;
      for (let i = 0; i < N_FALL; i++) {
        if (damage >= fallTh[i] - 1e-4 && fallT[i] < 99) {
          fallT[i] = Math.min(99, fallT[i] + dt);
          if (fallT[i] < 3.5) falling = true;
        }
      }
      if (falling) poseBones();
      // night factor (window glow, floodlights): eased toward the probe's estimate
      u.uNight.value += (night.value() - u.uNight.value) * Math.min(1, dt * 2);
      turrets.update(dt);
      for (const sp of spinners) {
        const want = damage >= sp.stopAt ? 0 : sp.speed;
        sp.vel += (want - sp.vel) * Math.min(1, dt * (want > sp.vel ? 0.8 : 0.35));
        sp.ang = (sp.ang + sp.vel * dt) % (Math.PI * 2);
        rig.bones[sp.bone].rotation[sp.axis] = sp.ang;
      }
    },
    useEnvironment(env: Environment | null) {
      night.useEnvironment(env);
    },
    setNight(k: number | null) {
      night.set(k);
    },
    materials() {
      return mats.all;
    },
    dispose() {
      group.traverse((o) => {
        const m = o as Mesh;
        if (m.geometry) releaseGeometry(renderer, m.geometry);
      });
      for (const m of mats.all) {
        const map = (m as Material & { map?: { dispose(): void } | null }).map;
        if (map) map.dispose();
        m.dispose();
      }
      releaseTextures(renderer, texSize);
      group.removeFromParent();
    },
  };
  return visual;
}
