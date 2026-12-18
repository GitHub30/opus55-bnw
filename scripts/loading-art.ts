/**
 * Loading-screen art: one ultra-photoreal 16:9 image per how-to tip (`howto.tip1..7`), generated with
 * Google's Gemini image model "Nano Banana 3", then encoded into the sizes the loading screen serves
 * (`public/loading/<id>-<w>.avif`, see src/ui/loadingArt.ts; AVIF only: every browser that runs the
 * WebGPU game decodes it).
 *
 *   GEMINI_API_KEY=… npx tsx scripts/loading-art.ts             # generate all, then encode
 *   GEMINI_API_KEY=… npx tsx scripts/loading-art.ts --only=counters,refinery
 *   npx tsx scripts/loading-art.ts --encode-only                  # re-encode the kept masters
 *
 * The key is read from the environment only; it is never written anywhere. Masters (PNG/JPEG as the API
 * returns them, up to 4K) are kept in /tmp/loading-art (git-ignored) so the encode step can be re-run.
 * Behind an HTTPS proxy run Node with NODE_USE_ENV_PROXY=1.
 *
 * Every prompt forbids text, numbers, logos, insignia and flags: captions are drawn by the 5-language UI,
 * and the game's designs are original (docs/DESIGN.md).
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { LOADING_SLIDES, LOADING_WIDTHS } from '../src/ui/loadingArt';

const ROOT = resolve(import.meta.dirname, '..');
const MASTERS = join(ROOT, 'tmp', 'loading-art');
const OUT = join(ROOT, 'public', 'loading');
const MODEL = arg('model') ?? 'gemini-nano-banana-3';
const SIZE = arg('size') ?? '4K';

const STYLE =
  'Ultra-photorealistic, ultra-high-detail cinematic film still, 16:9 widescreen, shot on a large-format ' +
  'digital cinema camera, physically based lighting, filmic tone mapping, volumetric light, realistic ocean ' +
  'surface with spray, foam and wakes, crisp micro-detail on steel plating, weathering, rust streaks and soot, ' +
  'subtle atmospheric haze. Fictional modern warships, submarines and aircraft of generic, original design ' +
  '(not any real ship class or aircraft model): sleek near-future warships with smooth, faceted stealth ' +
  'superstructures and enclosed, integrated sensor masts instead of lattice masts. The friendly Azure Fleet: cool haze-grey hulls with thin teal ' +
  'accent stripes. The enemy Ember Armada: warm dark gunmetal hulls with thin amber accent stripes. ' +
  'Absolutely no text, letters, numbers, hull numbers, logos, insignia, seals, crests, emblems or watermarks ' +
  'anywhere in the image, and no flags of any kind: masts, sterns and buildings fly no national flags, ensigns, ' +
  'pennants or signal flags at all. Keep the lower third calm and slightly darker, without key subjects, so captions can ' +
  'sit over it.';

const CUTAWAY =
  'Split-level half-over, half-under-water view: the waterline crosses the frame at about 55 % of its height; ' +
  'above it the sea surface receding to the horizon and the sky, below it a clear cross-section of deep blue ' +
  'water with god rays, drifting particulates and the sandy seabed fading into the depths.';

/** Leads every prompt: image models weigh the opening words most, and flags crept in when this came last. */
const LEAD =
  'Original near-future naval concept art. Every warship has a smooth, enclosed, faceted stealth mast with no ' +
  'yardarms, no rigging and nothing flying from it: no flags, ensigns, pennants or banners anywhere in the scene, ' +
  'and no lettering or emblems on any surface.';

/** One prompt per slide id (src/ui/loadingArt.ts), in tip order. */
const PROMPTS: Record<string, string> = {
  counters:
    `${CUTAWAY} A three-way naval battle on a bright, partly cloudy day shows how warships, submarines and ` +
    'aircraft counter each other. Above the water, a friendly grey destroyer fires a surface-to-air missile ' +
    'from its vertical launch cells; the white smoke trail arcs up to an enemy attack helicopter, which bursts ' +
    'apart. Farther off, an enemy gunmetal frigate is struck amidships by an anti-ship missile and erupts in ' +
    'fire and black smoke. Below the water, a friendly anti-submarine torpedo dropped by a maritime patrol ' +
    'aircraft streaks with a bubble trail toward a dark enemy submarine, while a friendly submarine glides ' +
    'beneath the fight. Each domain clearly engages a different target.',
  refinery:
    'Golden-hour aerial three-quarter view of a fortified coastal naval base on a rocky headland above a ' +
    'strait, focused on its supply refinery: gleaming steel distillation columns, dense pipe racks, spherical ' +
    'storage tanks and a flare stack, being expanded with a new module under tower cranes. Warm lights coming ' +
    'on, heat shimmer, steam plumes, teal-painted pipework and hazard stripes. A tanker moored at the jetty ' +
    'below, friendly grey warships at anchor, the calm strait and snow-capped mountains beyond. The scene ' +
    'conveys a growing, thriving industry.',
  logistics:
    'Overcast late afternoon at the busy logistics harbor of a coastal naval fortress: long rows of containers ' +
    'and supply crates stacked high, fuel tanks, gantry cranes and straddle carriers moving cargo. The depot is ' +
    'full to overflowing: surplus crates sit out on the wet quay under flapping tarpaulins and some have tipped ' +
    'into the water. Beside it a new warehouse wing is being built to raise its capacity. Wet concrete ' +
    'reflections, sea mist, gulls, friendly grey warships with teal stripes waiting alongside to be resupplied.',
  production:
    'One wide frame of a coastal fortress at night where three production facilities work at the same time, ' +
    'left to right: a covered drydock where a grey destroyer hull is assembled under showers of welding sparks; ' +
    'a submarine pen cut into a sea cliff, a sleek submarine sliding out through the floodlit water of the ' +
    'tunnel mouth; and a coastal airfield where a fighter jet taxis and a helicopter spins up its rotors. ' +
    'Floodlights, sparks, steam, busy crews and vehicles: everything happening in parallel.',
  specials:
    `${CUTAWAY} A dramatic dusk battle at the decisive moment. An artillery barrage of glowing shells rains ` +
    'onto a tight cluster of enemy gunmetal warships, throwing up tall white water columns and fireballs. In ' +
    'the sky a salvo of cruise missiles with bright exhaust flames streaks toward a distant enemy fortress on ' +
    'a dark headland at the right horizon. Underwater, a luminous blue-white sonar shockwave ring expands ' +
    'through the water and engulfs an enemy submarine. In the left foreground a damaged friendly grey ship is ' +
    'being saved by damage-control crews with water cannons and welding sparks.',
  stars:
    'Victory at golden hour: a friendly fleet of grey warships with teal stripes sails in a proud line abreast ' +
    'past the burning, collapsing ruins of the enemy coastal fortress on a dark basalt headland at the right, ' +
    'thick smoke drifting across the sun. On the far left the friendly coastal fortress stands intact with its ' +
    'defensive turrets. Low sun glittering on the water, fighter jets flying overhead in formation, light ' +
    'clouds. Triumphant, cinematic, wide establishing shot.',
  lastStand:
    `${CUTAWAY} Stormy dusk with an alarm-red glow: the heavily damaged enemy coastal fortress on the right, ` +
    'dark gunmetal walls with amber lights and fires burning in its ramparts, opens its sea gates and a massive ' +
    'enemy battle group surges out at once toward the viewer: a huge battleship leading destroyers and ' +
    'frigates with amber stripes, bombers and fighters overhead, enemy submarines visible below the waterline. ' +
    'Crashing waves, lightning in the clouds, sweeping searchlights. In the left foreground the friendly ' +
    'defensive gun turrets on a sea wall swing to meet them. Menacing and urgent.',
};

function arg(name: string): string | undefined {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a?.slice(name.length + 3);
}

interface Part {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
}

async function generate(id: string, key: string): Promise<void> {
  const prompt = `${LEAD} ${PROMPTS[id]} ${STYLE}`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: SIZE } },
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
      error?: { message?: string };
    };
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const image = parts.filter((p) => p.inlineData && !p.thought).at(-1)?.inlineData;
    if (res.ok && image) {
      const ext = image.mimeType.includes('png') ? 'png' : 'jpg';
      await writeFile(join(MASTERS, `${id}.${ext}`), Buffer.from(image.data, 'base64'));
      const meta = await sharp(join(MASTERS, `${id}.${ext}`)).metadata();
      console.log(`${id}: ${meta.width}x${meta.height} ${ext}`);
      return;
    }
    const why = body.error?.message ?? body.candidates?.[0]?.finishReason ?? `HTTP ${res.status}, no image`;
    if (attempt >= 3) throw new Error(`${id}: ${why}`);
    console.warn(`${id}: attempt ${attempt} failed (${why}), retrying`);
    await new Promise((r) => setTimeout(r, 4000 * attempt));
  }
}

async function encode(id: string): Promise<void> {
  const file = (await readdir(MASTERS)).find((f) => f.startsWith(`${id}.`));
  if (!file) throw new Error(`${id}: no master in ${MASTERS}`);
  const master = await readFile(join(MASTERS, file));
  const sizes: string[] = [];
  for (const w of LOADING_WIDTHS) {
    const h = Math.round((w * 9) / 16);
    const base = sharp(master).resize(w, h, { fit: 'cover', kernel: 'lanczos3' });
    const avif = await base.avif({ quality: w > 1600 ? 52 : 56, effort: 7, chromaSubsampling: '4:2:0' }).toBuffer();
    await writeFile(join(OUT, `${id}-${w}.avif`), avif);
    sizes.push(`${w}: ${(avif.length / 1024).toFixed(0)}k`);
  }
  console.log(`${id} → ${sizes.join(', ')}`);
}

async function main(): Promise<void> {
  const only = arg('only')?.split(',');
  const ids = LOADING_SLIDES.map((s) => s.id).filter((id) => !only || only.includes(id));
  await mkdir(MASTERS, { recursive: true });
  await mkdir(OUT, { recursive: true });
  if (!process.argv.includes('--encode-only')) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('set GEMINI_API_KEY');
    const results = await Promise.allSettled(ids.map((id) => generate(id, key)));
    for (const r of results) if (r.status === 'rejected') console.error(String(r.reason));
    if (results.some((r) => r.status === 'rejected')) process.exitCode = 1;
  }
  for (const id of ids) await encode(id).catch((e: unknown) => console.error(String(e)));
}

await main();
