/**
 * Stop-policy evaluator.
 *
 * MARVEL's Stop hook does not block. The only tiers produced are `silent`
 * (turn ends quietly) and `nudge` (turn ends but a systemMessage surfaces
 * observability state to the user).
 *
 * Why: Claude Code's `/goal` installs its own prompt-based Stop hook using
 * Haiku as the completion evaluator. That feature owns "is this turn
 * finished" — when the user wants completion gating, they set a /goal. A
 * block tier here would compete with that authority and add only friction,
 * because the SDK releases the block on the retried turn anyway. See
 * STOP_POLICY.md for the design rationale.
 *
 * The evaluator emits three observability nudges. `in-flight-subagent` flags a
 * subagent_start with no matching stop, surfacing telemetry-loss conditions
 * the user might want to investigate. `pending-tasks` surfaces TaskCreate /
 * TodoWrite items the model authored but didn't mark complete. `pr-size`
 * surfaces a branch that has outgrown one slice, prompting a scope re-check
 * before the PR churns through review. None forces a retry — the user decides.
 *
 * Design constraint, preserved: the SDK auto-releases any block on the
 * retried turn by setting `stop_hook_active: true`. If a future commit
 * re-introduces a block, the evaluator must honor that release contract.
 */

import * as fs from 'fs';
import * as path from 'path';

export type StopTier = 'silent' | 'nudge';

/**
 * `pr-size` carries the branch and the crossed bucket
 * (`pr-size:feat/ABC-1-thing:1000`) rather than a bare literal, because nudge
 * dedup is per-`(runId, reason)`. A flat reason would surface once and stay
 * suppressed for the rest of the run — exactly the wrong behavior for a branch
 * that keeps growing across `marvel-pr-triage` rounds — so the bucket re-fires the nudge
 * on each new threshold and stays quiet in between. The branch is in the key
 * because the dedup cache is scoped to the run while the thing measured belongs
 * to the branch: a run that cuts a new branch per ticket would otherwise let
 * ticket one silence ticket two.
 *
 * That per-occurrence identity makes the string unsuitable as a corpus-wide
 * aggregation key. `tools/calibrate-stop-policy.mjs` collapses it back to
 * `pr-size:<bucket>` before grouping; a new reason that embeds identity needs
 * the same treatment there.
 */
export type StopReason = 'in-flight-subagent' | 'pending-tasks' | `pr-size:${string}:${number}`;

export interface StopDecision {
  tier: StopTier;
  reasons: StopReason[];
  /** Human-readable detail per reason; same indices as `reasons`. */
  details: string[];
}

/**
 * Default in-flight subagent detection window. A long-running codebase
 * review can legitimately exceed 30 minutes; configurable via
 * MARVEL_SUBAGENT_INFLIGHT_WINDOW_MS env var so ops can tune. Set to 0 to
 * disable the cutoff entirely (every dangling subagent_start surfaces).
 */
const DEFAULT_SUBAGENT_INFLIGHT_WINDOW_MS = 30 * 60 * 1000;

function getSubagentInflightWindowMs(): number {
  const raw = process.env.MARVEL_SUBAGENT_INFLIGHT_WINDOW_MS;
  if (!raw) return DEFAULT_SUBAGENT_INFLIGHT_WINDOW_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SUBAGENT_INFLIGHT_WINDOW_MS;
  return parsed;
}

interface SubagentEvent {
  type: string;
  timestamp: string;
  agent_id?: string;
}

function readSubagentEventsJsonl(runDir: string): SubagentEvent[] {
  const f = path.join(runDir, 'subagents.jsonl');
  if (!fs.existsSync(f)) return [];
  const out: SubagentEvent[] = [];
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as SubagentEvent);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

/**
 * Detect an in-flight subagent by walking `subagents.jsonl` — the append-only
 * ground-truth log written by lifecycle hooks. Pairs start/stop by `agent_id`
 * and reports the oldest dangling start within the configured window.
 *
 * `subagents.jsonl` is the sole source, with no fallback to
 * `RunState.recentActivity`: if the jsonl write fails the user loses one
 * nudge, not a turn, so a second source is not worth the code.
 */
function hasInFlightSubagent(runDir: string | undefined): {
  inFlight: boolean;
  detail?: string;
} {
  if (!runDir) return { inFlight: false };
  const events = readSubagentEventsJsonl(runDir);
  if (events.length === 0) return { inFlight: false };
  const window = getSubagentInflightWindowMs();
  const cutoff = window === 0 ? -Infinity : Date.now() - window;

  const openByAgent = new Map<string, SubagentEvent>();
  let openWithoutId: SubagentEvent | undefined;
  for (const evt of events) {
    const ts = Date.parse(evt.timestamp ?? '');
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    if (evt.type === 'subagent_start') {
      if (evt.agent_id) openByAgent.set(evt.agent_id, evt);
      else openWithoutId = evt;
    } else if (evt.type === 'subagent_stop') {
      if (evt.agent_id) openByAgent.delete(evt.agent_id);
      else openWithoutId = undefined;
    }
  }

  // Pick the OLDEST dangling start so the user sees the most-stuck one.
  const candidates = [...(openWithoutId ? [openWithoutId] : []), ...openByAgent.values()];
  if (candidates.length === 0) return { inFlight: false };
  candidates.sort((a, b) => (Date.parse(a.timestamp ?? '') || 0) - (Date.parse(b.timestamp ?? '') || 0));
  const dangling = candidates[0];
  const since = Math.floor((Date.now() - Date.parse(dangling.timestamp)) / 1000);
  return {
    inFlight: true,
    detail: dangling.agent_id
      ? `subagent ${dangling.agent_id} started ${since}s ago without reporting done`
      : `subagent started ${since}s ago without reporting done`,
  };
}

export interface EvaluateInputs {
  /** Run dir for reading `subagents.jsonl` ground-truth. */
  runDir?: string;
  /**
   * Pre-resolved pending tasks for the run. Caller populates by calling
   * `detectPendingTasks(input.transcript_path)` from `lib/pending-tasks`.
   */
  pendingTasks?: { id: string; label: string; status: string; lastUpdatedAt?: string }[];
  /** Aggregated task counts; used for "X of Y complete" nudge messages. */
  pendingTasksCounts?: {
    total: number;
    completed: number;
    pending: number;
    in_progress: number;
    cancelled: number;
    stopped: number;
  };
  /** Latest task event timestamp; used to age out abandoned lists. */
  pendingTasksLastActivityAt?: string;
  /**
   * Pre-resolved branch size. Caller populates by calling
   * `measureBranchSize(projectRoot)` from `lib/branch-size`; absent means the
   * measurement was unavailable and the scope nudge is skipped.
   */
  branchSize?: { branch: string; base: string; addedLines: number; changedFiles: number } | null;
}

/**
 * Staleness TTL for pending-tasks. Beyond this age, the nudge is suppressed
 * entirely — the user has clearly moved on and shouldn't be re-pinged.
 */
const DEFAULT_PENDING_TASKS_TTL_MS = 60 * 60 * 1000; // 1h

function getPendingTasksTtlMs(): number {
  const raw = process.env.MARVEL_PENDING_TASKS_TTL_MS;
  if (!raw) return DEFAULT_PENDING_TASKS_TTL_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PENDING_TASKS_TTL_MS;
  return parsed;
}

/**
 * Added-line count at which a branch is worth a scope re-check. Set above the
 * size of a large single-purpose PR, so the nudge means "this outgrew one
 * change" rather than "this is a big file".
 * Configurable via MARVEL_PR_SIZE_THRESHOLD; 0 disables the nudge entirely.
 * Export it before the project's *first* session starts: `marvel-hook.sh`
 * forwards only `{hook, request_id, input}` (plus `owner_pid` on session-start)
 * over the socket and no env, so a
 * daemon already running for this project evaluates the environment it was
 * started with. The same caveat applies to MARVEL_PENDING_TASKS_TTL_MS and
 * MARVEL_SUBAGENT_INFLIGHT_WINDOW_MS below.
 *
 * This counts authored added lines only, and is deliberately NOT the same
 * number as `pr-triage-ledger.sh --diff-size`, which is GitHub's additions +
 * deletions over the whole PR including lockfiles and generated files. The
 * two answer different questions — "how much new code is under review here"
 * versus "how much has this PR churned since it opened" — so expect them to
 * disagree, and do not reconcile one to the other.
 */
const DEFAULT_PR_SIZE_THRESHOLD = 1500;

function getPrSizeThreshold(): number {
  const raw = process.env.MARVEL_PR_SIZE_THRESHOLD;
  if (!raw) return DEFAULT_PR_SIZE_THRESHOLD;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PR_SIZE_THRESHOLD;
  return parsed;
}

/**
 * The threshold multiple the branch has reached — the dedup bucket. At a
 * 1500-line threshold a 3700-line branch buckets to 3000, so crossing into
 * 4500 later re-fires while churn within the bucket does not.
 */
function prSizeBucket(addedLines: number, threshold: number): number | null {
  if (threshold <= 0 || addedLines < threshold) return null;
  return Math.floor(addedLines / threshold) * threshold;
}

/**
 * Pure evaluator. Caller is responsible for IO.
 */
export function evaluateStopConditions(inputs: EvaluateInputs): StopDecision {
  const reasons: StopReason[] = [];
  const details: string[] = [];

  const subagent = hasInFlightSubagent(inputs.runDir);
  if (subagent.inFlight) {
    reasons.push('in-flight-subagent');
    details.push(`In-flight subagent: ${subagent.detail}.`);
  }

  const pendingTasks = inputs.pendingTasks ?? [];
  if (pendingTasks.length > 0) {
    const ttl = getPendingTasksTtlMs();
    const lastActivity = Date.parse(inputs.pendingTasksLastActivityAt ?? '') || 0;
    const stale = ttl > 0 && lastActivity > 0 && Date.now() - lastActivity > ttl;
    if (!stale) {
      const counts = inputs.pendingTasksCounts;
      const completed = counts?.completed ?? 0;
      const total = counts?.total ?? pendingTasks.length;
      const sample = pendingTasks
        .slice(0, 3)
        .map((t) => `[${t.status}] ${t.label}`)
        .join('; ');
      const more = pendingTasks.length > 3 ? ` (+${pendingTasks.length - 3} more)` : '';
      const progress = total > 0 ? `${completed}/${total} complete` : '';
      reasons.push('pending-tasks');
      details.push(
        `${pendingTasks.length} task(s) listed pending${
          progress ? ` (${progress})` : ''
        }: ${sample}${more}.`,
      );
    }
  }

  const branchSize = inputs.branchSize;
  if (branchSize) {
    const bucket = prSizeBucket(branchSize.addedLines, getPrSizeThreshold());
    if (bucket !== null) {
      reasons.push(`pr-size:${branchSize.branch}:${bucket}`);
      details.push(
        `Branch \`${branchSize.branch}\` has added ${branchSize.addedLines} lines across ` +
          `${branchSize.changedFiles} authored source file(s) vs \`${branchSize.base}\`. Re-check ` +
          `scope against the originating ticket before the next push: work nobody asked for ` +
          `churns through review and CI. Run the scope checkpoint: ` +
          `.claude/skills/marvel-autonomous-work/references/scope-checkpoint.md`,
      );
    }
  }

  if (reasons.length === 0) {
    return { tier: 'silent', reasons: [], details: [] };
  }
  return { tier: 'nudge', reasons, details };
}
