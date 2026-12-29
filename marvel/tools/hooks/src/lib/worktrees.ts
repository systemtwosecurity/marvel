/**
 * Cross-worktree correction discovery.
 *
 * Corrections live per-worktree in gitignored `marvel/runs/<runId>/guidance.jsonl`,
 * so a correction captured in one worktree is invisible to `/marvel-reflect`
 * run from another. This module enumerates sibling worktree roots and surfaces
 * their still-pending corrections as promotion candidates. Read-only: nothing
 * here mutates another worktree's run store.
 */

import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { Guidance } from "../types/implicit-marvel";
import type { LogContext } from "./logger";
import { safeParseJsonl } from "./file-ops";
import { isSystemGeneratedPrompt } from "./guidance";
import { findMarvelRoot } from "./paths";

const DEFAULT_MAX_AGE_DAYS = 30;

const ctx: LogContext = { hookType: "worktrees" };

/**
 * Pure parser of `git worktree list --porcelain` output: one `worktree <abs-path>`
 * line per worktree, other lines (HEAD/branch/detached/blank) ignored.
 */
export function parseWorktreePorcelain(text: string): string[] {
  const roots: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      roots.push(line.slice("worktree ".length).trim());
    }
  }
  return roots;
}

/** Untested shell wrapper — all logic lives in the parser above. */
export function listWorktreeRoots(): string[] {
  try {
    const marvelRoot = findMarvelRoot();
    const cwd = marvelRoot ? path.dirname(marvelRoot) : process.cwd();
    return parseWorktreePorcelain(
      execSync("git worktree list --porcelain", { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }),
    );
  } catch {
    return [];
  }
}

/**
 * Scan each root's `marvel/runs/*` guidance PLUS its `marvel/guidance-archive.jsonl`
 * (written by the SessionEnd handler, and the only survivor when the run dir was
 * pruned — same source pair as findDomainCandidates) for corrections still
 * awaiting reflection (type=correction AND reflectionStatus=pending), skipping
 * harness-generated rows (isSystemGeneratedPrompt: task notifications and the
 * like, which no person typed), within the age window, deduped across worktrees
 * and sources by lowercased content (first occurrence wins). Roots without
 * qualifying rows are omitted.
 */
export interface CrossWorktreeCorrections {
  worktree: string;
  guidance: Guidance[];
}

export function collectCrossWorktreeCorrections(
  roots: string[],
  opts?: { maxAgeDays?: number; now?: Date },
): CrossWorktreeCorrections[] {
  const maxAgeDays = opts?.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const nowMs = (opts?.now ?? new Date()).getTime();
  const seen = new Set<string>();
  const results: Array<{ worktree: string; guidance: Guidance[] }> = [];

  for (const root of roots) {
    const marvelDir = path.join(root, "marvel");
    const runsDir = path.join(marvelDir, "runs");

    const sources: string[] = [];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(runsDir, { withFileTypes: true });
    } catch {
      // no runs dir — the archive below may still exist
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      sources.push(path.join(runsDir, entry.name, "guidance.jsonl"));
    }
    const archivePath = path.join(marvelDir, "guidance-archive.jsonl");
    if (fs.existsSync(archivePath)) sources.push(archivePath);
    if (sources.length === 0) continue; // not a MARVEL worktree — skip silently

    const kept: Guidance[] = [];
    for (const source of sources) {
      for (const g of safeParseJsonl<Guidance>(source, ctx)) {
        // safeParseJsonl validates JSON syntax, not shape — a content-less row
        // in a foreign store must not throw and take the whole report with it.
        if (typeof g.content !== "string") continue;
        if (g.type !== "correction" || g.reflectionStatus !== "pending") continue;
        if (isSystemGeneratedPrompt(g.content)) continue;
        const ageDays = (nowMs - new Date(g.timestamp).getTime()) / 86_400_000;
        // NaN (unparseable timestamp) fails this comparison and is excluded.
        if (!(ageDays <= maxAgeDays)) continue;
        const key = g.content.trim().toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(g);
      }
    }

    if (kept.length > 0) {
      results.push({ worktree: root, guidance: kept });
    }
  }

  return results;
}

/**
 * Drop rows whose content is already reflected in a promoted lesson. Sibling
 * worktrees' run stores are gitignored, so a correction promoted from one
 * worktree stays `pending` everywhere else and would resurface on every
 * `promote --all-worktrees` run. Promoted lessons quote their source
 * corrections (seed convention), so containment against lesson text is the
 * dedupe signal. Scope: this only catches verbatim-quoting promotions — the
 * default promote path writes an LLM paraphrase, which containment cannot
 * match; for those, /marvel-reflect writes reflectionStatus back to the
 * SOURCE worktree's guidance row after promoting.
 */
export function filterAlreadyPromoted(
  results: CrossWorktreeCorrections[],
  lessonTexts: string[],
): CrossWorktreeCorrections[] {
  const corpus = lessonTexts.map((t) => t.toLowerCase());
  return results
    .map(({ worktree, guidance }) => ({
      worktree,
      guidance: guidance.filter((g) => {
        const needle = g.content.trim().toLowerCase();
        return needle.length === 0 || !corpus.some((t) => t.includes(needle));
      }),
    }))
    .filter(({ guidance }) => guidance.length > 0);
}
