/**
 * Reconcile-op applier.
 *
 * The reconcile engine produces typed verdicts (ADD / UPDATE / DELETE /
 * NOOP) but had nowhere to send them — `commitDomainPromotions` only appends. This
 * is the single, deterministic seam that renders a verdict into a concrete change
 * to a pack's `lessons.jsonl`, so the scheduled consolidation job and
 * `/marvel-reflect` apply ops through one tested path instead of hand-editing.
 *
 * Knowledge is never silently lost — the engine's contract (`reconcile.ts`) is
 * that a promoted candidate always survives, and the applier upholds it:
 *  - ADD appends the candidate.
 *  - UPDATE supersedes the target IN PLACE, taking the candidate's content but
 *    carrying the existing row's provenance AND curated/accumulated fields
 *    (scope, applies_to, valid_until, context) forward.
 *  - DELETE retires the CONTRADICTED target and re-appends the candidate as a
 *    fresh row — it retires the wrong lesson, it does not drop the new one.
 *  - NOOP leaves the file byte-identical.
 * Fail-safe: a verdict whose target no longer exists degrades (UPDATE→ADD,
 * DELETE→retain-candidate) rather than corrupting the file, and a pack whose file
 * has unparseable lines is left untouched (a whole-file rewrite from the parsed
 * subset would silently drop the bad line). Each changed pack file is rewritten
 * ATOMICALLY (temp + rename) so a concurrent reader never sees a torn write, and
 * each pack's ops are folded into the returned tally only AFTER its write lands —
 * a failed write counts as `failed`, never as applied, so a report can't
 * over-claim a change that isn't on disk.
 *
 * Invariant: only the reconcile engine (`reconcileCandidate`) may produce a
 * non-ADD verdict — it enforces the "target must be an offered lesson" guard. The
 * applier trusts the verdict and will faithfully execute any DELETE/UPDATE handed
 * to it, so a third caller must route through the engine, never hand-craft an op.
 */

import * as fs from 'fs';
import * as path from 'path';
import { safeReadFile, writeFileAtomic } from './file-ops';
import type { Lesson } from '../guardrails/lesson';
import type { ReconcileVerdict } from './reconcile';
import { logWarn, type LogContext } from './logger';

/** One reconciliation to apply: the candidate lesson + its verdict. */
export interface ReconcileApplyItem {
  pack: string;
  /** The candidate's lesson content (used for ADD and as the UPDATE replacement). */
  lesson: Lesson;
  /** op + target (target = the EXISTING lesson title for UPDATE/DELETE/NOOP). */
  verdict: ReconcileVerdict;
}

export interface ApplyResult {
  added: number;
  updated: number;
  deleted: number;
  noop: number;
  /** Ops that couldn't apply as classified and degraded (UPDATE→ADD, DELETE→retain). */
  fallback: number;
  /** Ops skipped because their pack file had unparseable lines (file left untouched). */
  skipped: number;
  /** Ops computed but NOT written because the pack file write failed — counts
   *  reflect what reached disk, not intent, so a report never over-claims. */
  failed: number;
}

function lessonsPathFor(marvelRoot: string, pack: string): string {
  return path.join(marvelRoot, 'packs', pack, 'lessons.jsonl');
}

function serialize(lessons: Lesson[]): string {
  return lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length > 0 ? '\n' : '');
}

/**
 * Read a pack's lessons, flagging whether every non-blank line parsed. Unlike
 * `safeParseJsonl` (read-only, silently skips bad lines), this gates a REWRITE:
 * if any line fails to parse (e.g. a merge-conflict marker), `clean` is false and
 * the caller must leave the file untouched — rewriting from the parsed subset
 * would permanently drop the bad line's content.
 */
function readPackLessons(file: string, context: LogContext): { lessons: Lesson[]; clean: boolean } {
  if (!fs.existsSync(file)) return { lessons: [], clean: true };
  const raw = safeReadFile(file, context);
  if (raw === null) return { lessons: [], clean: false }; // unreadable — don't rewrite
  const lessons: Lesson[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      lessons.push(JSON.parse(line) as Lesson);
    } catch {
      return { lessons, clean: false }; // a non-JSON line — refuse to rewrite
    }
  }
  return { lessons, clean: true };
}

/**
 * Apply reconcile verdicts to each pack's `lessons.jsonl`. Deterministic;
 * `now` is injectable so callers/tests control the `last_validated_at` stamp.
 * Returns a tally. Items are grouped per pack and applied in order.
 */
export function applyReconcileOps(
  items: ReconcileApplyItem[],
  marvelRoot: string,
  context: LogContext,
  now: string = new Date().toISOString(),
): ApplyResult {
  const result: ApplyResult = { added: 0, updated: 0, deleted: 0, noop: 0, fallback: 0, skipped: 0, failed: 0 };
  if (items.length === 0) return result;

  // Group by pack so each file is read + rewritten once.
  const byPack = new Map<string, ReconcileApplyItem[]>();
  for (const item of items) {
    const list = byPack.get(item.pack) ?? [];
    list.push(item);
    byPack.set(item.pack, list);
  }

  for (const [, packItems] of byPack) {
    const file = lessonsPathFor(marvelRoot, packItems[0].pack);
    const { lessons, clean } = readPackLessons(file, context);
    if (!clean) {
      // Refuse to rewrite a file we can't fully parse — a whole-file rewrite from
      // the parsed subset would silently drop the unparseable line. Leave it for a
      // human; these ops stay candidates and are retried next run.
      logWarn(`reconcile-apply: ${file} has unparseable lines — skipping ${packItems.length} op(s)`, context);
      result.skipped += packItems.length;
      continue;
    }
    // Tally this pack's ops locally; fold into the result only AFTER the write
    // succeeds, so the returned counts never claim an op that didn't reach disk.
    const tally = { added: 0, updated: 0, deleted: 0, noop: 0, fallback: 0 };
    let dirty = false;

    for (const { lesson, verdict } of packItems) {
      switch (verdict.op) {
        case 'ADD': {
          lessons.push(lesson);
          tally.added++;
          dirty = true;
          break;
        }
        case 'UPDATE': {
          const idx = lessons.findIndex((l) => l.title === verdict.target);
          if (idx === -1) {
            // Target gone — fail safe to ADD so the new knowledge isn't lost.
            lessons.push(lesson);
            tally.fallback++;
          } else {
            // Supersede in place: take the candidate's content but carry the
            // superseded row's provenance (timestamp/run_id) AND its curated/
            // accumulated fields (scope, applies_to, valid_until, context)
            // forward — the candidate doesn't carry them, and dropping them
            // would silently re-broaden a narrowed lesson or reset its ranking.
            lessons[idx] = {
              ...lessons[idx],
              ...lesson,
              timestamp: lessons[idx].timestamp,
              run_id: lessons[idx].run_id,
              last_validated_at: now,
            };
            tally.updated++;
          }
          dirty = true;
          break;
        }
        case 'DELETE': {
          // Retire the CONTRADICTED target, but retain the candidate — it is
          // promoted knowledge the engine's contract says is never lost. Drop the
          // target if present, then append the candidate as a fresh row (the
          // retired row's provenance is intentionally expunged: it was wrong).
          const idx = lessons.findIndex((l) => l.title === verdict.target);
          if (idx === -1) {
            tally.fallback++; // target already gone — nothing to retire
          } else {
            lessons.splice(idx, 1);
            tally.deleted++;
          }
          lessons.push(lesson);
          dirty = true;
          break;
        }
        case 'NOOP': {
          tally.noop++;
          break;
        }
      }
    }

    // NOOPs change nothing on disk, so they always count. The write-requiring ops
    // (add/update/delete/fallback) count ONLY if the rewrite actually lands.
    result.noop += tally.noop;
    if (!dirty) continue;

    const lost = tally.added + tally.updated + tally.deleted + tally.fallback;
    // Reconcile only ever targets a pack that already exists (its suggestedPack is
    // validated against the loaded packs). If the pack DIR is missing, the pack's
    // metadata.name has diverged from its directory — do NOT create an orphan
    // `packs/<name>/` the loader won't read; surface it as failed instead.
    if (!fs.existsSync(path.dirname(file))) {
      logWarn(`reconcile-apply: pack dir for ${file} missing — not creating an orphan; ${lost} op(s) NOT applied`, context);
      result.failed += lost;
      continue;
    }
    // Atomic rewrite (temp + rename): a concurrent pack-loading hook sees the old
    // or new file in full, never a torn write.
    if (writeFileAtomic(file, serialize(lessons))) {
      result.added += tally.added;
      result.updated += tally.updated;
      result.deleted += tally.deleted;
      result.fallback += tally.fallback;
    } else {
      logWarn(`reconcile-apply: failed to write ${file} — ${lost} op(s) NOT applied`, context);
      result.failed += lost;
    }
  }

  return result;
}
