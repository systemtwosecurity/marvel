/**
 * Session Start Hook Handler
 *
 * Initializes a MARVEL run when a Claude Code session starts.
 * Uses lib/ utilities for safe file operations and structured logging.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import type { SessionStartHookInput, SyncHookJSONOutput } from '../sdk-types';
import type { RunState } from '../types/implicit-marvel';
import { SESSION_CONTEXT_LIMITS, generateBranchSafeRunId } from '../types/implicit-marvel';
import { buildHookContext, logDebug, logError, logWarn } from '../lib/logger';
import { findMarvelRoot, getRequestHints } from '../lib/paths';
import { safeMkdir, safeReadJson, safeWriteFile, safeWriteJson } from '../lib/file-ops';
import {
  validatePacks,
  loadAllPacks,
  computePackHash,
  getSessionContext,
} from '../guardrails/pack-loader';
import { checkTimeoutCommand } from '../platform/timeout';
import { denyListProblem } from '../lib/external-rules';
import { ensureDiscoverabilityPointer } from '../lib/discoverability';
import { rememberRunDir, resolveContext } from '../lib/resolve-context';
import { buildCompactReinjection } from '../lib/compact-reinjection';
import { resetInjectionState } from './pre-tool-use';

/**
 * Get the newest mtime (in ms) of any .ts file under a directory.
 * Uses a simple recursive walk. Returns 0 if the directory doesn't exist.
 */
function getNewestSourceMtime(dir: string): number {
  let newest = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '__tests__') {
        newest = Math.max(newest, getNewestSourceMtime(full));
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts') &&
        !entry.name.endsWith('.test.ts')
      ) {
        newest = Math.max(newest, fs.statSync(full).mtimeMs);
      }
    }
  } catch {
    // Directory may not exist
  }
  return newest;
}

/**
 * Ensure marvel-hooks is built and up-to-date.
 * Compares marvel/tools/hooks/dist/cli.cjs mtime against source files.
 * Runs the engine package's own build if stale or missing.
 * Fail-open: never blocks session initialization.
 */
export function marvelBuildIsStale(projectRoot: string): boolean {
  const hooksDir = path.join(projectRoot, 'marvel', 'tools', 'hooks');
  const distCli = path.join(hooksDir, 'dist', 'cli.cjs');
  if (!fs.existsSync(distCli)) return true;
  return getNewestSourceMtime(path.join(hooksDir, 'src')) > fs.statSync(distCli).mtimeMs;
}

function ensureMarvelBuild(projectRoot: string, ctx: ReturnType<typeof buildHookContext>): void {
  try {
    if (marvelBuildIsStale(projectRoot)) {
      logDebug('session-start: marvel-hooks build is missing or stale, triggering build', ctx);
      const result = spawnSync('pnpm', ['run', 'build'], {
        cwd: path.join(projectRoot, 'marvel', 'tools', 'hooks'),
        timeout: 60000,
        stdio: 'pipe',
      });

      if (result.status === 0) {
        logDebug('session-start: marvel-hooks build succeeded', ctx);
      } else {
        const stderr = result.stderr?.toString().slice(0, 200) || '';
        logWarn(`session-start: marvel-hooks build failed: ${stderr}`, ctx);
      }
    } else {
      logDebug('session-start: marvel-hooks build is up-to-date', ctx);
    }
  } catch {
    // Build check is optional — never block initialization
  }
}

export const INIT_FAILURE_CONTEXT =
  '## MARVEL Initialization Warning\n\nMARVEL failed to initialize, so this session has no run id and no session-start lessons. Search `marvel_search_lessons` before you decide.';

export const PACK_VALIDATION_CONTEXT =
  'Some MARVEL packs failed validation; their lessons may be missing this session.';

/**
 * Handle session-start hook.
 *
 * Initializes the MARVEL run directory, validates packs, and writes run state.
 * Returns the model-facing text as `additionalContext` and a short status for
 * the user as `systemMessage`.
 *
 * Fail-open: on any error, returns a degraded message rather than throwing.
 */
export async function handleSessionStart(
  input: SessionStartHookInput,
): Promise<SyncHookJSONOutput> {
  const ctx = buildHookContext('session-start', input);

  // ── Survive compaction ───────────────────────────────────────────────
  // On `source: 'compact'` the run already exists and full init would be
  // wasteful — but compaction discarded the hook-injected context (session
  // packs + the run's corrections). Re-prime them via additionalContext (the
  // documented post-compaction restore path) and skip the heavy init.
  if (input.source === 'compact') {
    let resetWarning: string | undefined;
    try {
      resetInjectionState(input.session_id);
    } catch (error) {
      resetWarning = logError(
        'Compaction injection reset failed (continuing)',
        error,
        ctx,
      )?.notifyModel;
    }
    // Claude Code cuts a hook string over the cap, and the warning and the block are one
    // string, so the block gets what the warning leaves.
    const separator = '\n\n';
    const room =
      SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP -
      (resetWarning ? resetWarning.length + separator.length : 0);
    const block = await buildCompactReinjection(input.session_id, ctx, room);
    const additionalContext = [resetWarning, block].filter(Boolean).join(separator);
    if (additionalContext) {
      return {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext,
        },
      };
    }
    return {};
  }

  // Resolve project + marvel root via the new resolver. Prefers input.cwd
  // (Claude Code 2.1+) so the user's mid-session cwd doesn't break us.
  const resolved = resolveContext(input);
  const projectRoot = resolved.repoRoot;

  try {
    logDebug(`session-start: begin initialization (root via ${resolved.source})`, ctx);

    // ── 0. Ensure marvel-hooks build is current ────────────────────────
    if (process.env.MARVEL_SKIP_BUILD_CHECK !== '1') {
      ensureMarvelBuild(projectRoot, ctx);
    }

    // Pin the project root for any subprocesses spawned from later hooks.
    // The in-process resolver (lib/resolve-context, lib/paths) already
    // honors input.cwd → CLAUDE_PROJECT_DIR, but child processes (e.g.
    // format/lint runners, security-LLM `claude -p`) only see env. This
    // env var is the canonical worktree root for the lifetime of this
    // session; it does NOT override CLAUDE_PROJECT_DIR (Claude Code owns
    // that), it just exposes the resolved value for downstream consumers.
    if (getRequestHints().via !== 'daemon') process.env.MARVEL_PROJECT_ROOT = projectRoot;

    // ── 1. Find MARVEL root ──────────────────────────────────────────────
    const marvelRoot = findMarvelRoot() || resolved.marvelRoot || path.join(projectRoot, 'marvel');

    const existingRunDir = resolved.runDir;
    const { runId } = existingRunDir
      ? { runId: path.basename(existingRunDir) }
      : generateBranchSafeRunId(projectRoot);
    const runDir = existingRunDir ?? path.join(marvelRoot, 'runs', runId);

    if (!existingRunDir) safeMkdir(runDir, ctx);

    // ── 4. Validate packs ────────────────────────────────────────────────
    const validation = await validatePacks();

    // ── 5. Load all packs ────────────────────────────────────────────────
    const { packs } = await loadAllPacks();

    // ── 6. Compute pack versions ─────────────────────────────────────────
    const packVersions: Record<string, string> = {};
    for (const pack of packs) {
      const packDir = path.join(marvelRoot, 'packs', pack.name);
      packVersions[pack.name] = pack.metadata.version || (await computePackHash(packDir));
    }

    // ── 7. Build and write run state ─────────────────────────────────────
    if (!existingRunDir) {
      const runState: RunState = {
        runId,
        sessionId: input.session_id,
        transcriptPath: input.transcript_path,
        startedAt: new Date().toISOString(),
        activePacks: packs.map((p) => p.name),
        packVersions,
        toolCallCount: 0,
        correctionCount: 0,
        pendingLessons: 0,
        recentActivity: [],
        packInjectionCounts: {},
      };

      safeWriteJson(path.join(runDir, 'run.json'), runState, ctx);
      safeWriteFile(path.join(runDir, 'guidance.jsonl'), '', ctx);
    } else {
      // `claude --resume` keeps the session_id, so it lands on a run its last
      // SessionEnd closed; reopen it so the next SessionEnd finalizes it again.
      const runStatePath = path.join(runDir, 'run.json');
      const state = safeReadJson<RunState>(runStatePath, ctx);
      if (state?.endedAt) {
        const { endedAt: _endedAt, ...reopened } = state;
        safeWriteJson(runStatePath, reopened, ctx);
      }
    }

    // ── 9. Remember the run for this session's later hooks ───────────────
    // Not process.env: the daemon serves every session in the checkout, so an
    // env var would point all of them at whichever session started last.
    rememberRunDir(input.session_id, runDir);

    logDebug(`session-start: run ${runId} ${existingRunDir ? 'reused' : 'initialized'}`, ctx);

    // ── 10b. Check timeout command availability (macOS) ──────────────────
    let timeoutAvailable = true;
    try {
      const timeoutStatus = checkTimeoutCommand();
      timeoutAvailable = timeoutStatus.available;
    } catch {
      // Timeout check is optional
    }

    // ── 11. Build MARVEL status message ──────────────────────────────────
    // One line, not a dashboard. Branch, pack count, and lesson totals are
    // operator telemetry the model cannot act on, and hook behavior fires
    // whether or not the model reads about it. The run id
    // stays because /marvel-* skills take it as an argument. Everything the
    // model is actually supposed to *do* lives in the Recall affordance and the
    // lessons below it.
    const statusHeading = `## MARVEL Active — run \`${runId}\``;
    const lines: string[] = [statusHeading];

    const notes: string[] = [];

    const packValidationHasIssues = !validation.valid || validation.warnings.length > 0;
    if (packValidationHasIssues) {
      const issues = [...validation.errors, ...validation.warnings];
      if (issues.length <= 3) {
        notes.push(...issues);
      } else {
        notes.push(`Pack validation reported ${issues.length} issues — run \`/marvel-status\`.`);
      }
    }

    const denyList = denyListProblem(ctx);
    if (denyList) notes.push(denyList);

    if (!timeoutAvailable) {
      notes.push(
        'GNU `timeout` not found — stdin reads have no timeout guard. Run `brew install coreutils` to fix.',
      );
    }

    try {
      const disc = ensureDiscoverabilityPointer(projectRoot, marvelRoot);
      if (disc.status === 'pending-prompt' && disc.targetFile) {
        const rel = path.relative(projectRoot, disc.targetFile) || disc.targetFile;
        // The state file lives at <marvelRoot>/runs/.cache/discoverability.json
        // — see lib/discoverability.ts:stateFilePath. This path must match
        // what `readState()` reads, otherwise opt-out silently fails.
        const optOutDir = path.join(path.relative(projectRoot, marvelRoot), 'runs', '.cache');
        const optOutFile = path.join(optOutDir, 'discoverability.json');
        notes.push(
          `Discoverability: \`${rel}\` does not mention MARVEL. Run \`/marvel-tour\` or accept the pointer next time it surfaces. To opt out: \`mkdir -p ${optOutDir} && echo '{"decision":"declined"}' > ${optOutFile}\`.`,
        );
      }
    } catch (err) {
      logWarn(
        `session-start: discoverability check failed: ${err instanceof Error ? err.message : String(err)}`,
        ctx,
      );
    }

    if (notes.length > 0) {
      lines.push('');
      lines.push('**Notes**:');
      for (const note of notes) {
        lines.push(`- ${note}`);
      }
    }

    const marvelStatus = lines.join('\n');

    // ── 11b. Inject session-policy pack lessons once ────────────────────
    // Packs declared with `inject_policy: 'session'` (e.g. marvel-discipline)
    // ride the SessionStart prefix instead of re-injecting on every Edit.
    // Keeps the prompt cache prefix stable and each edit's context small.
    const lead = [statusHeading, packValidationHasIssues ? PACK_VALIDATION_CONTEXT : '']
      .filter(Boolean)
      .join('\n\n');
    let sessionPackContext = '';
    try {
      // The usual limit, lowered only when a long run id leaves less of the cap than
      // the limit assumes: going over loses the whole block, not the last lesson.
      sessionPackContext = await getSessionContext(
        Math.min(
          SESSION_CONTEXT_LIMITS.MAX_CHARS,
          SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP - lead.length - 2,
        ),
      );
    } catch (err) {
      logWarn(
        `session-start: getSessionContext failed: ${err instanceof Error ? err.message : String(err)}`,
        ctx,
      );
    }

    // Only `hookSpecificOutput.additionalContext` enters the model's context;
    // `systemMessage` is a "warning message shown to the user" and never reaches
    // the model (https://code.claude.com/docs/en/hooks, "JSON output" and "Add
    // context for Claude"). The heading goes in both because the model needs the
    // run id for /marvel-* skills. The notes stay with the user: they are setup
    // work for a developer, and a validation note can quote file content. Claude
    // Code replaces an additionalContext over 10,000 characters with a file path
    // and a 2,000-character preview.
    const additionalContext = [lead, sessionPackContext].filter(Boolean).join('\n\n');

    return {
      systemMessage: marvelStatus,
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  } catch (error) {
    logError('session-start: initialization failed', error, ctx);

    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    return {
      systemMessage: `## MARVEL Initialization Warning\n\nFailed to fully initialize: ${errorMessage}\n\nMARVEL will work with reduced functionality.`,
      // The error message stays out of the model's copy: it can carry a path.
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: INIT_FAILURE_CONTEXT,
      },
    };
  }
}
