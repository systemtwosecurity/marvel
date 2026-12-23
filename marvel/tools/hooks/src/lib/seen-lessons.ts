/**
 * Seen-Lessons Tracker (Per-Run, Persisted)
 *
 * Tracks which (pack, lesson) pairs have already been injected into the
 * model's context within the current MARVEL run. Persisted to
 * `runDir/seen-lessons.json` so it survives daemon restarts and is available
 * to other hooks (post-tool-use, eval, /marvel-status).
 *
 * Why: when the model edits the same file repeatedly, the pre-tool-use hook
 * would inject the same MARVEL Context block on every
 * Edit. Filtering against the seen-set lets us inject only NEW lessons —
 * lessons promoted by /marvel-reflect mid-session, or lessons from packs
 * the model is touching for the first time. The model already received the
 * earlier injections; re-streaming them in full is pure waste.
 *
 * "Seen" is recorded as an *injection ordinal*, not a boolean. A run
 * can span days and hundreds of edits, so a permanent mute means MARVEL
 * falls silent after the first few edits of a long session — the exact
 * failure this tracker was meant to avoid, inverted. The ordinal lets
 * pack-loader re-surface a lesson in a cheap title-only form once enough
 * injections have gone by (see REINJECTION_LIMITS.REMINDER_COOLDOWN).
 *
 * The counter advances once per injection *event*, including events that
 * emit nothing — otherwise a quiet stretch would freeze the clock and no
 * lesson would ever come back off cooldown.
 *
 * Lesson key (sha1 of `timestamp|title|actionable`) is shared with
 * pack-loader via lib/lesson-key. Both files MUST hash identically or
 * the per-run dedup silently breaks; centralizing in one module
 * eliminates the drift hazard.
 */

import * as fs from 'fs';
import * as path from 'path';
import { writeJsonAtomic } from './file-ops';
import { lessonKey } from './lesson-key';

export { lessonKey };

export interface SeenPackEntry {
  /**
   * Lesson key -> the injection ordinal at which it was last shown. The
   * key set doubles as "every lesson seen this run"; there is deliberately
   * no parallel `keys` array to drift out of sync with it.
   */
  seenAtSeq: Record<string, number>;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface SeenLessonsState {
  /** Pack name -> per-lesson last-shown ordinals for this run. */
  byPack: Record<string, SeenPackEntry>;
  /**
   * Count of injection events in this run, including ones that emitted
   * nothing. Cooldowns are measured against this, so it must advance even
   * when an injection is silent.
   */
  injectionSeq: number;
  /**
   * Lesson ids a code trigger has already injected this run, by `triggeredKey`.
   * Separate from `byPack`: a command, content or failure trigger injects a
   * lesson once per kind, with no reminder and no part in the cooldown ordinal.
   */
  triggered?: Record<string, string[]>;
  /** Bumped on every persist; used by tests + telemetry. */
  updatedAt: string;
}

/**
 * A subagent has a context of its own under its parent's session id, so what
 * the parent was shown says nothing about what the subagent has seen.
 */
export function triggeredKey(kind: string, agentId: string | undefined): string {
  return `${agentId ?? 'main'}:${kind}`;
}

/** Every lesson key seen this run for a pack, ordinals discarded. */
export function seenKeys(entry: SeenPackEntry | undefined): string[] {
  return Object.keys(entry?.seenAtSeq ?? {}).sort();
}

const FILE = 'seen-lessons.json';

function filePath(runDir: string): string {
  return path.join(runDir, FILE);
}

export function emptySeenLessons(): SeenLessonsState {
  return { byPack: {}, injectionSeq: 0, updatedAt: new Date(0).toISOString() };
}

/**
 * Load the persisted seen-lessons state. Returns an empty state when the
 * file is missing or malformed (fail-soft — dedup is advisory).
 */
export function loadSeenLessons(runDir: string): SeenLessonsState {
  const f = filePath(runDir);
  if (!fs.existsSync(f)) return emptySeenLessons();
  try {
    const raw = fs.readFileSync(f, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SeenLessonsState> & {
      byPack?: Record<string, Partial<SeenPackEntry> & { keys?: string[] }>;
    };
    const byPack: Record<string, SeenPackEntry> = {};
    for (const [name, entry] of Object.entries(parsed.byPack ?? {})) {
      // Runs written before ordinals existed carry `keys: string[]`. Seat
      // those at ordinal 0 so they come off cooldown on the next injection
      // rather than staying muted for the rest of the run.
      const seenAtSeq =
        entry.seenAtSeq ??
        Object.fromEntries((entry.keys ?? []).map((k) => [k, 0]));
      byPack[name] = {
        seenAtSeq,
        firstSeenAt: entry.firstSeenAt ?? new Date(0).toISOString(),
        lastSeenAt: entry.lastSeenAt ?? new Date(0).toISOString(),
      };
    }
    return {
      byPack,
      injectionSeq: parsed.injectionSeq ?? 0,
      ...(parsed.triggered && typeof parsed.triggered === 'object'
        ? { triggered: parsed.triggered }
        : {}),
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
    };
  } catch {
    return emptySeenLessons();
  }
}

/**
 * Record one injection event in `state`: advance the injection ordinal and stamp
 * every lesson shown (across all packs) with the new ordinal. Call it once
 * per PreToolUse injection, with an empty map when nothing was emitted —
 * the ordinal must advance either way or cooldowns never elapse.
 */
export function recordInjection(
  state: SeenLessonsState,
  shownByPack: Record<string, string[]>,
): void {
  const now = new Date().toISOString();
  const seq = state.injectionSeq + 1;
  state.injectionSeq = seq;
  for (const [packName, keys] of Object.entries(shownByPack)) {
    if (keys.length === 0) continue;
    const existing = state.byPack[packName];
    const seenAtSeq = { ...existing?.seenAtSeq };
    for (const k of keys) seenAtSeq[k] = seq;
    state.byPack[packName] = {
      seenAtSeq,
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
    };
  }
  state.updatedAt = now;
}

/**
 * `recordInjection` on the run's persisted state.
 *
 * Recording every pack in a single write also removes the lost-update race
 * that a per-pack write loop had against itself.
 */
export function markInjection(
  runDir: string,
  shownByPack: Record<string, string[]>,
): SeenLessonsState {
  const state = loadSeenLessons(runDir);
  recordInjection(state, shownByPack);
  // Atomic rename guarantees:
  //   - readers always observe either the previous state or the new
  //     state in full (never a torn half-written file)
  //   - a daemon killed between fsync and rename leaves the previous
  //     state intact
  // Atomic rename does NOT serialize concurrent writers — two parallel
  // PreToolUse hooks can both load the same state, each merge their own
  // pack keys, and write back; the second write wins and the first
  // writer's keys are lost. The failure mode is benign for this index:
  // a lost write means at most a few re-injected lessons (~600 tokens)
  // on the next edit, never data corruption. If telemetry shows the loss
  // rate climbing, the right fix is a process-level lock (proper-lockfile
  // or fcntl), not a CAS retry — those just shrink the window.
  writeJsonAtomic(filePath(runDir), state);
  return state;
}

/** Record lesson ids a code trigger injected. Shares `markInjection`'s lost-update tolerance. */
export function markTriggered(runDir: string, key: string, lessonIds: string[]): void {
  if (lessonIds.length === 0) return;
  const state = loadSeenLessons(runDir);
  const known = state.triggered?.[key] ?? [];
  state.triggered = { ...state.triggered, [key]: [...new Set([...known, ...lessonIds])] };
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(filePath(runDir), state);
}

export function resetSeenLessons(runDir: string): SeenLessonsState {
  const state: SeenLessonsState = {
    byPack: {},
    injectionSeq: 0,
    updatedAt: new Date().toISOString(),
  };
  if (!writeJsonAtomic(filePath(runDir), state)) {
    throw new Error('Failed to reset seen lessons');
  }
  return state;
}

/**
 * Build a fast (pack -> lessonKey -> last-shown ordinal) lookup for the seen
 * state. Consumed by `pack-loader.buildEnhancedContext`, which inlines its own
 * lesson-key hash to avoid a guardrails-layer dependency on this lib.
 */
export function buildSeenIndex(state: SeenLessonsState): Map<string, Map<string, number>> {
  const map = new Map<string, Map<string, number>>();
  for (const [packName, entry] of Object.entries(state.byPack)) {
    map.set(packName, new Map(Object.entries(entry.seenAtSeq)));
  }
  return map;
}
