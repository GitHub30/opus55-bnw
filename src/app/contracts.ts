/**
 * App-level CONTRACTS: settings, i18n, HUD/menus, audio, fullscreen/orientation.
 * Owners: i18n core + settings + platform (src/i18n, src/app/settings.ts, src/app/platform.ts) → "shell" agent.
 *         HUD + menus (src/ui) → "hud" agent.  Audio (src/audio) → "audio" agent.
 */
import type { Domain, EnvPresetId, SpecialId, Team, UnitTypeId, UpgradeId } from '../game/ids';
import type { SimulationView, TeamStats } from '../game/types';
import type { QualityLevel } from '../render/contracts';

// ─────────────────────────────────────────────────────────────────────────────── i18n

export type Lang = 'ja' | 'en' | 'zh' | 'ko' | 'vi';
export const LANGS: readonly { code: Lang; native: string; htmlLang: string; ogLocale: string; path: string }[] = [
  { code: 'ja', native: '日本語', htmlLang: 'ja', ogLocale: 'ja_JP', path: 'ja/' },
  { code: 'en', native: 'English', htmlLang: 'en', ogLocale: 'en_US', path: '' },
  { code: 'zh', native: '简体中文', htmlLang: 'zh-Hans', ogLocale: 'zh_CN', path: 'zh/' },
  { code: 'ko', native: '한국어', htmlLang: 'ko', ogLocale: 'ko_KR', path: 'ko/' },
  { code: 'vi', native: 'Tiếng Việt', htmlLang: 'vi', ogLocale: 'vi_VN', path: 'vi/' },
];

/** Translate a key with optional {placeholders}. Missing keys fall back to English, then the key. */
export type Translator = (key: string, params?: Record<string, string | number>) => string;

/**
 * src/i18n/index.ts must export:
 *   export function t(key, params?): string                     // current language
 *   export function getLang(): Lang
 *   export async function setLang(lang: Lang, opts?: { persist?: boolean; updateUrl?: boolean }): Promise<void>
 *   export function onLangChange(cb: (lang: Lang) => void): () => void
 *   export async function loadNamespace(ns: 'landing' | 'game', lang?: Lang): Promise<void>
 *   export function detectLang(): Lang                          // saved pref → navigator.languages → 'en'
 *   export function formatNumber(n: number): string             // Intl, current language
 * Dictionaries: src/i18n/landing/<lang>.ts and src/i18n/game/<lang>.ts, each `export default { key: 'text' }`.
 *
 * GAME key conventions (owned by the hud agent, all 5 languages):
 *   unit.<UnitTypeId>.name / unit.<UnitTypeId>.short / unit.<UnitTypeId>.desc
 *   upgrade.<UpgradeId>.name / .desc          special.<SpecialId>.name / .desc
 *   stage.<StageKey>.name / stage.<StageKey>.brief      env.<EnvPresetId>
 *   domain.surface / domain.sub / domain.air
 *   hud.*  menu.*  settings.*  result.*  tutorial.*  toast.*  fail.<CommandFailure>
 */

// ─────────────────────────────────────────────────────────────────────────────── settings

export type ThemePref = 'system' | 'light' | 'dark';
export interface Settings {
  quality: 'auto' | QualityLevel;
  /** 0..1 */
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  muted: boolean;
  theme: ThemePref;
  lang: Lang;
  autoFullscreen: boolean;
  healthBars: 'always' | 'damaged' | 'never';
  cameraShake: boolean;
  showFps: boolean;
  /** Send anonymous error / crash / device diagnostics (src/app/telemetry.ts). */
  diagnostics: boolean;
  /** Last chosen game speed. */
  speed: 1 | 2 | 3;
}

/**
 * src/app/settings.ts must export:
 *   export const settings: SettingsStore
 */
export interface SettingsStore {
  get(): Readonly<Settings>;
  set(patch: Partial<Settings>): void;
  subscribe(cb: (s: Readonly<Settings>, changed: (keyof Settings)[]) => void): () => void;
}

/** Campaign progress (localStorage). src/app/progress.ts (shell agent). */
export interface StageRecord {
  cleared: boolean;
  stars: number;
  bestScore: number;
  bestTime: number;
}
export interface ProgressStore {
  get(stageId: number): StageRecord | undefined;
  record(stageId: number, r: { stars: number; score: number; time: number }): void;
  /** Highest stage id the player may start (1 + highest cleared, capped). */
  unlocked(): number;
  reset(): void;
}

// ─────────────────────────────────────────────────────────────────────────────── platform

/**
 * src/app/platform.ts (shell agent) must export:
 *   export async function enterGameMode(): Promise<void>   // fullscreen + landscape lock where supported (needs user gesture)
 *   export async function exitGameMode(): Promise<void>
 *   export function isFullscreen(): boolean
 *   export const landscape: LandscapeGuard
 */
export interface LandscapeGuard {
  /** Start forcing landscape for the game root: when the viewport is portrait on a touch device and the
   *  orientation lock is unavailable (iOS), rotate the root 90° with CSS (class `force-landscape` on <html>). */
  enable(root: HTMLElement): void;
  disable(): void;
  /** True while the CSS rotation is applied. */
  readonly rotated: boolean;
  /** Map a client (viewport) point to game-root-local coordinates (handles the CSS rotation). */
  toLocal(clientX: number, clientY: number): { x: number; y: number };
  /** Logical size of the game root (swapped when rotated). */
  size(): { width: number; height: number };
  onChange(cb: () => void): () => void;
}

// ─────────────────────────────────────────────────────────────────────────────── HUD & menus

export interface HudCallbacks {
  build(unit: UnitTypeId): void;
  cancel(domain: Domain): void;
  upgrade(id: UpgradeId): void;
  /** Integration enters targeting mode for targeted specials, fires immediately otherwise. */
  special(id: SpecialId): void;
  cancelTargeting(): void;
  togglePause(): void;
  setSpeed(s: 1 | 2 | 3): void;
  /** Minimap: center camera on world x. */
  jumpCamera(x: number): void;
  restart(): void;
  quit(): void;
  nextStage(): void;
  toggleFullscreen(): void;
}

export interface HudCameraInfo {
  /** Camera target x and the visible world width at the lane. */
  x: number;
  viewWidth: number;
}

export interface ResultInfo {
  result: 'victory' | 'defeat';
  stageId: number;
  time: number;
  score: number;
  stars: number;
  stats: TeamStats;
  enemyStats: TeamStats;
  hasNext: boolean;
}

/**
 * src/ui/hud.ts (hud agent) must export:
 *   export function createHud(root: HTMLElement, opts: HudOptions): Hud
 * The HUD is DOM-based, overlays the canvas, is fully keyboard accessible and responsive from 568×320 (phone landscape)
 * to 3840×2160. It must never cover more than ~28% of the viewport height on phones.
 */
export interface HudOptions {
  t: Translator;
  callbacks: HudCallbacks;
  /** Object URLs of rendered unit thumbnails (transparent PNG). */
  icons: Partial<Record<UnitTypeId, string>>;
  settings: SettingsStore;
  team: Team;
}

export interface Hud {
  /** Called every frame; must throttle DOM writes internally (~10–20 Hz except progress rings). */
  update(view: SimulationView, cam: HudCameraInfo, dt: number): void;
  toast(text: string, kind?: 'info' | 'warn' | 'success' | 'danger'): void;
  /** Show targeting hint banner for a special (null hides). */
  setTargeting(special: SpecialId | null): void;
  setPaused(paused: boolean): void;
  setSpeed(s: 1 | 2 | 3): void;
  showResult(info: ResultInfo): void;
  /** Mount the online-ranking panel into the open result screen (optional). */
  mountRanking?(node: HTMLElement): void;
  hideResult(): void;
  /** Flash a "cannot do that" reason on a card (resources, locked…). */
  denied(kind: 'unit' | 'upgrade' | 'special', id: string, reason: string): void;
  /** Pixels covered by HUD chrome on each edge (camera framing keeps the battle band clear of it). */
  insets(): { top: number; bottom: number; left: number; right: number };
  /** Re-render all texts after a language change. */
  relabel(): void;
  /** Remove every listener, observer, timer and DOM node the HUD created. */
  dispose(): void;
}

/**
 * src/ui/menus.ts (hud agent) must export:
 *   export function createMenus(root: HTMLElement, opts: MenuOptions): Menus
 * Main menu (over the live 3D backdrop): Campaign (stage select with stars, env, brief), Skirmish
 * (choose env + difficulty), Settings, How to play, Back to title.
 */
export interface MenuOptions {
  t: Translator;
  settings: SettingsStore;
  progress: ProgressStore;
  onStart(stageId: number, opts?: { skirmish?: { env: EnvPresetId; difficulty: number; infinite?: boolean } }): void;
  onBackToTitle(): void;
  /** Change language from settings (shell handles reload of dictionaries + URL). */
  onLanguage(lang: Lang): void;
}
export interface Menus {
  showMain(): void;
  showSettings(fromGame: boolean): void;
  showPause(show: boolean, actions: { resume(): void; restart(): void; settings(): void; quit(): void }): void;
  showLoading(progress: number, label: string): void;
  hideAll(): void;
  relabel(): void;
  readonly visible: boolean;
  /** Remove every listener, observer, timer, focus trap and DOM node the menus created (GameApp.dispose). */
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────── audio

/**
 * src/audio/index.ts (audio agent) must export:
 *   export function createAudio(settings: SettingsStore): AudioEngine
 * 100% procedural Web Audio (no sample files). Must not create/resume an AudioContext before a user
 * gesture (call unlock() from a pointer/key handler).
 */
export interface AudioEngine {
  unlock(): void;
  /** Listener: camera target x and zoom (for stereo pan / distance attenuation). */
  setListener(x: number, viewWidth: number): void;
  /** One-shots positioned in world x (pan) and y (muffled underwater when y < 0). */
  play(
    sound:
      | 'gunSmall'
      | 'gunMedium'
      | 'gunHeavy'
      | 'autocannon'
      | 'missileLaunch'
      | 'samLaunch'
      | 'torpedoLaunch'
      | 'bombDrop'
      | 'explosionSmall'
      | 'explosionMedium'
      | 'explosionLarge'
      | 'explosionHuge'
      | 'splash'
      | 'underwaterBoom'
      | 'sonarPing'
      | 'hitMetal'
      | 'uiClick'
      | 'uiHover'
      | 'uiDenied'
      | 'uiBuild'
      | 'uiUpgrade'
      | 'alarm'
      | 'victory'
      | 'defeat',
    x?: number,
    y?: number,
    gain?: number,
  ): void;
  /** Continuous ambience (ocean waves, wind; storm adds rain/thunder; night is calmer). */
  setAmbience(env: EnvPresetId | null): void;
  /** Adaptive music intensity 0 (menu/calm) .. 1 (heavy battle). null stops music. */
  setMusic(intensity: number | null): void;
  /** Aircraft/engine drone level near the listener 0..1. */
  setEngineLevel(level: number): void;
  /** Optional CPU/GPU load pressure (0 = smooth, 1 = heavy) for adaptive voice/quality shedding. */
  setLoad?(pressure: number): void;
  /** Pause/resume everything (game pause, tab hidden). */
  suspend(s: boolean): void;
  dispose(): void;
}
