/**
 * Nudge Deduplication
 *
 * Surfaces each `(runId, reason)` pair at most once per session.
 *
 * Cache file: `marvel/runs/<runId>/.cache/nudge-surfaced.json`. Append-only
 * set of reason strings that have been surfaced at least once. Best-effort —
 * any IO failure falls back to "surface everything" because a duplicate
 * nudge is much cheaper than a missed one.
 */

import * as fs from 'fs';
import * as path from 'path';

interface SurfacedFile {
  reasons: string[];
}

function cacheFile(runDir: string): string {
  return path.join(runDir, '.cache', 'nudge-surfaced.json');
}

function readSurfaced(runDir: string): Set<string> {
  const f = cacheFile(runDir);
  if (!fs.existsSync(f)) return new Set();
  try {
    const raw = fs.readFileSync(f, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SurfacedFile>;
    if (Array.isArray(parsed.reasons)) {
      return new Set(parsed.reasons.filter((r): r is string => typeof r === 'string'));
    }
    return new Set();
  } catch {
    return new Set();
  }
}

function writeSurfaced(runDir: string, reasons: Set<string>): void {
  const f = cacheFile(runDir);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const payload: SurfacedFile = { reasons: [...reasons].sort() };
    fs.writeFileSync(f, JSON.stringify(payload, null, 2) + '\n');
  } catch {
    /* best-effort */
  }
}

export interface DedupResult {
  /** Reasons that haven't been surfaced in this run yet — emit these. */
  newReasons: string[];
  /** Reasons that were already surfaced — record but don't re-emit. */
  suppressed: string[];
}

/**
 * Compute the split without persisting. Pure (modulo a single fs read).
 * Callers must call `recordSurfaced` separately once they actually deliver
 * the nudge to the user — that way an early-return between the compute and
 * the delivery can't silently mark reasons as surfaced. Use
 * `filterNewReasons` (which combines both) only at call sites where compute
 * and commit are guaranteed to happen atomically in the same path.
 */
export function computeNewReasons(runDir: string, reasons: readonly string[]): DedupResult {
  if (reasons.length === 0) {
    return { newReasons: [], suppressed: [] };
  }
  const surfaced = readSurfaced(runDir);
  const newReasons: string[] = [];
  const suppressed: string[] = [];
  for (const r of reasons) {
    if (surfaced.has(r)) suppressed.push(r);
    else newReasons.push(r);
  }
  return { newReasons, suppressed };
}

/**
 * Persist the surfaced reasons. Idempotent — re-adding a reason already in
 * the cache is a no-op. Safe to call after each user-visible nudge emission.
 */
export function recordSurfaced(runDir: string, reasons: readonly string[]): void {
  if (reasons.length === 0) return;
  const surfaced = readSurfaced(runDir);
  let changed = false;
  for (const r of reasons) {
    if (!surfaced.has(r)) {
      surfaced.add(r);
      changed = true;
    }
  }
  if (changed) writeSurfaced(runDir, surfaced);
}

/**
 * Compute + record in one call. Convenience for the common case where the
 * caller will deliver every `newReasons` entry to the user in the same
 * branch — i.e. there's no risk of computing a "surfaced" state and then
 * not surfacing it. Most callers should prefer this; use the split API
 * when there's a real chance of an early-return between compute and emit.
 */
export function filterNewReasons(runDir: string, reasons: readonly string[]): DedupResult {
  const result = computeNewReasons(runDir, reasons);
  recordSurfaced(runDir, result.newReasons);
  return result;
}
