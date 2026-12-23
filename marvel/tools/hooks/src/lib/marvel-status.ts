/**
 * MARVEL Status Compiler
 *
 * Compiles session status for the "marvel status" command.
 * Works both in hook context (CLAUDE_PROJECT_DIR set) and
 * CLI/Bash context (falls back to findMarvelRoot/cwd walking).
 *
 * Returns HookOutput with additionalContext wrapped in <marvel-status> XML.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { SyncHookJSONOutput, UserPromptSubmitHookSpecificOutput } from '../sdk-types';
import type { RunState } from '../types/implicit-marvel';
import type { LogContext } from './logger';
import { findRunDir, getTempDir, getSessionIdHint } from './paths';
import { denyListProblem } from './external-rules';
import { safeReadJson } from './file-ops';
import { EXPECTED_HOOK_EVENTS } from '../schema/settings-types';
import { evaluateStopConditions } from './stop-policy';
import { summarizeToolBatches } from './tool-batch-log';
import { readHookHealth } from './hook-health';
import { deriveTranscriptPath, detectActiveGoal } from './active-goal';

interface SettingsJson {
  hooks?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
}

export interface MarvelHealthResult {
  ok: boolean;
  runId?: string;
  runtime: 'claude' | 'codex' | 'unknown';
  daemonRequired: boolean;
  daemon: string;
  hookFailures: number;
  missingHooks: string[];
  issues: string[];
}

function formatDuration(startedAt: string): string {
  const startMs = new Date(startedAt).getTime();
  const nowMs = Date.now();
  const diffSec = Math.floor((nowMs - startMs) / 1000);

  if (diffSec < 0) return '0s';

  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);

  return parts.join(' ');
}

export function checkDaemonHealth(daemonId?: string): string {
  if (!daemonId) daemonId = process.env.MARVEL_DAEMON_ID;
  if (!daemonId) {
    const projectDir = findProjectDir();
    if (projectDir) {
      const projectHash = crypto.createHash('sha256').update(projectDir).digest('hex').slice(0, 12);
      daemonId = `project-${projectHash}`;
    }
  }
  if (!daemonId) return 'unknown (project root unavailable)';

  const tempDir = getTempDir();
  const pidPath = `${tempDir}/p-${daemonId}.pid`;
  const socketPath = `${tempDir}/p-${daemonId}.sock`;

  const pidExists = fs.existsSync(pidPath);
  const socketExists = fs.existsSync(socketPath);

  if (pidExists && socketExists) {
    try {
      const pid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
      process.kill(pid, 0);
      return `running (pid: ${pid}, daemon: ${daemonId})`;
    } catch {
      return `stale (process not found, daemon: ${daemonId})`;
    }
  }

  if (pidExists) return `degraded (socket missing, daemon: ${daemonId})`;
  if (socketExists) return `degraded (pid file missing, daemon: ${daemonId})`;
  return `not running (daemon: ${daemonId})`;
}

function goalState(runState: RunState, projectDir: string | null): string {
  const transcriptPath =
    runState.transcriptPath ??
    deriveTranscriptPath(runState.sessionId, projectDir ?? process.cwd());
  if (!transcriptPath) return 'unknown';
  const active = detectActiveGoal(transcriptPath);
  if (active === true) return 'active';
  if (active === false) return 'inactive';
  return 'unknown';
}

interface RelatedRun {
  state: RunState;
  artifacts: string[];
}

const RUN_ARTIFACTS = ['outcome.json', 'policy.jsonl', 'verifications.jsonl', 'injections.jsonl'];

function findRunsStartedDuring(runDir: string, currentRun: RunState): RelatedRun[] {
  const runsDir = path.dirname(runDir);
  if (path.basename(runsDir) !== 'runs') return [];

  const runs: RelatedRun[] = [];
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === currentRun.runId) continue;
    const candidateDir = path.join(runsDir, entry.name);
    const state = safeReadJson<RunState>(path.join(candidateDir, 'run.json'), {
      hookType: 'marvel-status',
    });
    if (state && state.startedAt >= currentRun.startedAt) {
      runs.push({
        state,
        artifacts: RUN_ARTIFACTS.filter((artifact) => fs.existsSync(path.join(candidateDir, artifact))),
      });
    }
  }
  return runs.sort((a, b) => b.state.startedAt.localeCompare(a.state.startedAt));
}

/**
 * Find the project root for settings lookup.
 * Uses CLAUDE_PROJECT_DIR if available, otherwise walks up from cwd
 * looking for .claude/settings.json.
 */
function findProjectDir(): string | null {
  if (process.env.CLAUDE_PROJECT_DIR) {
    return process.env.CLAUDE_PROJECT_DIR;
  }

  // Walk up from cwd looking for .claude/settings.json
  let current = process.cwd();
  const root = path.parse(current).root;
  while (current !== root) {
    if (fs.existsSync(path.join(current, '.claude', 'settings.json'))) {
      return current;
    }
    current = path.dirname(current);
  }

  return null;
}

export function getConfiguredHooks(): { configured: string[]; missing: string[] } {
  const projectDir = findProjectDir();
  if (!projectDir) {
    return { configured: [], missing: [...EXPECTED_HOOK_EVENTS] };
  }

  const settingsPath = path.join(projectDir, '.claude', 'settings.json');
  const settings = safeReadJson<SettingsJson>(settingsPath, { hookType: 'marvel-status' });

  if (!settings?.hooks) {
    return { configured: [], missing: [...EXPECTED_HOOK_EVENTS] };
  }

  // Numerator and denominator must share a domain. `missing` is computed
  // against EXPECTED_HOOK_EVENTS, so an unfiltered Object.keys() lets a
  // subscribed-but-intentionally-unsubscribed event (or a typo'd key) inflate
  // the count past the expected total, or hide a missing hook behind a full one.
  const subscribed = Object.keys(settings.hooks);
  const configured = subscribed.filter((e) =>
    (EXPECTED_HOOK_EVENTS as readonly string[]).includes(e),
  );
  const missing = EXPECTED_HOOK_EVENTS.filter((e) => !configured.includes(e));
  return { configured, missing };
}

export function compileMarvelHealth(): MarvelHealthResult {
  const sessionId = getSessionIdHint();
  const runDir = findRunDir(sessionId);
  const runState = runDir
    ? safeReadJson<RunState>(path.join(runDir, 'run.json'), { hookType: 'marvel-health' })
    : null;
  const hookFailures = runDir ? readHookHealth(runDir).occurrences : 0;
  const { missing } = getConfiguredHooks();
  const runtime = process.env.CLAUDECODE
    ? 'claude'
    : process.env.CODEX_THREAD_ID
      ? 'codex'
      : 'unknown';
  const daemonRequired = runtime === 'claude';
  const daemon = checkDaemonHealth();
  const issues: string[] = [];
  if (!runDir) issues.push('No valid session-owned MARVEL run resolved');
  else if (!runState) issues.push('The resolved MARVEL run has a missing or invalid run.json');
  if (hookFailures > 0) issues.push(`${hookFailures} hook failure occurrence(s) recorded`);
  if (missing.length > 0) issues.push(`${missing.length} required hook(s) are not configured`);
  if (daemonRequired && !daemon.startsWith('running')) {
    issues.push('Required Claude daemon is not running');
  }
  const denyList = denyListProblem({ hookType: 'marvel-status' });
  if (denyList) issues.push(denyList);

  return {
    ok: issues.length === 0,
    ...(runState?.runId ? { runId: runState.runId } : {}),
    runtime,
    daemonRequired,
    daemon,
    hookFailures,
    missingHooks: missing,
    issues,
  };
}

export function compileMarvelStatus(context: LogContext): SyncHookJSONOutput {
  try {
    const runDir = findRunDir(getSessionIdHint());
    const daemonId = process.env.MARVEL_DAEMON_ID;

    const lines: string[] = [];
    lines.push('MARVEL Session Status');
    lines.push('\u2500'.repeat(40));

    if (runDir) {
      const runState = safeReadJson<RunState>(path.join(runDir, 'run.json'), context);

      if (runState) {
        lines.push(`Run ID: ${runState.runId}`);
        lines.push(`Started: ${runState.startedAt}`);
        lines.push(`Duration: ${formatDuration(runState.startedAt)}`);
        lines.push(`Active packs: ${runState.activePacks?.length ?? 0}`);
        if (runState.activePacks?.length) {
          for (const pack of runState.activePacks) {
            lines.push(`  - ${pack}`);
          }
        }
        lines.push(`Tool calls: ${runState.toolCallCount ?? 0}`);
        const batches = summarizeToolBatches(runDir);
        if (batches.batches > 0) {
          lines.push(
            `Tool batches: ${batches.batches} (${batches.editBatches} with edits, ${batches.toolCalls} tool calls)`,
          );
        }
        lines.push(`Corrections: ${runState.correctionCount ?? 0}`);
        lines.push(`/goal: ${goalState(runState, findProjectDir())}`);

        if (runState.pendingLessons) {
          lines.push(`Pending lessons: ${runState.pendingLessons}`);
        }

        // Hot packs (most injected this session)
        if (runState.packInjectionCounts) {
          const packCounts = Object.entries(runState.packInjectionCounts)
            .sort(([, a], [, b]) => b - a)
            .slice(0, 5);
          if (packCounts.length > 0) {
            lines.push('');
            lines.push('Hot packs:');
            for (const [pack, count] of packCounts) {
              lines.push(`  ${pack}: ${count} injections`);
            }
          }
        }

        if (runState.recentActivity?.length) {
          lines.push('');
          lines.push(`Recent activity: ${runState.recentActivity.length} events`);
          const last5 = runState.recentActivity.slice(-5);
          for (const event of last5) {
            lines.push(`  - [${event.type}] ${event.timestamp}`);
          }
        }

        const otherRuns = findRunsStartedDuring(runDir, runState);
        if (otherRuns.length > 0) {
          lines.push('');
          lines.push(`Other runs started during this run: ${otherRuns.length}`);
          for (const { state, artifacts } of otherRuns.slice(0, 5)) {
            const artifactText = artifacts.length > 0 ? `; artifacts: ${artifacts.join(', ')}` : '';
            lines.push(
              `  - ${state.runId} (${state.endedAt ? 'ended' : 'active'}, session: ${state.sessionId ?? 'unknown'}${artifactText})`,
            );
          }
        }
      } else {
        lines.push('Run state: not found');
      }
    } else {
      lines.push('Run directory: not found');
    }

    lines.push('');
    lines.push(`Daemon: ${checkDaemonHealth(daemonId)}`);

    if (runDir) {
      const health = readHookHealth(runDir);
      if (health.occurrences > 0) {
        lines.push(
          `Hook health: ${health.uniqueFailures} unique / ${health.occurrences} occurrences; latest ${health.latest?.phase}: ${health.latest?.message}`,
        );
        lines.push(`Hook diagnostics: ${health.diagnosticPath}`);
      } else {
        lines.push('Hook health: OK');
      }
    }

    const denyList = denyListProblem(context);
    if (denyList) lines.push(`Deny list: ${denyList}`);

    // Stop-policy preview: surface what would happen if Stop fired right now.
    if (runDir) {
      try {
        const decision = evaluateStopConditions({ runDir });
        lines.push(
          `Stop policy: ${decision.tier}${decision.reasons.length ? ` (${decision.reasons.join(', ')})` : ''}`,
        );
      } catch {
        /* best-effort; never break /marvel-status */
      }
    }

    const { configured, missing } = getConfiguredHooks();
    lines.push(`Hooks configured: ${configured.length}/${EXPECTED_HOOK_EVENTS.length}`);
    if (missing.length > 0) {
      lines.push(`Missing hooks: ${missing.join(', ')}`);
    }

    const statusText = `<marvel-status>\n${lines.join('\n')}\n</marvel-status>`;
    const hookSpecificOutput: UserPromptSubmitHookSpecificOutput = {
      hookEventName: 'UserPromptSubmit',
      additionalContext: statusText,
    };
    return { hookSpecificOutput };
  } catch {
    return {};
  }
}
