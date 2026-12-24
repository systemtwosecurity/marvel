/**
 * Which MARVEL lessons each CI review injected, and how often a finding cited
 * one, for the weekly retro digest. A review workflow records the injected
 * ids in its session comment, on the `reviewBot.lessonsMarker` line.
 *
 * Statistics only, so a forged comment can skew a count and nothing else.
 */

import { repoConfig } from "../repo/config";
import { parseDisposition, type FindingReply } from "./retro-dispositions";

/** `<pack>#<1-based row in the pack's lessons.jsonl>`, as the review workflow numbers them. */
const LESSON_ID = /^[a-z0-9][a-z0-9-]*#[0-9]+$/;

export interface LessonRef {
  pack: string;
  title: string;
}
export type LessonIndex = Map<string, LessonRef>;

export interface LessonUseInput {
  /** PR number to the lesson ids its last review injected. */
  injections: Map<number, string[]>;
  index: LessonIndex;
}

export function extractInjectedLessonIds(body: string): string[] {
  const bot = repoConfig().reviewBot;
  if (bot === null || !body.includes(`<!-- ${bot.sessionMarker} -->`)) return [];
  const list = new RegExp(String.raw`<!--\s*${bot.lessonsMarker}:\s*([^>]*?)\s*-->`).exec(body)?.[1] ?? "";
  return list
    .split(",")
    .map((id) => id.trim())
    .filter((id) => LESSON_ID.test(id));
}

/**
 * Rows are numbered as `jq --slurp` sees them: one per JSON value, blank lines skipped.
 *
 * Known limit: an id is a row position recorded at review time and resolved here against
 * the checkout the retro runs on. A row removed or inserted mid-file in between shifts
 * every later id in that pack onto another lesson's title. Lessons carry no stable id.
 */
export function buildLessonIndex(packs: { pack: string; jsonl: string }[]): LessonIndex {
  const index: LessonIndex = new Map();
  for (const { pack, jsonl } of packs) {
    let row = 0;
    for (const line of jsonl.split(/\r?\n/)) {
      if (!line.trim()) continue;
      row += 1;
      try {
        const title = (JSON.parse(line) as { title?: unknown }).title;
        if (typeof title === "string" && title) index.set(`${pack}#${row}`, { pack, title });
      } catch {
        // A row the review workflow could not have injected either; it keeps its number so later rows line up.
      }
    }
  }
  return index;
}

/**
 * Every live lesson as one `pack#row — title` line, grouped by pack. The retro checks each
 * pattern against the live lessons, and this file saves it from rebuilding the list by hand
 * from every pack's lessons.jsonl.
 */
export function buildLessonTitleList(index: LessonIndex): string {
  const byPack = new Map<string, string[]>();
  for (const [id, ref] of index) {
    const rows = byPack.get(ref.pack) ?? [];
    rows.push(`- ${id} — ${ref.title.replace(/\s+/g, " ").trim()}`);
    byPack.set(ref.pack, rows);
  }
  const lines = [
    `# Live MARVEL lessons — ${index.size} titles in ${byPack.size} packs`,
    "",
    "`<pack>#<row>` is the 1-based row in `marvel/packs/<pack>/lessons.jsonl`.",
    "",
  ];
  for (const pack of [...byPack.keys()].sort()) {
    lines.push(`## ${pack}`, ...byPack.get(pack)!, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * The lesson a finding's `**Lesson**` line cites. Citations are model-written:
 * some name the lesson's title, some only its pack, and some no pack at all.
 */
export function citedLesson(body: string, index: LessonIndex): { pack: string; id?: string } | null {
  const line = /\*\*Lesson\*\*[^:\n]*:\s*([^\n]+)/.exec(body)?.[1];
  if (!line) return null;
  const citation = ` ${normalize(line)} `;
  const packs = [...new Set([...index.values()].map((ref) => ref.pack))];
  const pack = packs
    .filter((name) => citation.includes(` ${normalize(name)} `))
    .sort((a, b) => citation.indexOf(` ${normalize(a)} `) - citation.indexOf(` ${normalize(b)} `))[0];
  if (!pack) return null;
  const named = [...index.entries()]
    .filter(([, ref]) => ref.pack === pack && citation.includes(` ${normalize(ref.title)} `))
    .sort((a, b) => b[1].title.length - a[1].title.length)[0];
  return named ? { pack, id: named[0] } : { pack };
}

export interface LessonCitationRow {
  body: string;
  reply?: FindingReply | null;
}

const UNCITED_PR_THRESHOLD = 20;

interface UseCounts {
  cited: number;
  fixed: number;
  notFixed: number;
}

/** Empty when no review in the window recorded its lessons. */
export function buildLessonUseSection(rows: LessonCitationRow[], use: LessonUseInput | undefined): string[] {
  if (!use || use.injections.size === 0) return [];
  const { injections, index } = use;

  const injectedOn = new Map<string, number>();
  for (const ids of injections.values()) {
    for (const id of new Set(ids)) injectedOn.set(id, (injectedOn.get(id) ?? 0) + 1);
  }

  const byLesson = new Map<string, UseCounts>();
  const byPackOnly = new Map<string, UseCounts>();
  for (const row of rows) {
    const cited = citedLesson(row.body, index);
    if (!cited) continue;
    const table = cited.id ? byLesson : byPackOnly;
    const key = cited.id ?? cited.pack;
    const counts = table.get(key) ?? { cited: 0, fixed: 0, notFixed: 0 };
    counts.cited += 1;
    if (row.reply) {
      const { disposition } = parseDisposition(row.reply.body);
      if (disposition === "fixed") counts.fixed += 1;
      else if (disposition === "refuted" || disposition === "declined") counts.notFixed += 1;
    }
    table.set(key, counts);
  }

  const label = (id: string): string => {
    const ref = index.get(id);
    // A title can hold a pipe (`string | null`), which would start a new table cell.
    return ref ? `[${ref.pack}] ${ref.title.replaceAll("|", "\\|")}` : id;
  };
  const lines: string[] = [
    "## Lesson use",
    "",
    `Lessons injected into a review this week: ${injectedOn.size}, on ${injections.size} PRs.`,
    "",
  ];

  if (byLesson.size > 0 || byPackOnly.size > 0) {
    lines.push("| Lesson | PRs injected | Cited | Fixed | Refuted or declined |", "| --- | ---: | ---: | ---: | ---: |");
    for (const [id, c] of [...byLesson.entries()].sort((a, b) => b[1].cited - a[1].cited || a[0].localeCompare(b[0]))) {
      lines.push(`| ${label(id)} | ${injectedOn.get(id) ?? 0} | ${c.cited} | ${c.fixed} | ${c.notFixed} |`);
    }
    for (const [pack, c] of [...byPackOnly.entries()].sort((a, b) => b[1].cited - a[1].cited || a[0].localeCompare(b[0]))) {
      lines.push(`| [${pack}] (lesson not named) | - | ${c.cited} | ${c.fixed} | ${c.notFixed} |`);
    }
    lines.push("");
  }

  const citedPacks = new Set(byPackOnly.keys());
  const uncited = [...injectedOn.entries()]
    .filter(([id, prs]) => prs >= UNCITED_PR_THRESHOLD && !byLesson.has(id))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (uncited.length > 0) {
    lines.push(`Injected on ${UNCITED_PR_THRESHOLD} or more PRs with no finding naming the lesson:`, "");
    for (const [id, prs] of uncited) {
      const packCited = citedPacks.has(index.get(id)?.pack ?? "") ? " (its pack was cited without a title)" : "";
      lines.push(`- ${label(id)} (${id}): ${prs} PRs${packCited}`);
    }
    lines.push("");
  }

  return lines;
}
