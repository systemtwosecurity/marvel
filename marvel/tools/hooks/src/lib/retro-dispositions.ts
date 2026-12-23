/**
 * What authors replied to each inline review finding, read from the first human
 * reply on its thread, and the weekly table the retro digest carries.
 *
 * Statistics only: a reply never clears a finding for the reviewer, so a forged
 * marker can skew a count and nothing else.
 */

export const DISPOSITIONS = [
  "fixed",
  "fixed-elsewhere",
  "refuted",
  "declined",
  "ticketed",
  "preexisting",
  "accepted-risk",
  "unclassified",
] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export const DISPOSITION_REASONS = ["stack", "deploy-order", "intended", "unobserved", "external", "unreachable"] as const;
export type DispositionReason = (typeof DISPOSITION_REASONS)[number];

export interface ParsedDisposition {
  disposition: Disposition;
  reason?: DispositionReason;
  /** False when the disposition was read from the reply's opening words. */
  fromMarker: boolean;
}

export interface FindingReply {
  author: string;
  body: string;
  /** The reply's own comment id. */
  id?: number;
  createdAt?: string;
  url?: string;
}

export interface ReviewThreadComment {
  id: number;
  inReplyToId: number | null;
  login: string;
  body: string;
  createdAt: string;
  url?: string;
}

/** The first line `marvel-pr-triage` writes on a reply: `<!-- review-disposition: refuted reason=external -->`. */
const MARKER = /<!--\s*review-disposition:\s*([a-z-]+)(?:\s+reason=([a-z-]+))?\s*-->/i;

const HTML_COMMENT = /<!--[\s\S]*?-->/g;

/**
 * Opening-word rules for replies with no marker, first match wins. They
 * are a guess, weakest on refutations and declines, which is why the marker
 * exists. A menu phrase ends at a colon, comma, full stop or dash; a hyphen
 * needs a space before it, so "intentional-ish" stays unread.
 */
const OPENING_RULES: ReadonlyArray<readonly [Disposition, RegExp, DispositionReason?]> = [
  ["fixed-elsewhere", /^fixed elsewhere(?=[:,.]|\s*[–—]|\s+-|\s+in\s+#\d|$)/],
  ["refuted", /^said wrong(?=[:,.]|\s*[–—]|\s+-|$)/],
  ["declined", /^did not matter(?=[:,.]|\s*[–—]|\s+-|$)/, "unobserved"],
  ["declined", /^intentional(?=[:,.]|\s*[–—]|\s+-|$)/, "intended"],
  ["fixed-elsewhere", /^(?:fixed in another pr\b|(?:fixed|resolved|covered|handled)\s+(?:by|in|on main by)\s+#\d+)/],
  ["accepted-risk", /^(?:acknowledged\s*-\s*)?accepted risk\b/],
  [
    "fixed",
    /^(?:verified (?:&|&amp;|and) fixed|fixed|taken|added|restored|changed|updated|removed|reworded|pinned|addressed|corrected|covered|done)\b/,
  ],
  ["refuted", /^(?:refuted|false positive|not a bug|checked and not reproduced|does not reproduce|rebutted)\b/],
  ["ticketed", /^(?:ticketed|tracked in|deferred|deferring|correct layer is elsewhere)\b/],
  ["preexisting", /^(?:inherited|pre-?existing|out of scope|this file is no longer in this pr)\b/],
  [
    "declined",
    /^(?:not changing|not fixing|not fixed|not changed|no change|declined|kept|keeping|leaving|deliberate|intended|accepted|this is the requested)\b/,
  ],
];

function isOneOf<T extends string>(values: readonly T[], candidate: string | undefined): candidate is T {
  return candidate !== undefined && (values as readonly string[]).includes(candidate);
}

// Split-and-join, not a regex replace of the two stars: that regex shape is
// reserved for the one glob compiler, in lib/relevance.ts.
function withoutBold(text: string): string {
  return text.split("**").join("");
}

/** Removed until none is left: taking one out of nested text can close up another. */
function withoutComments(text: string): string {
  let before: string;
  do {
    before = text;
    text = text.replace(HTML_COMMENT, "");
  } while (text !== before);
  return text;
}

/** The reply as its author opens it: comments, leading emoji and bold markers removed. */
function openingWords(body: string): string {
  return withoutBold(withoutComments(body))
    // ASCII, not `\p{L}`: the "ℹ" that opens the False Positive template is a Unicode letter (U+2139).
    .replace(/^[^A-Za-z0-9]+/, "")
    .toLowerCase();
}

export function parseDisposition(body: string): ParsedDisposition {
  const marker = MARKER.exec(body);
  const verb = marker?.[1]?.toLowerCase();
  if (isOneOf(DISPOSITIONS, verb) && verb !== "unclassified") {
    const reason = marker?.[2]?.toLowerCase();
    return isOneOf(DISPOSITION_REASONS, reason)
      ? { disposition: verb, reason, fromMarker: true }
      : { disposition: verb, fromMarker: true };
  }
  const opening = openingWords(body);
  const rule = OPENING_RULES.find(([, pattern]) => pattern.test(opening));
  if (!rule) return { disposition: "unclassified", fromMarker: false };
  const [disposition, , reason] = rule;
  return reason ? { disposition, reason, fromMarker: false } : { disposition, fromMarker: false };
}

/** The earliest reply a person wrote on each finding's thread, keyed by the finding's comment id. */
export function firstHumanReplies(comments: ReviewThreadComment[]): Map<number, FindingReply> {
  const replies = new Map<number, FindingReply>();
  const byTime = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  for (const c of byTime) {
    // A deleted account's comment arrives with an empty login: it is nobody's disposition.
    if (c.inReplyToId === null || !c.login || c.login.toLowerCase().endsWith("[bot]")) continue;
    if (!replies.has(c.inReplyToId)) {
      replies.set(c.inReplyToId, {
        author: c.login,
        body: c.body,
        id: c.id,
        createdAt: c.createdAt,
        ...(c.url ? { url: c.url } : {}),
      });
    }
  }
  return replies;
}

const EXCERPT_LENGTH = 160;

/**
 * PR-author text (a reply, a file path) ends up in the retro model's prompt.
 * Keeping it on one line stops it from forging a digest heading or a table row.
 */
export function onOneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

function excerpt(body: string): string {
  return onOneLine(withoutBold(withoutComments(body)).replace(/"/g, "'")).slice(0, EXCERPT_LENGTH);
}

/** The suffix a digest line carries: `=> refuted/external: "…"`, or `=> no reply`. */
export function describeReply(reply: FindingReply | null | undefined): string {
  if (!reply) return "=> no reply";
  const { disposition, reason } = parseDisposition(reply.body);
  return `=> ${disposition}${reason ? `/${reason}` : ""}: "${excerpt(reply.body)}"`;
}

export const TRIGGER_KINDS = ["observed", "constructed", "static"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export const FINDING_SEVERITIES = ["high", "medium", "low", "unknown"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface DispositionRow {
  pr: number;
  /** The finding's type token, lower-cased (`bug`, `standards`, …). */
  kind: string;
  trigger?: TriggerKind;
  path?: string | null;
  reply?: FindingReply | null;
  severity?: FindingSeverity;
  /** The login that posted the finding, e.g. `claude[bot]`. */
  bot?: string;
  findingId?: number;
}

/** The five dispositions of `marvel-pr-triage`'s menu, plus the replies no rule could read. */
const FIVE_WAY = ["Fixed", "Said wrong", "Intentional", "Did not matter", "Ticketed", "Unclassified"] as const;
type FiveWay = (typeof FIVE_WAY)[number];

/** A `declined` with no reason, or a reason other than `unobserved`, is counted as intentional. */
function fiveWayDisposition({ disposition, reason }: ParsedDisposition): FiveWay {
  switch (disposition) {
    case "fixed":
    case "fixed-elsewhere":
      return "Fixed";
    case "refuted":
      return "Said wrong";
    case "declined":
      return reason === "unobserved" ? "Did not matter" : "Intentional";
    case "accepted-risk":
      return "Intentional";
    case "ticketed":
    case "preexisting":
      return "Ticketed";
    case "unclassified":
      return "Unclassified";
  }
}

/** A finding the author did not change on its own PR. `unclassified` is unknown, so it is not counted here. */
const NOT_FIXED_HERE = new Set<Disposition>([
  "fixed-elsewhere",
  "refuted",
  "declined",
  "ticketed",
  "preexisting",
  "accepted-risk",
]);

const RECURS_ON_PRS = 2;

function share(part: number, whole: number): string {
  return `${whole === 0 ? 0 : Math.round((100 * part) / whole)}%`;
}

function prList(prs: Set<number>): string {
  return [...prs]
    .sort((a, b) => a - b)
    .map((pr) => `#${pr}`)
    .join(", ");
}

const NO_TRIGGER = "not stated";

/** Empty until a replied finding carries a `Trigger` line: older findings state none. */
function triggerTable(byTrigger: Map<string, { replied: number; refuted: number }>): string[] {
  if ([...byTrigger.keys()].every((key) => key === NO_TRIGGER)) return [];
  return [
    "| Trigger kind | Replied | Refuted | Refuted share |",
    "| --- | ---: | ---: | ---: |",
    ...[...byTrigger.entries()]
      .sort((a, b) => b[1].replied - a[1].replied || a[0].localeCompare(b[0]))
      .map(([kind, t]) => `| ${kind} | ${t.replied} | ${t.refuted} | ${share(t.refuted, t.replied)} |`),
    "",
  ];
}

type FiveWayCounts = Map<FiveWay, number>;

function countFiveWay(groups: Map<string, FiveWayCounts>, key: string, outcome: FiveWay): void {
  const counts = groups.get(key) ?? new Map<FiveWay, number>();
  counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  groups.set(key, counts);
}

/** Rows in `order` when given, otherwise most replied first. */
function fiveWayTable(label: string, groups: Map<string, FiveWayCounts>, order?: readonly string[]): string[] {
  const rows = [...groups.entries()].map(([key, counts]) => ({
    key,
    counts,
    replied: [...counts.values()].reduce((sum, n) => sum + n, 0),
  }));
  rows.sort((a, b) =>
    order ? order.indexOf(a.key) - order.indexOf(b.key) : b.replied - a.replied || a.key.localeCompare(b.key),
  );
  return [
    `| ${label} | Replied | ${FIVE_WAY.join(" | ")} |`,
    `| --- | ---: | ${FIVE_WAY.map(() => "---:").join(" | ")} |`,
    ...rows.map(
      ({ key, counts, replied }) =>
        `| ${onOneLine(key)} | ${replied} | ${FIVE_WAY.map((d) => share(counts.get(d) ?? 0, replied)).join(" | ")} |`,
    ),
    "",
  ];
}

interface Refutation {
  row: DispositionRow;
  reply: FindingReply;
}

/** No reply records whether an agent or a person wrote it, so every refutation goes to a person. */
function refutationAudit(refutations: Refutation[]): string[] {
  if (refutations.length === 0) return [];
  return [
    "Refutations to audit (no reply records whether an agent wrote it, so every refutation is listed):",
    "",
    ...refutations.map(({ row, reply }) => {
      const link = reply.url ? onOneLine(reply.url) : `reply ${reply.id ?? "unknown"}`;
      const finding = `${row.severity ?? "unknown"} ${onOneLine(row.bot ?? "unknown")} finding`;
      return `- PR #${row.pr} ${finding}, refuted by ${onOneLine(reply.author)}: ${link} "${excerpt(reply.body)}"`;
    }),
    "",
  ];
}

/**
 * The weekly numbers, computed here so the retro model copies them instead of
 * counting a digest. Empty when the week has no inline finding.
 */
export function buildDispositionSection(rows: DispositionRow[]): string[] {
  if (rows.length === 0) return [];

  const counts = new Map<Disposition, number>(DISPOSITIONS.map((d) => [d, 0]));
  const byKind = new Map<string, { replied: number; refuted: number }>();
  const byTrigger = new Map<string, { replied: number; refuted: number }>();
  const byReason = new Map<DispositionReason, { findings: number; prs: Set<number> }>();
  const byPath = new Map<string, { dispositions: Set<Disposition>; prs: Set<number> }>();
  const bySeverity = new Map<string, FiveWayCounts>();
  const byBot = new Map<string, FiveWayCounts>();
  const refutations: Refutation[] = [];
  let replied = 0;
  let withMarker = 0;
  let declinedUnobserved = 0;

  for (const row of rows) {
    if (!row.reply) continue;
    replied += 1;
    const parsed = parseDisposition(row.reply.body);
    const { disposition, reason, fromMarker } = parsed;
    const outcome = fiveWayDisposition(parsed);
    countFiveWay(bySeverity, row.severity ?? "unknown", outcome);
    countFiveWay(byBot, row.bot ?? "unknown", outcome);
    if (disposition === "refuted") refutations.push({ row, reply: row.reply });
    counts.set(disposition, (counts.get(disposition) ?? 0) + 1);
    if (fromMarker) withMarker += 1;
    if (disposition === "declined" && reason === "unobserved") declinedUnobserved += 1;

    const kind = byKind.get(row.kind) ?? { replied: 0, refuted: 0 };
    kind.replied += 1;
    if (disposition === "refuted") kind.refuted += 1;
    byKind.set(row.kind, kind);

    const triggerKey = row.trigger ?? NO_TRIGGER;
    const trigger = byTrigger.get(triggerKey) ?? { replied: 0, refuted: 0 };
    trigger.replied += 1;
    if (disposition === "refuted") trigger.refuted += 1;
    byTrigger.set(triggerKey, trigger);

    if (reason) {
      const entry = byReason.get(reason) ?? { findings: 0, prs: new Set<number>() };
      entry.findings += 1;
      entry.prs.add(row.pr);
      byReason.set(reason, entry);
    }
    if (row.path && NOT_FIXED_HERE.has(disposition)) {
      const entry = byPath.get(row.path) ?? { dispositions: new Set<Disposition>(), prs: new Set<number>() };
      entry.dispositions.add(disposition);
      entry.prs.add(row.pr);
      byPath.set(row.path, entry);
    }
  }

  const declined = counts.get("declined") ?? 0;
  const lines: string[] = [
    "## Review dispositions (first reply to each inline finding)",
    "",
    "Computed by the collector. Copy these numbers into the analysis unchanged.",
    "",
    "| Measure | Count |",
    "| --- | ---: |",
    `| Inline findings | ${rows.length} |`,
    `| Replied | ${replied} |`,
    `| No reply | ${rows.length - replied} |`,
    ...DISPOSITIONS.map((d) => `| ${d} | ${counts.get(d) ?? 0} |`),
    "",
    "| Finding type | Replied | Refuted | Refuted share |",
    "| --- | ---: | ---: | ---: |",
    ...[...byKind.entries()]
      .sort((a, b) => b[1].replied - a[1].replied || a[0].localeCompare(b[0]))
      .map(([kind, k]) => `| ${kind} | ${k.replied} | ${k.refuted} | ${share(k.refuted, k.replied)} |`),
    "",
    ...triggerTable(byTrigger),
    ...fiveWayTable("Severity", bySeverity, FINDING_SEVERITIES),
    ...fiveWayTable("Review bot", byBot),
    `Declined: ${declined} of ${replied} replied (${share(declined, replied)}), ${declinedUnobserved} of them for an unobserved input.`,
    `Replies carrying the disposition marker: ${withMarker} of ${replied} (${share(withMarker, replied)}).`,
    "",
  ];

  const recurringReasons = [...byReason.entries()]
    .filter(([, entry]) => entry.prs.size >= RECURS_ON_PRS)
    .sort((a, b) => b[1].findings - a[1].findings || a[0].localeCompare(b[0]));
  if (recurringReasons.length > 0) {
    lines.push("Reasons recurring on two or more PRs:", "");
    for (const [reason, entry] of recurringReasons) {
      lines.push(`- ${reason}: ${entry.findings} findings on ${prList(entry.prs)}`);
    }
    lines.push("");
  }

  const recurringPaths = [...byPath.entries()]
    .filter(([, entry]) => entry.prs.size >= RECURS_ON_PRS)
    .sort((a, b) => b[1].prs.size - a[1].prs.size || a[0].localeCompare(b[0]));
  if (recurringPaths.length > 0) {
    lines.push("Paths with findings not fixed on two or more PRs:", "");
    for (const [path, entry] of recurringPaths) {
      lines.push(`- ${onOneLine(path)}: ${[...entry.dispositions].sort().join(", ")} on ${prList(entry.prs)}`);
    }
    lines.push("");
  }

  lines.push(...refutationAudit(refutations));
  return lines;
}
