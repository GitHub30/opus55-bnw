/**
 * Audio sandbox: every sound, music intensity, ambience, mix (bound to the settings store), stress
 * buttons, live output meters, and the offline verification suite (window.__audioTest for
 * scripts/audiotest.ts). The AudioContext is only created on the first user gesture.
 */
import { applyTheme, settings } from '../src/app/settings';
import type { ThemePref } from '../src/app/contracts';
import { ENV_PRESETS, type EnvPresetId } from '../src/game/ids';
import { createAudio, SOUND_IDS, type SoundId } from '../src/audio';
import { layerGains } from '../src/audio/music';
import { runSuite, type SuiteReport, type SuiteOptions } from '../src/audio/testsuite';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

applyTheme();
const audio = createAudio(settings);

// ───────────────────────────────────────────────────────────── sound buttons

const GROUPS: { title: string; ids: SoundId[] }[] = [
  { title: 'Weapons', ids: ['gunSmall', 'gunMedium', 'gunHeavy', 'autocannon', 'missileLaunch', 'samLaunch', 'torpedoLaunch', 'bombDrop'] },
  { title: 'Impacts & water', ids: ['explosionSmall', 'explosionMedium', 'explosionLarge', 'explosionHuge', 'hitMetal', 'splash', 'underwaterBoom', 'sonarPing'] },
  { title: 'Interface & alerts', ids: ['uiClick', 'uiHover', 'uiDenied', 'uiBuild', 'uiUpgrade', 'alarm'] },
  { title: 'Result stingers (procedural fallback of the result tracks)', ids: ['victory', 'defeat'] },
];
const LABELS: Record<SoundId, string> = {
  gunSmall: 'Light gun',
  gunMedium: 'Medium gun',
  gunHeavy: 'Heavy gun',
  autocannon: 'Autocannon',
  missileLaunch: 'Missile launch',
  samLaunch: 'SAM launch',
  torpedoLaunch: 'Torpedo launch',
  bombDrop: 'Bomb whistle',
  explosionSmall: 'Explosion S',
  explosionMedium: 'Explosion M',
  explosionLarge: 'Explosion L',
  explosionHuge: 'Explosion XL',
  splash: 'Splash',
  underwaterBoom: 'Underwater blast',
  sonarPing: 'Sonar ping',
  hitMetal: 'Armour hit',
  uiClick: 'Click',
  uiHover: 'Hover',
  uiDenied: 'Denied',
  uiBuild: 'Build',
  uiUpgrade: 'Upgrade',
  alarm: 'Alarm',
  victory: 'Victory',
  defeat: 'Defeat',
};
/** Keyboard shortcuts for quick auditioning (1–9, 0 then letters). */
const KEYS = '1234567890qwertyuiopasdf';
const keyOf = new Map<string, SoundId>();

const groupsEl = $('groups');
const buttons = new Map<SoundId, HTMLButtonElement>();
let k = 0;
for (const g of GROUPS) {
  const h = document.createElement('h3');
  h.textContent = g.title;
  const wrap = document.createElement('div');
  wrap.className = 'btns';
  for (const id of g.ids) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'snd';
    const key = KEYS[k++];
    if (key) keyOf.set(key, id);
    b.innerHTML = `<b></b><code></code>${key ? `<span class="kbd" aria-hidden="true">${key.toUpperCase()}</span>` : ''}`;
    (b.querySelector('b') as HTMLElement).textContent = LABELS[id];
    (b.querySelector('code') as HTMLElement).textContent = id;
    if (key) b.setAttribute('aria-keyshortcuts', key.toUpperCase());
    b.addEventListener('click', () => trigger(id));
    wrap.append(b);
    buttons.set(id, b);
  }
  groupsEl.append(h, wrap);
}
// the hover sound is auditioned on hover of the interface group, like in the HUD
buttons.get('uiHover')?.addEventListener('pointerenter', () => audio.play('uiHover'));

function pos(): { x: number; y: number; gain: number } {
  const vw = +$<HTMLInputElement>('vw').value;
  const x = $<HTMLInputElement>('rand').checked ? (Math.random() - 0.5) * vw : +$<HTMLInputElement>('px').value;
  return { x, y: +$<HTMLSelectElement>('depth').value, gain: +$<HTMLInputElement>('pgain').value };
}

function trigger(id: SoundId): void {
  audio.unlock();
  const p = pos();
  const before = audio.debug().voices?.played ?? 0;
  // play('victory' | 'defeat') starts the recorded result track (card below); these buttons audition the stinger
  if (id === 'victory' || id === 'defeat') audio.playStinger(id);
  else audio.play(id, p.x, p.y, p.gain);
  const played = (audio.debug().voices?.played ?? 0) > before;
  const b = buttons.get(id);
  if (b) {
    b.classList.remove('flash', 'dropped');
    void b.offsetWidth;
    b.classList.add(played ? 'flash' : 'dropped');
    setTimeout(() => b.classList.remove('flash', 'dropped'), 260);
  }
}

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  const t = e.target as HTMLElement;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
  const id = keyOf.get(e.key.toLowerCase());
  if (id) trigger(id);
});

// ───────────────────────────────────────────────────────────── stress scenarios

function schedule(list: [number, SoundId, number, number, number?][]): void {
  audio.unlock();
  for (const [dt, id, x, y, g] of list) setTimeout(() => audio.play(id, x, y, g ?? 1), dt * 1000);
}
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
$('st-boom').addEventListener('click', () => {
  const sizes: SoundId[] = ['explosionSmall', 'explosionMedium', 'explosionLarge', 'explosionHuge'];
  schedule(Array.from({ length: 30 }, (_, i) => [i * 0.02, sizes[Math.floor(Math.random() * 4)], rnd(-80, 80), rnd(0, 18)] as [number, SoundId, number, number]));
});
$('st-broad').addEventListener('click', () => {
  const l: [number, SoundId, number, number, number?][] = [];
  for (let i = 0; i < 9; i++) l.push([i * 0.11 + rnd(0, 0.04), 'gunHeavy', rnd(-60, -20), 3]);
  for (let i = 0; i < 8; i++) l.push([0.3 + i * 0.09, 'gunMedium', rnd(-40, 40), 2]);
  for (let i = 0; i < 6; i++) l.push([1.6 + i * 0.15, 'splash', rnd(20, 90), 0, 0.95]);
  for (let i = 0; i < 4; i++) l.push([1.9 + i * 0.25, 'explosionLarge', rnd(30, 90), 2]);
  schedule(l);
});
$('st-raid').addEventListener('click', () => {
  audio.setEngineLevel(1);
  $<HTMLInputElement>('eng').value = '1';
  $('eng-o').textContent = '1.00';
  const l: [number, SoundId, number, number, number?][] = [];
  for (let i = 0; i < 4; i++) l.push([i * 0.35, 'bombDrop', rnd(-30, 30), 30]);
  for (let i = 0; i < 6; i++) l.push([0.2 + i * 0.3, 'autocannon', rnd(-50, 50), 2]);
  for (let i = 0; i < 4; i++) l.push([1.9 + i * 0.35, 'explosionLarge', rnd(-40, 40), 1]);
  for (let i = 0; i < 4; i++) l.push([2.0 + i * 0.3, 'splash', rnd(-50, 50), 0, 0.9]);
  l.push([1.0, 'samLaunch', -20, 4], [1.4, 'samLaunch', 10, 4], [2.6, 'explosionMedium', 0, 24]);
  schedule(l);
});
$('st-sub').addEventListener('click', () => {
  schedule([
    [0, 'sonarPing', 0, -8],
    [0.8, 'torpedoLaunch', -40, -11],
    [1.3, 'torpedoLaunch', 35, -12],
    [3.2, 'underwaterBoom', 20, -12],
    [3.9, 'underwaterBoom', -30, -9],
    [4.5, 'sonarPing', 0, -8],
  ]);
});

// ───────────────────────────────────────────────────────────── position / listener

function bindRange(id: string, fmt: (v: number) => string, onInput: (v: number) => void): HTMLInputElement {
  const el = $<HTMLInputElement>(id);
  const out = $(`${id}-o`);
  const upd = () => {
    out.textContent = fmt(+el.value);
    onInput(+el.value);
  };
  el.addEventListener('input', upd);
  upd();
  return el;
}
bindRange('px', (v) => v.toFixed(0), () => {});
bindRange('pgain', (v) => v.toFixed(2), () => {});
bindRange('vw', (v) => v.toFixed(0), (v) => audio.setListener(0, v));

// ───────────────────────────────────────────────────────────── music

let musicOn = false;
const mi = bindRange('mi', (v) => v.toFixed(2), (v) => {
  if (musicOn) audio.setMusic(v);
});
$('mstart').addEventListener('click', () => {
  audio.unlock();
  musicOn = true;
  audio.setMusic(+mi.value);
  $('mstart').setAttribute('aria-pressed', 'true');
});
$('mstop').addEventListener('click', () => {
  musicOn = false;
  audio.setMusic(null);
  $('mstart').setAttribute('aria-pressed', 'false');
});
const layersEl = $('layers');
const layerBars = new Map<string, HTMLElement>();
for (const l of Object.keys(layerGains(0))) {
  const name = document.createElement('span');
  name.textContent = l;
  const bar = document.createElement('div');
  bar.className = 'bar';
  const i = document.createElement('i');
  bar.append(i);
  layersEl.append(name, bar);
  layerBars.set(l, i);
}

// ───────────────────────────────────────────────────────────── result tracks

$('rt-win').addEventListener('click', () => {
  audio.unlock();
  audio.play('victory');
});
$('rt-lose').addEventListener('click', () => {
  audio.unlock();
  audio.play('defeat');
});
$('rt-stop').addEventListener('click', () => audio.stopResultTrack());
$('rt-prep').addEventListener('click', () => {
  audio.unlock();
  audio.prepareResultTracks();
});
let streamTd: Float32Array<ArrayBuffer> | null = null;
function drawResultTracks(dbg: ReturnType<typeof audio.debug>): void {
  const r = dbg.resultTrack;
  const an = audio.analyser('stream');
  let rms = 0;
  if (an) {
    if (!streamTd || streamTd.length !== an.fftSize) streamTd = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(streamTd);
    let sq = 0;
    for (const v of streamTd) sq += v * v;
    rms = Math.sqrt(sq / streamTd.length);
  }
  const t = (x: number) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
  const kv: [string, string][] = [
    ['support', r.supported ? 'AAC ok' : 'no AAC — stinger only'],
    ['active', r.active ?? '—'],
    ['score', dbg.musicHeld ? 'held silent' : 'free'],
    ['stream rms', rms > 1e-6 ? `${(20 * Math.log10(rms)).toFixed(1)} dBFS` : '−∞'],
    ['stingers', String(r.stingers)],
  ];
  for (const k of ['victory', 'defeat'] as const) {
    const i = r.tracks[k];
    kv.push([k, i.state === 'none' ? 'not loaded' : `${i.state} · ${t(i.currentTime)} / ${t(i.duration)} · ready ${i.readyState} · gain ${i.gain.toFixed(2)}${i.error ? ` · error ${i.error}` : ''}`]);
  }
  const el = $('rtstats');
  el.replaceChildren();
  for (const [a, b] of kv) {
    const s1 = document.createElement('span');
    s1.textContent = a;
    const s2 = document.createElement('span');
    s2.textContent = b;
    el.append(s1, s2);
  }
}

// ───────────────────────────────────────────────────────────── ambience + engine

const ambEl = $('amb');
let ambience: EnvPresetId | null = null;
for (const p of [null, ...ENV_PRESETS] as (EnvPresetId | null)[]) {
  const lab = document.createElement('label');
  lab.className = 'chip';
  const inp = document.createElement('input');
  inp.type = 'radio';
  inp.name = 'amb';
  inp.value = p ?? '';
  inp.checked = p === null;
  inp.addEventListener('change', () => {
    audio.unlock();
    ambience = p;
    audio.setAmbience(p);
  });
  lab.append(inp, document.createTextNode(p ?? 'off'));
  ambEl.append(lab);
}
bindRange('eng', (v) => v.toFixed(2), (v) => audio.setEngineLevel(v));

// ───────────────────────────────────────────────────────────── mix (settings store)

const VOL: [string, 'masterVolume' | 'musicVolume' | 'sfxVolume'][] = [
  ['vm', 'masterVolume'],
  ['vmu', 'musicVolume'],
  ['vs', 'sfxVolume'],
];
for (const [id, key] of VOL) {
  const el = $<HTMLInputElement>(id);
  el.value = String(settings.get()[key]);
  $(`${id}-o`).textContent = `${Math.round(settings.get()[key] * 100)}%`;
  el.addEventListener('input', () => settings.set({ [key]: +el.value }));
}
const muteBtn = $('mute');
const themeBtn = $('theme');
function syncSettings(): void {
  const s = settings.get();
  for (const [id, key] of VOL) {
    const el = $<HTMLInputElement>(id);
    if (+el.value !== s[key]) el.value = String(s[key]);
    $(`${id}-o`).textContent = `${Math.round(s[key] * 100)}%`;
  }
  muteBtn.setAttribute('aria-pressed', String(s.muted));
  muteBtn.textContent = s.muted ? 'Unmute' : 'Mute';
  themeBtn.textContent = `Theme: ${s.theme}`;
}
settings.subscribe(syncSettings);
syncSettings();
muteBtn.addEventListener('click', () => settings.set({ muted: !settings.get().muted }));
themeBtn.addEventListener('click', () => {
  const order: ThemePref[] = ['system', 'light', 'dark'];
  settings.set({ theme: order[(order.indexOf(settings.get().theme) + 1) % 3] });
});

// ───────────────────────────────────────────────────────────── lifecycle buttons

let suspended = false;
$('unlock').addEventListener('click', () => audio.unlock());
$('suspend').addEventListener('click', () => {
  suspended = !suspended;
  audio.suspend(suspended);
  $('suspend').setAttribute('aria-pressed', String(suspended));
  $('suspend').textContent = suspended ? 'Resume' : 'Suspend';
});

// ───────────────────────────────────────────────────────────── meters (≈30 fps)

const scope = $<HTMLCanvasElement>('scope');
const sg = scope.getContext('2d') as CanvasRenderingContext2D;
let td: Float32Array<ArrayBuffer> | null = null;
let fd: Float32Array<ArrayBuffer> | null = null;
let peakHold = 0;
let lastUi = 0;
function css(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#2dd4bf';
}
function drawMeters(now: number): void {
  requestAnimationFrame(drawMeters);
  if (now - lastUi < 33) return;
  lastUi = now;
  const dbg = audio.debug();
  drawResultTracks(dbg);
  const status = $('status');
  status.dataset.state = dbg.state;
  $('state').textContent =
    dbg.state === 'none' ? 'Audio locked — press any button' : `${dbg.state} · ${(dbg.sampleRate / 1000).toFixed(1)} kHz · ${(dbg.baseLatency * 1000).toFixed(0)} ms`;
  $('unlock').hidden = dbg.state !== 'none';
  // engine panel
  const ekv: [string, string][] = [
    ['context', dbg.state],
    ['sample rate', dbg.sampleRate ? `${dbg.sampleRate} Hz` : '—'],
    ['latency', dbg.baseLatency ? `${(dbg.baseLatency * 1000).toFixed(1)} ms` : '—'],
    ['clock', `${dbg.time.toFixed(2)} s`],
    ['profile', `${dbg.profile} · ${dbg.voiceCap} voices`],
    ['noise bank', `${(dbg.noiseBytes / 1048576).toFixed(1)} MB`],
    ['aircraft', dbg.droneActive ? 'drone on' : 'off'],
  ];
  const est = $('estats');
  est.replaceChildren();
  for (const [a, b] of ekv) {
    const s1 = document.createElement('span');
    s1.textContent = a;
    const s2 = document.createElement('span');
    s2.textContent = b;
    est.append(s1, s2);
  }
  const w = (scope.width = Math.round(scope.clientWidth * Math.min(2, devicePixelRatio || 1)));
  const h = (scope.height = Math.round(scope.clientHeight * Math.min(2, devicePixelRatio || 1)));
  sg.clearRect(0, 0, w, h);
  const an = audio.analyser();
  const accent = css('--sw-accent');
  const accent2 = css('--sw-accent-2');
  sg.strokeStyle = css('--sw-border');
  sg.beginPath();
  sg.moveTo(0, h / 2);
  sg.lineTo(w, h / 2);
  sg.stroke();
  if (!an) {
    sg.fillStyle = css('--sw-text-faint');
    sg.font = `${Math.round(13 * (h / 150))}px system-ui, sans-serif`;
    sg.textAlign = 'center';
    sg.fillText('Output meters start when audio is enabled', w / 2, h / 2 - 10);
    $('meter').innerHTML = '<span class="muted">No AudioContext yet (created on the first gesture)</span>';
    return;
  }
  if (!td || td.length !== an.fftSize) td = new Float32Array(an.fftSize);
  if (!fd || fd.length !== an.frequencyBinCount) fd = new Float32Array(an.frequencyBinCount);
  an.getFloatTimeDomainData(td);
  an.getFloatFrequencyData(fd);
  // spectrum (log frequency) behind the scope
  const grad = sg.createLinearGradient(0, h, 0, 0);
  grad.addColorStop(0, `${accent}10`);
  grad.addColorStop(1, `${accent2}55`);
  sg.fillStyle = grad;
  const sr = dbg.sampleRate || 48000;
  const bins = fd.length;
  const cols = Math.min(240, w);
  for (let c = 0; c < cols; c++) {
    const f0 = 30 * Math.pow(20000 / 30, c / cols);
    const f1 = 30 * Math.pow(20000 / 30, (c + 1) / cols);
    let m = -140;
    for (let b = Math.floor((f0 / (sr / 2)) * bins); b <= Math.min(bins - 1, Math.ceil((f1 / (sr / 2)) * bins)); b++) m = Math.max(m, fd[b]);
    const v = Math.max(0, (m + 100) / 100);
    const x = (c / cols) * w;
    sg.fillRect(x, h - v * h, w / cols + 0.5, v * h);
  }
  // scope
  let peak = 0;
  let sq = 0;
  sg.strokeStyle = accent;
  sg.lineWidth = Math.max(1, h / 120);
  sg.beginPath();
  for (let i = 0; i < td.length; i++) {
    const v = td[i];
    peak = Math.max(peak, Math.abs(v));
    sq += v * v;
    const x = (i / (td.length - 1)) * w;
    const y = h / 2 - v * (h / 2) * 0.95;
    if (i) sg.lineTo(x, y);
    else sg.moveTo(x, y);
  }
  sg.stroke();
  peakHold = Math.max(peak, peakHold * 0.95);
  const rms = Math.sqrt(sq / td.length);
  const dB = (x: number) => (x > 1e-6 ? (20 * Math.log10(x)).toFixed(1) : '−∞');
  const v = dbg.voices;
  const cats = v ? Object.entries(v.byCat).map(([c, n]) => `${c} ${n}`).join(' · ') : '';
  $('meter').innerHTML = `<span>peak <b>${dB(peakHold)}</b> dBFS</span><span>rms <b>${dB(rms)}</b> dBFS</span><span>voices <b>${v?.active ?? 0}</b> (max ${v?.peak ?? 0})</span><span>played <b>${v?.played ?? 0}</b></span><span>gated <b>${v?.gated ?? 0}</b></span><span>dropped <b>${v?.dropped ?? 0}</b></span><span>stolen <b>${v?.stolen ?? 0}</b></span><span>culled <b>${v?.culled ?? 0}</b></span><span class="muted">${cats}</span>`;
  // music panel
  const m = dbg.music;
  if (m) {
    const gains = layerGains(m.running ? m.intensity : 0);
    for (const [l, el] of layerBars) el.style.width = `${Math.round((gains as Record<string, number>)[l] * 100)}%`;
    $('mstats').innerHTML = '';
    const kv: [string, string][] = [
      ['state', m.running ? 'playing' : 'stopped'],
      ['intensity', `${m.intensity.toFixed(2)} → ${m.target.toFixed(2)}`],
      ['mode', `D ${m.mode}`],
      ['chord', m.chord],
      ['phrase', `${m.phrase} · bar ${m.bar + 1}`],
      ['progression', m.progression],
      ['ambience', dbg.ambience ?? 'off'],
    ];
    for (const [a, b] of kv) {
      const s1 = document.createElement('span');
      s1.textContent = a;
      const s2 = document.createElement('span');
      s2.textContent = b;
      $('mstats').append(s1, s2);
    }
  }
}
requestAnimationFrame(drawMeters);
void ambience;

// ───────────────────────────────────────────────────────────── offline tests

function renderReport(r: SuiteReport): void {
  const t = $<HTMLTableElement>('ttable');
  const head = '<thead><tr><th>render</th><th>peak dBFS</th><th>loud dB</th><th>RMS dB</th><th>dur s</th><th>sched s</th><th>DC</th><th>centroid</th><th>bal dB</th><th>status</th></tr></thead>';
  const rows = [...r.sounds, ...r.music, ...r.ambience]
    .map((x) => {
      const s = x.stats;
      return `<tr><td>${x.name}</td><td>${s.peakDb.toFixed(1)}</td><td>${s.maxShortRmsDb.toFixed(1)}</td><td>${s.rmsDb.toFixed(1)}</td><td>${s.activeDur.toFixed(2)}</td><td>${x.scheduled !== undefined ? x.scheduled.toFixed(2) : '—'}</td><td>${s.dc.toExponential(1)}</td><td>${Math.round(s.centroid)}</td><td>${s.balanceDb.toFixed(1)}</td>${x.ok ? '<td class="ok">✓</td>' : `<td class="bad">${x.issues.join('; ')}</td>`}</tr>`;
    })
    .join('');
  const checks = r.checks.map((c) => `<tr><td>${c.name}</td><td colspan="8" style="text-align:left;white-space:normal">${c.detail}</td>${c.ok ? '<td class="ok">✓</td>' : '<td class="bad">✗</td>'}</tr>`).join('');
  t.innerHTML = `${head}<tbody>${rows}${checks}</tbody>`;
  $('twrap').hidden = false;
  if (r.images['audio-sheet']) {
    const img = $<HTMLImageElement>('sheet');
    img.src = r.images['audio-sheet'];
    img.style.display = 'block';
  }
}
$('runtests').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('runtests');
  btn.disabled = true;
  const prog = $('tprog');
  try {
    const r = await runSuite({ onProgress: (m) => (prog.textContent = `rendering ${m}…`) });
    prog.textContent = `${r.ok ? 'all checks passed' : 'some checks FAILED'} · ${(r.totalMs / 1000).toFixed(1)} s`;
    renderReport(r);
  } catch (err) {
    prog.textContent = `error: ${(err as Error).message}`;
    console.error(err);
  } finally {
    btn.disabled = false;
  }
});

declare global {
  interface Window {
    __ready?: boolean;
    __audioTest?: { run(o?: SuiteOptions): Promise<SuiteReport>; sounds: readonly SoundId[] };
    __audio?: typeof audio;
  }
}
window.__audioTest = { run: (o) => runSuite(o), sounds: SOUND_IDS };
window.__audio = audio;
requestAnimationFrame(() => requestAnimationFrame(() => (window.__ready = true)));
