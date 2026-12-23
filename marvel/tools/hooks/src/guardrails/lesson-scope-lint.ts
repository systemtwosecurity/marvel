/**
 * Inert-scope lint for `marvel/packs/<pack>/lessons.jsonl`.
 *
 * `applies_to.paths` is a hard gate in `lessonAppliesToFile`: a lesson whose
 * globs match nothing is never injected, and one whose globs exclude its own
 * `context.files_affected` never fires on the files it was learned from. Both
 * pass `validateLessonRow` because that check is row-local; these need the
 * repository file list.
 */

import { execSync } from "child_process";
import { isEvidencePath } from "../lib/file-family";
import { compileGlob } from "../lib/relevance";
import { readLessonRows, type LessonFileIssue } from "./lesson-file-validation";

/** Tracked files, repo-relative with forward slashes — the same shape the loader gates on. */
export function trackedRepoFiles(root: string): string[] {
  return execSync("git ls-files -z", { cwd: root, maxBuffer: 1 << 28 })
    .toString("utf-8")
    .split("\0")
    .filter(Boolean);
}

const GLOB_CHARS = /[*?]/; // `[` is literal to matchGlob and a Next.js route segment

/**
 * The loader's own notion of evidence (`isEvidencePath`), minus glob-shaped
 * entries: the loader can match a file against a pattern, but a pattern is not
 * an observed file, so it cannot prove a scope reaches where the lesson was
 * learned. A path that no longer exists still counts — evidence legitimately
 * outlives the file it names.
 */
function evidenceFiles(row: Record<string, unknown>): string[] {
  const context = row.context as { files_affected?: unknown } | undefined;
  const files = Array.isArray(context?.files_affected) ? context.files_affected : [];
  return files.filter(
    (f): f is string => typeof f === "string" && isEvidencePath(f) && !GLOB_CHARS.test(f),
  );
}

export function scopeIssuesInLessonFile(
  filePath: string,
  repoFiles: readonly string[],
): LessonFileIssue[] {
  const issues: LessonFileIssue[] = [];

  for (const entry of readLessonRows(filePath)) {
    if (entry.unparseable) continue; // fatalIssuesInLessonFile already reports it
    const row = (entry.row ?? {}) as Record<string, unknown>;
    const appliesTo = row.applies_to;
    // A non-object applies_to is validateLessonRow's finding; `in` would throw on it.
    if (typeof appliesTo !== "object" || appliesTo === null || !("paths" in appliesTo)) continue;

    const paths = appliesTo.paths;
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string")) {
      // The loader's stringArray() reads any other shape as "no paths", which
      // silently drops the gate the author thought they had set.
      issues.push({
        line: entry.line,
        field: "applies_to.paths",
        message: "must be a non-empty array of strings — any other shape disables the path gate",
      });
      continue;
    }

    const matchers = (paths).map(compileGlob);
    const matchesAny = (file: string): boolean => matchers.some((m) => m(file));

    if (!repoFiles.some(matchesAny)) {
      issues.push({
        line: entry.line,
        field: "applies_to.paths",
        message: `matches no tracked file (${JSON.stringify(paths)}) — the lesson can never inject`,
      });
      continue;
    }

    const evidence = evidenceFiles(row);
    if (evidence.length > 0 && !evidence.some(matchesAny)) {
      issues.push({
        line: entry.line,
        field: "applies_to.paths",
        message:
          `excludes every evidence file in context.files_affected (e.g. ${evidence[0]}) — ` +
          `the lesson never fires where it was learned; widen paths or drop the evidence`,
      });
    }
  }

  return issues;
}
