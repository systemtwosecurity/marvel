/**
 * `marvel_search_lessons` against the live corpus.
 *
 * The ranking itself lives in `lib/lesson-ranking.ts` and is pure. What is left
 * here is the one thing that is not: loading the corpus off disk. Keeping that
 * split means the scorer is reachable from `lib/prompt-injection.ts` without
 * `lib/` depending upward on `mcp/` — see the ranking module's header.
 *
 * The ranking API is re-exported rather than re-homed so `mcp/server.ts`, the
 * eval cases, and `lesson-search.spec.ts` keep importing from where they always
 * have; this module remains the tool-surface address for search.
 */

import { loadAllPacks } from '../guardrails/pack-loader';
import { rankLessons, type SearchOptions, type SearchResult } from '../lib/lesson-ranking';

export {
  rankLessons,
  lessonHitId,
  SEARCH_LIMITS,
  type LessonHit,
  type SearchDetail,
  type SearchOptions,
  type SearchResult,
} from '../lib/lesson-ranking';

/** `rankLessons` against the live corpus. */
export async function searchLessons(options: SearchOptions): Promise<SearchResult> {
  const { packs } = await loadAllPacks();
  return rankLessons(packs, options);
}
