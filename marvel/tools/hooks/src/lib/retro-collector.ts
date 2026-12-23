/**
 * Scheduled-retro corpus collector.
 *
 * Digests what the CI review bots (`claude[bot]`, or a review workflow posting as
 * `github-actions[bot]`) flagged on the PRs merged that week.
 * GitHub fetching lives in `retro-github.ts`; this module is the pure core.
 */

import {
  buildDispositionSection,
  describeReply,
  type DispositionRow,
  type FindingReply,
  type FindingSeverity,
  onOneLine,
  TRIGGER_KINDS,
  type TriggerKind,
} from "./retro-dispositions";
import { repoConfig } from "../repo/config";
import { buildLessonUseSection, type LessonUseInput } from "./retro-lesson-use";

export interface RawFinding {
  pr: number;
  prTitle: string;
  author: string;
  /** The review comment's own id; absent for an advisory line split out of a summary. */
  id?: number;
  /** The review-comment body (inline or summary) as posted by the bot. */
  body: string;
  /** File path of an inline review comment; absent/null for a summary-level comment. */
  path?: string | null;
  /** 1-based line of an inline comment (falls back to the original line of an outdated one); null when unknown. */
  line?: number | null;
  /** True for a review-thread comment, which an author can reply to. A summary advisory has no thread. */
  inline?: boolean;
  /** The first human reply on the finding's thread; null when nobody answered. */
  reply?: FindingReply | null;
}

export interface ParsedFinding {
  severity: FindingSeverity;
  kind: string;
  summary: string;
  /** How the CI review says it established the trigger; absent on a finding that has no `Trigger` line. */
  trigger?: TriggerKind;
}

/**
 * Parse the NDJSON that `gh api --paginate --jq '.[] | {...}'` emits: one JSON
 * object per line, concatenated across pages. A `--jq '[...]'` array wrapper would
 * instead emit one array PER PAGE (`[...][...]`), which is NOT valid JSON — so the
 * collector must use the streaming form and parse line-by-line, or pages past the
 * first (PRs with >30 comments) get silently dropped.
 */
export function parseNdjson<T>(stdout: string): T[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

const REVIEW_BOTS = new Set(["claude[bot]"]);

/** Posts review findings AND unrelated CI traffic, so the body decides. */
const STRUCTURE_GATED_REVIEW_BOTS = new Set(["github-actions[bot]"]);

const SEVERITY_FIELD = /\*\*Severity\*\*:\s*(?:HIGH|MEDIUM|LOW)\b/i;

/** Anchored: an unanchored match also hits a finding that merely quotes the marker. */
export function isReviewSummary(body: string): boolean {
  const bot = repoConfig().reviewBot;
  return bot !== null && body.trimStart().startsWith(`<!-- ${bot.summaryMarker} -->`);
}

function hasReviewStructure(body: string): boolean {
  return isReviewSummary(body) || SEVERITY_FIELD.test(body);
}

export function isReviewBot(login: string, body?: string): boolean {
  const normalized = login.toLowerCase();
  if (REVIEW_BOTS.has(normalized)) return true;
  if (!STRUCTURE_GATED_REVIEW_BOTS.has(normalized)) return false;
  return body !== undefined && hasReviewStructure(body);
}

/**
 * A bold lead-in ends the advisory list. Not an allowlist of section names — the
 * sticky is model-authored and carries sections the template never names.
 * `[^[` admits a bracketed type token so `**[NIT]** …` stays a finding; the
 * trailing `[:(]` keeps an advisory opening on a bold word from terminating the list,
 * and `$` ends it at a line that is only a label (`**Not covered**`).
 */
const SECTION_HEADER = /^\*\*[^[*][^*]*\*\*\s*(?:[:(]|$)/;

/**
 * Split the summary's advisory section into one entry per advisory. Under the
 * severity floor a LOW finding exists only here, so collecting the sticky whole
 * would fold a week of sub-floor findings into one corpus row.
 */
export function extractAdvisories(body: string): string[] {
  const bot = repoConfig().reviewBot;
  if (bot === null || !isReviewSummary(body)) return [];
  const opening = String.raw`^\s*(?:[-*]\s+)?\*\*${bot.labels.advisory}\*\*`;
  // Written when a review lists only its first advisories; it is a count, not a finding.
  const overflow = new RegExp(bot.overflow, "i");
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(opening).test(line));
  if (start === -1) return [];

  const out: string[] = [];
  const push = (raw: string) => {
    const entry = raw.trim();
    if (entry) out.push(entry);
  };

  // Structural, not greedy: `[^:]*:?` runs past the label to the payload's own
  // `file:line` colon and eats the type token and location with it.
  const label = new RegExp(String.raw`${opening}(?:\s*\([^)]*\))?\s*[:\-—–]?\s*`);
  push(lines[start].replace(label, "").replace(/^[-*]\s+/, ""));

  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    // Blank lines are inert. A markdown loose list puts one between bullets and
    // renders identically, so breaking here would silently truncate the list.
    if (!trimmed) continue;
    const core = trimmed.replace(/^[-*]\s+/, "");
    if (SECTION_HEADER.test(core) || /^#{1,6}\s/.test(core) || core.startsWith("<!--")) break;
    if (overflow.test(core)) continue;
    push(core);
  }
  return out;
}

/**
 * Every UTC day from `start` through `end`, inclusive, as `YYYY-MM-DD`. The
 * collector searches one day at a time because a single `merged:>=` search
 * stops at its result limit without saying which PRs it left out.
 */
export function mergedDayWindows(start: string, end: string): string[] {
  const first = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime())) {
    throw new Error(`Invalid window: ${start}..${end}`);
  }
  const days: string[] = [];
  for (let day = first; day.getTime() <= last.getTime(); day = new Date(day.getTime() + 24 * 60 * 60 * 1000)) {
    days.push(day.toISOString().slice(0, 10));
  }
  return days;
}

/** `YYYY-MM-DD` for `days` before the given ISO instant (UTC). Used in `merged:>=` search. */
export function retroWindowStart(nowIso: string, days: number): string {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) throw new Error(`Invalid date: ${nowIso}`);
  const start = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return start.toISOString().slice(0, 10);
}

/** Strip markdown emphasis / links / code fences from a one-line summary. */
function plain(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const TRIGGER_LINE = new RegExp(`^\\*\\*trigger\\*\\*:\\s*(${TRIGGER_KINDS.join("|")})\\b`, "m");

/**
 * Extract severity, kind, and a one-line summary from a bot finding body.
 * Heuristic, tolerant of every producer's format — `claude[bot]` uses `**[BUG]**` /
 * `**Confidence**: HIGH`, advisory lines carry an inline `(LOW severity)`.
 */
export function parseFinding(body: string): ParsedFinding {
  const lower = body.toLowerCase();

  // The two forms have OPPOSITE positional conventions, so they take opposite
  // matches and cannot be one alternation. A finding states `**Severity**: X`
  // after its prose, so an earlier occurrence is a quotation — take the last. `X severity` is the advisory line's early token with free
  // prose after it, so a later occurrence is prose — take the first.
  const lastMatch = (re: RegExp): string | undefined => [...lower.matchAll(re)].at(-1)?.[1];
  const explicit =
    lastMatch(/\*\*severity\*\*:\s*(high|medium|low)\b/g) ??
    /\b(high|medium|low)\s+severity\b/.exec(lower)?.[1];

  let severity: ParsedFinding["severity"] = "unknown";
  if (explicit) {
    severity = explicit as ParsedFinding["severity"];
  } else if (/severity[:*\s]*high|confidence[:*\s]*high|\bp0\b|\bp1\b|\bcritical\b/.test(lower)) {
    severity = "high";
  } else if (/severity[:*\s]*medium|confidence[:*\s]*medium|\bp2\b/.test(lower)) {
    severity = "medium";
  } else if (/severity[:*\s]*low|confidence[:*\s]*low|\bp3\b|\bnit\b/.test(lower)) {
    severity = "low";
  }

  // A finding can open `**BUG** — …` with no brackets, so the headline is read
  // first and the bracketed token anywhere in the body is the fallback for
  // advisory lines.
  const kindMatch =
    body.match(/^\s*\*\*\[?([A-Z][A-Z ]{1,20}?)(?:\]|\*\*|\s*\()/) ?? body.match(/\[([A-Z][A-Z ]{1,20})\]/);
  const kind = kindMatch ? kindMatch[1].trim().toLowerCase() : "general";

  const fields = ["severity", "confidence", ...(repoConfig().reviewBot?.findingFields ?? [])].join("|");
  const fieldLine = new RegExp(`^(?:${fields})\\b`, "i");
  let summary = "";
  for (const line of body.split(/\r?\n/)) {
    const p = plain(line);
    if (p && !fieldLine.test(p)) {
      summary = p;
      break;
    }
  }

  // Drop a leading `[KIND] —` / `[KIND]:` marker so the summary is just the gist.
  summary = summary.replace(/^\[[A-Za-z ]+\]\s*[—–:-]*\s*/, "").trim();

  const stated = TRIGGER_LINE.exec(lower)?.[1];
  const trigger = TRIGGER_KINDS.find((kind) => kind === stated);

  return { severity, kind, summary: summary.slice(0, 200), ...(trigger ? { trigger } : {}) };
}

export interface MergedPrRef {
  number: number;
  title: string;
  headRefName?: string;
  body?: string;
}

export interface RevertInfo {
  revertPr: number;
  /** From the `revert-<n>-…` branch or a `Reverts …#<n>` body trailer; null when neither names the PR. */
  revertedPr: number | null;
  title: string;
}

/**
 * Merged-then-reverted PRs are review MISSES — the failure that forced the
 * revert was invisible to every finding in the corpus. Surface them so the retro
 * can propose a lesson for the class review missed, not just re-cluster what it
 * caught.
 *
 * Detection is deliberately recall-biased across three signals — the
 * GitHub-generated `revert-<n>-…` branch, a title-initial "revert(ed/ing)",
 * and the body trailers GitHub/`git revert` emit ("Reverts owner/repo#N",
 * "This reverts commit <sha>"). A title like "Revert button: add undo" can
 * false-positive; the corpus is advisory and shows the title, so a spurious
 * entry costs the retro analyst one glance while a miss defeats the feature.
 */
export function detectReverts(prs: MergedPrRef[]): RevertInfo[] {
  const out: RevertInfo[] = [];
  for (const pr of prs) {
    const branchMatch = (pr.headRefName ?? "").match(/^revert-(\d+)(?:-|$)/);
    const titleIsRevert = /^revert(?:ed|ing)?\b/i.test(pr.title.trim());
    const bodyTrailer = (pr.body ?? "").match(/^reverts\s+\S*#(\d+)\s*$/im);
    const bodyRevertsCommit = /\bthis reverts commit [0-9a-f]{7,40}\b/i.test(pr.body ?? "");
    if (branchMatch || titleIsRevert || bodyTrailer || bodyRevertsCommit) {
      const revertedPr = branchMatch ? Number(branchMatch[1]) : bodyTrailer ? Number(bodyTrailer[1]) : null;
      out.push({ revertPr: pr.number, revertedPr, title: pr.title });
    }
  }
  return out;
}

/**
 * Findings or reverts exist → worth a retro run. Empty → skip (don't burn a
 * Claude run). A zero-finding week with a merged revert still runs: the revert
 * is the week's most important datum.
 */
export function shouldRunRetro(findings: RawFinding[], reverts: RevertInfo[] = []): boolean {
  return findings.length > 0 || reverts.length > 0;
}

export interface CollectStats {
  findings: number;
  mergedPrs: number;
  reverts: number;
  start: string;
  end: string;
  shouldRun: boolean;
}

/** The job-summary block that tells a green week with nothing to digest apart from a completed retro. */
export function buildCollectSummary(stats: CollectStats): string {
  const lines = [
    "### MARVEL retro: input",
    "",
    `Window ${stats.start}..${stats.end}: **${stats.findings}** review findings, ` +
      `**${stats.mergedPrs}** merged PRs, **${stats.reverts}** revert(s).`,
    "",
    stats.shouldRun
      ? "The analysis runs on this input."
      : "**Nothing to digest:** no review findings and no reverts in the window, so the analysis did not run and no pull request is opened.",
    "",
  ];
  return lines.join("\n");
}

/**
 * Render a finding's inline location as `path:line` for the corpus, so a promoter
 * can cite `context.files_affected` without reopening the PR. Inline review comments
 * carry a path (and usually a line); a summary-level comment carries neither, so this
 * returns undefined and the finding stays a bare one-line summary.
 */
export function formatLocation(path?: string | null, line?: number | null): string | undefined {
  if (!path) return undefined;
  const shown = onOneLine(path);
  return typeof line === "number" ? `${shown}:${line}` : shown;
}

/** One row per inline finding, the only kind an author can reply to. */
export function toDispositionRows(findings: RawFinding[]): DispositionRow[] {
  return findings.flatMap((f) => {
    if (!f.inline) return [];
    const parsed = parseFinding(f.body);
    return [
      {
        pr: f.pr,
        kind: parsed.kind,
        trigger: parsed.trigger,
        path: f.path,
        reply: f.reply,
        severity: parsed.severity,
        bot: f.author,
        ...(f.id === undefined ? {} : { findingId: f.id }),
      },
    ];
  });
}

/** Group findings by PR and render the corpus the retro prompt reasons over. */
export function buildRetroCorpus(
  findings: RawFinding[],
  window: { start: string; end: string },
  reverts: RevertInfo[] = [],
  lessonUse?: LessonUseInput,
): string {
  const counts = { high: 0, medium: 0, low: 0, unknown: 0 };
  const byPr = new Map<
    number,
    { title: string; items: { author: string; parsed: ParsedFinding; loc?: string; outcome?: string }[] }
  >();

  for (const f of findings) {
    const parsed = parseFinding(f.body);
    counts[parsed.severity] += 1;
    if (!byPr.has(f.pr)) byPr.set(f.pr, { title: f.prTitle, items: [] });
    byPr.get(f.pr)!.items.push({
      author: f.author,
      parsed,
      loc: formatLocation(f.path, f.line),
      outcome: f.inline ? describeReply(f.reply) : undefined,
    });
  }

  const lines: string[] = [
    `# CI review findings — ${window.start} to ${window.end}`,
    "",
    `**${findings.length}** findings across **${byPr.size}** PRs ` +
      `(${counts.high} high, ${counts.medium} medium, ${counts.low} low, ${counts.unknown} unclassified).`,
    "",
  ];

  if (reverts.length > 0) {
    lines.push(
      "## Review misses — merged then reverted (investigate FIRST)",
      "",
      "These PRs passed CI review and merged inside the window, then were reverted. Whatever forced the revert was",
      "invisible to every finding below. For each, investigate the revert cause from git-reachable evidence (`git log`",
      "of the revert merge, `git diff` of what it undid, the revert commit message) and propose a lesson or CI review",
      "rule for the failure class review could not see — a miss outweighs any cluster of caught findings.",
      "",
    );
    for (const r of reverts) {
      const target = r.revertedPr ? `reverts PR #${r.revertedPr}` : "reverted PR unknown (hand-named branch)";
      lines.push(`- PR #${r.revertPr} (${target}) — ${r.title}`);
    }
    lines.push("");
  }

  lines.push(...buildDispositionSection(toDispositionRows(findings)));
  lines.push(...buildLessonUseSection(findings, lessonUse));

  for (const [pr, { title, items }] of [...byPr.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`## PR #${pr} — ${title}`);
    for (const { author, parsed, loc, outcome } of items) {
      const locPart = loc ? `${loc} — ` : "";
      const outcomePart = outcome ? ` ${outcome}` : "";
      const triggerPart = parsed.trigger ? `/${parsed.trigger}` : "";
      lines.push(
        `- [${parsed.severity}/${parsed.kind}${triggerPart}] (${author}) ${locPart}${parsed.summary}${outcomePart}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}
