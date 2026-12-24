/**
 * Ranked search over the MARVEL lesson corpus — the scorer, with no I/O.
 *
 * `rankLessons` takes the packs it ranks, so this module reads no files, holds
 * no state, and can be exercised against fixture packs at its own interface.
 * Its two consumers reach it from opposite directions:
 *
 *   `mcp/lesson-search.ts` — loads the live corpus and exposes it as the
 *     `marvel_search_lessons` tool. The PULL half: injection fires only before
 *     an Edit/Write, so exploring, reviewing a diff, and choosing a convention
 *     otherwise see nothing, and a lesson suppressed as already-shown cannot be
 *     recovered once it scrolls out of attention.
 *   `lib/prompt-injection.ts` — ranks the same corpus against a user prompt.
 *     The PUSH half at the other end of the same turn.
 *
 * It lives in `lib/` rather than `mcp/` because of that second consumer. `mcp/`
 * is the tool-surface layer and already depends downward on `lib/` and
 * `guardrails/`; a `lib/` module importing back up into it would make the two
 * directories mutually dependent, and an import cycle also breaks `jest.mock`
 * factories in the specs on either side of it.
 */

import { lessonAppliesToFile, type LoadedPack } from '../guardrails/pack-loader';
import { sanitizeLessonText, type Lesson } from '../guardrails/lesson';
import { CONTENT_MATCH_MIN_TOKENS, contentKeywords } from './edit-content-match';
import { decayInfo } from './decay';
import { LESSON_ID_PATTERN, lessonId } from './lesson-key';
import { LESSON_FIELD_LIMITS } from '../types/implicit-marvel';
import type { InconclusiveReason } from '../events/contract';

export const SEARCH_LIMITS = {
  DEFAULT: 8,
  MAX: 25,
  /**
   * Elements of `filesAffected` rendered per hit.
   *
   * `LESSON_FIELD_LIMITS.METADATA` bounds each element and nothing bounded the
   * count, which made this the one field in `toHit` with no end-to-end bound:
   * every sibling is capped by `normalizeLesson`, by the limits table, or by
   * `SEARCH_LIMITS.MAX`, so a single row could spend an unbounded share of the
   * budget those limits exist to protect — 200 chars x n, across up to `MAX`
   * hits. This is the only sink that renders the field as *text*; everywhere
   * else it feeds `fileFamily()` for glob matching, where element count is free.
   *
   * Sized as evidence, not as a manifest: the field exists to show where a
   * lesson was observed, and a reader who needs the full list has `id`.
   */
  MAX_FILES_AFFECTED: 12,
  /**
   * Interface pattern or job IDs rendered per hit, per kind. A Composition
   * Lesson normally names one or two; the cap exists for the same reason as
   * `MAX_FILES_AFFECTED`, so a malformed row cannot spend the response budget.
   */
  MAX_SURFACE_IDS: 12,
} as const;

export type SearchDetail = 'concise' | 'full';

export interface LessonHit {
  /**
   * `pack::title` — the key the utility ledger already uses. Semantic on
   * purpose: a natural-language identifier is one the model can act on without
   * a second lookup, which a UUID would require.
   */
  id: string;
  pack: string;
  title: string;
  actionable: string;
  /**
   * Query tokens this lesson matched, so the ranking is inspectable. With a
   * surface filter, the interface pattern or job IDs that admitted it come first.
   */
  matched: string[];
  /** True when `path` was supplied and this lesson gates onto that file. */
  appliesToPath?: boolean;
  /**
   * Typed `string`, not `Lesson['scope']`: the loader never rejects a row, so
   * what arrives here is whatever the JSONL said, and it is sanitized below
   * rather than trusted to be one of the three declared values.
   */
  scope?: string;
  /** Capped at `SEARCH_LIMITS.MAX_FILES_AFFECTED`; see `filesAffectedTotal`. */
  filesAffected?: string[];
  /** Present only when `filesAffected` was truncated — the true element count. */
  filesAffectedTotal?: number;
  lastValidatedAt?: string | null;
  ageDays?: number;
  /** Composition Lessons: `provisional` or `confirmed`. Returned at every detail level. */
  validationStatus?: string;
  /** Composition Lessons: the interface pattern and job IDs the lesson is keyed to. */
  surface?: { patterns: string[]; jobs: string[] };
  /** Only on a lookup by `id`: why the rule exists. */
  description?: string;
}

export interface SearchResult {
  hits: LessonHit[];
  /** Lessons that cleared the relevance gate, before `limit` was applied. */
  matched: number;
  returned: number;
  dropped: number;
  /**
   * The corpus itself failed to load. Distinct from an ordinary miss: no
   * conclusion about what rules exist may be drawn from these results.
   *
   * Narrower than `inconclusive`, and always accompanied by it — this is the
   * one failure severe enough to also raise `isError` at the MCP boundary.
   */
  corpusUnavailable?: true;
  /**
   * The search never reached the corpus, so `hits: []` says nothing about
   * whether a rule exists — the query had no searchable terms, the named pack
   * does not exist, or the corpus failed to load.
   *
   * This is the single bit a caller branches on, because it is the only
   * question an empty result raises: may I conclude "no rule was recorded"?
   * Three parallel per-reason booleans would put that conclusion behind an
   * enumeration, and a caller that forgets one member of it reads a failed
   * search as an ordinary miss.
   */
  inconclusive?: true;
  /**
   * Which branch made the result inconclusive. A caller branches on `inconclusive`;
   * this is for telemetry, which counts the branches separately.
   */
  inconclusiveReason?: InconclusiveReason;
  /** Present whenever results were withheld or nothing matched. Never silent. */
  note?: string;
}

/**
 * A zero-hit result that must NOT be read as "no rule was recorded".
 *
 * Every early return in `rankLessons` goes through here rather than building
 * the shape inline, so `inconclusive` cannot be omitted by a branch added
 * later. The flag is the contract `TOOL_DESCRIPTION` leans on; a branch that
 * forgets it silently licenses the model to proceed unconstrained, which is the
 * worst outcome this tool can produce.
 */
function inconclusive(reason: InconclusiveReason, note: string): SearchResult {
  return {
    hits: [],
    matched: 0,
    returned: 0,
    dropped: 0,
    inconclusive: true,
    inconclusiveReason: reason,
    ...(reason === 'corpus_unavailable' ? { corpusUnavailable: true as const } : {}),
    note,
  };
}

export interface SearchOptions {
  /** Ignored when `id` is given. */
  query?: string;
  /**
   * Fetch one lesson exactly: the code the session context prints at the end
   * of a line (`lessonId`), or the `id` of an earlier hit. No ranking, and the
   * other options do not apply.
   */
  id?: string;
  path?: string;
  pack?: string;
  /**
   * The ID of an interface pattern. With it, or
   * with `job`, only Composition Lessons keyed to one of the two are returned,
   * whatever the query says; the query then only ranks them.
   */
  surfacePattern?: string;
  /** The ID of a user job. See `surfacePattern`. */
  job?: string;
  detail?: SearchDetail;
  limit?: number;
}

/**
 * Shared-token floor for a match.
 *
 * `CONTENT_MATCH_MIN_TOKENS` (2) is tuned for injection, where the haystack is a
 * whole diff and one shared token is a coincidence. A search query is not a
 * diff: "mocking" is a deliberate, fully-specified request that tokenizes to one
 * word, and requiring two would return nothing for it. So the floor is the
 * query's own size when the query is smaller than the injection floor — a
 * one-token query needs one hit, everything else still needs two.
 */
function requiredShared(queryTokenCount: number): number {
  return Math.max(1, Math.min(CONTENT_MATCH_MIN_TOKENS, queryTokenCount));
}

/**
 * Light suffix folding, applied to both sides of the comparison.
 *
 * Search-local rather than pushed down into `contentKeywords`, because the two
 * callers compare different things. Injection matches a *diff* against lesson
 * prose, where the literal identifier is the signal and folding `filters` into
 * `filter` would loosen a gate that currently works. A query is prose on both
 * sides, so `mock` has to reach `mocking` or the corpus answers "no rule was
 * recorded" for a rule it holds.
 *
 * A trailing `e` is deliberately not dropped as well (which would let `caching`
 * reach `cache`): it conflates enough unrelated stems to displace the correct
 * answer. For the same reason this is not a real stemmer: the
 * failure mode of over-folding is a confident wrong hit, which costs more here
 * than a miss.
 */
const SUFFIXES = ['ing', 'ed', 'es', 's'] as const;
const MIN_STEM_LENGTH = 4;

function stripOnce(word: string): string {
  for (const suffix of SUFFIXES) {
    if (word.length - suffix.length >= MIN_STEM_LENGTH && word.endsWith(suffix)) {
      return word.slice(0, word.length - suffix.length);
    }
  }
  return word;
}

/**
 * Fold a word to its stem. **Idempotent** — `stem(stem(w)) === stem(w)` — which
 * is the property the whole fold rests on, because query and lesson are folded
 * independently and then compared for exact equality.
 *
 * A single strip is not enough, and fails on a whole class of words rather than
 * on odd ones. Stripping `es` off `processes` leaves `process`, which is itself
 * strippable, while `process` on the query side strips to `proces` — so every
 * `-ss`/`-us` noun folds its singular and plural to *different* stems and they
 * can never match. `process`/`class`/`status`/`access` are all common words in
 * lesson prose. Worse, it is length-dependent (`pass`/`passes` unify by accident,
 * being one character too short to strip again), so fixtures miss it.
 *
 * Iterating to a fixed point makes the invariant structural instead of
 * something each new suffix has to be checked against by hand.
 */
function stem(word: string): string {
  let current = word;
  for (;;) {
    const stripped = stripOnce(current);
    if (stripped === current) return current;
    current = stripped;
  }
}

/**
 * `contentKeywords`, morphology-folded for prose-against-prose comparison.
 *
 * Identifier splitting is enabled here and disabled for the injection gate that
 * shares `contentKeywords` — see that function's header. Ranking wants every
 * spelling of a name, because a weak match only sorts lower; a boolean gate
 * calibrated on independent signals does not.
 *
 * Both SIDES of the comparison must use this. Splitting the lesson corpus but
 * not the query would leave `OrderCacheClient` in a prompt unable to reach the
 * `order` it was split into on the other side — the exact miss the split exists
 * to close, reintroduced by asymmetry.
 */
function searchKeywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of contentKeywords(text, { splitIdentifiers: true })) out.add(stem(token));
  return out;
}

/**
 * Lesson text the query is matched against.
 *
 * `title` and `actionable` are the two fields `normalizeLesson` sanitizes on the
 * load path, so they are the two that can be returned verbatim. Every other
 * field — `description`, `scope`, `context.*` — arrives raw and must be
 * sanitized at this seam before it reaches the model (see `toHit`).
 */
function searchableText(lesson: Lesson): string {
  return `${lesson.title ?? ''} ${lesson.actionable ?? ''}`;
}

/**
 * Bound and de-structure any string this module emits that it did not already
 * receive sanitized.
 *
 * That is three sources, not one: lesson fields the load path left raw
 * (`pack-loader` sanitizes only `title` and `actionable`), pack names, which are
 * `readdir` entries, and the caller's own `query`/`pack`, which the notes echo
 * back. The echo is the one that matters most — it needs no write access to the
 * corpus, only a query composed from a diff or an issue body the agent is
 * already reading.
 *
 * `JSON.stringify` at the transport layer is not a substitute: it escapes C0,
 * `"` and `\` but passes U+0085/U+2028/U+2029 through literally, so an echoed
 * query can open a line of its own inside a tool result the model is told is
 * binding.
 *
 * Takes `unknown`, not `string`, because the static types here describe what
 * `_lesson.schema.json` promises rather than what the file contains: the loader
 * never rejects a row, and the validator only warns, so `scope: 3` or a numeric
 * `last_validated_at` arrives typed `string` and is not one. `sanitizeLessonText`
 * calls `.replace`, so the unsanitized value would throw a raw `TypeError` out
 * of `rankLessons` — past the `inconclusive`/`corpusUnavailable` contract
 * entirely, and taking the corpus-wide eval sweep down with it.
 *
 * `JSON.stringify` rather than `String`, because `String` is `ToPrimitive` and
 * so is neither total nor honest on the structured shapes a JSONL row can hold:
 * `{"packs":[…]}` renders as `"[object Object]"`, `["transferable"]` silently
 * unwraps to a plausible-looking `"transferable"`, and `{"toString": 0}` —
 * one own key, which `JSON.parse` will happily produce — shadows
 * `Object.prototype.toString` with a non-callable, falls through to `valueOf`,
 * and throws the very `TypeError` this seam exists to stop. `JSON.stringify`
 * cannot throw on anything `JSON.parse` produced, and renders a malformed
 * value as what the file actually said.
 *
 * Coerced rather than dropped: the point of this seam is that a row's own text
 * reaches the reader, and `"3"` is an honest rendering of what the JSONL said.
 */
function safeField(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return sanitizeLessonText(text, LESSON_FIELD_LIMITS.METADATA);
}

/** Pack names are `readdir` entries, so they are emitted through the seam too. */
function packNames(packs: LoadedPack[]): string {
  return packs
    .map((p) => safeField(p.name))
    .sort()
    .join(', ');
}

interface Scored {
  lesson: Lesson;
  pack: string;
  matched: string[];
  /** How many of the requested interface pattern and job IDs the lesson is keyed to. */
  keyed: number;
  /** Summed IDF of `matched`. See {@link inverseDocumentFrequency}. */
  relevance: number;
  appliesToPath: boolean;
  freshness: number;
}

/**
 * How much a shared stem says about a lesson, as `ln(total / (1 + df))`.
 *
 * Counting shared tokens treats every word as equally telling, which holds for a
 * keyword query and fails for prose. A question or a task description carries
 * far more ordinary English than a keyword query does, and a lesson corpus's
 * most frequent stems ARE ordinary English — `before`, `test`, `call`, `read`,
 * `check`, `need`, `exist`. Under a raw count, a long lesson colliding on four of
 * those outranks the one lesson that names the subject, because the subject
 * contributes a single token.
 *
 * `1 +` in the denominator keeps an unseen stem finite rather than dividing by
 * zero — reachable because the query is tokenized independently of the corpus.
 * The matching `1 +` in the numerator keeps every weight strictly POSITIVE, and
 * that is load-bearing at fixture scale rather than cosmetic. Unsmoothed,
 * `log(N / (1 + df))` reaches zero one document early — at `df === N - 1` — so
 * in a two-lesson pack every stem unique to one lesson weighs exactly 0, every
 * shared stem weighs the same negative amount, and `relevance` ties at 0 for
 * everything. Ranking then falls through to the title tie-break and a
 * two-token match can outrank a five-token one. A full-size corpus never gets
 * near that, but fixtures are the only executable guard this ranker has, so a
 * scale where the weighting silently vanishes is a scale where its tests prove
 * nothing.
 *
 * Deliberately not TF-IDF: term frequency within a lesson is noise at this
 * length (an actionable is a few sentences) and would reward repetition.
 */
function inverseDocumentFrequency(
  documentFrequency: Map<string, number>,
  totalDocuments: number,
): (stem: string) => number {
  return (stem) => Math.log((totalDocuments + 1) / (1 + (documentFrequency.get(stem) ?? 0)));
}

/**
 * Rank order, most significant first:
 *   1. path applicability   — the injector's file gate, as a ranking signal
 *   2. surface keys         — a lesson keyed to both the requested interface
 *                             pattern and job ranks above one keyed to either.
 *                             Without a surface filter every lesson has 0, so
 *                             this key ties and changes nothing
 *   3. weighted relevance   — how much the shared tokens actually distinguish
 *   4. decay multiplier     — a stale lesson loses to a revalidated peer
 * A tuple comparator rather than weighted magic numbers, so a change in
 * ordering is a change someone can read.
 *
 * Applicability outranks relevance because `path` means "this is the file in
 * view": a `.ts` lesson sharing three query tokens must not outrank a
 * `.py`-applicable one sharing two when the caller named a `.py` file. No flag
 * is needed for the no-path case — `appliesToPath` is then `false` for every
 * lesson, so this key ties and relevance decides, exactly as before.
 *
 * Relevance ranks but never admits: which lessons are candidates at all is
 * decided by the `floor` on shared-token COUNT in `rankLessons`, upstream and
 * unweighted. Keeping the gate on the count is what preserves silence on an
 * off-domain query — weighting could otherwise let one rare coincidental token
 * outscore the floor and break the "no rule was recorded" answer.
 *
 * Note this ranks rather than filters, which is where search deliberately
 * differs from injection: `pack-loader` *drops* non-applicable lessons before
 * ranking. A search that hid them would answer "no rule was recorded" for a
 * lesson that exists and merely gates elsewhere — the one inference this tool
 * must never invite. They rank below instead.
 */
function compareHits(a: Scored, b: Scored): number {
  if (a.appliesToPath !== b.appliesToPath) return a.appliesToPath ? -1 : 1;
  if (a.keyed !== b.keyed) return b.keyed - a.keyed;
  if (a.relevance !== b.relevance) return b.relevance - a.relevance;
  if (a.freshness !== b.freshness) return b.freshness - a.freshness;
  return a.lesson.title.localeCompare(b.lesson.title);
}

/** The one place the `id` format is written. Pack name must already be sanitized. */
function joinHitId(sanitizedPack: string, title: string): string {
  return `${sanitizedPack}::${title}`;
}

/**
 * Build a `LessonHit.id` from a RAW pack name.
 *
 * Exported because a caller resolving a hit back to its `Lesson` has to
 * reproduce this string exactly, and the pack name reaching `id` has been
 * through `safeField` — so re-deriving it from a raw `readdir` name looks right
 * and silently fails to match. Takes the raw name and sanitizes once here;
 * `sanitizeLessonText` is not idempotent (it can prepend `\` and appends `…` on
 * truncation), so this must never be handed an already-sanitized name.
 */
export function lessonHitId(rawPackName: string, title: string): string {
  return joinHitId(safeField(rawPackName), title);
}

function toHit(scored: Scored, detail: SearchDetail, pathGiven: boolean): LessonHit {
  const { lesson, pack, matched } = scored;
  const hit: LessonHit = {
    // `Scored.pack` is already sanitized, so it joins directly rather than
    // going through `lessonHitId` and being sanitized twice.
    id: joinHitId(pack, lesson.title),
    pack,
    title: lesson.title,
    actionable: lesson.actionable,
    matched,
  };
  if (pathGiven) hit.appliesToPath = scored.appliesToPath;
  // At every detail level, unlike the provenance under `full`: a provisional
  // lesson is not yet confirmed guidance, so its status cannot be something a
  // concise reader never sees.
  if (lesson.validation_status !== undefined) {
    hit.validationStatus = safeField(lesson.validation_status);
  }
  const keys = surfaceKeys(lesson);
  if (keys.patterns.length > 0 || keys.jobs.length > 0) {
    hit.surface = {
      patterns: keys.patterns.slice(0, SEARCH_LIMITS.MAX_SURFACE_IDS).map(safeField),
      jobs: keys.jobs.slice(0, SEARCH_LIMITS.MAX_SURFACE_IDS).map(safeField),
    };
  }
  if (detail === 'full') {
    const info = decayInfo(lesson);
    if (lesson.scope) hit.scope = safeField(lesson.scope);
    const files = lesson.context?.files_affected;
    if (Array.isArray(files)) {
      const strings = files.filter((f) => typeof f === 'string');
      hit.filesAffected = strings.slice(0, SEARCH_LIMITS.MAX_FILES_AFFECTED).map(safeField);
      // Withheld, not silent — the same rule `note` follows for `dropped`. A
      // truncated evidence list that looks complete is worse than a short one,
      // because the reader judges scope from it.
      if (strings.length > hit.filesAffected.length) hit.filesAffectedTotal = strings.length;
    }
    hit.lastValidatedAt = info.validatedAt ? safeField(info.validatedAt) : info.validatedAt;
    hit.ageDays = Math.round(info.ageDays);
  }
  return hit;
}

interface SurfaceFilter {
  pattern?: string;
  job?: string;
}

/** The requested IDs. A repository chooses their form, so they are compared without case. */
function surfaceFilterFrom(options: SearchOptions): SurfaceFilter | undefined {
  const pattern = options.surfacePattern?.trim() || undefined;
  const job = options.job?.trim() || undefined;
  return pattern || job ? { pattern, job } : undefined;
}

/**
 * The interface pattern and job IDs a lesson is keyed to.
 *
 * Read defensively: `normalizeLesson` passes `surface` through as the JSONL
 * wrote it and the validator only warns, so a row whose `surface` is a string,
 * or whose IDs are numbers, yields no keys rather than throwing out of
 * `rankLessons`.
 */
function surfaceKeys(lesson: Lesson): { patterns: string[]; jobs: string[] } {
  const raw: unknown = lesson.surface;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { patterns: [], jobs: [] };
  const ids = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  const { patterns, jobs } = raw as { patterns?: unknown; jobs?: unknown };
  return { patterns: ids(patterns), jobs: ids(jobs) };
}

/** Which of the requested IDs this lesson is keyed to, pattern first. */
function keyedIds(lesson: Lesson, filter: SurfaceFilter): string[] {
  const keys = surfaceKeys(lesson);
  const out: string[] = [];
  const keyed = (ids: string[], wanted: string | undefined) => ids.find((id) => id.toLowerCase() === wanted?.toLowerCase());
  out.push(...[keyed(keys.patterns, filter.pattern), keyed(keys.jobs, filter.job)].filter((id) => id !== undefined));
  return out;
}

/**
 * Every lesson `id` names: by `lessonId`, or by the `pack::title` a hit carries.
 * More than one only when two rows of a pack share a title.
 */
export function findLessonsById(
  packs: LoadedPack[],
  id: string,
): { pack: string; lesson: Lesson }[] {
  const wanted = id.trim();
  const byCode = LESSON_ID_PATTERN.test(wanted);
  return packs.flatMap((pack) =>
    pack.lessons
      .filter((lesson) =>
        byCode
          ? lessonId(pack.name, lesson.title) === wanted
          : lessonHitId(pack.name, lesson.title) === wanted,
      )
      .map((lesson) => ({ pack: pack.name, lesson })),
  );
}

function lookUpById(packs: LoadedPack[], id: string): SearchResult {
  const found = findLessonsById(packs, id);
  if (found.length === 0) {
    return inconclusive(
      'unknown_id',
      `No lesson has the id "${safeField(id)}", so nothing was read: draw no conclusion about whether ` +
        `a rule exists. An id changes when its lesson is retitled. Search by \`query\` with the ` +
        `words of the line or title you have.`,
    );
  }
  const hits = found.map(({ pack, lesson }) => ({
    ...toHit(
      { lesson, pack: safeField(pack), matched: [], keyed: 0, relevance: 0, appliesToPath: false, freshness: 0 },
      'full',
      false,
    ),
    ...(typeof lesson.description === 'string' && lesson.description.trim()
      ? { description: sanitizeLessonText(lesson.description, LESSON_FIELD_LIMITS.DESCRIPTION) }
      : {}),
  }));
  return { hits, matched: hits.length, returned: hits.length, dropped: 0 };
}

/**
 * Rank `packs` against a query. Pure — no filesystem, no clock beyond decay's
 * own `Date.now()` default — so search behaviour is exercised against fixture
 * packs at its own interface rather than through the live corpus, which changes
 * every time someone teaches a lesson.
 */
export function rankLessons(packs: LoadedPack[], options: SearchOptions): SearchResult {
  const detail = options.detail ?? 'concise';
  const limit = Math.min(Math.max(1, options.limit ?? SEARCH_LIMITS.DEFAULT), SEARCH_LIMITS.MAX);

  // An unloadable corpus and a genuine miss both produce zero hits, and the
  // difference matters more than anything else this function reports: "no rule
  // was recorded" invites the agent to proceed unconstrained, and it must never
  // be said on behalf of a corpus that simply failed to load.
  if (packs.length === 0) {
    return inconclusive(
      'corpus_unavailable',
      'MARVEL loaded zero packs — lesson search is broken, not empty. Draw no conclusion ' +
        'about whether rules exist for this topic. Check that the server is running from the ' +
        'repository root and that marvel/packs is present.',
    );
  }

  if (options.id !== undefined) return lookUpById(packs, options.id);

  const query = options.query ?? '';
  // Sanitized once, here, rather than at each of the four notes that echo them —
  // a per-note guard is what the next note added would forget.
  const echoedQuery = safeField(query);
  const echoedPack = options.pack ? safeField(options.pack) : undefined;
  const surfaceFilter = surfaceFilterFrom(options);
  const echoedSurface = surfaceFilter
    ? safeField([surfaceFilter.pattern, surfaceFilter.job].filter(Boolean).join(' or '))
    : undefined;

  // Keyed by stem, valued by the word the caller actually typed: `matched` is
  // there to make the ranking inspectable, and a reader shown `mock` for a query
  // they wrote as `mocking` would reasonably wonder what else was rewritten.
  const queryTerms = new Map<string, string>();
  // Same options as `searchKeywords` uses on the lesson side; see its header on
  // why both sides must agree.
  for (const token of contentKeywords(query, { splitIdentifiers: true })) {
    const folded = stem(token);
    if (!queryTerms.has(folded)) queryTerms.set(folded, token);
  }

  // A surface filter is a complete question on its own, so a query with no
  // searchable words only loses the ranking, not the search.
  if (queryTerms.size === 0 && !surfaceFilter) {
    return inconclusive(
      'no_terms',
      `No searchable terms in "${echoedQuery}" — every word was too short or too generic. ` +
        `Nothing was searched, so draw no conclusion about whether a rule exists. ` +
        `Re-query with the domain nouns you care about (e.g. "http retry backoff", "pytest fixture scope").`,
    );
  }

  const selected = options.pack ? packs.filter((p) => p.name === options.pack) : packs;
  if (options.pack && selected.length === 0) {
    return inconclusive(
      'unknown_pack',
      `No pack named "${echoedPack}", so nothing was searched — draw no conclusion about whether ` +
        `a rule exists. Retry without the pack filter, or with one of: ${packNames(packs)}.`,
    );
  }

  // The `packs.length === 0` gate above only catches a corpus that failed at the
  // `pack.json` layer. Everything below it collapses to `lessons: []` — an absent
  // `lessons.jsonl`, a read error, or every row failing `JSON.parse` (a write
  // interrupted mid-flight leaves exactly that) all return `[]` from `loadLessons`
  // and still produce a fully-formed `LoadedPack`. Those reach the zero-hit note
  // below and are reported as "no rule was recorded", which is the inversion this
  // function exists to prevent, stated more confidently for one pack than the
  // whole-corpus case states it for all of them.
  //
  // A genuinely empty pack is indistinguishable from an unreadable one here, so
  // it is answered `inconclusive` too. That is the safe direction: an empty pack
  // is degenerate, and the cost of being wrong about it is a re-query, whereas
  // the cost of being wrong the other way is a licence to proceed unconstrained.
  if (selected.every((p) => p.lessons.length === 0)) {
    const scopeNote = options.pack
      ? `Pack "${echoedPack}" loaded, but its \`lessons.jsonl\` holds nothing`
      : 'Every loaded pack came back with no lessons';
    return inconclusive(
      // Only a corpus-wide absence is a tool failure: with a `pack` filter the
      // rest of the corpus is still searchable, so the model should re-query
      // rather than see the tool fail.
      options.pack ? 'empty_pack' : 'corpus_unavailable',
      `${scopeNote} — missing, unreadable, or failed to parse. ` +
        `Nothing was searched, so draw no conclusion about whether a rule exists. ` +
        `Check stderr for a load error.`,
    );
  }

  const floor = requiredShared(queryTerms.size);

  // Tokenize the corpus once, up front, and derive document frequency from the
  // same pass. Two things about the scope are deliberate:
  //
  // Over `packs`, not `selected`: document frequency is a property of the
  // corpus. Deriving it from a single `pack`-filtered subset would make that
  // pack's own vocabulary look rare and invert the weighting exactly when the
  // caller has narrowed to the pack they already believe is relevant.
  //
  // Hoisted out of the scoring loop rather than added alongside it, so each
  // lesson is still tokenized exactly once. For an unfiltered search that is
  // the cost it always was. A `pack`-filtered search does pay more than before
  // — the whole corpus rather than the one pack — which is the price of a
  // frequency table that means the same thing whichever pack you asked for.
  const documentFrequency = new Map<string, number>();
  const candidates: {
    pack: LoadedPack;
    lesson: Lesson;
    stems: Set<string>;
    freshness: number;
  }[] = [];

  for (const pack of packs) {
    for (const lesson of pack.lessons) {
      if (!lesson.title || !lesson.actionable) continue;
      const info = decayInfo(lesson);
      // A hard-expired lesson is excluded from injection; search must not
      // quietly reintroduce it as live guidance. Excluded from the frequency
      // table too — it is not a document anyone can retrieve.
      if (info.excluded && info.reason === 'expired') continue;

      const stems = searchKeywords(searchableText(lesson));
      for (const stem of stems) {
        documentFrequency.set(stem, (documentFrequency.get(stem) ?? 0) + 1);
      }
      candidates.push({ pack, lesson, stems, freshness: info.multiplier });
    }
  }

  const idf = inverseDocumentFrequency(documentFrequency, candidates.length);
  const selectedNames = new Set(selected.map((pack) => pack.name));
  const scored: Scored[] = [];

  for (const { pack, lesson, stems, freshness } of candidates) {
    if (!selectedNames.has(pack.name)) continue;

    // With a surface filter the IDs decide admission and the query only ranks.
    // A caller asking for one pattern wants every lesson keyed to it, including one
    // whose wording shares nothing with the query it happened to write.
    const keyed = surfaceFilter ? keyedIds(lesson, surfaceFilter) : [];
    if (surfaceFilter && keyed.length === 0) continue;

    const matched: string[] = [];
    const matchedStems: string[] = [];
    for (const stem of stems) {
      const term = queryTerms.get(stem);
      if (!term) continue;
      matched.push(term);
      matchedStems.push(stem);
    }
    // The gate stays on the unweighted COUNT. Admission and ranking answer
    // different questions, and letting a single rare token buy admission is
    // what would end the tool's silence on off-domain queries.
    if (keyed.length === 0 && matched.length < floor) continue;

    // Summed over a SORTED stem list, not in each lesson's own text order.
    // Floating-point addition is commutative but not associative, so two
    // lessons matching the identical stems in different textual order would
    // otherwise land a ULP apart — and `compareHits` tests `relevance` with
    // exact `!==`, so that 1e-16 would rank them and the freshness key below it
    // would never run. Sorting makes equal stem sets sum bit-identically, which
    // is what keeps "a stale lesson loses to a revalidated peer" reachable.
    const relevance = matchedStems
      .slice()
      .sort()
      .reduce((sum, stem) => sum + idf(stem), 0);

    scored.push({
      lesson,
      // Sanitized here rather than in `toHit`, because this is where the
      // `readdir` entry stops being a directory name and becomes output —
      // `pack` and the `id` built from it are returned at the default
      // `concise` detail, not just under `full`.
      pack: safeField(pack.name),
      // The IDs are the caller's own input, echoed back, so they go through the
      // same seam as every other emitted string here.
      matched: [...keyed.map(safeField), ...matched.sort()],
      keyed: keyed.length,
      relevance,
      appliesToPath: options.path ? lessonAppliesToFile(lesson, options.path) : false,
      freshness,
    });
  }

  scored.sort(compareHits);
  const kept = scored.slice(0, limit);
  const dropped = scored.length - kept.length;

  const result: SearchResult = {
    // Truthiness, matching the `appliesToPath` test above. `path: ''` is a
    // plausible fill for an optional string the model has no value for; testing
    // `!== undefined` here while testing truthiness there made every hit report
    // `appliesToPath: false` — positively asserting that no lesson applies to a
    // file that was never evaluated.
    hits: kept.map((s) => toHit(s, detail, Boolean(options.path))),
    matched: scored.length,
    returned: kept.length,
    dropped,
  };

  if (scored.length === 0 && echoedSurface) {
    result.note =
      `No Composition Lesson is keyed to ${echoedSurface}${echoedPack ? ` in pack "${echoedPack}"` : ''}. ` +
      `None was recorded for it, which does not mean the choice is unconstrained: the ` +
      `project's own design rules still apply. Search again without surface_pattern ` +
      `and job to find lessons by their wording.`;
  } else if (scored.length === 0) {
    result.note =
      `No lesson matched "${echoedQuery}"${echoedPack ? ` in pack "${echoedPack}"` : ''}. ` +
      `This means no rule was recorded for it — not that the topic is unconstrained. ` +
      `Try broader terms, or drop the pack filter. Packs: ${packNames(packs)}.`;
  } else if (dropped > 0) {
    result.note =
      `${scored.length} lessons matched; showing the top ${kept.length}. ` +
      `${dropped} withheld — narrow with \`pack\` or a more specific query, or raise \`limit\` (max ${SEARCH_LIMITS.MAX}).`;
  }

  return result;
}
