/**
 * Offline verification suite (run in a browser page — Node has no Web Audio). Renders through the exact
 * real-time graph (createCore on an OfflineAudioContext): every SFX, the score at intensities 0 / 0.5 / 1,
 * every ambience preset, a timeline barrage (music + storm + ~70 SFX/s with suspend/resume so voice
 * management sees time pass), spatialisation and gain-staging probes. Not imported by the game bundle.
 */
import type { EnvPresetId } from '../game/ids';
import { ENV_PRESETS } from '../game/ids';
import { bufferStats, drawAnalysis, type BufferStats } from './analysis';
import { createCore, type AudioCore } from './core';
import { LIMIT_CEILING } from './mixer';
import { mulberry32, pick, range } from './rng';
import { CATEGORY_CAPS, GLOBAL_CAP, SOUND_IDS, SOUNDS, type Category, type SoundId } from './sfx';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Row {
  name: string;
  ok: boolean;
  issues: string[];
  stats: BufferStats;
  /** Synth-scheduled duration (s) for one-shots. */
  scheduled?: number;
  renderMs: number;
  extra?: Record<string, number | string>;
}

export interface SuiteReport {
  sampleRate: number;
  sounds: Row[];
  music: Row[];
  ambience: Row[];
  checks: Check[];
  images: Record<string, string>;
  ok: boolean;
  totalMs: number;
  /** Offline render cost as a fraction of real time (≈ share of one core on the audio thread). */
  perf: { menu: number; battle: number; lite: number; barrage: number };
}

/** Design targets: [min, max] of the audible duration (s, incl. reverb, −45 dB) and loudest-50 ms RMS (dBFS). */
export const EXPECT: Record<SoundId, { dur: [number, number]; loud: [number, number]; y?: number }> = {
  gunSmall: { dur: [0.15, 2.8], loud: [-26, -6] },
  gunMedium: { dur: [0.8, 4.5], loud: [-24, -5] },
  gunHeavy: { dur: [2, 7], loud: [-20, -3] },
  autocannon: { dur: [0.4, 3.2], loud: [-26, -6] },
  missileLaunch: { dur: [1.5, 5.5], loud: [-26, -6] },
  samLaunch: { dur: [0.8, 4.5], loud: [-28, -6] },
  torpedoLaunch: { dur: [1, 5], loud: [-32, -8], y: -9 },
  bombDrop: { dur: [1.4, 4], loud: [-32, -8] },
  explosionSmall: { dur: [0.2, 3.2], loud: [-26, -6] },
  explosionMedium: { dur: [1, 5], loud: [-24, -5] },
  explosionLarge: { dur: [2, 7], loud: [-22, -4] },
  explosionHuge: { dur: [3.5, 9.5], loud: [-20, -3] },
  splash: { dur: [0.5, 3.8], loud: [-30, -8] },
  underwaterBoom: { dur: [1.5, 6], loud: [-28, -5], y: -10 },
  sonarPing: { dur: [1.2, 5], loud: [-34, -8], y: -8 },
  hitMetal: { dur: [0.2, 2.8], loud: [-30, -8] },
  uiClick: { dur: [0.01, 0.3], loud: [-38, -16] },
  uiHover: { dur: [0.01, 0.25], loud: [-46, -22] },
  uiDenied: { dur: [0.12, 0.6], loud: [-36, -14] },
  uiBuild: { dur: [0.1, 0.9], loud: [-36, -14] },
  uiUpgrade: { dur: [0.4, 2.8], loud: [-36, -12] },
  alarm: { dur: [1.1, 3.2], loud: [-30, -8] },
  victory: { dur: [3, 8], loud: [-28, -6] },
  defeat: { dur: [3.5, 8.5], loud: [-30, -8] },
};

const MUSIC_EXPECT: Record<string, [number, number]> = { '0': [-36, -16], '0.5': [-32, -12], '1': [-30, -10] };
const AMB_EXPECT: Record<EnvPresetId, [number, number]> = {
  dawn: [-44, -20],
  noon: [-44, -20],
  overcast: [-42, -18],
  golden: [-44, -20],
  dusk: [-44, -20],
  storm: [-34, -12],
  night: [-48, -22],
};

const MAX_DC = 0.003;

function baseChecks(st: BufferStats): string[] {
  const issues: string[] = [];
  if (st.nonFinite > 0) issues.push(`${st.nonFinite} NaN/Inf`);
  if (st.peak > LIMIT_CEILING) issues.push(`peak ${st.peak.toFixed(4)} > ${LIMIT_CEILING}`);
  if (st.dc > MAX_DC) issues.push(`DC ${st.dc.toFixed(4)}`);
  if (st.maxShortRmsDb < -70) issues.push('silent');
  return issues;
}

function newCtx(seconds: number, sr: number): OfflineAudioContext {
  return new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(seconds * sr), sampleRate: sr });
}

function setup(ctx: BaseAudioContext, seed: number): AudioCore {
  const core = createCore(ctx, { seed });
  core.mixer.setVolumes({ master: 1, music: 1, sfx: 1, muted: false }, true);
  core.voices.setListener(0, 120);
  return core;
}

async function render(ctx: OfflineAudioContext): Promise<{ buf: AudioBuffer; ms: number }> {
  const t0 = performance.now();
  const buf = await ctx.startRendering();
  return { buf, ms: performance.now() - t0 };
}

export async function renderSound(id: SoundId, opts: { sr?: number; seconds?: number; x?: number; y?: number; gain?: number; seed?: number } = {}) {
  const sr = opts.sr ?? 48000;
  const seconds = opts.seconds ?? soundWindow(id);
  const ctx = newCtx(seconds, sr);
  const core = setup(ctx, opts.seed ?? 1234);
  const ok = core.voices.play(id, opts.x ?? 0, opts.y ?? EXPECT[id].y ?? 0, opts.gain ?? 1, 0.05);
  const scheduled = ok ? core.voices.lastEnd - core.voices.lastStart : 0;
  const { buf, ms } = await render(ctx);
  return { buf, ms, scheduled, core };
}

function soundWindow(id: SoundId): number {
  const d = SOUNDS[id];
  if (id === 'explosionHuge') return 10;
  if (d.cat === 'ui') return 3;
  return Math.max(5, EXPECT[id].dur[1] + 1.2);
}

export async function renderMusic(intensity: number, seconds = 20, sr = 48000, seed = 77) {
  const ctx = newCtx(seconds, sr);
  const core = setup(ctx, seed);
  core.music.setIntensity(intensity, true);
  core.tick(0, seconds - 0.5, 0);
  const { buf, ms } = await render(ctx);
  return { buf, ms, stats: core.music.stats() };
}

export async function renderAmbience(preset: EnvPresetId, seconds = 12, sr = 48000, seed = 99) {
  const ctx = newCtx(seconds, sr);
  const core = setup(ctx, seed);
  core.ambience.set(preset, 0.05);
  core.tick(0, 0, seconds);
  const { buf, ms } = await render(ctx);
  return { buf, ms };
}

/**
 * Timeline render: `events` run at their (render-quantum rounded) times through ctx.suspend/resume so
 * the engine sees the clock advance exactly as in real time. `every` also calls core.tick like the timer.
 */
async function renderTimeline(
  seconds: number,
  sr: number,
  seed: number,
  prepare: (core: AudioCore) => void,
  events: { t: number; fn: (core: AudioCore) => void }[],
  probe?: (core: AudioCore, t: number) => void,
) {
  const ctx = newCtx(seconds, sr);
  const core = setup(ctx, seed);
  prepare(core);
  const q = 128 / sr;
  const groups = new Map<number, ((c: AudioCore) => void)[]>();
  for (const e of events) {
    const k = Math.max(1, Math.round(e.t / q));
    const g = groups.get(k);
    if (g) g.push(e.fn);
    else groups.set(k, [e.fn]);
  }
  // the scheduler tick every 100 ms (like the real-time timer)
  for (let t = 0.1; t < seconds - 0.05; t += 0.1) {
    const k = Math.max(1, Math.round(t / q));
    const g = groups.get(k);
    const tick = (c: AudioCore) => c.tick(ctx.currentTime);
    if (g) g.push(tick);
    else groups.set(k, [tick]);
  }
  core.tick(0);
  for (const [k, fns] of groups) {
    ctx.suspend(k * q).then(() => {
      for (const fn of fns) fn(core);
      probe?.(core, ctx.currentTime);
      void ctx.resume();
    });
  }
  const { buf, ms } = await render(ctx);
  return { buf, ms, core, ctx };
}

function row(name: string, st: BufferStats, ms: number, issues: string[], extra?: Row['extra'], scheduled?: number): Row {
  return { name, ok: issues.length === 0, issues, stats: st, renderMs: ms, extra, scheduled };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('2d canvas unavailable');
  return [c, g];
}

const fmt = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : String(x));
function subtitle(st: BufferStats): string {
  return `peak ${fmt(st.peakDb)} dBFS · loud ${fmt(st.maxShortRmsDb)} dB · ${fmt(st.activeDur, 2)} s · centroid ${Math.round(st.centroid)} Hz`;
}

export interface SuiteOptions {
  sampleRate?: number;
  images?: boolean;
  /** Which image groups to draw (default all). */
  detail?: SoundId[];
  onProgress?(msg: string): void;
}

export async function runSuite(o: SuiteOptions = {}): Promise<SuiteReport> {
  const T0 = performance.now();
  const sr = o.sampleRate ?? 48000;
  const log = o.onProgress ?? (() => {});
  const images: Record<string, string> = {};
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const wantImages = o.images !== false;
  const detail = new Set<SoundId>(o.detail ?? ['gunHeavy', 'explosionHuge', 'missileLaunch', 'sonarPing', 'underwaterBoom', 'torpedoLaunch', 'victory']);

  // ── 1. every SFX
  const sounds: Row[] = [];
  const bufs = new Map<SoundId, AudioBuffer>();
  for (const id of SOUND_IDS) {
    log(`sound ${id}`);
    const { buf, ms, scheduled } = await renderSound(id, { sr });
    const st = bufferStats(buf);
    const issues = baseChecks(st);
    const e = EXPECT[id];
    if (st.activeDur < e.dur[0] || st.activeDur > e.dur[1]) issues.push(`duration ${fmt(st.activeDur, 2)} ∉ [${e.dur.join(', ')}]`);
    if (st.maxShortRmsDb < e.loud[0] || st.maxShortRmsDb > e.loud[1]) issues.push(`loudness ${fmt(st.maxShortRmsDb)} ∉ [${e.loud.join(', ')}]`);
    if (scheduled <= 0) issues.push('not scheduled');
    sounds.push(row(id, st, ms, issues, undefined, scheduled));
    bufs.set(id, buf);
  }

  // ── 2. randomisation: two plays of the same sound differ
  {
    const a = await renderSound('explosionMedium', { sr, seconds: 3, seed: 1 });
    const b = await renderSound('explosionMedium', { sr, seconds: 3, seed: 2 });
    const da = a.buf.getChannelData(0);
    const db2 = b.buf.getChannelData(0);
    let diff = 0;
    let ref = 0;
    for (let i = 0; i < da.length; i++) {
      diff += (da[i] - db2[i]) ** 2;
      ref += da[i] ** 2;
    }
    const rel = Math.sqrt(diff / Math.max(1e-12, ref));
    check('per-play randomisation', rel > 0.3, `relative difference between two seeds = ${fmt(rel, 2)}`);
  }

  // ── 3. spatialisation
  {
    const L = bufferStats((await renderSound('gunMedium', { sr, seconds: 3, x: -60 })).buf);
    const R = bufferStats((await renderSound('gunMedium', { sr, seconds: 3, x: 60 })).buf);
    const C = bufferStats((await renderSound('gunMedium', { sr, seconds: 3, x: 0 })).buf);
    const far = bufferStats((await renderSound('gunMedium', { sr, seconds: 3, x: 330 })).buf);
    const uw = bufferStats((await renderSound('gunMedium', { sr, seconds: 3, x: 0, y: -10 })).buf);
    check('pan left', L.balanceDb > 3, `L−R balance ${fmt(L.balanceDb)} dB at x = −60`);
    check('pan right', R.balanceDb < -3, `L−R balance ${fmt(R.balanceDb)} dB at x = +60`);
    check('centred', Math.abs(C.balanceDb) < 1.5, `L−R balance ${fmt(C.balanceDb)} dB at x = 0`);
    check('distance attenuation', C.maxShortRmsDb - far.maxShortRmsDb > 6, `${fmt(C.maxShortRmsDb - far.maxShortRmsDb)} dB quieter 2.75 view widths away`);
    check('distance air absorption', far.centroid < C.centroid * 0.8, `centroid ${Math.round(C.centroid)} → ${Math.round(far.centroid)} Hz`);
    check('underwater muffling', uw.centroid < C.centroid * 0.6, `centroid ${Math.round(C.centroid)} → ${Math.round(uw.centroid)} Hz below the surface`);
  }

  // ── 4. gain staging probe: −20 dBFS and −3 dBFS sines through the sfx bus
  {
    for (const amp of [0.1, 0.7, 3]) {
      const ctx = newCtx(1, sr);
      const core = setup(ctx, 5);
      const osc = ctx.createOscillator();
      osc.frequency.value = 1000;
      const g = ctx.createGain();
      g.gain.value = amp;
      osc.connect(g);
      g.connect(core.mixer.sfx);
      osc.start(0);
      const st = bufferStats((await render(ctx)).buf);
      const inDb = 20 * Math.log10(amp / Math.SQRT2);
      check(`gain staging ${fmt(20 * Math.log10(amp))} dBFS sine`, st.peak <= LIMIT_CEILING && st.nonFinite === 0, `in RMS ${fmt(inDb)} dB → out RMS ${fmt(st.rmsDb)} dB, peak ${fmt(st.peak, 3)}`);
    }
  }

  // ── 4b. streamed-music bus (result tracks): unity below the limiter knee, no compressor, music volume and
  //        mute apply, peak-safe when overdriven
  {
    const probe = async (amp: number, music: number, muted: boolean) => {
      const ctx = newCtx(0.5, sr);
      const core = setup(ctx, 5);
      core.mixer.setVolumes({ master: 1, music, sfx: 1, muted }, true);
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      const g = ctx.createGain();
      g.gain.value = amp;
      osc.connect(g);
      g.connect(core.mixer.stream);
      osc.start(0);
      return bufferStats((await render(ctx)).buf);
    };
    const unity = await probe(0.5, 1, false);
    const half = await probe(0.5, 0.5, false);
    const hot = await probe(3, 1, false);
    const muted = await probe(0.5, 1, true);
    check(
      'stream bus (result tracks)',
      Math.abs(unity.peak - 0.5) < 0.02 && Math.abs(half.peak - 0.125) < 0.01 && hot.peak <= LIMIT_CEILING && hot.nonFinite === 0 && muted.peak < 1e-4,
      `0.5 sine → peak ${fmt(unity.peak, 3)} · music 50 % → ${fmt(half.peak, 3)} · +9.5 dBFS → ${fmt(hot.peak, 3)} · muted → ${muted.peak.toExponential(1)}`,
    );
  }

  // ── 5. music at three intensities
  const music: Row[] = [];
  const musicBufs: AudioBuffer[] = [];
  let prevRms = -Infinity;
  for (const I of [0, 0.5, 1]) {
    log(`music ${I}`);
    const { buf, ms, stats } = await renderMusic(I, 20, sr);
    const st = bufferStats(buf);
    const issues = baseChecks(st);
    const [lo, hi] = MUSIC_EXPECT[String(I)];
    if (st.rmsDb < lo || st.rmsDb > hi) issues.push(`RMS ${fmt(st.rmsDb)} ∉ [${lo}, ${hi}]`);
    if (st.longestGap > 1) issues.push(`dropout ${fmt(st.longestGap, 2)} s`);
    if (st.activeDur < 19) issues.push(`active ${fmt(st.activeDur)} s`);
    if (st.rmsDb <= prevRms) issues.push('not louder than the lower intensity');
    const n = stats.notes;
    if (I === 0 && (n.perc > 0 || n.brass > 0 || n.strings > 0)) issues.push('battle layers active at intensity 0 (menu must be calm only)');
    if (I === 0 && (n.pad === 0 || n.calm === 0)) issues.push('calm layers missing at intensity 0');
    if (I === 1 && (n.perc === 0 || n.brass === 0 || n.strings === 0)) issues.push('battle layers missing at intensity 1');
    prevRms = st.rmsDb;
    music.push(row(`music ${I}`, st, ms, issues, { ...n, mode: stats.mode, prog: stats.progression, rt: +(ms / 20000).toFixed(3) }));
    musicBufs.push(buf);
  }
  // the progression must not loop obviously: collect the chord sequence of a long run
  {
    const ctx = newCtx(1, sr);
    const core = setup(ctx, 31337);
    core.music.setIntensity(0.8, true);
    const seen = new Set<string>();
    let phrases = 0;
    let lastPhrase = -1;
    for (let t = 0.5; t < 240; t += 0.5) {
      core.music.scheduleUntil(t);
      const s = core.music.stats();
      if (s.phrase !== lastPhrase) {
        lastPhrase = s.phrase;
        phrases++;
        seen.add(s.progression);
      }
    }
    check('progression variety', seen.size >= Math.min(8, phrases * 0.5), `${seen.size} distinct progressions in ${phrases} phrases (4 min of score)`);
  }

  // ── 6. ambience presets
  const ambience: Row[] = [];
  const ambBufs = new Map<EnvPresetId, AudioBuffer>();
  for (const p of ENV_PRESETS) {
    log(`ambience ${p}`);
    const { buf, ms } = await renderAmbience(p, 12, sr);
    const st = bufferStats(buf);
    const issues = baseChecks(st);
    const [lo, hi] = AMB_EXPECT[p];
    if (st.rmsDb < lo || st.rmsDb > hi) issues.push(`RMS ${fmt(st.rmsDb)} ∉ [${lo}, ${hi}]`);
    if (st.longestGap > 0.2) issues.push(`dropout ${fmt(st.longestGap, 2)} s`);
    ambience.push(row(p, st, ms, issues, { rt: +(ms / 12000).toFixed(3) }));
    ambBufs.set(p, buf);
  }
  {
    const storm = ambience.find((r) => r.name === 'storm')!.stats.rmsDb;
    const night = ambience.find((r) => r.name === 'night')!.stats.rmsDb;
    check('storm louder than night', storm - night > 6, `storm ${fmt(storm)} dB vs night ${fmt(night)} dB`);
  }
  // crossfade: switching preset mid-render has no gap and no jump
  {
    const ctx = newCtx(10, sr);
    const core = setup(ctx, 4);
    core.ambience.set('noon', 0.05);
    core.tick(0, 0, 10);
    ctx.suspend(4).then(() => {
      core.ambience.set('storm', 3);
      core.tick(ctx.currentTime, 0, 6);
      void ctx.resume();
    });
    const st = bufferStats((await render(ctx)).buf);
    const issues = baseChecks(st);
    check('ambience crossfade', issues.length === 0 && st.longestGap < 0.05, issues.join('; ') || `no dropout (longest gap ${fmt(st.longestGap, 2)} s)`);
  }

  // ── 7. barrage: full battle mix with time passing (caps, stealing, cleanup, limiter)
  log('barrage');
  const caps: Partial<Record<Category, number>> = {};
  let maxActive = 0;
  const r = mulberry32(2024);
  const events: { t: number; fn: (c: AudioCore) => void }[] = [];
  const boomIds: SoundId[] = ['explosionSmall', 'explosionMedium', 'explosionLarge', 'explosionHuge', 'underwaterBoom'];
  const gunIds: SoundId[] = ['gunSmall', 'gunMedium', 'gunHeavy', 'autocannon', 'missileLaunch', 'samLaunch', 'torpedoLaunch', 'bombDrop', 'hitMetal', 'splash'];
  // 30 explosions in 0.6 s, then a sustained ~70 events/s fight
  for (let i = 0; i < 30; i++) {
    const id = pick(r, boomIds);
    const x = range(r, -70, 70);
    events.push({ t: 0.2 + i * 0.02, fn: (c) => c.voices.play(id, x, id === 'underwaterBoom' ? -10 : range(r, -1, 15), 1) });
  }
  for (let t = 1; t < 6; t += 0.1) {
    const n = 5 + Math.floor(r() * 5);
    for (let k = 0; k < n; k++) {
      const id = r() < 0.4 ? pick(r, boomIds) : pick(r, gunIds);
      const x = range(r, -150, 150);
      const tt = t + r() * 0.1;
      events.push({ t: tt, fn: (c) => c.voices.play(id, x, id === 'underwaterBoom' || id === 'torpedoLaunch' ? -9 : range(r, 0, 20), range(r, 0.6, 1)) });
    }
  }
  const tl = await renderTimeline(
    12,
    sr,
    8,
    (c) => {
      c.music.setIntensity(1, true);
      c.ambience.set('storm', 0.05);
      c.drone.set(0.8);
    },
    events,
    (c) => {
      const snap = c.voices.snapshot();
      maxActive = Math.max(maxActive, snap.active);
      for (const [cat, v] of Object.entries(snap.byCat) as [Category, number][]) caps[cat] = Math.max(caps[cat] ?? 0, v);
    },
  );
  const bst = bufferStats(tl.buf);
  const bIssues = baseChecks(bst);
  check('barrage: limiter ceiling', bst.peak <= LIMIT_CEILING && bst.overCeiling === 0, `peak ${fmt(bst.peak, 4)} (${fmt(bst.peakDb, 2)} dBFS), ${bst.overCeiling} samples over 0.98`);
  check('barrage: finite / DC', bIssues.length === 0, bIssues.join('; ') || `no NaN, DC ${fmt(bst.dc, 5)}`);
  check('barrage: global voice cap', maxActive <= GLOBAL_CAP, `max ${maxActive} simultaneous voices (cap ${GLOBAL_CAP})`);
  const capIssues = (Object.entries(caps) as [Category, number][]).filter(([cat, v]) => v > CATEGORY_CAPS[cat]);
  check('barrage: category caps', capIssues.length === 0, (Object.entries(caps) as [Category, number][]).map(([c, v]) => `${c} ${v}/${CATEGORY_CAPS[c]}`).join(', '));
  const vs = tl.core.voices.stats;
  check('barrage: voice management', vs.played > 0 && vs.gated + vs.dropped + vs.stolen > 0, `played ${vs.played}, gated ${vs.gated}, dropped ${vs.dropped}, stolen ${vs.stolen}, culled ${vs.culled} of ${events.length} requests`);
  tl.core.voices.sweep(tl.ctx.currentTime);
  check('barrage: cleanup', tl.core.voices.activeCount(tl.ctx.currentTime) === 0, `${tl.core.voices.activeCount(tl.ctx.currentTime)} voices left after all ended`);
  check('barrage: render speed', tl.ms / 12000 < 0.9, `${fmt(tl.ms)} ms for 12 s of the extreme mix (${fmt((tl.ms / 12000) * 100)} % of one core)`);

  // ── 7b. CPU budget of realistic mixes, rendered with the real-time lookahead (tick every 100 ms), so the
  // number of live nodes matches what the audio thread sees in the game (offline ≈ real-time render cost).
  log('cpu');
  const battleEvents = (rate: number, seconds: number, seed: number) => {
    const rr = mulberry32(seed);
    const mix: [SoundId, number][] = [
      ['gunSmall', 3], ['gunMedium', 2], ['gunHeavy', 1], ['autocannon', 2], ['missileLaunch', 0.6], ['samLaunch', 0.6],
      ['explosionSmall', 2], ['explosionMedium', 1.5], ['explosionLarge', 0.6], ['explosionHuge', 0.15], ['splash', 2],
      ['hitMetal', 2], ['torpedoLaunch', 0.3], ['underwaterBoom', 0.4], ['bombDrop', 0.3], ['sonarPing', 0.1],
    ];
    const total = mix.reduce((a, [, w]) => a + w, 0);
    const ev: { t: number; fn: (c: AudioCore) => void }[] = [];
    for (let t = 0.3; t < seconds - 0.5; t += -Math.log(1 - rr()) / rate) {
      let u = rr() * total;
      let id: SoundId = mix[0][0];
      for (const [k, w] of mix) if ((u -= w) <= 0) {
        id = k;
        break;
      }
      const x = range(rr, -140, 140);
      const y = id === 'underwaterBoom' || id === 'torpedoLaunch' || id === 'sonarPing' ? -8 : range(rr, 0, 12);
      const g = range(rr, 0.6, 1);
      ev.push({ t, fn: (c) => c.voices.play(id, x, y, g) });
    }
    return ev;
  };
  const cpu = async (label: string, seconds: number, prep: (c: AudioCore) => void, ev: { t: number; fn: (c: AudioCore) => void }[], budget: number) => {
    // best of two renders: the wall-clock figure is sensitive to other processes on the machine, so the
    // budgets are generous regression guards (a leak of live nodes would blow far past them)
    let peakVoices = 0;
    let res: Awaited<ReturnType<typeof renderTimeline>> | null = null;
    let load = Infinity;
    for (let k = 0; k < 2; k++) {
      const r1 = await renderTimeline(seconds, sr, 21, prep, ev, (c) => {
        peakVoices = Math.max(peakVoices, c.voices.snapshot().active);
      });
      if (r1.ms / (seconds * 1000) < load) {
        load = r1.ms / (seconds * 1000);
        res = r1;
      }
    }
    if (!res) throw new Error('no render');
    const st = bufferStats(res.buf);
    const issues = baseChecks(st);
    const caps = res.core.voices.limits().global;
    check(
      `cpu: ${label}`,
      load < budget && issues.length === 0 && peakVoices <= caps,
      `${fmt(load * 100)} % of one core (budget ${Math.round(budget * 100)} %), peak ${peakVoices}/${caps} voices, out peak ${fmt(st.peakDb, 1)} dBFS${issues.length ? ' · ' + issues.join('; ') : ''}`,
    );
    return load;
  };
  const cpuMenu = await cpu('menu (music 0 + calm sea)', 10, (c) => {
    c.music.setIntensity(0, true);
    c.ambience.set('golden', 0.05);
  }, [], 0.25);
  const cpuBattle = await cpu('battle (music .8, storm, 15 SFX/s)', 10, (c) => {
    c.music.setIntensity(0.8, true);
    c.ambience.set('storm', 0.05);
    c.drone.set(0.5);
  }, battleEvents(15, 10, 99), 0.6);
  const cpuLite = await cpu('battle, lite caps (30 SFX/s)', 10, (c) => {
    c.voices.setCapScale(0.65);
    c.music.setIntensity(1, true);
    c.ambience.set('overcast', 0.05);
    c.drone.set(0.5);
  }, battleEvents(30, 10, 7), 0.6);
  const perf = { menu: cpuMenu, battle: cpuBattle, lite: cpuLite, barrage: tl.ms / 12000 };

  // ── 8. images
  if (wantImages) {
    log('images');
    // contact sheet of every sound
    const cols = 4;
    const tw = 400;
    const th = 220;
    const rows = Math.ceil(SOUND_IDS.length / cols);
    const [sheet, sg] = canvas(cols * tw, rows * th);
    SOUND_IDS.forEach((id, i) => {
      const buf = bufs.get(id)!;
      const st = sounds[i].stats;
      const secs = Math.min(buf.duration, Math.max(0.4, st.onset + st.activeDur + 0.15));
      drawAnalysis(sg, buf, (i % cols) * tw + 2, Math.floor(i / cols) * th + 2, tw - 4, th - 4, {
        title: `${id}${sounds[i].ok ? '' : '  ✗'}`,
        subtitle: `${fmt(st.peakDb)} dBFS · ${fmt(st.maxShortRmsDb)} dB · ${fmt(st.activeDur, 2)} s`,
        seconds: secs,
        compact: true,
      });
    });
    images['audio-sheet'] = sheet.toDataURL('image/png');
    for (const id of detail) {
      const buf = bufs.get(id);
      if (!buf) continue;
      const st = sounds.find((s) => s.name === id)!.stats;
      const [c, g] = canvas(1100, 460);
      drawAnalysis(g, buf, 0, 0, 1100, 460, { title: `${id} — ${SOUNDS[id].cat}`, subtitle: subtitle(st), seconds: Math.min(buf.duration, st.onset + st.activeDur + 0.3) });
      images[`audio-${id}`] = c.toDataURL('image/png');
    }
    {
      const [c, g] = canvas(1200, 3 * 330);
      musicBufs.forEach((buf, i) => {
        const st = music[i].stats;
        drawAnalysis(g, buf, 0, i * 330, 1200, 326, { title: `score — intensity ${[0, 0.5, 1][i]}`, subtitle: `${subtitle(st)} · ${String(music[i].extra?.prog ?? '')}` });
      });
      images['audio-music'] = c.toDataURL('image/png');
    }
    {
      const [c, g] = canvas(1200, 4 * 250);
      ENV_PRESETS.forEach((p, i) => {
        const buf = ambBufs.get(p)!;
        drawAnalysis(g, buf, (i % 2) * 600 + 2, Math.floor(i / 2) * 250 + 2, 596, 246, { title: `ambience — ${p}`, subtitle: subtitle(ambience[i].stats), compact: true });
      });
      images['audio-ambience'] = c.toDataURL('image/png');
    }
    {
      const [c, g] = canvas(1200, 420);
      drawAnalysis(g, tl.buf, 0, 0, 1200, 420, { title: 'barrage — music 1.0 + storm + 30 explosions + ~70 SFX/s', subtitle: subtitle(bst) });
      images['audio-barrage'] = c.toDataURL('image/png');
    }
  }

  const ok = sounds.every((s) => s.ok) && music.every((s) => s.ok) && ambience.every((s) => s.ok) && checks.every((c) => c.ok);
  return { sampleRate: sr, sounds, music, ambience, checks, images, ok, totalMs: performance.now() - T0, perf };
}
