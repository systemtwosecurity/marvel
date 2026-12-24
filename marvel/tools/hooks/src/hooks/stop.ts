/**
 * Stop Hook Handler
 *
 * Runs when Claude is ready to stop after a turn. Computes session stats,
 * surfaces observability nudges, and records policy telemetry. Does NOT block
 * — `/goal` owns completion gating now.
 */

import * as path from 'path';
import * as fs from 'fs';
import type { StopHookInput, SyncHookJSONOutput } from '../sdk-types';
import type { RunState, Guidance, SessionStats } from '../types/implicit-marvel';
import { buildHookContext, logDebug, logError } from '../lib/logger';
import { findRunDir } from '../lib/paths';
import { safeReadJson, safeParseJsonl, safeAppendFile } from '../lib/file-ops';
import { evaluateStopConditions } from '../lib/stop-policy';
import { detectPendingTasks } from '../lib/pending-tasks';
import {
  gradeOutcome,
  readVerifications,
  writeRunOutcome,
  type RunOutcome,
} from '../lib/verification-outcome';
import { nudgeStop } from '../lib/stop-output';
import { detectActiveGoal } from '../lib/active-goal';
import { computeNewReasons, recordSurfaced } from '../lib/nudge-dedup';
import { measureBranchSize } from '../lib/branch-size';
import { resolveContext } from '../lib/resolve-context';
import { recordContext } from '../lib/record-context';

/**
 * Get session statistics from run data
 */
function getSessionStats(
  runDir: string,
  state: RunState | null,
  context: ReturnType<typeof buildHookContext>,
): SessionStats {
  const toolCallsPath = path.join(runDir, 'tool_calls.jsonl');
  const filesInvolved: string[] = [];

  if (fs.existsSync(toolCallsPath)) {
    const calls = safeParseJsonl<{ input?: { file_path?: string } }>(toolCallsPath, context);
    const seen = new Set<string>();
    for (const call of calls) {
      const filePath = call.input?.file_path;
      if (filePath && !seen.has(filePath)) {
        seen.add(filePath);
        filesInvolved.push(filePath);
      }
    }
  }

  const guidancePath = path.join(runDir, 'guidance.jsonl');
  const guidance = safeParseJsonl<Guidance>(guidancePath, context);
  const tasksCompleted = guidance.filter((g) => g.type === 'task_end').length;

  const startTime = state ? new Date(state.startedAt).getTime() : Date.now();
  const durationMinutes = Math.floor((Date.now() - startTime) / 60000);

  return {
    correctionCount: state?.correctionCount || 0,
    toolCallCount: state?.toolCallCount || 0,
    filesInvolved,
    durationMinutes,
    tasksCompleted,
  };
}

/**
 * Format a compact stats block for the session summary
 */
function formatStatsBlock(stats: SessionStats, outcome?: RunOutcome | null): string[] {
  const lines = [
    '---',
    '',
    '## Session Summary',
    '',
    `**Duration**: ${stats.durationMinutes} minutes`,
    `**Tool calls**: ${stats.toolCallCount}`,
    `**Files touched**: ${stats.filesInvolved.length}`,
    `**Corrections**: ${stats.correctionCount}`,
  ];
  if (outcome && outcome.label !== 'no-verification') {
    lines.push(
      `**Verification outcome**: ${outcome.label} (${outcome.passed}/${outcome.verifications} checks passed)`,
    );
  }
  lines.push('');
  return lines;
}

/**
 * Whether `runDir` lives inside `repoRoot`. Compared through `realpathSync`
 * because the two are resolved by different means and one may arrive with a
 * symlinked prefix (`/tmp` vs `/private/tmp` on macOS, or a symlinked
 * checkout); a plain string compare would then read as "different checkout"
 * and silently turn the nudge off for everyone on that machine. An
 * unresolvable path is treated as not-same, matching the fail-soft default.
 */
function isSameCheckout(runDir: string, repoRoot: string): boolean {
  try {
    return fs.realpathSync(runDir).startsWith(fs.realpathSync(repoRoot) + path.sep);
  } catch {
    return false;
  }
}

/**
 * Handle the Stop hook event.
 *
 * Archives guidance, computes session stats, records policy telemetry, and
 * returns a nudge with observability state when warranted. Never blocks:
 * `/goal` is the completion-gating authority.
 */
export async function handleStop(input: StopHookInput): Promise<SyncHookJSONOutput> {
  const context = buildHookContext('stop', input);

  try {
    const runDir = findRunDir(input.session_id);
    if (!runDir) {
      logDebug('No run directory found, skipping stop finalization', context);
      return {};
    }

    const state = safeReadJson<RunState>(path.join(runDir, 'run.json'), context);
    const stats = getSessionStats(runDir, state, context);

    // Fold this run's verification verdicts (verifications.jsonl, written by
    // PostToolUse) + its correction count into one graded outcome label, written
    // to outcome.json. A weak aggregate diagnostic — the positive signal the
    // lesson-utility loop lacks. Best-effort; never blocks Stop.
    let runOutcome: RunOutcome | null = null;
    try {
      runOutcome = gradeOutcome(
        readVerifications(runDir),
        stats.correctionCount,
        new Date().toISOString(),
      );
      writeRunOutcome(runDir, runOutcome);
    } catch {
      /* best-effort — outcome is diagnostic only */
    }

    // Pending-tasks detection — read the SDK transcript and reconstruct
    // TaskCreate/TaskUpdate (and legacy TodoWrite) state. Fail-soft inside
    // detectPendingTasks: any IO/parse error returns an empty result.
    const pendingTasksResult = detectPendingTasks(input.transcript_path);

    // Branch size for the scope nudge. Fail-soft inside measureBranchSize:
    // any git failure, a detached HEAD, or sitting on the base branch returns
    // null and the nudge is skipped.
    //
    // `repoRoot` and `runDir` are resolved independently — the first from the
    // session's cwd, the second from its id — and they can disagree. A session
    // whose cwd is another clone or worktree of this repo resolves a repoRoot
    // that has its own `marvel/`, so merely checking for one proves nothing:
    // the measurement would name a foreign branch and record that branch's
    // bucket into *this* run's dedup cache. Requiring the run dir to live
    // under the measured root is the check that actually establishes they are
    // the same checkout.
    const repoRoot = resolveContext({ cwd: input.cwd, session_id: input.session_id }).repoRoot;
    const branchSize = isSameCheckout(runDir, repoRoot) ? await measureBranchSize(repoRoot) : null;

    const decision = evaluateStopConditions({
      runDir,
      pendingTasks: pendingTasksResult.pending,
      pendingTasksCounts: pendingTasksResult.counts,
      pendingTasksLastActivityAt: pendingTasksResult.lastActivityAt,
      branchSize,
    });

    // Compute dedup (no commit yet) so telemetry records both the candidate
    // decision (reasons) and the actually-surfaced subset (surfaced_reasons).
    // `recordSurfaced` is called only on the path that actually emits the
    // nudge to the user — any throw or early-return between here and emission
    // leaves the cache untouched, preventing the "marked surfaced but never
    // shown" observability gap one layer up.
    const dedup =
      decision.tier === 'nudge'
        ? computeNewReasons(runDir, decision.reasons)
        : { newReasons: [], suppressed: [] };

    // Telemetry: append every Stop decision to the run's policy.jsonl so the
    // policy's behavior is data-driven. `goal_active` lets the calibration
    // tool split stats by whether /goal was driving the session.
    // `surfaced_reasons` records what the user actually saw after dedup.
    // Best-effort — telemetry failure never affects the decision.
    try {
      const goalActive = detectActiveGoal(input.transcript_path);
      const policyEntry = {
        timestamp: new Date().toISOString(),
        tier: decision.tier,
        reasons: decision.reasons,
        surfaced_reasons: decision.tier === 'nudge' ? dedup.newReasons : decision.reasons,
        stop_hook_active: input.stop_hook_active === true,
        // `undefined` is omitted by JSON.stringify, leaving the field absent
        // for pre-feature rows and explicit-false rows distinct from each
        // other. The calibration tool buckets on this distinction.
        goal_active: goalActive,
      };
      safeAppendFile(
        path.join(runDir, 'policy.jsonl'),
        JSON.stringify({ ...recordContext(), ...policyEntry }) + '\n',
        context,
      );
    } catch {
      /* telemetry-only; never throw */
    }

    if (decision.tier === 'nudge') {
      // Per-(runId, reason) dedup was computed earlier (telemetry consumes it).
      // Each reason surfaces at most once per run. Stops past the first show
      // as silent so the user isn't re-pinged with the same observation.
      if (dedup.newReasons.length === 0) {
        logDebug(
          `Stop completed quietly (suppressed already-surfaced: ${dedup.suppressed.join(',')})`,
          context,
        );
        return {};
      }
      const lines = formatStatsBlock(stats, runOutcome);
      // Filter details to those whose reason is in newReasons (positional).
      decision.reasons.forEach((reason, idx) => {
        if (dedup.newReasons.includes(reason)) {
          lines.push(decision.details[idx]);
        }
      });
      // Commit the surfaced state AFTER constructing the nudge response —
      // any throw between compute and here leaves the cache untouched.
      recordSurfaced(runDir, dedup.newReasons);
      return nudgeStop(lines.join('\n'));
    }

    logDebug('Stop completed quietly', context);
    return {};
  } catch (error) {
    logError('Stop hook error (non-blocking)', error, context);
    return {};
  }
}
