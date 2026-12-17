/**
 * Campaign progress store (localStorage key `sw.progress`) — owned by the shell.
 * Stored shape: { v: 1, stages: { "<stageId>": { cleared, stars, bestScore, bestTime } } }.
 * Corrupted or partial data is repaired on read; storage failures fall back to memory.
 */
import { STAGES } from '../game/ids';
import type { ProgressStore, StageRecord } from './contracts';
import { readJsonObject, safeStorage } from './settings';

export const PROGRESS_KEY = 'sw.progress';
const STAGE_COUNT = STAGES.length;

const num = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

function cleanRecord(v: unknown): StageRecord | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const stars = Math.round(num(o.stars, 0, 3, 0));
  return {
    cleared: o.cleared === true || stars > 0,
    stars,
    bestScore: Math.round(num(o.bestScore, 0, Number.MAX_SAFE_INTEGER, 0)),
    // 0 = no time recorded yet
    bestTime: num(o.bestTime, 0, 1e7, 0),
  };
}

function load(): Map<number, StageRecord> {
  const raw = readJsonObject(PROGRESS_KEY);
  const stages = raw.stages && typeof raw.stages === 'object' ? (raw.stages as Record<string, unknown>) : {};
  const map = new Map<number, StageRecord>();
  for (const [k, v] of Object.entries(stages)) {
    const id = Number(k);
    if (!Number.isInteger(id) || id < 1 || id > STAGE_COUNT) continue;
    const r = cleanRecord(v);
    if (r) map.set(id, r);
  }
  return map;
}

type Listener = () => void;

class LocalProgressStore implements ProgressStore {
  private records = load();
  private readonly listeners = new Set<Listener>();

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.key !== PROGRESS_KEY && e.key !== null) return;
        this.records = load();
        this.emit();
      });
    }
  }

  get(stageId: number): StageRecord | undefined {
    const r = this.records.get(stageId);
    return r ? { ...r } : undefined;
  }

  /** Record a finished run. A run with stars ≥ 1 (a victory) marks the stage cleared; bests only improve. */
  record(stageId: number, r: { stars: number; score: number; time: number }): void {
    if (!Number.isInteger(stageId) || stageId < 1 || stageId > STAGE_COUNT) return;
    const prev = this.records.get(stageId) ?? { cleared: false, stars: 0, bestScore: 0, bestTime: 0 };
    const stars = Math.round(num(r.stars, 0, 3, 0));
    const score = Math.round(num(r.score, 0, Number.MAX_SAFE_INTEGER, 0));
    const time = num(r.time, 0, 1e7, 0);
    const won = stars > 0;
    const next: StageRecord = {
      cleared: prev.cleared || won,
      stars: Math.max(prev.stars, stars),
      bestScore: Math.max(prev.bestScore, score),
      bestTime: won && time > 0 && (prev.bestTime === 0 || time < prev.bestTime) ? time : prev.bestTime,
    };
    this.records.set(stageId, next);
    this.save();
  }

  unlocked(): number {
    let highest = 0;
    for (const [id, r] of this.records) if (r.cleared && id > highest) highest = id;
    return Math.min(STAGE_COUNT, highest + 1);
  }

  /** Sum of the best stars of every stage (0 … 3 × stage count). */
  totalStars(): number {
    let n = 0;
    for (const r of this.records.values()) n += r.stars;
    return n;
  }

  reset(): void {
    this.records = new Map();
    safeStorage.remove(PROGRESS_KEY);
    this.emit();
  }

  /** Fires after record() / reset() / changes made in another tab. */
  subscribe(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private save(): void {
    const stages: Record<string, StageRecord> = {};
    for (const [id, r] of this.records) stages[String(id)] = r;
    safeStorage.set(PROGRESS_KEY, JSON.stringify({ v: 1, stages }));
    this.emit();
  }

  private emit(): void {
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch (err) {
        console.error(err);
      }
    }
  }
}

export const progress: ProgressStore & { totalStars(): number; subscribe(cb: () => void): () => void } =
  new LocalProgressStore();
