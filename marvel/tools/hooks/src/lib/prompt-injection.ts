/**
 * Prompt-time lesson injection.
 *
 * Per-edit injection fires on Edit/Write with a file path, which means every
 * decision made BEFORE a file is open — what to plan, which service to reach
 * for, whether a rule already exists — happens with no lessons in view. A plan
 * can then specify exactly what a rule forbids, and the rule surfaces only at
 * some later edit, after the plan is approved.
 *
 * `UserPromptSubmit` is where that decision is stated, so it is where the rule
 * has to arrive.
 *
 * Three things make this different from the per-edit channel, and each is a
 * deliberate departure rather than an omission:
 *
 * SELECTION IS LESSON-FIRST. Per-edit injection picks packs (the file path
 * gates them) and then ranks within each. A prompt has no path, so nothing
 * gates, and pack-level scoring over prose collapses into a popularity contest
 * that the largest pack wins regardless of subject. So this ranks every lesson
 * directly via `rankLessons`, the same scorer `marvel_search_lessons` uses, and
 * derives packs from the winners.
 *
 * PLANNING PACKS ARE ELIGIBLE HERE. The signal for `inject_policy: planning` is
 * which hook you are in: prompt time IS the planning moment, so those packs are
 * eligible on this channel. `session` packs are excluded for the mirror
 * reason: they already ride the SessionStart prefix, and re-sending them here
 * would spend a scarce slot on something the model has already read.
 *
 * NO REMINDERS. The per-edit block re-surfaces already-seen lessons title-only
 * after a cooldown, because that channel fires often enough for a lesson to go
 * quiet mid-run. This one fires far less often, and a reminder at the top of a
 * turn competes with the prompt itself for attention. Seen lessons are simply skipped. The run's seen-index and its
 * ordinal ARE shared with the per-edit channel, so a lesson surfaced here is
 * suppressed there — which is the point: the rule arrives at the decision
 * instead of after it, at no extra token cost.
 *
 * Fail-open by contract: a retrieval failure must never block a user's prompt.
 */

import { loadAllPacks, type LoadedPack } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import { lessonHitId, rankLessons } from './lesson-ranking';
import { CONTENT_MATCH_MIN_TOKENS, contentKeywords } from './edit-content-match';
import { appendInjection, promptJoinKey } from './injection-log';
import { lessonKey } from './lesson-key';
import { logError, type LogContext } from './logger';
import { buildSeenIndex, loadSeenLessons, markInjection } from './seen-lessons';
import { findRunDir } from './paths';
import { PROMPT_INJECTION_LIMITS } from '../types/implicit-marvel';

/**
 * Lessons requested from the ranker before the cap is applied.
 *
 * Over-fetched because already-seen lessons are removed from the RESULT rather
 * than from the corpus: filtering the packs first would change the document
 * frequencies `rankLessons` computes, so the same prompt would rank differently
 * depending on what happened to be shown earlier in the run. Ranking against a
 * stable corpus and discarding afterwards keeps a lesson's position a property
 * of the prompt alone.
 */
const RANK_FETCH = 25;

export interface PromptInjection {
  /** Markdown block to return as `additionalContext`. */
  block: string;
  /** (pack, title) pairs actually injected — mirrors the durable log record. */
  lessons: { pack: string; title: string }[];
  /** Distinct pack names contributing lessons. */
  packs: string[];
}

/**
 * Longest prompt tokenized. The sibling channel bounds its input the same way
 * (`EDIT_CONTENT_MAX_CHARS` in `hooks/pre-tool-use.ts`), and `contentKeywords`
 * was written against bounded input: `splitIdentifiers` backtracks
 * quadratically across a long unbroken uppercase run. This is synchronous work
 * inside the daemon that serves every hook for the session, so the handler
 * timeout cannot interrupt it. Truncation costs nothing real — a prompt states
 * its subject long before this.
 */
const MAX_PROMPT_CHARS = 4000;

/**
 * Lessons eligible for injection at prompt time. See the module header for the
 * pack-level policy; two lesson-level scopes are excluded on top of it.
 *
 * `universal` rides the SessionStart prefix, which draws those lessons from
 * EVERY pack rather than only session-policy ones — so filtering on
 * `inject_policy` alone leaves the same duplication open one level down. The
 * per-edit channel drops them for exactly this reason. Spending one of three
 * slots restating the constitution is the waste this filter exists to prevent.
 *
 * `one-off` is excluded because it is scoped to a particular file or function.
 * The per-edit channel can afford to merely rank those last — it knows the file
 * and can confirm the match. Prompt time has no path to confirm against, so a
 * one-off lesson here is a rule about somewhere else.
 */
export function eligibleLessons(packs: LoadedPack[]): LoadedPack[] {
  return packs
    .filter((pack) => pack.metadata.inject_policy !== 'session')
    .map((pack) => ({
      ...pack,
      lessons: pack.lessons.filter((l) => l.scope !== 'universal' && l.scope !== 'one-off'),
    }))
    .filter((pack) => pack.lessons.length > 0);
}

/**
 * Render the selected lessons, grouped by pack, in the per-edit block's shape.
 *
 * The char ceiling is checked before each entry and never short-circuited for
 * the first one, unlike the per-edit renderer. That renderer always emits its
 * first lesson whatever the cost, because falling silent there means an edit
 * proceeds with no rules at all; here silence is recoverable — the model reads
 * the same corpus through `marvel_search_lessons`, and the next prompt tries
 * again.
 */
export function renderLessonBlock(selected: { pack: string; lesson: Lesson }[]): {
  block: string;
  rendered: { pack: string; lesson: Lesson }[];
} {
  const byPack = new Map<string, Lesson[]>();
  const rendered: { pack: string; lesson: Lesson }[] = [];
  let chars = 0;

  for (const entry of selected) {
    const head = `- **${entry.lesson.title}**`;
    const body = `  ${entry.lesson.actionable}`;
    const cost = head.length + body.length + 2;
    if (chars + cost > PROMPT_INJECTION_LIMITS.MAX_CHARS) break;
    chars += cost;
    const list = byPack.get(entry.pack) ?? [];
    list.push(entry.lesson);
    byPack.set(entry.pack, list);
    rendered.push(entry);
  }

  if (rendered.length === 0) return { block: '', rendered };

  const lines: string[] = ['## MARVEL Context for this request', ''];
  for (const [pack, lessons] of byPack) {
    lines.push(`### ${pack}`, '');
    for (const lesson of lessons) {
      lines.push(`- **${lesson.title}**`, `  ${lesson.actionable}`);
    }
    lines.push('');
  }
  return { block: lines.join('\n'), rendered };
}

/**
 * Build the prompt-time lesson block, or null when nothing new applies.
 *
 * Null is the common case and the correct one: most prompts are not about
 * anything the corpus has a rule for, and an injection on every turn would be
 * noise the model learns to skim.
 */
export async function buildPromptInjection(
  prompt: string,
  sessionId: string | undefined,
  context: LogContext,
): Promise<PromptInjection | null> {
  try {
    // A prompt is not a query. `rankLessons` lets a ONE-token query match on a
    // single shared token, which is right for search — "mocking" typed into a
    // tool is a fully specified request. A prompt reaching one token is the
    // opposite: it is a conversational turn whose subject words have all been
    // dropped as filler, and whatever survives is arbitrary. Require two, so an
    // injection always rests on a subject.
    const bounded = prompt.slice(0, MAX_PROMPT_CHARS);
    // Split the same way the ranker will, or this guard counts different tokens
    // than the thing it is guarding.
    if (contentKeywords(bounded, { splitIdentifiers: true }).size < CONTENT_MATCH_MIN_TOKENS) {
      return null;
    }

    const { packs } = await loadAllPacks();
    const eligible = eligibleLessons(packs);
    if (eligible.length === 0) return null;

    const ranked = rankLessons(eligible, { query: bounded, limit: RANK_FETCH });
    // `inconclusive` means the corpus was never searched (no usable terms in
    // the prompt, or a load failure). Distinct from a genuine miss, and in both
    // cases there is nothing to inject.
    if (ranked.inconclusive || ranked.hits.length === 0) return null;

    // Resolve hits back to their Lesson so the dedup key and the ledger record
    // can be built. Keyed through `lessonHitId`, the same builder the ranker
    // emits `LessonHit.id` from — reconstructing the string here instead let the
    // two drift, and the miss handler below is a `continue`, so any divergence
    // would silently drop every lesson in the affected pack rather than fail.
    const byId = new Map<string, { pack: string; lesson: Lesson }>();
    for (const pack of eligible) {
      for (const lesson of pack.lessons) {
        const id = lessonHitId(pack.name, lesson.title);
        // Two lessons in one pack sharing a title collapse to one entry, which
        // would render B's text for a hit on A and mark the wrong lesson seen.
        // First writer wins and the collision is dropped rather than silently
        // overwriting.
        if (!byId.has(id)) byId.set(id, { pack: pack.name, lesson });
      }
    }

    const runDir = findRunDir(sessionId);
    const seenState = runDir ? loadSeenLessons(runDir) : null;
    const seenIndex = seenState ? buildSeenIndex(seenState) : undefined;

    const selected: { pack: string; lesson: Lesson }[] = [];
    for (const hit of ranked.hits) {
      if (selected.length >= PROMPT_INJECTION_LIMITS.MAX_LESSONS) break;
      const resolved = byId.get(hit.id);
      if (!resolved) continue;
      if (seenIndex?.get(resolved.pack)?.has(lessonKey(resolved.lesson))) continue;
      selected.push(resolved);
    }

    const { block, rendered } = renderLessonBlock(selected);
    if (rendered.length === 0) return null;

    const lessons = rendered.map((r) => ({ pack: r.pack, title: r.lesson.title }));
    const packNames = [...new Set(lessons.map((l) => l.pack))];

    if (runDir) {
      const shownByPack: Record<string, string[]> = {};
      for (const r of rendered) {
        (shownByPack[r.pack] ??= []).push(lessonKey(r.lesson));
      }
      // Advances the run's shared injection ordinal, so a lesson shown here is
      // suppressed on the next edit and the per-edit cooldown clock keeps
      // moving during stretches with no edits at all.
      const state = markInjection(runDir, shownByPack);
      appendInjection(runDir, {
        timestamp: new Date().toISOString(),
        file: promptJoinKey(state.injectionSeq),
        packs: packNames,
        lessons,
      });
    }

    return { block, lessons, packs: packNames };
  } catch (e) {
    // `logError`, not `logDebug`, and the difference is the whole point. Null is
    // this module's documented common case ("most prompts are not about anything
    // the corpus has a rule for"), so a silent failure is indistinguishable from
    // ordinary quiet — a corrupt `seen-lessons.json` or a malformed `pack.json`
    // would turn the channel off for an entire session with nothing in the log.
    // `logDebug` is a no-op unless MARVEL_DEBUG=1, which made that the default.
    // The per-edit channel's structurally identical catch already does this.
    logError('Prompt injection error (fail-open)', e, context);
    return null;
  }
}
