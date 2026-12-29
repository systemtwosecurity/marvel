/**
 * Pre-commit gate for `marvel/packs/<pack>/lessons.jsonl`.
 *
 * `fatalIssuesInLessonFile` already backs both the CI corpus spec and the
 * PostToolUse write hook, so this adds no row-level rule of its own — only a
 * third caller at an earlier seam. The write hook fires on Edit/Write with a
 * `file_path`, which a lesson appended by a heredoc, `jq`, or a rewrite loop
 * never goes through, so a title over its word budget or an `actionable` the
 * loader will clip mid-sentence would pass unnoticed until CI. A pre-commit
 * runner passes the staged path however the write happened.
 *
 * `scopeIssuesInLessonFile` is the repo-aware half: it needs the tracked file
 * list, so it runs here and in the corpus spec but not in the write hook.
 */

import {
  fatalIssuesInLessonFile,
  isLessonsFile,
} from '../guardrails/lesson-file-validation';
import { scopeIssuesInLessonFile, trackedRepoFiles } from '../guardrails/lesson-scope-lint';
import { findProjectRoot } from '../guardrails/pack-loader';

const files = process.argv.slice(2).filter(isLessonsFile);
const repoFiles = files.length > 0 ? trackedRepoFiles(findProjectRoot()) : [];

const offenders = files.flatMap((file) =>
  [...fatalIssuesInLessonFile(file), ...scopeIssuesInLessonFile(file, repoFiles)].map(
    (issue) => `${file}:${issue.line} ${issue.field}: ${issue.message}`,
  ),
);

if (offenders.length > 0) {
  console.error('MARVEL lesson validation failed:\n');
  console.error(offenders.map((o) => `  ${o}`).join('\n'));
  console.error(
    '\nThese are the same FATAL checks the CI corpus gate runs. Move rationale into' +
      '\n`description`, which has no injection budget. An `applies_to.paths` finding means' +
      '\nthe lesson can never inject where it was learned — widen the globs.',
  );
  process.exit(1);
}
