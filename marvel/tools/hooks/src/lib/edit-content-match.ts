/**
 * Match the text of an edit against a lesson, so the lesson about what you are
 * *typing* outranks the one that merely shares your file extension.
 *
 * The gate in `lessonAppliesToFile` narrows by file family; this narrows by
 * content. It is deliberately a **ranking** signal and never a gate: a diff that
 * happens not to name the right identifier must not silence a lesson that still
 * applies.
 *
 * The rule that makes it work is subtractive. Language keywords (`const`,
 * `export`, `catch`, `null`) appear in lesson prose as ordinary words, so
 * matching on them scores every lesson against every diff. Drop those and what
 * survives is API vocabulary — `useState`, `asyncio.gather`, `isOpen` — which is
 * exactly the vocabulary a lesson names when it is about that API. A
 * `<Modal isOpen=…>` edit surfaces a lesson about modal state and an
 * `await asyncio.gather(...)` edit surfaces one about concurrency, while generic
 * `try/catch` and `z.enum` diffs surface nothing at all. Silence on a generic
 * diff is the correct answer, not a miss.
 *
 * Tokens are not weighted by document frequency across the corpus, so this
 * stays a pure function of two strings.
 *
 * That holds only at this scope: a BOOLEAN gate over a DIFF, where the haystack
 * is code and the stopword list already removes the words that recur. It does
 * not transfer to RANKING PROSE against the same corpus —
 * there the frequent tokens are ordinary English (`need`, `exist`, `check`),
 * which no syntax stopword list catches, and unweighted counting ranks a lesson
 * that merely shares connective words above the one that names the subject.
 * `mcp/lesson-search.ts` therefore does weight by document frequency, and the
 * two are consistent rather than in conflict.
 */

/**
 * Words that carry no signal about *what* is being edited: language syntax that
 * appears in every diff, plus the connective prose that appears in every lesson.
 */
const UNINFORMATIVE: ReadonlySet<string> = new Set([
  // TypeScript / JavaScript syntax
  'const', 'let', 'var', 'export', 'import', 'from', 'return', 'function', 'class',
  'interface', 'type', 'enum', 'async', 'await', 'this', 'new', 'void', 'string',
  'number', 'boolean', 'object', 'array', 'public', 'private', 'static', 'extends',
  'implements', 'readonly', 'undefined', 'null', 'true', 'false',
  // Control flow, shared across languages
  'try', 'catch', 'finally', 'throw', 'else', 'elif', 'while', 'switch', 'case',
  'break', 'continue', 'default', 'raise', 'with', 'lambda', 'yield', 'pass',
  'global', 'assert', 'match',
  // Python syntax
  'self', 'none', 'super', 'args', 'kwargs',
  // Connective prose that shows up in nearly every actionable
  'the', 'and', 'not', 'but', 'for', 'that', 'this', 'when', 'then', 'than',
  'must', 'never', 'always', 'only', 'should', 'code', 'file', 'files', 'line',
  'data', 'value', 'values', 'each', 'same', 'other', 'into', 'over', 'every',
  'use', 'used', 'using', 'via', 'per', 'any', 'all', 'more', 'most', 'both',
  // Conversational filler. Distinct from the group above, which is prose a
  // LESSON contains; this is prose a PERSON types when asking for something.
  // It matters because a query is now sometimes a whole user prompt, where
  // these words are most of the sentence. They are not merely frequent —
  // frequency alone is handled by the IDF weighting in `mcp/lesson-search.ts`.
  // They are frequent AND arbitrary: a prompt made only of filler would retrieve
  // an unrelated lesson on the strength of `take` and `another`, which are rare
  // enough in lessons to score well and say nothing at all about the subject.
  // Only words that can never be the point of a request belong here — `call`,
  // `read`, `check`, `next` can each be the point, so they are deliberately
  // absent.
  'take', 'takes', 'another', 'look', 'looks', 'tell', 'tells', 'what', 'think',
  'thinks', 'want', 'wants', 'thing', 'things', 'something', 'anything',
  'everything', 'nothing', 'really', 'maybe', 'probably', 'actually',
  'basically', 'please', 'sorry', 'thanks', 'okay', 'sounds', 'seem', 'seems',
  'guess', 'wonder', 'know', 'knows',
]);

/**
 * Minimum distinct informative tokens shared before an edit counts as being
 * *about* a lesson. One shared token is a coincidence — `open`, `close` and
 * `update` each collide with unrelated lessons on their own.
 */
export const CONTENT_MATCH_MIN_TOKENS = 2;

/** Shortest token worth comparing; below this everything collides. */
const MIN_TOKEN_LENGTH = 4;

// Dots are kept inside a token so `asyncio.gather` survives as one unit, then
// trimmed at the edges so a token ending a sentence still matches.
const TOKEN = /[a-z0-9][a-z0-9_.]*/g;

// A bare number is not vocabulary. `1000`, `4096` and `0.99` clear the length
// bar and are absent from the stop-word set, so two coincidental literals in a
// diff would satisfy CONTENT_MATCH_MIN_TOKENS against any lesson that quotes
// the same numbers in prose — and content relevance outranks file relevance in
// the ranker. Nothing real is lost: a version like `4.6.2` splits into segments
// that are all below MIN_TOKEN_LENGTH, so the chain is never kept either way.
const NUMERIC = /^[0-9.]+$/;

/**
 * Insert a separator at every camelCase / PascalCase boundary.
 *
 * Must run on the ORIGINAL text: `contentKeywords` lowercases before it
 * tokenizes, and lowercasing is precisely what destroys the boundary, so there
 * is no later point at which this could be recovered.
 *
 * Two patterns, not one. The first splits a lowercase-to-uppercase run
 * (`OrderCacheClient` -> `Order Cache Client`); the second splits an acronym
 * from the word it prefixes (`HTTPSProxy` -> `HTTPS Proxy`), which the first
 * leaves welded because there is no lowercase character at the seam.
 */
function splitIdentifiers(text: string): string {
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
}

/**
 * Informative lowercase tokens in `text`.
 *
 * A dotted expression yields both the whole chain and its segments: code says
 * `this.scheduler.refresh()` where the lesson says "scheduler refresh", so
 * whole-chain-only matching would miss every member call. The chain itself is
 * still emitted because a lesson naming an API exactly (`asyncio.gather`) should
 * match on that alone. Segments too short or too generic to distinguish
 * anything are dropped by the same two rules everything else goes through.
 *
 * A camelCase identifier carries the same claim in another notation, and with
 * `splitIdentifiers` enabled it gets the same whole-and-parts treatment:
 * `OrderCacheClient` yields the joined form plus `order`, `cache`, `client`.
 * Without it the joined form is the ONLY token, so text naming
 * `OrderCacheClient` cannot reach a lesson that says only "Order".
 *
 * That option is OFF by default, and which caller turns it on is a semantic
 * decision, not a tuning knob:
 *
 * RANKING (search, prompt retrieval) wants it. More ways to say the same thing
 * means more true matches, and a weaker match merely sorts lower.
 *
 * The BOOLEAN GATE below does not. `CONTENT_MATCH_MIN_TOKENS` is calibrated on
 * *independent* signals — "one shared token is a coincidence" — and the parts of
 * a single identifier are not independent of each other. They are also ordinary
 * English nouns (`service`, `config`, `package`, `version`), so one identifier
 * would reach the floor by itself: split, `const packageVersion =
 * this.configService.get('x')` matches any lesson about publishing package
 * versions, which the joined form correctly does not. Splitting there would not
 * tune the gate, it would silently redefine what the gate counts.
 */
export function contentKeywords(
  text: string,
  opts: { splitIdentifiers?: boolean } = {},
): Set<string> {
  const out = new Set<string>();
  collectTokens(out, text, true);
  if (opts.splitIdentifiers) {
    // Skipped when the text holds no camelCase at all — which is most lesson
    // prose, and this runs once per lesson per query.
    const split = splitIdentifiers(text);
    // Segments only. The separator this inserts lands INSIDE dotted chains, so
    // letting the split pass emit chains would invent ones the source never
    // contained — `this.scheduler.refreshRate` yields `this.scheduler.refresh`,
    // which then matches a lesson naming `scheduler.refresh` exactly. The real
    // chains were already collected by the pass above, from the untouched text.
    if (split !== text) collectTokens(out, split, false);
  }
  return out;
}

function collectTokens(out: Set<string>, text: string, emitChains: boolean): void {
  const keep = (token: string): void => {
    if (token.length < MIN_TOKEN_LENGTH) return;
    if (NUMERIC.test(token)) return;
    if (UNINFORMATIVE.has(token)) return;
    out.add(token);
  };

  for (const raw of text.toLowerCase().match(TOKEN) ?? []) {
    const token = raw.replace(/^\.+|\.+$/g, '');
    const segments = token.split('.').filter(Boolean);
    for (const segment of segments) keep(segment);
    // `cfg.id` clears the length bar only by counting its dot; require a
    // segment that stands on its own before the chain does.
    if (emitChains && segments.length > 1 && segments.some((s) => s.length >= MIN_TOKEN_LENGTH)) {
      keep(token);
    }
  }
}

/**
 * Whether `editContent` is about the same thing as `lessonText`.
 *
 * `editKeywords` is passed in already-tokenized because the caller compares one
 * edit against every lesson in a pack, and re-tokenizing the diff per lesson is
 * the whole cost of this check.
 */
export function isContentRelevant(editKeywords: Set<string>, lessonText: string): boolean {
  if (editKeywords.size === 0) return false;
  let shared = 0;
  for (const token of contentKeywords(lessonText)) {
    if (!editKeywords.has(token)) continue;
    shared += 1;
    if (shared >= CONTENT_MATCH_MIN_TOKENS) return true;
  }
  return false;
}
