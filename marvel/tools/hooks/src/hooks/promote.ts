/**
 * Promote Hook
 *
 * Finds promotion candidates from the domain pipeline.
 * Returns structured output for calling skills to present to the user.
 */

import * as path from "path";
import type { SyncHookJSONOutput } from "../sdk-types";
import { buildHookContext } from "../lib/logger";
import { generatePromotionReport } from "../lib/promote";
import {
  collectCrossWorktreeCorrections,
  filterAlreadyPromoted,
  listWorktreeRoots,
} from "../lib/worktrees";
import { findMarvelRoot } from "../lib/paths";
import { loadAllPacks } from "../guardrails/pack-loader";
import { sanitizeLessonText } from "../guardrails/lesson";

export async function handlePromote(input: Record<string, unknown>): Promise<SyncHookJSONOutput> {
  try {
  const context = buildHookContext("promote", input);
  const report = await generatePromotionReport(context);

  const lines: string[] = [];

  // Domain candidates summary
  if (report.domain.candidates.length > 0) {
    lines.push(`## Domain Lesson Candidates`);
    lines.push(``);
    lines.push(
      `Found ${report.domain.candidates.length} pending corrections from ${report.domain.totalGuidance} total guidance entries:`
    );
    lines.push(``);
    for (const c of report.domain.candidates) {
      lines.push(
        `- **${c.suggestedLesson.title}** → \`${c.suggestedPack}\` pack (confidence: ${c.confidence})`
      );
    }
    lines.push(``);
  } else {
    lines.push(
      `No domain lesson candidates (${report.domain.totalGuidance} guidance entries reviewed).`
    );
    lines.push(``);
  }

  // Surface corrections stranded in OTHER worktrees' run stores (the current
  // root's rows are already covered by the domain scan above). Opt-in —
  // enumerating worktrees shells out to git and reads every sibling run store.
  // Transport-agnostic: the CLI entrypoint translates its own argv/env into
  // this input field. Reading process globals here would consult the DAEMON's
  // argv/env when the handler runs on that transport — unreachable for the
  // caller, or latched on for every session.
  const allWorktrees = input["allWorktrees"] === true;
  if (allWorktrees) {
    const marvelRoot = findMarvelRoot();
    const currentRoot = marvelRoot ? path.resolve(path.dirname(marvelRoot)) : null;
    const roots = listWorktreeRoots().filter((r) => path.resolve(r) !== currentRoot);
    // Sibling run stores are gitignored, so a correction promoted from one
    // worktree stays `pending` in every other — drop rows already quoted in a
    // corpus lesson or they resurface on every run.
    const { packs } = await loadAllPacks();
    const lessonTexts = packs.flatMap((p) =>
      p.lessons.map((l) => `${l.title ?? ""} ${l.description ?? ""} ${l.actionable ?? ""}`),
    );
    const crossWorktree = filterAlreadyPromoted(
      collectCrossWorktreeCorrections(roots),
      lessonTexts,
    );

    lines.push(`## Cross-worktree pending corrections (30d)`);
    lines.push(``);
    if (crossWorktree.length === 0) {
      lines.push(`_None found across ${roots.length} other worktree(s)._`);
    } else {
      const now = Date.now();
      for (const { worktree, guidance } of crossWorktree) {
        for (const g of guidance) {
          const ageDays = Math.max(
            0,
            Math.floor((now - new Date(g.timestamp).getTime()) / 86_400_000)
          );
          // Same guard the same-worktree lesson render gets: strip control
          // chars and escape leading structure (foreign stores are outside
          // this repo's history), then collapse embedded newlines — multi-line
          // content would render the 2nd+ lines outside this list item.
          lines.push(
            `- **${path.basename(worktree)}** (${ageDays}d): ${sanitizeLessonText(
              g.content.replace(/\s+/g, " "),
              140,
            )}`
          );
        }
      }
    }
    lines.push(``);
  }

  const hasCandidates = report.domain.candidates.length > 0;

  if (hasCandidates) {
    lines.push(`---`);
    lines.push(
      `Review the candidates above. Approve, edit, or skip each one. Approved items will be written to their target files.`
    );
  }

  return {
    systemMessage: lines.join("\n"),
  };
  } catch {
    // Fail-open
    return {};
  }
}
