/**
 * Compaction re-injection.
 *
 * When Claude Code compacts the context window it summarizes the conversation
 * and DISCARDS dynamically hook-injected context — CLAUDE.md survives, but the
 * session-policy pack lessons MARVEL rode in on the SessionStart prefix, and the
 * run's accumulated corrections, are gone. Per the Claude Code docs the way to
 * restore context after compaction is the `SessionStart` hook firing with
 * `source: 'compact'` and returning `additionalContext` (≤10 KB) — `PostCompact`
 * is informational only.
 *
 * This module builds the focused re-priming block: the session-policy lessons,
 * the run's recent corrections ("don't repeat these"), and the active-pack list.
 * Fail-open by contract — a re-injection failure must never disrupt a session.
 */

import * as path from 'path';
import { findRunDir } from './paths';
import { safeReadJson, safeParseJsonl } from './file-ops';
import { logDebug, type LogContext } from './logger';
import { getSessionContext } from '../guardrails/pack-loader';
import { sanitizeLessonText } from '../guardrails/lesson';
import type { RunState, Guidance } from '../types/implicit-marvel';
import { SESSION_CONTEXT_LIMITS, truncate } from '../types/implicit-marvel';

const TRUNCATED_MARKER = '\n\n_(truncated)_';
/** Most recent corrections to restore (the highest-signal "don't repeat" set). */
const MAX_CORRECTIONS = 5;

/**
 * Build the post-compaction re-priming block, or null if building it threw.
 *
 * There is no "empty" case: `getSessionContext()` always carries at
 * least the Recall affordance, so the block always has content worth injecting
 * even on a thin corpus with no run, no corrections and no session packs.
 */
export async function buildCompactReinjection(
  sessionId: string | undefined,
  context: LogContext,
  /** The most the block may measure. The caller takes off whatever it joins in front. */
  maxChars: number = SESSION_CONTEXT_LIMITS.MAX_CHARS,
): Promise<string | null> {
  try {
    const parts: string[] = ['## MARVEL context (restored after compaction)'];

    // Order = priority, because the block is trimmed from the TAIL: the run's
    // recent corrections ("don't repeat these") are the highest-signal content,
    // so they go first and survive truncation; the (larger) session-policy pack
    // lessons go last and are the first to drop if the block ever exceeds the cap.
    const runDir = findRunDir(sessionId);
    if (runDir) {
      const guidance = safeParseJsonl<Guidance>(path.join(runDir, 'guidance.jsonl'), context);
      const corrections = guidance.filter((g) => g.type === 'correction').slice(-MAX_CORRECTIONS);
      if (corrections.length > 0) {
        parts.push('### Recent corrections this session — do not repeat:');
        // Sanitized, not merely truncated, and in the same order as the per-edit
        // renderer in `buildEnhancedContext` (`truncate` inside `sanitizeLessonText`,
        // since truncating only ever removes from the tail and so cannot introduce
        // a leading structural token that sanitize would then miss). The bound
        // differs deliberately — 140 here against that renderer's 100, because this
        // block rides one compaction rather than every edit. `c.content` is user
        // prose captured verbatim from a correction, and this is the second
        // renderer to put it into an injected markdown block — `truncate` bounds
        // length and nothing else, so an embedded newline plus a `###` or `---`
        // opener would forge structure the harness never emitted.
        for (const c of corrections)
          parts.push(`- ${sanitizeLessonText(truncate(c.content, 140), 140)}`);
      }

      // Which domains are in play this run (a one-liner).
      const runState = safeReadJson<RunState>(path.join(runDir, 'run.json'), context);
      if (runState?.activePacks?.length) {
        parts.push(
          `Active packs: ${runState.activePacks.join(', ')}. Run \`/marvel-status\` for the full picture.`,
        );
      }
    }

    // Session-policy pack lessons (e.g. marvel-discipline) rode the SessionStart
    // prefix and were evicted by compaction — restore them last (largest block).
    // Its own first line is the Recall affordance, which is what keeps that
    // affordance above the truncation point despite the block itself being last.
    // Given what is left of the cap, so the constitution drops whole lessons and
    // says so, instead of losing its tail to the trim below.
    const used = parts.join('\n').length + 1;
    parts.push(await getSessionContext(maxChars - used));

    let block = parts.join('\n');
    if (block.length > maxChars) {
      // Trim at a line boundary so we never cut a lesson mid-line.
      const room = maxChars - TRUNCATED_MARKER.length;
      const cut = block.lastIndexOf('\n', room);
      block = block.slice(0, cut > 0 ? cut : room) + TRUNCATED_MARKER;
    }
    return block;
  } catch (e) {
    logDebug(`compact re-injection failed: ${String(e)}`, context);
    return null;
  }
}
