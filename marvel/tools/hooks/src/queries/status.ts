/**
 * MARVEL Status Query
 *
 * Fast status output for /marvel-status command.
 * Outputs formatted markdown directly without requiring multiple file reads.
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { loadAllPacks } from '../guardrails/pack-loader';
import { RunState, ActivityEvent, formatTimeAgo, findProjectRoot, type Guidance } from '../types/implicit-marvel';
import { latestStartedRun } from '../lib/paths';
import { EXPECTED_HOOK_EVENTS } from '../schema/settings-types';
import { checkDaemonHealth, getConfiguredHooks } from '../lib/marvel-status';
import { detectActiveGoal, deriveTranscriptPath } from '../lib/active-goal';
import { gradeOutcome, readVerifications } from '../lib/verification-outcome';
import {
  readRetirementQueue,
  buildPackInfluenceRows,
  renderPackInfluence,
} from '../lib/utility-ledger';

/**
 * Find the most recently started run directory with a run.json file (see `latestStartedRun`).
 */
async function findMostRecentRun(): Promise<{ runDir: string; runId: string } | null> {
  const projectRoot = findProjectRoot();
  const runsDir = path.join(projectRoot, 'marvel', 'runs');

  try {
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    const runDirs: string[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const runDir = path.join(runsDir, entry.name);
      try {
        await fs.stat(path.join(runDir, 'run.json'));
        runDirs.push(runDir);
      } catch {
        // No run.json in this directory
      }
    }

    const runDir = latestStartedRun(runDirs);
    return runDir ? { runDir, runId: path.basename(runDir) } : null;
  } catch {
    return null;
  }
}

/**
 * Read run state from directory
 */
async function readRunState(runDir: string): Promise<RunState | null> {
  try {
    const content = await fs.readFile(path.join(runDir, 'run.json'), 'utf-8');
    return JSON.parse(content) as RunState;
  } catch {
    return null;
  }
}

/**
 * Count pending corrections in guidance file
 */
async function countPendingCorrections(runDir: string): Promise<number> {
  try {
    const content = await fs.readFile(path.join(runDir, 'guidance.jsonl'), 'utf-8');
    let count = 0;
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Guidance;
        if (entry.type === 'correction' && entry.reflectionStatus === 'pending') {
          count++;
        }
      } catch {
        // Skip invalid lines
      }
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Calculate duration string from start time
 */
function formatDuration(startedAt: string): string {
  const minutes = Math.floor((Date.now() - new Date(startedAt).getTime()) / 60000);
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

/**
 * Extract branch from run ID (format: branch--date-time-random)
 */
function extractBranch(runId: string): string {
  const match = runId.match(/^(.+)--\d{8}-\d{6}-/);
  return match ? match[1] : 'not detected';
}

/**
 * Format activity event for display
 */
function formatActivity(event: ActivityEvent): string {
  const time = formatTimeAgo(event.timestamp);
  if (event.type === 'injection') {
    return `| ${time} | Injected | ${event.details.lessonCount} lessons → \`${event.details.file}\` |`;
  } else if (event.type === 'capture') {
    const content = event.details.content?.slice(0, 40) || '';
    return `| ${time} | Captured | Correction: "${content}..." |`;
  }
  return `| ${time} | ${event.type} | - |`;
}

/**
 * Inspect the session transcript for /goal markers. Returns a short status
 * line: active / inactive / unknown. Implementation is best-effort —
 * undefined return from detectActiveGoal becomes "unknown" because we can't
 * tell whether /goal is unused or the transcript just hasn't been written
 * yet.
 */
function formatGoalStatus(): string {
  const transcriptPath = deriveTranscriptPath();
  if (!transcriptPath) {
    return 'unknown — no session transcript located (set CLAUDE_SESSION_ID or invoke from inside Claude Code)';
  }
  const active = detectActiveGoal(transcriptPath);
  if (active === true)
    return 'active — `/goal` is driving this session. Run `/goal` for the condition and recent evaluator reason.';
  if (active === false)
    return 'inactive — last `/goal` was cleared or met earlier in this session.';
  return 'none — no `/goal` set this session. Run `/marvel-goal` to compose one for multi-turn work.';
}

/**
 * Generate status report markdown
 */
export async function generateStatus(): Promise<string> {
  // Find most recent run
  const runInfo = await findMostRecentRun();

  if (!runInfo) {
    return `## MARVEL Session Status

**No active MARVEL run detected.**

MARVEL sessions are initialized automatically when Claude Code starts in this project.
If you're seeing this message, try restarting Claude Code or check that you're in the correct project directory.`;
  }

  const state = await readRunState(runInfo.runDir);
  if (!state) {
    return `## MARVEL Session Status

**Unable to read session state.**

Run directory exists but \`run.json\` is missing or corrupted.
Consider starting a new session.`;
  }

  const pendingCorrections = await countPendingCorrections(runInfo.runDir);
  const branch = extractBranch(state.runId);
  const duration = formatDuration(state.startedAt);

  // Calculate total lessons injected from activity
  const lessonsInjected = (state.recentActivity || [])
    .filter((e) => e.type === 'injection')
    .reduce((sum, e) => sum + (e.details.lessonCount || 0), 0);

  // Live verification outcome — grade this run's verdicts-so-far (the Stop
  // hook folds the final label into outcome.json).
  const outcome = gradeOutcome(
    readVerifications(runInfo.runDir),
    state.correctionCount,
    new Date().toISOString(),
  );
  const outcomeText =
    outcome.label === 'no-verification'
      ? 'no checks run yet'
      : `${outcome.label} (${outcome.passed}/${outcome.verifications} checks passed)`;

  // runInfo.runDir is marvel/runs/<runId> → marvelRoot is two levels up.
  const marvelRoot = path.dirname(path.dirname(runInfo.runDir));

  // Lessons flagged for human retirement review (demote-not-delete).
  const retirementQueue = readRetirementQueue(marvelRoot);

  // Pack-level influence over the recent-run window (read-only). Compact
  // top-5-by-volume here; the full table is `src/scripts/marvel-influence.ts`.
  const packInfluenceBlock = renderPackInfluence(buildPackInfluenceRows({ marvelRoot }), 5);

  // Format recent activity (last 5, reversed)
  const recentActivity = (state.recentActivity || []).slice(-5).reverse();
  const activityRows =
    recentActivity.length > 0
      ? recentActivity.map(formatActivity).join('\n')
      : '| - | - | No activity yet this session |';

  // Format hot packs (sorted by injection count)
  const packCounts = Object.entries(state.packInjectionCounts || {})
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5);
  const hotPacksRows =
    packCounts.length > 0
      ? packCounts.map(([pack, count]) => `| ${pack} | ${count} |`).join('\n')
      : '| - | No injections yet |';

  return `## MARVEL Session Status

### Run Information
| Field | Value |
|-------|-------|
| Run ID | \`${state.runId}\` |
| Branch | \`${branch}\` |
| Started | ${new Date(state.startedAt).toISOString().replace('T', ' ').slice(0, 19)} UTC |
| Duration | ${duration} |

### Session Metrics
| Metric | Count |
|--------|-------|
| Corrections Captured | ${state.correctionCount} |
| Lessons Injected | ${lessonsInjected} |
| Tool Calls | ${state.toolCallCount} |
| Verification Outcome | ${outcomeText} |
| Lessons Flagged for Retirement | ${retirementQueue.length}${retirementQueue.length > 0 ? ' (review with `/marvel-refresh-pack`)' : ''} |

### Recent Activity (last 5)
| Time | Event | Details |
|------|-------|---------|
${activityRows}

### Hot Packs (most used this session)
| Pack | Injections |
|------|------------|
${hotPacksRows}

### Pack Influence (recent runs, by volume)
${packInfluenceBlock}

### /goal
${formatGoalStatus()}

### Pending Guidance
${pendingCorrections} correction(s) ready for reflection.
${pendingCorrections > 0 ? 'Run `/marvel-reflect` to review and promote to lessons.' : ''}

### Infrastructure
| Component | Status |
|-----------|--------|
| Daemon | ${checkDaemonHealth()} |
| Hooks | ${(() => {
    const { configured, missing } = getConfiguredHooks();
    return missing.length === 0
      ? `${configured.length}/${EXPECTED_HOOK_EVENTS.length} configured`
      : `${configured.length}/${EXPECTED_HOOK_EVENTS.length} (missing: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '...' : ''})`;
  })()} |

---
*Run \`/marvel-packs\` for pack details, \`/marvel-why\` for last injection reasoning.*`;
}

/**
 * Generate packs list markdown
 */
export async function generatePacksList(): Promise<string> {
  const { packs } = await loadAllPacks();

  if (packs.length === 0) {
    return `## MARVEL Packs

**No packs found** in \`marvel/packs/\`

MARVEL works best with at least one pack. Consider creating packs for your project's domains.`;
  }

  const packRows = packs
    .map((p) => {
      const lessonCount = p.lessons.length;
      const categories = p.metadata.categories?.slice(0, 3).join(', ') || '-';
      const extensions = p.metadata.applies_to?.extensions?.slice(0, 3).join(', ') || '-';
      return `| ${p.name} | ${lessonCount} | ${categories} | ${extensions} |`;
    })
    .join('\n');

  const totalLessons = packs.reduce((sum, p) => sum + p.lessons.length, 0);

  return `## MARVEL Packs

**${packs.length} packs** with **${totalLessons} lessons** total

| Pack | Lessons | Categories | Extensions |
|------|---------|------------|------------|
${packRows}

---
*Run \`/marvel-lessons <pack>\` to see lessons in a specific pack.*`;
}

/**
 * CLI entry point
 */
export async function handleQuery(queryName: string): Promise<string> {
  switch (queryName) {
    case 'status':
      return await generateStatus();
    case 'packs':
      return await generatePacksList();
    default:
      return `Unknown query: ${queryName}`;
  }
}
