/**
 * Promotion Engine
 *
 * Finds and commits promotion candidates from:
 * Domain: guidance.jsonl to packs lessons.jsonl. Security rules are never learned or promoted:
 * allowlist.json changes only by review.
 */

import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type {
  Guidance,
  Lesson,
  LessonCandidate,
  PromotionReport,
} from "../types/implicit-marvel";
import { resolveCategoryToPack } from "../types/implicit-marvel";
import type { LogContext } from "./logger";
import { logDebug, logWarn } from "./logger";
import {
  safeParseJsonl,
  safeAppendFile,
} from "./file-ops";
import { isNearDuplicateTitle } from "./lesson-similarity";
import { CHILD_CLAUDE_NO_TOOLS_ARGS } from "./child-claude-args";
import { MARVEL_RECURSION_TOKEN } from "./recursion-token";
import { findMarvelRoot } from "./paths";
import { loadAllPacks } from "../guardrails/pack-loader";
import { repoConfig } from "../repo/config";

// ─── Lesson Generalization ──────────────────────────────────────

const GENERALIZE_PROMPT = `You are a coding standards editor. Given a specific correction from a development session, extract the general, reusable rule that applies to any similar situation.

Specific correction: "{content}"
Category: {category}

Return ONLY valid JSON (no markdown fences):
{"title":"imperative rule in under 10 words","description":"why this matters in 1-2 sentences","actionable":"what to do concretely in any instance of this pattern"}`;

const GENERALIZE_TIMEOUT_MS = 20000; // Sonnet is slower than Haiku
// Sonnet for higher-quality lesson generalization. Effort is bounded to "medium"
// (spawn env) and the loop budget raised: this runs inside `cli.ts promote`,
// which /marvel-reflect waits on, so a slower report buys better lessons.
const GENERALIZE_MODEL = "sonnet";

/**
 * Generalize raw guidance text into a reusable lesson using an LLM.
 * Falls back to verbatim guidance on any failure (fail-open).
 */
function generalizeLessonWithLLM(
  content: string,
  category: string,
  context: LogContext
): { title: string; description: string; actionable: string } | null {
  const prompt = GENERALIZE_PROMPT
    .replace("{content}", content.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n"))
    .replace("{category}", category);

  try {
    const result = spawnSync(
      "claude",
      ["-p", prompt, "--model", GENERALIZE_MODEL, "--output-format", "json", ...CHILD_CLAUDE_NO_TOOLS_ARGS],
      {
        timeout: GENERALIZE_TIMEOUT_MS,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        input: "",
        env: {
          ...process.env,
          MARVEL_SECURITY_EVAL: MARVEL_RECURSION_TOKEN,
          // Stops the child from recording THIS prompt as user guidance. The
          // token above cannot do that job: it is regenerated per process, so
          // the child's copy never equals the parent's (verified). Clearing
          // CLAUDE_PROJECT_DIR does not do it either — the child `claude` CLI
          // re-populates it before invoking its own hooks.
          MARVEL_SUPPRESS_CAPTURE: "1",
          CLAUDE_PROJECT_DIR: undefined,
          MAX_THINKING_TOKENS: undefined,
          // Bounded "medium" effort keeps per-call latency low so the loop
          // budget (LLM_BUDGET_MS) covers more candidates. Pinned rather than inherited, so
          // raising the session default does not slow this loop down.
          CLAUDE_CODE_EFFORT_LEVEL: "medium",
        },
      }
    );

    if (result.error || result.status !== 0 || !result.stdout) {
      logDebug("LLM generalization failed — using verbatim", context);
      return null;
    }

    // Parse the JSON response — claude --output-format json wraps in {"result": "..."}
    let responseText = result.stdout;
    try {
      const jsonWrapper = JSON.parse(result.stdout) as { result?: string };
      if (jsonWrapper.result) {
        responseText = jsonWrapper.result;
      }
    } catch {
      // Not wrapped, use as-is
    }

    // Remove markdown code fences if present
    const fenceMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
      responseText = fenceMatch[1].trim();
    }

    const parsed = JSON.parse(responseText.trim()) as {
      title?: string;
      description?: string;
      actionable?: string;
    };

    if (!parsed.title?.trim() || !parsed.description?.trim() || !parsed.actionable?.trim()) {
      logDebug("LLM returned incomplete generalization — using verbatim", context);
      return null;
    }

    logDebug(`Generalized lesson: "${parsed.title}"`, context);
    return {
      title: parsed.title.trim(),
      description: parsed.description.trim(),
      actionable: parsed.actionable.trim(),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logWarn(`LLM generalization error: ${msg}`, context);
    return null;
  }
}

// ─── Domain Candidates ──────────────────────────────────────────

interface FindDomainCandidatesOptions {
  /** Skip LLM generalization — use verbatim guidance as lesson content.
   *  Used by the marvel-promote and marvel-reconcile scripts, which make no LLM call. */
  skipGeneralization?: boolean;
}

/** Max candidates before skipping LLM generalization entirely */
const MAX_LLM_CANDIDATES = 20;
/** Overall time budget (ms) for LLM generalization loop */
const LLM_BUDGET_MS = 60_000;

/**
 * Find domain lesson candidates for promotion from guidance → pack lessons.
 */
export async function findDomainCandidates(
  marvelRoot: string,
  context: LogContext,
  options?: FindDomainCandidatesOptions,
): Promise<{ candidates: LessonCandidate[]; totalGuidance: number }> {
  // Collect guidance from all run dirs
  const allGuidance: Guidance[] = [];

  // Read from individual run dirs
  const runsDir = path.join(marvelRoot, "runs");
  if (fs.existsSync(runsDir)) {
    try {
      // Run dirs are named `<sanitized-branch>--<timestamp>-<rand>` (see
      // recorder.ts / implicit-marvel.ts), NOT `run_*`. They are scanned as well
      // as the session-end archive (guidance-archive.jsonl below) because a
      // session whose SessionEnd hook didn't fire has its corrections only here.
      // Mirror utility-ledger's gatherRecentRuns: take real run dirs, skipping
      // dot/underscore meta dirs (.cache, _aggregate, ...).
      const runDirs = fs
        .readdirSync(runsDir, { withFileTypes: true })
        .filter(
          (e) =>
            e.isDirectory() &&
            !e.name.startsWith(".") &&
            !e.name.startsWith("_"),
        )
        .map((e) => path.join(runsDir, e.name));

      for (const runDir of runDirs) {
        const guidancePath = path.join(runDir, "guidance.jsonl");
        const items = safeParseJsonl<Guidance>(guidancePath, context);
        allGuidance.push(...items);
      }
    } catch {
      // runs dir may not be readable
    }
  }

  // Read from archive file (persisted across sessions)
  const archivePath = path.join(marvelRoot, "guidance-archive.jsonl");
  const archived = safeParseJsonl<Guidance>(archivePath, context);
  allGuidance.push(...archived);

  if (allGuidance.length === 0) {
    return { candidates: [], totalGuidance: 0 };
  }

  // Corrections that are still awaiting reflection — nothing else.
  //
  // `direction` is deliberately excluded. It is the classifier's CATCH-ALL:
  // hooks/user-prompt-submit.ts rewrites the shared classifier's
  // "clarification" fallback to "direction", so every prompt matching no
  // pattern lands here, greetings and slash commands included. Until capture
  // can distinguish a matched direction from an unmatched one, harvesting the
  // bucket harvests noise.
  //
  // `=== "pending"` and not `!== "rejected"`: rows written before
  // reflectionStatus existed carry undefined, and undefined !== "rejected"
  // would let all of them through. The manual path,
  // .claude/skills/marvel-reflect, filters on the same two fields.
  const actionable = allGuidance.filter(
    (g) => g.type === "correction" && g.reflectionStatus === "pending"
  );

  // Deduplicate by content similarity (exact match for now)
  const seen = new Set<string>();
  const unique: Guidance[] = [];
  for (const g of actionable) {
    const key = g.content.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(g);
    }
  }

  // Load existing packs to check for duplicates
  const { packs } = await loadAllPacks();
  const existingLessons = new Set<string>();
  // Per-pack lesson titles, for the near-duplicate check at promotion time.
  const existingTitlesByPack = new Map<string, string[]>();
  for (const pack of packs) {
    const titles: string[] = [];
    for (const lesson of pack.lessons) {
      existingLessons.add(lesson.actionable.trim().toLowerCase());
      if (lesson.title) titles.push(lesson.title);
    }
    existingTitlesByPack.set(pack.metadata.name, titles);
  }

  const candidates: LessonCandidate[] = [];

  // Determine whether to attempt LLM generalization
  const skipLLM = options?.skipGeneralization || unique.length > MAX_LLM_CANDIDATES;
  if (unique.length > MAX_LLM_CANDIDATES && !options?.skipGeneralization) {
    logDebug(
      `${unique.length} candidates exceeds cap of ${MAX_LLM_CANDIDATES} — skipping LLM generalization`,
      context,
    );
  }

  let llmFailed = false;
  const loopStart = Date.now();

  for (const g of unique) {
    // Skip if already exists as a lesson
    if (existingLessons.has(g.content.trim().toLowerCase())) {
      continue;
    }

    // Determine target pack from category. Resolve the detector category to its
    // pack so aliased-category corrections route to the real pack instead of failing
    // the packExists check below and being silently dropped.
    const suggestedPack = g.category
      ? resolveCategoryToPack(g.category)
      : repoConfig().packs.defaultPack;

    if (suggestedPack === null) {
      logWarn('candidate dropped: it has no category, and packs.defaultPack in marvel/repo.json is null', context);
      continue;
    }

    // Check pack actually exists
    const packExists = packs.some((p) => p.metadata.name === suggestedPack);
    if (!packExists) {
      // detectCategory matches by substring, so a genuine correction can resolve
      // to a category listed in `packs.categoriesWithoutPack` and be dropped here.
      //
      // logWarn, not logDebug: logDebug early-returns unless MARVEL_DEBUG is
      // "1"/"true", which is not the state any normal promote run is in. This is
      // the one drop path in this function that loses real data, so it is the
      // one that must not be gated. The sibling logDebug drops here
      // (near-duplicate skip, LLM budget/failure) are routine and correctly stay
      // debug-only.
      logWarn(
        `candidate dropped: category ${JSON.stringify(g.category)} → pack "${suggestedPack}" does not exist`,
        context,
      );
      continue;
    }

    // Transform guidance → lesson (generalize with LLM if available)
    let generalized: { title: string; description: string; actionable: string } | null = null;

    if (!skipLLM && !llmFailed) {
      // Check time budget before each LLM call
      if (Date.now() - loopStart > LLM_BUDGET_MS) {
        logDebug("LLM time budget exceeded — using verbatim for remaining candidates", context);
        llmFailed = true;
      } else {
        generalized = generalizeLessonWithLLM(g.content, g.category || "general", context);
        if (!generalized) {
          logDebug("LLM failed — skipping generalization for remaining candidates", context);
          llmFailed = true;
        }
      }
    }

    const fallbackTitle = g.content.split(/[.!?\n]/)[0].trim().slice(0, 80);
    const suggestedLesson: Lesson = {
      timestamp: new Date().toISOString(),
      run_id: g.runId,
      category: g.category || "general",
      title: generalized?.title || fallbackTitle,
      description: generalized?.description || g.content,
      actionable: generalized?.actionable || g.content,
    };

    // Consolidate on promote: skip a candidate whose GENERALIZED title is a
    // near-duplicate of an existing lesson in the target pack — or of a sibling
    // candidate already accepted for that pack this run. This is the real dedup
    // (the exact-match check above compares raw guidance, which rarely fires);
    // it reuses the same titleSimilarity/threshold as /marvel-refresh-pack.
    const packTitles = existingTitlesByPack.get(suggestedPack);
    if (packTitles && isNearDuplicateTitle(suggestedLesson.title, packTitles)) {
      logDebug(`Skipping near-duplicate promotion: "${suggestedLesson.title}"`, context);
      continue;
    }
    packTitles?.push(suggestedLesson.title);

    candidates.push({
      guidance: g,
      suggestedPack,
      suggestedLesson,
      confidence: g.confidence,
    });
  }

  // Sort by confidence desc
  candidates.sort((a, b) => b.confidence - a.confidence);

  logDebug(
    `Found ${candidates.length} domain candidates from ${allGuidance.length} total guidance`,
    context
  );
  return { candidates, totalGuidance: allGuidance.length };
}

// ─── Commit Promotions ──────────────────────────────────────────

/**
 * Commit approved domain lessons to their pack's lessons.jsonl.
 */
export function commitDomainPromotions(
  lessons: LessonCandidate[],
  marvelRoot: string,
  context: LogContext
): { added: number } {
  if (lessons.length === 0) {
    return { added: 0 };
  }

  let added = 0;
  for (const candidate of lessons) {
    const lessonsPath = path.join(
      marvelRoot,
      "packs",
      candidate.suggestedPack,
      "lessons.jsonl"
    );

    const line = JSON.stringify(candidate.suggestedLesson) + "\n";
    if (safeAppendFile(lessonsPath, line, context)) {
      added++;
    }
  }

  logDebug(`Committed ${added} domain promotions`, context);
  return { added };
}

// ─── Full Report ────────────────────────────────────────────────

/**
 * Generate a promotion report.
 */
export async function generatePromotionReport(
  context: LogContext
): Promise<PromotionReport> {
  const marvelRoot = findMarvelRoot();
  const domain = marvelRoot
    ? await findDomainCandidates(marvelRoot, context)
    : { candidates: [], totalGuidance: 0 };

  return { domain };
}
