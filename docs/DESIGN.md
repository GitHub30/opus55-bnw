# STEELWAKE — design brief (read fully before writing code)

STEELWAKE is an **original** 3D naval siege strategy game for the browser: two coastal fortresses face each
other across a strait; each side produces warships, submarines and aircraft that advance along a battle lane
and fight automatically. The player manages economy, production, fortress upgrades and special strikes to
destroy the enemy fortress. Genre: lane-push real-time strategy / tower-siege.

## Originality rules (mandatory for every module)
* Everything is our own design: name, factions, unit designs, fortress designs, UI layout, icons, stage names,
  colours, sounds and music. Do **not** imitate any existing game's look, UI layout, unit list or text.
* Never use flat black-vs-red silhouettes, a brushed-metal background, or stepped "staircase" fortress silhouettes.
  Our look is a **photoreal, cinematic ocean** with full PBR colour.
* No real-world military insignia, real ship names or real hull numbers. Factions are fictional:
  **Azure Fleet** (player, team 0, accent teal `#2dd4bf`, emblem: wave chevron) vs **Ember Armada**
  (enemy, team 1, accent amber `#f59e0b`, emblem: stylised flame/anchor).
* National flags — the user's explicit decision, the only real-world flags in the game: the player's base
  on the left (Azure, team 0) flies the flag of Taiwan (Republic of China), the enemy base on the right
  (Ember, team 1) the flag of the People's Republic of China, both drawn procedurally to their official
  construction (`src/render/fortress/flags.ts`). Faction names stay Azure Fleet / Ember Armada, and public
  texts (landing page, llms.txt / llms-full.txt) must not call the game free of real-world flags.
* No external assets of any kind (no downloaded models, textures, fonts, sounds, CDNs). Everything is
  generated procedurally in code (geometry, textures via canvas/DataTexture/shaders, audio via Web Audio).
  Exception (the user's decision): the victory / defeat result tracks `public/audio/win.m4a`,
  `win2.m4a` (a victory plays one of the two, 50 % each) and `lose.m4a`, supplied by the user. They are streamed from the network and never precached or cached by
  the service worker (`<base>audio/` is network-only there).
  Second exception (the user's decision): the loading-screen art `public/loading/<id>-<w>.avif` — seven
  photoreal how-to pictures, one per `howto.tipN`, generated with Google's Gemini image model "Nano Banana 3"
  (`gemini-nano-banana-3`) by `scripts/loading-art.ts`. The prompts ask for original near-future designs
  (faceted stealth hulls, enclosed masts) and forbid text, logos, insignia, seals and flags of any kind;
  every picture is checked at full size before it ships (a stray pennant was edited out of `lastStand`).
  Captions are UI text in 5 languages, never baked into the pictures.

## Art direction — "ultra-photoreal cutaway ocean"
* High-polygon, smooth, bevelled geometry (no voxels, no low-poly faceting, no flat shading). Hulls are lofted
  from dense cross-sections; superstructures use rounded/bevelled boxes; turrets, masts, radars, railings,
  antennas, vents, lifeboats, VLS hatches, rivet/plating normal maps, weathering, rust streaks, soot.
* PBR everywhere (MeshStandardMaterial / MeshPhysicalMaterial), lit by a physically based sky (sun + PMREM
  environment), ACES filmic tone mapping, HDR bloom on emissive/fire/sun glints, soft shadows, haze.
* **Camera:** side view along the lane, telephoto (FOV ≈ 30°), ~105 units from the lane, slightly above sea
  level so we see (top→bottom) sky with aircraft, the wavy sea surface receding to the horizon with ships riding
  the waves, and — through the **cutaway front plane z = WORLD.zFront** — a cross-section of the water below with
  submarines, torpedoes, the underwater parts of hulls, god rays, particulates and the seabed fading to deep blue.
* Sea states and lighting presets: dawn, noon, overcast, golden hour, dusk, storm (bigger waves, rain, lightning),
  night (moonlight, stars, searchlights, tracer glow).
* Teams are told apart by subtle livery (Azure: cool haze-grey hull + teal accents/flag; Ember: warm dark
  gunmetal hull + amber accents/flag), coloured health bars and small IFF chevrons — never by flat tinting.

## World (see `src/game/world.ts`, `src/game/ids.ts`)
* Lane along X from -300 (Azure fortress front) to +300 (Ember fortress front). Sea level y = 0, up = +Y,
  camera looks toward -Z. Units spread in z ∈ [-8, 3]. Cutaway plane z = 12. Seabed ≈ -34 mid-lane, rising
  toward both coasts.
* Air units fly at y 9–40, subs cruise at y -6 … -20, surface ships ride the waves at y ≈ 0.
* Scale: 1 unit ≈ 10 m for ships; aircraft drawn ~1.8× real scale for readability.
* Wrecks (`WRECK` in world.ts): a destroyed ship, sub or aircraft (after falling into the sea) sinks all the
  way to the seabed (the rendered terrain, passed to the sim as `seabed`) at the pace of the original short
  sinking animation, lies there 10 s, settles into the sand over 1.5 s and is removed. The camera eases down to follow a wreck when little else needs the frame.

## Units (13 model ids; 12 buildable + carrier drone)
| id | domain | tier | role | approx. length (units) |
|---|---|---|---|---|
| patrol | surface | 1 | fast attack craft, 30 mm autocannon | 6 |
| corvette | surface | 1 | 76 mm gun, ASW rockets, short SAM | 10 |
| destroyer | surface | 2 | 127 mm gun, torpedoes, VLS SAM, CIWS | 15 |
| cruiser | surface | 2 | long-range anti-ship missiles, area SAM | 19 |
| battleship | surface | 3 | 3 heavy triple turrets, secondaries, AA; very tough | 27 |
| carrier | surface | 3 | launches strike drones, CIWS | 32 |
| attackSub | sub | 1 | torpedoes vs ships & subs, depth ≈ -10 | 11 |
| missileSub | sub | 3 | cruise missiles (vs ships/fortress) + torpedoes, depth ≈ -14 | 16 |
| helicopter | air | 1 | rockets vs surface, dipping torpedo vs subs, alt ≈ 12 | 3.6 |
| fighter | air | 2 | air-to-air missiles + cannon, alt ≈ 24 | 3.6 |
| patrolPlane | air | 2 | maritime patrol: anti-sub torpedoes + anti-ship missile, alt ≈ 17 | 5.5 |
| bomber | air | 3 | heavy bombs vs ships/fortress, slow and tough, alt ≈ 32 | 7 |
| drone | air | – | carrier-launched UCAV (not buildable), alt ≈ 20 | 2.4 |

Designs are generic modern naval architecture (no copy of a specific real class). Models face +X.

## Economy & upgrades (own design)
* Resources accrue per second; three production lines (shipyard / sub pen / airfield) build in parallel, each
  with a queue of up to 5.
* Upgrades: `refinery` (income), `logistics` (storage cap), `dockyard` (build speed), `armor` (fortress HP +
  repair), `defense` (activates fortress turret slots 1–5), `tech` (unlock tier 2, then tier 3).
* Specials: `barrage` (artillery salvo on a target area), `missileStrike` (cruise-missile salvo on a target),
  `sonar` (sonar pulse damaging/slowing subs in an area), `repair` (heal all friendly units + some fortress HP).
* Ember last stand (`LAST_STAND` in data/constants.ts): when the Ember fortress drops to 25 % HP, once per
  battle, a free assault group led by its heaviest available hull sails at once (size and value scale with
  stage difficulty) and its yards / income surge for 40 s. The player gets a danger toast and an alarm.
* Hotkeys (see `HOTKEYS` in ids.ts): units 1–8 and Q W E R, upgrades A S D F G H, specials Z X C V,
  Space/P pause, T speed, ← → pan, Home/End jump, +/− zoom, Esc menu.

## UI direction
Modern, clean, glassy HUD that never hides the battle band: slim top bar (both fortress HP, stage, timer,
pause/speed/settings), bottom dock with production cards (rendered 3D thumbnails, cost, hotkey, progress ring,
queue badge) grouped by domain, a resource meter, upgrade buttons, special buttons, and a minimap strip.
Light and dark themes (system default + manual toggle), 5 languages (ja, en, zh-Hans, ko, vi) with a flag
dropdown, fully keyboard and touch operable, responsive from 568×320 phone landscape to 4K.
The loading screen (`src/ui/loadingShow.ts`) is a how-to slideshow: the seven battle tips (title + text) over
full-bleed loading art, cross-faded every 7 s with a slow push-in (none with reduced motion); dots, ← → and a
tap pick a tip, a pause button stops the rotation, and the next loading screen continues with the next tip.
`src/ui/loadingArt.ts` picks one AVIF width per device (screen × DPR, 960–2560) so the landing page's idle
prefetch, the preload at Play and the slideshow share one cache entry; the service worker does not precache
`loading/` but keeps what was fetched (runtime cache).

## Engineering rules for every agent
* TypeScript strict, ES2022 modules. Rendering uses the project's own WebGPU engine `src/gpu` (WGSL shaders,
  a three.js-like scene API — see `src/gpu/PORTING.md`); terrain generation runs in Rust/WebAssembly
  (`wasm/` → `src/wasm`). No new npm dependencies (do not run npm install).
* Only write files inside your own directories (listed in your brief) plus your own `dev/<name>.html` +
  `dev/<name>.ts` sandbox. Never edit contract files (`src/game/ids.ts`, `src/game/world.ts`,
  `src/game/types.ts`, `src/render/contracts.ts`, `src/app/contracts.ts`, `src/render/engine.ts`,
  `src/render/stubs.ts`). If a contract is genuinely insufficient, work around it locally and report it.
* Sandbox: run your own dev server on your assigned port:
  `VITE_CACHE_DIR=node_modules/.vite-<name> npx vite --port <port> &` then screenshot with
  `node scripts/shot.cjs http://127.0.0.1:<port>/dev/<name>.html shots/<name>-x.png --ready --wait=500`
  and LOOK at the PNG with the Read tool. Iterate on visual quality until it is genuinely convincing.
  Set `window.__ready = true` in your sandbox once a few frames have rendered. Headless WebGPU is SwiftShader
  (slow; Chromium needs the Vulkan/SwiftShader flags in `scripts/render-assets.ts`) — keep sandbox resolution 1280×720 or less. Stop your dev server when done.
* Type-check: `npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E '<your paths>'` must print nothing.
* Performance matters (mobile GPUs): share geometries/materials, avoid per-frame allocations, avoid
  shader recompiles at runtime, keep light count constant.
