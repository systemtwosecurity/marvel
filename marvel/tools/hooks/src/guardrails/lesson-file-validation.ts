/**
 * File-level lesson validation — the single implementation shared by the CI
 * corpus gate and the write-time hook.
 *
 * `validateLessonRow` validates one parsed row. Turning that into "is this
 * pack file clean" needs line splitting, per-line JSON parsing, 1-based line
 * numbering, and the fatal/advisory filter. The corpus gate and the PostToolUse
 * write hook must apply the identical rule, and two hand-rolled copies of "what
 * counts as fatal" would drift the moment one side changed. So the loop lives
 * here and both callers use it.
 */

import * as fs from "fs";
import { validateLessonRow } from "./lesson-validator";

/** A pack's lesson store: `marvel/packs/<pack>/lessons.jsonl`. */
const LESSONS_FILE_PATTERN = /(?:^|[/\\])marvel[/\\]packs[/\\][^/\\]+[/\\]lessons\.jsonl$/;

export interface LessonFileIssue {
  /** 1-based line number in the `.jsonl`, matching what an editor shows. */
  line: number;
  field: string;
  message: string;
}

export function isLessonsFile(filePath: string): boolean {
  return LESSONS_FILE_PATTERN.test(filePath);
}

/**
 * Every FATAL issue in a lessons file, in line order.
 *
 * Advisory issues (`fatal === false`, e.g. an unknown field the loader simply
 * ignores) are excluded — they match the corpus gate's tolerance.
 */
export type LessonRowEntry =
  | { line: number; row: unknown; unparseable?: undefined }
  | { line: number; row?: undefined; unparseable: true };

/**
 * Every non-blank line of a lessons file with its 1-based line number, parsed
 * where possible. The one place line splitting, blank skipping, and numbering
 * live, so the fatal and scope lints cannot disagree about which row is on
 * which line.
 */
export function readLessonRows(filePath: string): LessonRowEntry[] {
  const entries: LessonRowEntry[] = [];
  fs.readFileSync(filePath, "utf-8")
    .split("\n")
    .forEach((line, idx) => {
      if (!line.trim()) return;
      try {
        entries.push({ line: idx + 1, row: JSON.parse(line) });
      } catch {
        entries.push({ line: idx + 1, unparseable: true });
      }
    });
  return entries;
}

export function fatalIssuesInLessonFile(filePath: string): LessonFileIssue[] {
  const issues: LessonFileIssue[] = [];
  const firstLineOfTitle = new Map<string, number>();
  for (const entry of readLessonRows(filePath)) {
    if (entry.unparseable) {
      issues.push({ line: entry.line, field: "<json>", message: "unparseable JSON" });
      continue;
    }
    for (const issue of validateLessonRow(entry.row)) {
      if (issue.fatal === false) continue;
      issues.push({ line: entry.line, field: issue.field, message: issue.message });
    }
    const title = (entry.row as { title?: unknown } | null)?.title;
    if (typeof title !== "string") continue;
    const first = firstLineOfTitle.get(title);
    if (first === undefined) {
      firstLineOfTitle.set(title, entry.line);
    } else {
      // `lessonId` and the reachability baseline both name a lesson by its pack and title.
      issues.push({
        line: entry.line,
        field: "title",
        message: `the same title as line ${first}: a title names one lesson within its pack`,
      });
    }
  }
  return issues;
}

/**
 * Write-time feedback for an edited lessons file, or `null` when the path is
 * not a lesson store or the store is clean.
 *
 * Advisory, not blocking: PostToolUse runs after the write landed. The point is
 * that the author learns at the edit rather than when the corpus spec next runs.
 */
export function lessonWriteWarning(filePath: string): string | null {
  if (!isLessonsFile(filePath)) return null;

  let issues: LessonFileIssue[];
  try {
    issues = fatalIssuesInLessonFile(filePath);
  } catch {
    // An unreadable file is the write tool's problem to report, not ours.
    return null;
  }
  if (issues.length === 0) return null;

  const rows = issues.map((i) => `- **line ${i.line}** \`${i.field}\`: ${i.message}`).join("\n");
  return `## MARVEL lesson validation failed

${rows}

The pack loader drops a row it cannot read, and a check that validates the packs
fails on every one of these. Fix them now — a title over its budget renders clipped as a
reminder, and a clipped \`actionable\` loses the operative clause the lesson exists
to deliver. Move rationale into \`description\`, which has no injection budget.`;
}
