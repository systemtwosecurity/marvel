/**
 * Warn-only lesson row validator.
 *
 * The full schema lives at `marvel/packs/_lesson.schema.json`. This module
 * implements just the structural checks the loader needs — not full
 * JSON-Schema. Returns a list of validation issues per row; the loader logs
 * them but never rejects the pack.
 */

// `sanitizeLessonText` is imported (not restated) so this gate measures the exact string the loader
// stores.
import {
  APPLIES_WHEN_OPENING,
  CODE_TRIGGER_FIELDS,
  CODE_TRIGGER_KINDS,
  CODE_TRIGGER_LIMITS,
  LESSON_DOMAINS,
  MIN_TRIGGER_EXAMPLES,
  compileTriggerPattern,
  controlCharMatcher,
  isLessonDomain,
  normalizeLesson,
  sanitizeLessonText,
  type CodeTriggerKind,
  type LegacyLesson,
  type Lesson,
} from "./lesson";
import { LESSON_FIELD_LIMITS, REINJECTION_LIMITS } from "../types/implicit-marvel";
import { repoConfig } from "../repo/config";
// The gate below asks matchGlob what an entry matches rather than re-deriving it,
// so the check follows the transform if its semantics ever change.
import { matchGlob } from "../lib/relevance";
// The fail-open gate below asks the loader's own family classifier whether an
// evidence entry is a recognized file, so the two can't drift.
import { fileFamily } from "../lib/file-family";

const MAX_TITLE_WORDS = REINJECTION_LIMITS.MAX_TITLE_WORDS;
// The same constant `pack-loader` clips with, imported rather than restated — a second copy would
// drift and reintroduce exactly the silent mid-sentence truncation this check exists to catch.
const MAX_ACTIONABLE_CHARS = LESSON_FIELD_LIMITS.ACTIONABLE;
const countWords = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;
// True iff the loader would truncate this field: `sanitizeLessonText` clips to `max` and appends an
// ellipsis only when it clips, so the sanitized result is exactly `max + 1` in that case and `<= max`
// otherwise. Measuring the sanitized length (rather than the raw input, or an `endsWith("…")` that a
// field legitimately ending in an ellipsis would trip) matches the loader's decision by construction.
const clipsOnLoad = (s: string, max: number): boolean =>
  sanitizeLessonText(s, max).length > max;

export interface LessonValidationIssue {
  field: string;
  message: string;
  /**
   * `false` for advisory issues the loader tolerates (an unknown field that's
   * simply ignored). Absent/`true` = a real problem (missing required field, bad
   * timestamp, typo'd key, invalid enum). The corpus gate fails only on fatal ones.
   */
  fatal?: boolean;
}

/** The fields `_lesson.schema.json` defines. */
export const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "timestamp",
  "run_id",
  "category",
  "title",
  "description",
  "actionable",
  "last_validated_at",
  "valid_until",
  "decay_half_life_days",
  "scope",
  "applies_when",
  "domain",
  "trigger_examples",
  "applies_on_command",
  "applies_on_content",
  "applies_on_failure",
  "applies_to",
  "surface",
  "context",
  "validation_status",
]);

const KNOWN_TYPOS: Record<string, string> = {
  valid_untill: "valid_until",
  validated_at: "last_validated_at",
  half_life: "decay_half_life_days",
};

const ANY_ID = "\\S";

/** Mirrors `surface.properties` in `_lesson.schema.json`, with the ID format `lessonSearch` gives each key. */
function surfaceFormats(): ReadonlyMap<string, string> {
  const { lessonSearch } = repoConfig();
  return new Map([
    ["patterns", lessonSearch?.surfacePattern.pattern ?? ANY_ID],
    ["jobs", lessonSearch?.job.pattern ?? ANY_ID],
  ]);
}

/** Mirrors `applies_to.properties` in `_lesson.schema.json`, which is closed. */
const APPLIES_TO_KEYS: ReadonlySet<string> = new Set(["extensions", "paths"]);

/**
 * Probe paths for `pinsEveryFileOfAKind`, grouped by the kind of file they are.
 *
 * Each group holds files of one kind in unrelated trees with unrelated
 * basenames, so the only patterns that match a whole group are the ones that
 * ignore the path entirely. A directory prefix (`services/`, `apps/site/src/`)
 * matches at most part of a group and is deliberately left alone — those are
 * broad, but they still say *where*, which is the property this check is about.
 */
const KIND_PROBES: readonly (readonly string[])[] = [
  ["services/alpha/src/one.ts", "apps/site/src/features/two.ts", "marvel/tools/hooks/three.ts"],
  ["services/alpha/src/One.tsx", "apps/site/src/components/Two.tsx", "packages/ui/Three.tsx"],
  ["services/alpha/one.py", "packages/beta/two.py", "lib/gamma/three.py"],
  ["docs/one.md", "marvel/specs/two.md", "packages/beta/three.md"],
  ["scripts/one.sh", "marvel/tools/scripts/two.sh", "deploy/three.sh"],
  ["services/alpha/one.spec.ts", "apps/site/src/two.spec.ts", "packages/beta/three.spec.ts"],
  ["services/alpha/one.test.ts", "apps/site/src/two.test.ts", "packages/beta/three.test.ts"],
  ["services/alpha/One.spec.tsx", "apps/site/src/Two.spec.tsx", "packages/beta/Three.spec.tsx"],
  ["services/alpha/One.test.tsx", "apps/site/src/Two.test.tsx", "packages/beta/Three.test.tsx"],
  ["services/alpha/one.json", "apps/site/two.json", "packages/beta/three.json"],
  [".github/workflows/one.yml", "deploy/two.yml", "services/alpha/three.yml"],
];

/**
 * Whether an evidence entry claims every file of some kind, regardless of path.
 *
 * Gates on what `matchGlob` *does* rather than on how the entry is spelled,
 * because the harm is a property of the transform, not of the string: `".ts"`
 * takes matchGlob's no-glob `includes()` branch while the globstar spellings
 * build an unanchored regex, and all of them come out matching every file of
 * that kind.
 * Spelling-based checks have to enumerate the spellings and go stale when
 * `matchGlob` changes; this one tracks it by construction.
 */
function pinsEveryFileOfAKind(entry: string): boolean {
  return KIND_PROBES.some((group) => group.every((probe) => matchGlob(entry, probe)));
}

const APPLIES_TO_TYPOS: Record<string, string> = {
  extension: "extensions",
  path: "paths",
  path_globs: "paths",
  pathGlobs: "paths",
  code_paths: "paths",
};

function isIso8601(s: unknown): boolean {
  if (typeof s !== "string") return false;
  const ts = Date.parse(s);
  return Number.isFinite(ts);
}

const TRIGGER_EXAMPLE_KINDS = ["match", "near_miss"] as const;

const sameWords = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");

function triggerExampleIssues(
  examples: unknown,
  field = "trigger_examples",
): LessonValidationIssue[] {
  if (!examples || typeof examples !== "object" || Array.isArray(examples)) {
    return [{ field, message: "must be an object with match and near_miss" }];
  }
  const issues: LessonValidationIssue[] = [];
  const lists = examples as Record<string, unknown>;
  for (const key of Object.keys(lists)) {
    if (!TRIGGER_EXAMPLE_KINDS.some((kind) => kind === key)) {
      issues.push({
        field: `${field}.${key}`,
        message: `unknown field: allowed keys are ${TRIGGER_EXAMPLE_KINDS.join(", ")}`,
      });
    }
  }
  const moments = (kind: (typeof TRIGGER_EXAMPLE_KINDS)[number]): string[] => {
    const list = lists[kind];
    const valid =
      Array.isArray(list) &&
      list.length >= MIN_TRIGGER_EXAMPLES &&
      list.every((moment): moment is string => typeof moment === "string" && !!moment.trim());
    if (valid) return list;
    issues.push({
      field: `${field}.${kind}`,
      message: `must list at least ${MIN_TRIGGER_EXAMPLES} moments, each a non-empty string`,
    });
    return [];
  };
  const nearMisses = new Set(moments("near_miss").map(sameWords));
  const both = moments("match").filter((moment) => nearMisses.has(sameWords(moment)));
  if (both.length > 0) {
    issues.push({
      field,
      message: `the same moment is listed as a match and as a near miss: ${both.join("; ")}`,
    });
  }
  return issues;
}

const quoted = (examples: string[]): string =>
  examples.map((example) => JSON.stringify(example)).join("; ");

/**
 * A code trigger is accurate when it fires on each of its `match` examples and on none of its
 * `near_miss` ones, and every pattern earns its place by firing on some `match`.
 */
function codeTriggerIssues(kind: CodeTriggerKind, value: unknown): LessonValidationIssue[] {
  const field = CODE_TRIGGER_FIELDS[kind];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [{ field, message: "must be an object with patterns and examples" }];
  }
  const trigger = value as Record<string, unknown>;
  const allowed =
    kind === "content" ? ["patterns", "examples", "extensions"] : ["patterns", "examples"];
  const issues: LessonValidationIssue[] = Object.keys(trigger)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({
      field: `${field}.${key}`,
      message: `unknown field: allowed keys are ${allowed.join(", ")}`,
    }));

  const sources = trigger.patterns;
  if (
    !Array.isArray(sources) ||
    sources.length === 0 ||
    sources.length > CODE_TRIGGER_LIMITS.MAX_PATTERNS
  ) {
    issues.push({
      field: `${field}.patterns`,
      message: `must list 1 to ${CODE_TRIGGER_LIMITS.MAX_PATTERNS} regular expressions`,
    });
    return issues;
  }
  const patterns = sources.map((source) => compileTriggerPattern(source));
  patterns.forEach((pattern, index) => {
    if (pattern) return;
    issues.push({
      field: `${field}.patterns`,
      message: `pattern ${index + 1} is not a regular expression of at most ${CODE_TRIGGER_LIMITS.MAX_PATTERN_CHARS} chars`,
    });
  });
  const extensions = trigger.extensions;
  if (
    extensions !== undefined &&
    !(
      Array.isArray(extensions) &&
      extensions.length > 0 &&
      extensions.every((extension) => typeof extension === "string" && extension.startsWith("."))
    )
  ) {
    issues.push({
      field: `${field}.extensions`,
      message: 'must be a non-empty list of file suffixes that each start with "."',
    });
  }
  issues.push(...triggerExampleIssues(trigger.examples, `${field}.examples`));
  if (issues.length > 0) return issues;

  const compiled = patterns.filter((pattern): pattern is RegExp => pattern !== undefined);
  const fires = (example: string): boolean => compiled.some((pattern) => pattern.test(example));
  const examples = trigger.examples as { match: string[]; near_miss: string[] };
  const missed = examples.match.filter((example) => !fires(example));
  if (missed.length > 0) {
    issues.push({
      field: `${field}.examples.match`,
      message: `the trigger does not fire on: ${quoted(missed)}`,
    });
  }
  const falseFires = examples.near_miss.filter(fires);
  if (falseFires.length > 0) {
    issues.push({
      field: `${field}.examples.near_miss`,
      message: `the trigger fires on a near miss: ${quoted(falseFires)}`,
    });
  }
  compiled.forEach((pattern, index) => {
    if (examples.match.some((example) => pattern.test(example))) return;
    issues.push({
      field: `${field}.patterns`,
      message: `pattern ${index + 1} fires on no match example: add one that shows what it is for`,
    });
  });
  return issues;
}

export function validateLessonRow(row: unknown): LessonValidationIssue[] {
  const issues: LessonValidationIssue[] = [];
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    issues.push({ field: "<root>", message: "lesson is not a JSON object" });
    return issues;
  }
  const r = row as Record<string, unknown>;

  // Required fields.
  if (typeof r.title !== "string" || !r.title.trim()) {
    issues.push({ field: "title", message: "missing or empty title" });
  } else {
    if (countWords(r.title) > MAX_TITLE_WORDS) {
      // The title is the whole re-injection form — a reminder renders it alone,
      // with no actionable under it — so it has to read as a rule on its own
      // inside the reminder section's char budget.
      issues.push({
        field: "title",
        message: `title is ${countWords(r.title)} words (max ${MAX_TITLE_WORDS}) — it must read as a rule on its own`,
      });
    }
    if (clipsOnLoad(r.title, LESSON_FIELD_LIMITS.TITLE)) {
      // Word cap and the loader's char clip are different quantities: ~14 long path tokens pass 15
      // words yet exceed LESSON_FIELD_LIMITS.TITLE, and the loader then clips the title mid-token
      // before the reminder renders it alone. Gate on the loader's output, same as `actionable`.
      issues.push({
        field: "title",
        message: `title clips on load at ${LESSON_FIELD_LIMITS.TITLE} chars — shorten it so the reminder form is not truncated`,
      });
    }
  }
  if (typeof r.actionable !== "string" || !r.actionable.trim()) {
    issues.push({ field: "actionable", message: "missing or empty actionable" });
  } else if (
    clipsOnLoad(r.actionable, MAX_ACTIONABLE_CHARS) ||
    r.actionable.length > MAX_ACTIONABLE_CHARS
  ) {
    // Gate on both the loaded and the raw length. The loader (`sanitizeLessonText`) trims leading
    // whitespace, may prepend an escape for a leading markdown structure char, and clips WITH an
    // ellipsis — so a field exactly at the cap that opens with `#` clips once escaped, which
    // `clipsOnLoad` catches. A consumer that reads `lessons.jsonl` without the loader, such as a CI
    // review step, may slice the RAW field at the same cap, so a field that only fits after the
    // loader's trim would still reach that consumer truncated. The raw-length disjunct catches that
    // gap. The clipped tail is usually the operative clause the rule exists to deliver.
    issues.push({
      field: "actionable",
      message: `actionable clips on load at ${MAX_ACTIONABLE_CHARS} chars — it is truncated mid-sentence at injection; move rationale into description`,
    });
  }
  // `timestamp` is required by `_lesson.schema.json`, so a missing one is fatal
  // (not just format-checked when present) — keeps this gate aligned with the schema.
  if (r.timestamp === undefined) {
    issues.push({ field: "timestamp", message: "missing required timestamp" });
  } else if (!isIso8601(r.timestamp)) {
    issues.push({ field: "timestamp", message: "not a parseable ISO-8601 timestamp" });
  }

  // Date-shaped fields.
  for (const key of ["last_validated_at", "valid_until"] as const) {
    if (r[key] !== undefined && !isIso8601(r[key])) {
      issues.push({ field: key, message: "not a parseable ISO-8601 timestamp" });
    }
  }

  // Numeric fields.
  if (r.decay_half_life_days !== undefined) {
    const v = r.decay_half_life_days;
    if (typeof v !== "number" || v <= 0) {
      issues.push({ field: "decay_half_life_days", message: "must be a positive number" });
    }
  }

  // Enum field.
  if (
    r.scope !== undefined &&
    r.scope !== "transferable" &&
    r.scope !== "one-off" &&
    r.scope !== "universal"
  ) {
    issues.push({
      field: "scope",
      message: "must be 'transferable', 'one-off', or 'universal'",
    });
  }

  // The session context lists a universal lesson by these two fields and
  // nothing else, so one without them has no line an agent could recognise.
  const universal = r.scope === "universal";
  if (r.applies_when === undefined) {
    if (universal) {
      issues.push({
        field: "applies_when",
        message:
          'a universal lesson needs a situation trigger: one line naming the moment its body applies ("About to …"), which the session context lists in place of the body',
      });
    }
  } else if (typeof r.applies_when !== "string" || !r.applies_when.trim()) {
    issues.push({
      field: "applies_when",
      message: "the situation trigger must be a non-empty string",
    });
  } else {
    if (
      controlCharMatcher().test(r.applies_when) ||
      clipsOnLoad(r.applies_when, LESSON_FIELD_LIMITS.APPLIES_WHEN)
    ) {
      issues.push({
        field: "applies_when",
        message: `the situation trigger must be one line of at most ${LESSON_FIELD_LIMITS.APPLIES_WHEN} chars (is ${r.applies_when.length})`,
      });
    }
    if (!APPLIES_WHEN_OPENING.test(r.applies_when)) {
      issues.push({
        field: "applies_when",
        message:
          "the situation trigger must open with the moment (About to, Before, When, While or After) and name what the agent is doing, not what the rule concludes",
      });
    }
  }
  if (r.domain === undefined ? universal : !isLessonDomain(r.domain)) {
    issues.push({
      field: "domain",
      message: `${r.domain === undefined ? "a universal lesson must name the heading its situation trigger is listed under" : "unknown domain"}: one of ${Object.keys(LESSON_DOMAINS).join(", ")}`,
    });
  }
  if (r.trigger_examples === undefined) {
    if (universal) {
      issues.push({
        field: "trigger_examples",
        message: `a universal lesson needs worked examples of its situation trigger: at least ${MIN_TRIGGER_EXAMPLES} moments under match and ${MIN_TRIGGER_EXAMPLES} under near_miss`,
      });
    }
  } else {
    issues.push(...triggerExampleIssues(r.trigger_examples));
  }
  for (const kind of CODE_TRIGGER_KINDS) {
    const value = r[CODE_TRIGGER_FIELDS[kind]];
    if (value !== undefined) issues.push(...codeTriggerIssues(kind, value));
  }

  // Checked only on a Composition Lesson (one that carries `surface`). On any
  // other lesson `validation_status` is free-form provenance.
  if (
    r.surface !== undefined &&
    r.validation_status !== "provisional" &&
    r.validation_status !== "confirmed"
  ) {
    issues.push({
      field: "validation_status",
      message: "a Composition Lesson (one with surface) must be 'provisional' or 'confirmed'",
    });
  }

  // surface is what a planning search filters on. A malformed ID is fatal
  // rather than a warning: search matches IDs exactly, so a near miss would leave the lesson unreachable by the one query it was written for.
  if (r.surface !== undefined) {
    if (typeof r.surface !== "object" || r.surface === null || Array.isArray(r.surface)) {
      issues.push({ field: "surface", message: "must be an object", fatal: true });
    } else {
      const formats = surfaceFormats();
      for (const [key, value] of Object.entries(r.surface as Record<string, unknown>)) {
        const format = formats.get(key);
        if (!format) {
          issues.push({
            field: `surface.${key}`,
            message: `unknown field — allowed keys are ${[...formats.keys()].join(", ")}`,
            fatal: true,
          });
          continue;
        }
        const id = new RegExp(format);
        if (!Array.isArray(value) || value.some((given) => typeof given !== "string" || !id.test(given))) {
          issues.push({
            field: `surface.${key}`,
            message: `must be an array of IDs matching ${format}`,
            fatal: true,
          });
        }
      }
    }
  }

  // applies_to is a closed object in the schema, and its keys are the lesson's
  // only explicit file gate. A singular typo there is silent otherwise: the
  // lesson falls through to the inferred evidence-family gate and fires
  // somewhere the author never intended.
  if (r.applies_to !== undefined) {
    if (typeof r.applies_to !== "object" || r.applies_to === null || Array.isArray(r.applies_to)) {
      issues.push({ field: "applies_to", message: "must be an object" });
    } else {
      for (const [key, value] of Object.entries(r.applies_to as Record<string, unknown>)) {
        if (APPLIES_TO_KEYS.has(key)) {
          // The loader drops non-string members, so `extensions: [1]` would load
          // as the applies-everywhere `[]` and `paths: "x"` as no gate at all.
          if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
            issues.push({ field: `applies_to.${key}`, message: "must be an array of strings", fatal: true });
          }
          continue;
        }
        const suggestion = APPLIES_TO_TYPOS[key];
        issues.push({
          field: `applies_to.${key}`,
          message: suggestion
            ? `unknown field — did you mean "${suggestion}"?`
            : `unknown field — allowed keys are ${[...APPLIES_TO_KEYS].join(", ")}`,
          fatal: true,
        });
      }
    }
  }

  // An evidence entry that matches every file of a kind is a wildcard nobody
  // wrote as one — whether it is spelled ".ts", "*.ts", or a globstar. The
  // lesson then wins the `isFileRelevant` sort tier on every edit in that
  // language and takes a slot from the genuinely file-scoped lesson for the
  // file actually open. `applies_to.extensions` is the field that says "this
  // applies to a whole language", and it says it without the ranking pin.
  const context = (r.context ?? {}) as Record<string, unknown>;
  const evidenceLists: [string, unknown][] = [
    ["context.files_affected", context.files_affected],
    ["files_affected", r.files_affected],
  ];
  for (const [field, value] of evidenceLists) {
    if (!Array.isArray(value)) continue;
    for (const entry of value as unknown[]) {
      if (typeof entry !== "string" || !pinsEveryFileOfAKind(entry)) continue;
      issues.push({
        field,
        message: `"${entry}" matches every file of its kind in the repo, so this lesson outranks file-scoped lessons on every such edit — list the real evidence files instead, and put language scope in applies_to.extensions`,
        fatal: true,
      });
    }
  }

  // A lesson with no effective applies_to, no scope:'universal', and no
  // recognized file in its evidence has no gate at all — `lessonAppliesToFile`
  // falls through as transferable and the lesson injects on every edit in the
  // repo. That is never what the author meant; make them say which one they
  // meant. The row is read through `normalizeLesson` so the gate sees the
  // applies_to and evidence the loader will, legacy top-level
  // `files_affected` included. `{}` and `{ paths: [] }` are no gate there;
  // `{ extensions: [] }` is the documented applies-everywhere form. A malformed
  // or typo'd applies_to already has its own fatal issue above.
  const appliesToReported = issues.some(
    (issue) => issue.field === "applies_to" || issue.field.startsWith("applies_to."),
  );
  if (r.scope !== "universal" && !appliesToReported) {
    const lesson = normalizeLesson(r as unknown as LegacyLesson);
    const appliesTo = lesson.applies_to;
    const scoped =
      appliesTo !== undefined &&
      ((appliesTo.paths?.length ?? 0) > 0 || appliesTo.extensions !== undefined);
    const evidence = lesson.context?.files_affected ?? [];
    if (!scoped && !evidence.some((e) => fileFamily(e) !== undefined)) {
      issues.push({
        field: "applies_to",
        message:
          "lesson has no applies_to.paths/extensions, no scope:'universal', and no recognized evidence file — it would fail open and inject on every file; add applies_to.paths/extensions, real evidence paths, or declare scope:'universal'",
        fatal: true,
      });
    }
  }

  // Catch typos and unknown keys. A typo'd key is fatal (the data is wrong); a
  // plain unknown key is advisory — the loader simply ignores it.
  const metadataKeys = repoConfig().lessonMetadataKeys;
  for (const key of Object.keys(r)) {
    if (ALLOWED_KEYS.has(key) || metadataKeys.includes(key)) continue;
    const suggestion = KNOWN_TYPOS[key];
    issues.push(
      suggestion
        ? { field: key, message: `unknown field — did you mean "${suggestion}"?`, fatal: true }
        : { field: key, message: "unknown field (will be ignored)", fatal: false },
    );
  }

  return issues;
}

/**
 * Self-evident / standard-convention statements that don't change behavior — the ❌ column of the
 * Claude Code lesson rubric ("exclude anything Claude can figure out from code / standard
 * conventions / self-evident practices"). A lesson whose actionable is one of these is low-value.
 */
const PLATITUDE_PATTERNS: RegExp[] = [
  /\bwrite (clean|readable|good|maintainable|quality|simple) code\b/i,
  /\b(add|write|include) (unit |integration )?tests\b(?!.{0,40}\b(for|when|covering|in)\b)/i,
  /\buse (meaningful|descriptive|good|proper|clear|sensible) (variable |function |method )?names\b/i,
  /\bfollow (best practices|conventions|the style guide)\b/i,
  /\bhandle errors (properly|gracefully|correctly|appropriately)\b/i,
  /\bkeep (it|things|the code|code) (simple|dry|clean|consistent)\b/i,
  /\b(add|write) (good |proper |helpful )?comments\b(?!.{0,40}\b(explaining|when|because)\b)/i,
  /\bdon'?t repeat yourself\b/i,
  /\bbe consistent\b/i,
  /\bavoid (magic numbers|code smells|premature optimization)\b/i,
  /\bvalidate (your |all )?inputs?\b(?!.{0,40}\b(against|with|using|via)\b)/i,
];

/**
 * Quality assessment for one lesson row. Advisory-only (fatal:false): flags a too-vague
 * actionable and platitude actionables that read as standard conventions rather than non-obvious
 * guidance. Exported so a future CI tier can gate on it once the corpus is cleaned.
 */
export function assessLessonQuality(row: unknown): LessonValidationIssue[] {
  const out: LessonValidationIssue[] = [];
  const r = (row ?? {}) as Record<string, unknown>;
  const actionable = typeof r.actionable === "string" ? r.actionable.trim() : "";
  if (!actionable) return out; // missing actionable is already a fatal issue upstream

  if (actionable.length < 15) {
    out.push({
      field: "actionable",
      message: `too vague to be actionable (${actionable.length} chars) — state the specific behavior`,
      fatal: false,
    });
  }
  if (PLATITUDE_PATTERNS.some((re) => re.test(actionable))) {
    out.push({
      field: "actionable",
      message:
        "reads as a self-evident / standard-convention platitude — a good lesson states what pushes Claude OUT of its default, not a rule it already follows",
      fatal: false,
    });
  }
  return out;
}

/**
 * Validate every row in a parsed lessons.jsonl. Returns issues keyed by
 * 1-based row index so log lines can pinpoint the offender.
 */
export function validateLessons(rows: Lesson[]): Map<number, LessonValidationIssue[]> {
  const out = new Map<number, LessonValidationIssue[]>();
  for (let i = 0; i < rows.length; i++) {
    const issues = validateLessonRow(rows[i]);
    if (issues.length > 0) out.set(i + 1, issues);
  }
  return out;
}
