import { LESSON_FIELD_LIMITS } from '../types/implicit-marvel';

/**
 * Lesson from lessons.jsonl
 */
export interface Lesson {
  timestamp: string;
  run_id: string;
  category: string;
  title: string;
  description: string;
  actionable: string;
  /**
   * ISO-8601 timestamp the lesson was last manually re-validated.
   * Defaults to `timestamp` when absent. Bumped by /marvel-validate.
   * Used for exponential relevance decay.
   */
  last_validated_at?: string;
  /**
   * ISO-8601 hard expiry. After this date the lesson is excluded from
   * injection regardless of decay state. Optional.
   */
  valid_until?: string;
  /**
   * Per-lesson decay half-life override. Defaults to 90 days.
   * Score multiplier at injection time is 0.5 ^ (age_days / half_life_days).
   */
  decay_half_life_days?: number;
  /**
   * `one-off` marks a locally-specific lesson (tied to a particular
   * function/file/enum) that doesn't generalize. It's rank-penalized below
   * `transferable` lessons in the same pack, so it only injects when it's directly
   * file-relevant or budget remains. Absent = transferable (the default).
   */
  /**
   * `universal` marks a lesson that applies regardless of which file is open
   * (e.g. "await or return every promise"). These are excluded from per-edit
   * injection and listed once in the session prefix instead — otherwise they
   * win a slot on every file and crowd out the file-specific lesson that only
   * had one chance to be said. See SESSION_CONTEXT_LIMITS.
   */
  scope?: 'transferable' | 'one-off' | 'universal';
  /**
   * The lesson's situation trigger, required on a `universal` lesson: the
   * moment its body applies, in words, written for an agent that does not yet
   * know it is at a decision point ("About to open a pull request whose code
   * depends on another unmerged one"). The model matches it by reading the
   * session context, which lists this line in place of the body; the body is
   * fetched by `lessonId`. So the line has to be recognisable from the action
   * about to be taken, not from what the rule concludes. `applies_to` holds the
   * other kind of trigger, a path trigger, which code matches.
   */
  applies_when?: string;
  /**
   * Required on a `universal` lesson: the heading its situation trigger is
   * listed under. A grouping for the reader only; it plays no part in matching.
   */
  domain?: LessonDomain;
  /**
   * Required on a `universal` lesson: worked examples of its situation trigger.
   * Test data, never shown to an agent. `match` holds moments the trigger
   * should be recognised in; `near_miss` holds moments that look similar where
   * the rule does not apply, since a trigger fails by firing falsely as well as
   * by missing.
   */
  trigger_examples?: { match: string[]; near_miss: string[] };
  /**
   * Command trigger: the body is injected before a Bash call whose command a
   * pattern matches. The command is matched as typed, followed by ` &` when
   * the call sets `run_in_background` and the command does not already end in `&`.
   */
  applies_on_command?: CodeTrigger;
  /**
   * Content trigger: the body is injected before an Edit or Write whose new
   * text (`new_string`, or `content`) a pattern matches, in a file ending with
   * one of `extensions` when the trigger lists any.
   */
  applies_on_content?: CodeTrigger & { extensions?: string[] };
  /**
   * Failure trigger: the body is injected after a Bash call fails, when a
   * pattern matches the command that failed.
   */
  applies_on_failure?: CodeTrigger;
  /**
   * Optional per-lesson file applicability. When `extensions` is set, the lesson
   * is filtered OUT of an edit whose file does not match any entry (e.g. a
   * `.spec.ts`-only lesson skipped on a non-test `.tsx` edit). An explicit empty
   * list applies everywhere. When this metadata is absent, uniformly typed
   * `context.files_affected` provide a conservative inferred file-family gate.
   *
   * `paths` narrows the same way but by repository glob, using the pack-level
   * `matchGlob` semantics. It exists because extension gating alone cannot
   * express "only controllers" or "only migrations", which would leave a broad
   * extension-gated pack with every lesson competing on every edit of that file
   * type. Both are ANDed when present.
   */
  applies_to?: {
    extensions?: string[];
    paths?: string[];
  };
  /**
   * Composition Lessons only: IDs of the interface patterns and user jobs the
   * lesson is about. Lesson search filters on them when the planning step asks
   * by pattern or job, because placement is decided before any file exists to
   * gate on. Read through `surfaceKeys` in
   * `lesson-ranking.ts`: the loader keeps this field as the JSONL wrote it.
   */
  surface?: {
    patterns?: string[];
    jobs?: string[];
  };
  /**
   * Composition Lessons only. `provisional`: drafted, not yet confirmed.
   * `confirmed`: accepted by its owner. `validated` is also accepted, as
   * free-form provenance.
   */
  validation_status?: 'provisional' | 'confirmed' | 'validated';
  context?: {
    files_affected?: string[];
    evidence_specs?: string[];
    acceptance_criteria?: string;
    confidence_before?: number;
    confidence_after?: number;
  };
}

/**
 * A trigger matched by code. `patterns` are JavaScript regular expression
 * sources, tried with no flags: the trigger fires when any one matches.
 * `examples` are test data, never shown to an agent: every `match` must fire
 * and no `near_miss` may, which the lesson validator checks.
 */
export interface CodeTrigger {
  patterns: string[];
  examples: { match: string[]; near_miss: string[] };
}

export const CODE_TRIGGER_FIELDS = {
  command: 'applies_on_command',
  content: 'applies_on_content',
  failure: 'applies_on_failure',
} as const;

export type CodeTriggerKind = keyof typeof CODE_TRIGGER_FIELDS;

export const CODE_TRIGGER_KINDS = Object.keys(CODE_TRIGGER_FIELDS) as CodeTriggerKind[];

export const CODE_TRIGGER_LIMITS = {
  MAX_PATTERNS: 6,
  MAX_PATTERN_CHARS: 300,
  /** What a pattern is run against: the head of a command or of an edit's new text. */
  MAX_SUBJECT_CHARS: 4000,
} as const;

/** The compiled pattern, or undefined when the source is not one a trigger may carry. */
export function compileTriggerPattern(source: unknown): RegExp | undefined {
  if (typeof source !== 'string' || source === '') return undefined;
  if (source.length > CODE_TRIGGER_LIMITS.MAX_PATTERN_CHARS) return undefined;
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

const compiledTriggers = new WeakMap<CodeTrigger, RegExp[]>();

export function codeTriggerFires(trigger: CodeTrigger, subject: string): boolean {
  let patterns = compiledTriggers.get(trigger);
  if (!patterns) {
    patterns = trigger.patterns.flatMap((source) => compileTriggerPattern(source) ?? []);
    compiledTriggers.set(trigger, patterns);
  }
  const head = subject.slice(0, CODE_TRIGGER_LIMITS.MAX_SUBJECT_CHARS);
  return patterns.some((pattern) => pattern.test(head));
}

/**
 * The headings a universal lesson's situation trigger is listed under, in the
 * order the session context lists them. Headings only: nothing is matched
 * against a domain. Closed, so the validator rejects a value that would
 * otherwise start a heading of its own.
 */
export const LESSON_DOMAINS = {
  'pull-requests': 'Pull requests',
  'git-history': 'Git history',
  shell: 'Shell and background commands',
  reporting: 'Reports, findings and replies',
  'ci-and-tests': 'CI and test failures',
  'renames-and-deletions': 'Renames and deletions',
  'comments-and-docs': 'Comments and docs',
  'agents-and-gates': 'Subagents and safety gates',
  'marvel-process': 'MARVEL process',
} as const;

export type LessonDomain = keyof typeof LESSON_DOMAINS;

export const isLessonDomain = (value: unknown): value is LessonDomain =>
  typeof value === 'string' && Object.hasOwn(LESSON_DOMAINS, value);

/** How a situation trigger must open: with the moment, not with the rule. */
export const APPLIES_WHEN_OPENING = /^(?:About to|Before|When|While|After) /;

/** The fewest worked examples of each kind a situation trigger carries. */
export const MIN_TRIGGER_EXAMPLES = 2;

export type LegacyLesson = Omit<Lesson, 'context' | 'domain'> & {
  domain?: unknown;
  context?: unknown;
  files_affected?: unknown;
  confidence_before?: unknown;
  confidence_after?: unknown;
  [key: string]: unknown;
};

/**
 * C0 controls plus DEL. Lesson text is rendered into two control planes that both
 * parse newlines structurally: the log line in `loadPackLessons`, and — far more
 * importantly — the `additionalContext` block the PreToolUse hook hands the model,
 * where a `\n` closes the `### <pack>` section and a bare `\r` overprints the line
 * above it. A row could therefore forge MARVEL's own `---\n*MARVEL applied N
 * lessons*` footer and append text that reads as a fresh system section, on every
 * edit in every developer's session rather than only the author's.
 */
// U+0085 (NEL) and U+2028/U+2029 read as line breaks to many renderers but
// survive a C0-only class, handing back the newline the strip exists to remove.
// They must be written as escapes: both are line terminators in JavaScript
// source too, so pasting them raw ends the regex literal mid-expression.
// eslint-disable-next-line no-control-regex -- strips C0 and DEL on purpose, plus NEL, LS and PS (see above)
export const CONTROL_CHARS_RE = /[\r\n\t\x00-\x1f\x7f\u0085\u2028\u2029]/g;

const stripControlChars = (s: string): string => s.replace(CONTROL_CHARS_RE, ' ');

/**
 * The same class as a fresh, non-global matcher, for asserting the strip worked.
 *
 * A factory rather than an exported constant for two reasons: `CONTROL_CHARS_RE`
 * carries `lastIndex` between `.test()` calls, so a caller sweeping many fields
 * with the shared instance would silently skip every other one; and writing the
 * class out a second time is how the detector and the stripper drift apart.
 */
export const controlCharMatcher = (): RegExp => new RegExp(CONTROL_CHARS_RE.source);

/**
 * Markdown block-level openers, matched only at the start of a field.
 *
 * Because `stripControlChars` runs first, a lesson field is always exactly one
 * line — it cannot open a line of its own. The single remaining forgery is the
 * line the renderer already starts for it: `buildEnhancedContext` emits
 * `  ${actionable}` at column 2, and two leading spaces are inside markdown's
 * three-space slack for headings, thematic breaks and fences. So a field whose
 * FIRST token is structural still forges structure, and that is the whole of
 * the remaining surface.
 *
 * A run of three is required for `-`, `*`, `_` and `~`: a lone `- ` is an
 * ordinary bullet, while `---` is a thematic break that reproduces the block's
 * own footer delimiter. Same for backticks — a single one opens an inline code
 * span, which a lesson may legitimately start with, while three open a fence
 * that would swallow every lesson after it.
 */
const LEADING_STRUCTURE_RE = /^(?:[#>|=]|<|-{3,}|\*{3,}|_{3,}|~{3,}|`{3,})/;

/**
 * Neutralize a field that would otherwise open a markdown block, and bound it.
 *
 * Escaping the opener rather than deleting it keeps the lesson readable — the
 * author's text still arrives, it just cannot be mistaken for structure the
 * harness emitted.
 */
export const sanitizeLessonText = (s: string, max: number): string => {
  const flat = stripControlChars(s).trimStart();
  const escaped = LEADING_STRUCTURE_RE.test(flat) ? `\\${flat}` : flat;
  return escaped.length > max ? `${escaped.slice(0, max)}…` : escaped;
};

/**
 * A row's list field as an actual `string[]`, or `undefined` if it holds nothing
 * usable.
 *
 * Applied at construction rather than at each reader, because the readers do not
 * agree and cannot be made to: `lessonAppliesToFile` calls `.some`,
 * `sortLessonsByRelevance` calls `.some` on the same field two files away,
 * `toHit` calls `.filter`, and `fileFamily` calls `.startsWith` on the elements.
 * A row typed `string[]` that holds `"docs/a.md"` — a plausible hand or agent
 * typo — passes `.length > 0` because strings have `.length`, and each of those
 * readers then throws a different `TypeError`. Guarding one reader moves the
 * throw to the next one rather than removing it.
 *
 * Elements are filtered, not just the container, because `["a.ts", 42]` clears
 * `Array.isArray` and dies later inside `matchGlob` on `pattern.replace`.
 *
 * An empty result stays `[]` and is NOT collapsed to `undefined`: the two are
 * not interchangeable for `applies_to.extensions`, where an explicit empty list
 * is the documented "applies everywhere" escape hatch (see `Lesson.applies_to`)
 * and `lessonAppliesToFile` short-circuits on it. Collapsing here would make
 * that branch unreachable from any real row. Callers for whom empty and absent
 * genuinely mean the same thing drop it themselves.
 */
function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string');
}

function codeTrigger(value: unknown): (CodeTrigger & { extensions?: string[] }) | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as { patterns?: unknown; examples?: unknown; extensions?: unknown };
  const patterns = (stringArray(raw.patterns) ?? []).filter(
    (source) => compileTriggerPattern(source) !== undefined,
  );
  if (patterns.length === 0) return undefined;
  const examples = (raw.examples ?? {}) as { match?: unknown; near_miss?: unknown };
  const extensions = stringArray(raw.extensions);
  return {
    patterns: patterns.slice(0, CODE_TRIGGER_LIMITS.MAX_PATTERNS),
    examples: {
      match: stringArray(examples.match) ?? [],
      near_miss: stringArray(examples.near_miss) ?? [],
    },
    ...(extensions && extensions.length > 0 ? { extensions } : {}),
  };
}

/**
 * A confidence score as a finite number within `[0, 1]`, or `undefined`.
 *
 * Same construction-site rule as `stringArray`, and the same reason: neither
 * reader can reject what it is handed. `sortLessonsByRelevance` multiplies the
 * value into its ranking key rather than testing it, and `utility-ledger`
 * persists it verbatim as `confidence_at_promote`. Two shapes are load-bearing
 * in the ranking one. A number outside `[0, 1]` is not
 * "very confident": it scales the key without bound, so one row can take every
 * injection slot on every applicable edit. A non-number is worse than it looks
 * — `"high"` is truthy, so the reader's `|| 0.5` default never fires, `"high" *
 * n` is `NaN`, and `NaN !== NaN` makes the comparator return `NaN`. The engine
 * coerces that to `+0` and treats the pair as equal, skipping the timestamp
 * tiebreak: ordering silently becomes input-position-dependent, with no throw
 * to notice.
 *
 * Rejected rather than clamped, so the reader's documented default applies and
 * a malformed row lands mid-pack instead of at the top. Clamping `1e9` to `1`
 * would grant the row the maximum it was reaching for.
 */
function confidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value >= 0 && value <= 1 ? value : undefined;
}

/**
 * A decay half-life in days as a finite positive number, or `undefined`.
 *
 * The other multiplicand in the same ranking key as `confidence`, with the same
 * two failure shapes and the same absence of a reader that could reject one.
 * `decayInfo` defaults it with `??`, which only catches null and undefined, then
 * divides by it: a negative half-life inverts `Math.pow(0.5, age / halfLife)`
 * into unbounded growth — `-1` against a 100-day-old lesson yields `2^100` — and
 * a non-number yields `NaN`, which reaches the comparator and makes it
 * inconsistent exactly as an unvalidated confidence does.
 *
 * `validateLessonRow` already states this rule ("must be a positive number") but
 * runs warn-only at load: it prints to stderr and normalizes the row anyway, and
 * the issue is not marked `fatal`, so the corpus gate does not fail CI on it
 * either. That is why the check belongs here rather than there.
 *
 * Rejected rather than clamped, so `decayInfo`'s own `?? DEFAULT_HALF_LIFE_DAYS`
 * applies — the same reasoning as `confidence`, and the reason this returns
 * `undefined` rather than a substituted default.
 */
function halfLife(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value > 0 ? value : undefined;
}

export function normalizeLesson(row: LegacyLesson): Lesson {
  const context =
    row.context && typeof row.context === 'object' && !Array.isArray(row.context)
      ? { ...(row.context as NonNullable<Lesson['context']>) }
      : {};

  if (
    context.files_affected === undefined &&
    Array.isArray(row.files_affected) &&
    row.files_affected.every((value): value is string => typeof value === 'string')
  ) {
    context.files_affected = row.files_affected;
  }
  if (context.confidence_before === undefined && typeof row.confidence_before === 'number') {
    context.confidence_before = row.confidence_before;
  }
  if (context.confidence_after === undefined && typeof row.confidence_after === 'number') {
    context.confidence_after = row.confidence_after;
  }

  // After the legacy migration, so both routes into the field land here. Empty
  // is dropped for this field specifically: `lessonAppliesToFile` reads it as
  // inferred evidence and treats `[]` and absent identically, so keeping `[]`
  // would only add an output shape (`filesAffected: []` in `toHit`) that means
  // nothing. `applies_to` below is the opposite case and keeps its empty list.
  const evidence = stringArray(context.files_affected);
  if (evidence && evidence.length > 0) context.files_affected = evidence;
  else delete context.files_affected;

  // Both routes land here for the same reason `files_affected` does: the checks
  // above cover only the legacy top-level fields, so a value written straight
  // into `context` has never been looked at. `confidence_after` is the one with
  // readers today — the ranking key in `sortLessonsByRelevance` and
  // `confidence_at_promote` in `utility-ledger`, neither of which can reject
  // what it is handed. `confidence_before` is held to the same 0..1 contract at
  // the same seam rather than left as the one unchecked number in the object.
  const before = confidence(context.confidence_before);
  if (before === undefined) delete context.confidence_before;
  else context.confidence_before = before;

  const after = confidence(context.confidence_after);
  if (after === undefined) delete context.confidence_after;
  else context.confidence_after = after;

  const appliesTo = row.applies_to as { paths?: unknown; extensions?: unknown } | undefined;
  const paths = stringArray(appliesTo?.paths);
  const extensions = stringArray(appliesTo?.extensions);

  // `context` is destructured out alongside the legacy top-level fields, not
  // left in `lesson`. The spread below is `...lesson` first and the rebuilt
  // `context` second, and that second half is conditional — so when validation
  // empties the context (a `files_affected` that held a bare string is dropped,
  // leaving `{}`), the key is deliberately absent from the object literal, and
  // `row.context` riding along inside `...lesson` would be restored verbatim.
  // The row would then reach the readers holding exactly the value this
  // function just rejected.
  // `decay_half_life_days` is destructured out for the same reason `context` is:
  // it is a top-level field, so leaving it in `lesson` would let `...lesson`
  // restore the raw value past the check below.
  const {
    files_affected: _legacyFilesAffected,
    confidence_before: _legacyConfidenceBefore,
    confidence_after: _legacyConfidenceAfter,
    context: _rawContext,
    decay_half_life_days: _rawHalfLife,
    // Out of `lesson` for the reason `context` is: the spread would restore a
    // value the checks below rejected.
    applies_when: _rawAppliesWhen,
    domain: _rawDomain,
    applies_on_command: _rawOnCommand,
    applies_on_content: _rawOnContent,
    applies_on_failure: _rawOnFailure,
    ...lesson
  } = row;
  const onCommand = codeTrigger(_rawOnCommand);
  const onContent = codeTrigger(_rawOnContent);
  const onFailure = codeTrigger(_rawOnFailure);
  const validHalfLife = halfLife(_rawHalfLife);
  return {
    ...lesson,
    // Sanitize here, not at the render sites: buildEnhancedContext and
    // renderSessionContext each interpolate these two fields raw, and another
    // renderer on this path would silently miss a per-render guard. Code that
    // parses lessons.jsonl without this function gets the raw text.
    ...(typeof lesson.title === 'string'
      ? { title: sanitizeLessonText(lesson.title, LESSON_FIELD_LIMITS.TITLE) }
      : {}),
    ...(typeof lesson.actionable === 'string'
      ? { actionable: sanitizeLessonText(lesson.actionable, LESSON_FIELD_LIMITS.ACTIONABLE) }
      : {}),
    ...(paths || extensions
      ? { applies_to: { ...(paths ? { paths } : {}), ...(extensions ? { extensions } : {}) } }
      : { applies_to: undefined }),
    ...(validHalfLife !== undefined ? { decay_half_life_days: validHalfLife } : {}),
    // Rendered into the session context, the same control plane as the title.
    ...(typeof _rawAppliesWhen === 'string' && _rawAppliesWhen.trim()
      ? { applies_when: sanitizeLessonText(_rawAppliesWhen, LESSON_FIELD_LIMITS.APPLIES_WHEN) }
      : {}),
    ...(isLessonDomain(_rawDomain) ? { domain: _rawDomain } : {}),
    ...(onCommand ? { applies_on_command: onCommand } : {}),
    ...(onContent ? { applies_on_content: onContent } : {}),
    ...(onFailure ? { applies_on_failure: onFailure } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}
