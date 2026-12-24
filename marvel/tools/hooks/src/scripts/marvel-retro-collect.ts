/**
 * Collect the corpus of review-bot findings for a retro over a window of merged PRs.
 *
 *   GITHUB_REPOSITORY=owner/name pnpm exec tsx .../marvel-retro-collect.ts
 *
 * Lists PRs merged in the window, pulls the `claude[bot]`/`github-actions[bot]` review
 * comments (inline + summary), and writes a grouped corpus. Emits `should_run`
 * (and `corpus_path`) to `$GITHUB_OUTPUT` so a calling workflow can skip the model run
 * when the window produced no findings. The GitHub reads are `retro-github`, shared with
 * the `dispositions` subcommand; parsing and formatting are the `retro-collector` lib.
 */

import * as fs from "fs";
import * as path from "path";
import {
  retroWindowStart,
  buildCollectSummary,
  buildRetroCorpus,
  detectReverts,
  shouldRunRetro,
} from "../lib/retro-collector";
import { collectReviews } from "../lib/retro-github";
import { buildLessonIndex, buildLessonTitleList, type LessonIndex } from "../lib/retro-lesson-use";

/** Written beside the corpus. A retro prompt can refer to it by this name, so keep it stable. */
const LESSON_TITLES_FILE = "retro-lesson-titles.md";

/** Every pack's lessons from the checkout, so an injected `pack#row` id can be shown by its title. */
function readLessonIndex(): LessonIndex {
  const packsDir = path.join(process.cwd(), "marvel", "packs");
  if (!fs.existsSync(packsDir)) return new Map();
  const packs = fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(packsDir, entry.name, "lessons.jsonl")))
    .map((entry) => ({
      pack: entry.name,
      jsonl: fs.readFileSync(path.join(packsDir, entry.name, "lessons.jsonl"), "utf-8"),
    }));
  return buildLessonIndex(packs);
}

function setOutput(key: string, value: string): void {
  const out = process.env.GITHUB_OUTPUT;
  if (out) fs.appendFileSync(out, `${key}=${value}\n`);
  console.log(`${key}=${value}`);
}

function main(): void {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required (owner/name)");
  const days = Number(process.env.RETRO_WINDOW_DAYS || "7");
  const nowIso = process.env.RETRO_NOW || new Date().toISOString();
  const start = retroWindowStart(nowIso, days);
  const end = nowIso.slice(0, 10);
  const corpusPath = process.env.RETRO_CORPUS_PATH || "retro-corpus.md";

  const { prs, findings, injections } = collectReviews(repo, { start, end });

  // Merged-then-reverted PRs are review misses — the retro's strongest signal.
  const reverts = detectReverts(prs);

  const index = readLessonIndex();
  const corpus = buildRetroCorpus(findings, { start, end }, reverts, { injections, index });
  fs.writeFileSync(corpusPath, corpus);
  const lessonTitlesPath = path.join(path.dirname(corpusPath), LESSON_TITLES_FILE);
  fs.writeFileSync(lessonTitlesPath, buildLessonTitleList(index));

  console.error(
    `Collected ${findings.length} findings across ${prs.length} merged PRs, ${reverts.length} revert(s) (${start}..${end}).`,
  );
  console.error(`Corpus: ${corpus.split("\n").length} lines, ${Buffer.byteLength(corpus)} bytes; ${index.size} lesson titles.`);
  const shouldRun = shouldRunRetro(findings, reverts);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(
      summaryPath,
      buildCollectSummary({
        findings: findings.length,
        mergedPrs: prs.length,
        reverts: reverts.length,
        start,
        end,
        shouldRun,
      }),
    );
  }
  setOutput("should_run", shouldRun ? "true" : "false");
  setOutput("corpus_path", corpusPath);
  setOutput("lesson_titles_path", lessonTitlesPath);
  setOutput("window_start", start);
  setOutput("window_end", end);
}

main();
