/**
 * Lesson key — stable hash for a lesson row.
 *
 * Single source of truth shared between:
 *   - lib/seen-lessons (writes keys into runDir/seen-lessons.json)
 *   - guardrails/pack-loader.buildEnhancedContext (filters lessons via the
 *     seen-set; must produce IDENTICAL keys or every lesson re-injects)
 *
 * Both files used to inline this 3-line helper. Two byte-identical copies
 * were a silent-drift hazard: any rewording of the input mix would corrupt
 * the dedup index for every existing run. crypto.createHash is the only
 * runtime dependency, so this module has no fs/path coupling and is safe
 * for the guardrails layer (which is consumed by the eval harness).
 *
 * Hash inputs: `${timestamp}|${title}|${actionable}`.
 *
 * `actionable` is included so two lessons that share a title but diverge
 * on guidance text (e.g., post-/marvel-reflect refinement) get distinct
 * keys. Each component falls back to '' when missing so malformed rows
 * still produce a deterministic key rather than colliding under empty-
 * string identity.
 */

import { createHash } from 'crypto';

export function lessonKey(lesson: {
  timestamp?: string;
  title?: string;
  actionable?: string;
}): string {
  const parts = [lesson.timestamp ?? '', lesson.title ?? '', lesson.actionable ?? ''];
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

/**
 * The identifier a lesson is fetched by: `marvel_search_lessons` with `id`, or
 * `cli lesson <id>`. The session context prints one per universal lesson.
 *
 * Derived from the pack and the title because a lesson row has no identifier
 * of its own: `run_id` is absent from some rows and shared by others. So it
 * survives reordering and any edit to the body, and changes when the lesson is
 * retitled or moved to another pack. Nothing stores it, so a change costs only
 * the copy an agent may still hold from an earlier session context.
 */
export function lessonId(pack: string, title: string): string {
  return createHash('sha1').update(`${pack}::${title}`).digest('hex').slice(0, LESSON_ID_LENGTH);
}

const LESSON_ID_LENGTH = 8;
export const LESSON_ID_PATTERN = new RegExp(`^[0-9a-f]{${LESSON_ID_LENGTH}}$`);
