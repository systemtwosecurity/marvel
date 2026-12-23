#!/usr/bin/env node
/**
 * CLI Entry Point for MARVEL Hooks
 *
 * Single-arg dispatch: one positional arg = hookType.
 * Receives JSON input on stdin and outputs JSON response on stdout.
 * Hook handlers fail open. User-facing query/review commands return non-zero
 * when their requested operation is invalid or unhealthy.
 */

import { homedir } from 'os';
import { dirname } from 'path';
import { stdin as input, stdout as output } from 'process';
import { readStdin } from './lib/read-stdin';
import { handleSessionStart } from './hooks/session-start';
import { handleSessionEnd } from './hooks/session-end';
import { resetInjectionState } from './hooks/pre-tool-use';
import { HOOK_HANDLERS, type HookHandler } from './hooks/registry';
import { shutdownEvalSession } from './lib/agent-evaluator';
import { compileMarvelHealth, compileMarvelStatus } from './lib/marvel-status';
import { generatePacksList } from './queries/status';
import { generateSettings, writeSettings } from './schema/generate-settings';
import { generateReviewContext } from './queries/review-context';
import { renderTour, renderExplain } from './queries/tour';
import { validateLesson } from './queries/validate-lesson';
import { LESSON_USAGE, LessonUsageError, runLesson } from './queries/lesson';
import { EXIT as CONFLICTS_EXIT, runConflicts } from './conflicts/command';
import { llmReconcileClassifier } from './lib/reconcile';
import { METRIC_USAGE, runMetric } from './metric/command';
import { PROPOSALS_USAGE, runProposals } from './proposals/command';
import { dispositionsCommand } from './dispositions/command';
import { CHECK_USAGE, CheckUsageError, runCheck } from './check/command';
import { USAGE_USAGE, UsageArgumentError, runUsage } from './usage/command';
import { runVerify } from './verify/command';
import { CHECK_RECEIPT_FLAG, runReceiptCheck } from './verify/receipt';
import { runSync } from './sync/command';
import { runEmit } from './events/command';
import { LIFECYCLE_HOOK_KEYS } from './lib/docs-generator';
import { buildRefreshReport, renderRefreshReport } from './queries/refresh-pack';
import { setCwdHint, setSessionIdHint, findMarvelRoot, runWithRequestHints } from './lib/paths';
import { hintsFromHookInput, recordHookRequest } from './lib/record-context';
import { buildUtilityRows, renderTopUtility } from './lib/utility-ledger';
import { buildHookContext, logDebug, logError, generateRequestId } from './lib/logger';
import { unreadableInputResponse } from './lib/security-llm';
import { settleTelemetry } from './events/emit';
import type { SessionEndHookInput, SessionStartHookInput } from './sdk-types';
import type { HookInputBase } from './types/claude-code-2.1';

// Claude Code and Codex pipe one JSON object per hook; its fields depend on the hook type, which is
// only known at runtime from argv, so each route below casts it to its own input type.
type RawHookInput = HookInputBase & Record<string, unknown>;

const INLINE_HOOKS = new Set<string>([...LIFECYCLE_HOOK_KEYS, 'codex-hook']);

const CLI_USAGE = `MARVEL hooks CLI

Usage:
  cli.cjs query <status|health|packs|utility>
  cli.cjs review-context [<range>|--range <range>|--base <ref>|--staged|--delta <sha>|--verify PR <n>] [--deep]
  cli.cjs metric --from YYYY-MM-DD --to YYYY-MM-DD [--limit N] [--json] [--compare-verdict-sources]  # merged pull requests that needed a fix round
  cli.cjs proposals [--out <evidence.json>]  # the past week's stops from PostHog, grouped by rule and gate; fails when the read fails
  cli.cjs dispositions [--from YYYY-MM-DD --to YYYY-MM-DD] [--repo owner/name] [--emit]  # replies to review findings on merged pull requests; --emit records one event per reply
  cli.cjs check refs [--staged|--base <ref|auto>]  # instruction files that name a skill, agent, command, MCP server, path or Nx target that does not exist; with a change, fails only what that change caused
  cli.cjs check stages  # flow skills whose "Next:" or closing line disagrees with tools/agent-skills/stages.json
  cli.cjs check lessons  # pack lessons that no delivery path puts in front of an agent
  cli.cjs check skills [--write]  # the skills manifest, frontmatter and the .agents/skills mirror; --write regenerates the mirror first
  cli.cjs usage skills [--days N] [--json]  # skill, slash command and tool use counts from your local Claude Code and Codex sessions (default 30 days)
  cli.cjs verify [<project>...]  # lint the changed files, then typecheck and CI-selected tests for each project owning one, one task at a time
  cli.cjs verify --check-receipt <commit>  # whether that commit's tree has a verify receipt for every project owning a file it changes; always exits 0
  cli.cjs sync [--check] [--json]  # refresh adopted skills' upstream snapshots; --check changes nothing and exits 1 when one is behind
  cli.cjs lesson <id>  # one lesson's body, by the code that ends its situation trigger in the session context
  cli.cjs conflicts [--file <lesson.json>]  # whether a new lesson row (stdin without --file) conflicts with a lesson in any pack; exits 1 on a conflict, 2 when the check did not run
  cli.cjs conflicts --since <git-ref>  # the same check on every lesson added or changed in marvel/packs since the ref
  cli.cjs emit stop --rule <id> --gate <push|ci> --resolution <refused|skipped|reported> [--detail <text>] [--commit <sha>]  # record a stop; always exits 0
  cli.cjs emit pack-change --source <reflect|teach> --kind <pack|skill> --name <name> [--rule <stop rule id>]  # record a pack or skill change, and the stop it answers; always exits 0
  cli.cjs promote [--all-worktrees]  # promotion-candidate report (--all-worktrees adds sibling worktrees' pending corrections)
  cli.cjs <tour|explain|validate|refresh-pack|generate-settings|setup-token>
  cli.cjs <hook-type>  # JSON hook input on stdin`;

const REVIEW_CONTEXT_USAGE =
  'Usage: cli.cjs review-context [<range>|--range <range>|--base <ref>|--staged|--delta <sha>|--verify PR <n>] [--deep]';

/**
 * Main CLI handler - single-arg dispatch
 */
async function main(): Promise<void> {
  const hookType = process.argv[2];
  try {
    if (!hookType || hookType === '--help' || hookType === '-h' || hookType === 'help') {
      output.write(`${CLI_USAGE}\n`);
      return;
    }

    if (
      hookType === 'review-context' &&
      (process.argv[3] === '--help' || process.argv[3] === '-h')
    ) {
      output.write(`${REVIEW_CONTEXT_USAGE}\n`);
      return;
    }

    // These take no hook payload. Dispatched before stdin is read, so text piped in by a caller
    // is neither waited for nor parsed as one.
    if (hookType === 'metric') {
      try {
        output.write(runMetric(process.argv.slice(3)));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${message}\n${METRIC_USAGE}\n`);
        process.exit(1);
      }
      return;
    }

    if (hookType === 'proposals') {
      try {
        output.write(await runProposals(process.argv.slice(3), { env: process.env }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${message}\n${PROPOSALS_USAGE}\n`);
        process.exit(1);
      }
      return;
    }

    if (hookType === 'dispositions') {
      const run = await dispositionsCommand(process.argv.slice(3));
      output.write(run.stdout);
      process.stderr.write(run.stderr);
      process.exitCode = run.exitCode;
      return;
    }

    if (hookType === 'check') {
      try {
        const result = await runCheck(process.argv.slice(3), process.cwd(), { env: process.env });
        output.write(result.output);
        if (!result.ok) process.exit(1);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const usage = error instanceof CheckUsageError ? `\n${CHECK_USAGE}` : '';
        process.stderr.write(`${message}${usage}\n`);
        process.exit(1);
      }
      return;
    }

    if (hookType === 'usage') {
      try {
        const marvelRoot = findMarvelRoot();
        const repoRoot = marvelRoot ? dirname(marvelRoot) : process.cwd();
        output.write(await runUsage(process.argv.slice(3), { home: homedir(), repoRoot }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const usage = error instanceof UsageArgumentError ? `\n${USAGE_USAGE}` : '';
        process.stderr.write(`${message}${usage}\n`);
        process.exit(1);
      }
      return;
    }

    if (hookType === 'verify') {
      const verifyArgs = process.argv.slice(3);
      process.exitCode =
        verifyArgs[0] === CHECK_RECEIPT_FLAG
          ? await runReceiptCheck(verifyArgs.slice(1), { cwd: process.cwd() })
          : await runVerify(verifyArgs, { cwd: process.cwd() });
      return;
    }

    if (hookType === 'sync') {
      process.exitCode = await runSync(process.argv.slice(3), { cwd: process.cwd() });
      return;
    }

    if (hookType === 'lesson') {
      try {
        const result = await runLesson(process.argv.slice(3));
        output.write(result.output);
        if (!result.ok) process.exit(1);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const usage = error instanceof LessonUsageError ? `\n${LESSON_USAGE}` : '';
        process.stderr.write(`${message}${usage}\n`);
        process.exit(1);
      }
      return;
    }

    if (hookType === 'conflicts') {
      try {
        const result = await runConflicts(process.argv.slice(3), {
          classify: llmReconcileClassifier,
          readStdin: () => readStdin(input),
        });
        output.write(result.output);
        process.exitCode = result.exitCode;
      } catch (error) {
        // Exit 2, not the hook path's fail-open 0: an error here means no lesson was checked.
        process.stderr.write(`NOT CHECKED: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = CONFLICTS_EXIT.notChecked;
      }
      return;
    }

    // Generate request ID for tracing
    const requestId = generateRequestId();
    process.env.MARVEL_REQUEST_ID = requestId;

    logDebug(`CLI invoked: hookType=${hookType}, requestId=${requestId}`);

    const registryHandler = Object.hasOwn(HOOK_HANDLERS, hookType)
      ? (HOOK_HANDLERS as Record<string, HookHandler>)[hookType]
      : undefined;
    let parsedInput = {} as RawHookInput;
    if (registryHandler || INLINE_HOOKS.has(hookType)) {
      const inputJson = await readStdin(input);
      try {
        parsedInput = inputJson.trim() ? (JSON.parse(inputJson) as RawHookInput) : parsedInput;
      } catch (error) {
        output.write(JSON.stringify(unreadableInputResponse(hookType)) + '\n');
        // logError reads the runs dir and can throw; the ask is already written.
        try {
          logError(
            'Hook input is not valid JSON',
            error instanceof Error ? error : undefined,
            buildHookContext('cli'),
          );
        } catch {
          // best-effort log
        }
        process.exit(0);
      }

      // The hook payload's cwd wins if the interactive shell has since moved.
      if (typeof parsedInput?.cwd === 'string' && parsedInput.cwd) {
        setCwdHint(parsedInput.cwd);
      }
    }

    let result: unknown;

    // Route to appropriate handler by hookType.
    // Stateless hooks come from the shared registry (so daemon and CLI can't
    // diverge). State-bearing hooks (session-start/-end, pre-compact) and CLI
    // sub-commands (query, tour, etc.) are handled inline below.
    if (registryHandler) {
      // CLI-only flag translation: this process's argv/env are the caller's.
      if (
        hookType === 'promote' &&
        (process.argv.includes('--all-worktrees') || process.env.MARVEL_PROMOTE_ALL_WORKTREES === '1')
      ) {
        parsedInput.allWorktrees = true;
      }
      const hints = hintsFromHookInput(hookType, process.env.MARVEL_REQUEST_ID, parsedInput, 'cli');
      const startedAt = Date.now();
      result = await runWithRequestHints(hints, async () => {
        try {
          const output = await registryHandler(parsedInput);
          recordHookRequest({ durationMs: Date.now() - startedAt, outcome: 'ok' });
          return output;
        } catch (error) {
          recordHookRequest({ durationMs: Date.now() - startedAt, outcome: 'error' });
          throw error;
        }
      });
    } else
      switch (hookType) {
        case 'session-start':
          result = await handleSessionStart(parsedInput as SessionStartHookInput);
          break;

        case 'pre-compact':
          resetInjectionState(parsedInput.session_id);
          result = {};
          break;

        case 'session-end':
          handleSessionEnd(parsedInput as SessionEndHookInput);
          // Await so the spawned eval CLI receives SIGTERM before this
          // CLI process exits — without await the wrapper node exits and
          // orphans the eval subprocess. Daemon path at daemon.ts:141 is
          // already awaited.
          await shutdownEvalSession();
          result = {};
          break;

        case 'query': {
          // Query commands use argv[3] for query type (e.g., "query status", "query packs")
          const queryType = process.argv[3] || 'status';
          // A query runs from the agent's Bash tool, where Claude Code exports
          // CLAUDE_CODE_SESSION_ID; without it the run lookup has no session.
          setSessionIdHint(process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID);
          if (queryType === 'status') {
            const statusResult = compileMarvelStatus({ hookType: 'cli-status' });
            const specific = statusResult.hookSpecificOutput as
              | { additionalContext?: string }
              | undefined;
            const text = specific?.additionalContext;
            if (text) {
              // Strip XML tags for clean terminal output
              const clean = text
                .replace(/<marvel-status>\n?/, '')
                .replace(/\n?<\/marvel-status>/, '');
              output.write(clean + '\n');
            } else {
              output.write('No MARVEL session status available.\n');
            }
          } else if (queryType === 'health') {
            const health = compileMarvelHealth();
            output.write(`${JSON.stringify(health, null, 2)}\n`);
            process.exit(health.ok ? 0 : 1);
          } else if (queryType === 'packs') {
            const packsOutput = await generatePacksList();
            output.write(packsOutput + '\n');
          } else if (queryType === 'utility') {
            // /marvel-status --utility surface: top-N highest-correction-rate
            // lessons from the aggregated ledger.
            const marvelRoot = findMarvelRoot();
            if (!marvelRoot) {
              output.write('MARVEL root not found.\n');
            } else {
              const rows = buildUtilityRows({ marvelRoot });
              output.write(renderTopUtility(rows, 10) + '\n');
            }
          } else {
            process.stderr.write(`Unknown query: ${queryType}\n${CLI_USAGE}\n`);
            process.exit(1);
          }
          return;
        }

        case 'review-context': {
          const reviewArgs = process.argv.slice(3);
          try {
            const reviewOutput = await generateReviewContext(reviewArgs);
            output.write(reviewOutput);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`${message}\n${REVIEW_CONTEXT_USAGE}\n`);
            process.exit(1);
          }
          return;
        }

        case 'emit': {
          runEmit(process.argv.slice(3));
          await settleTelemetry();
          process.exit(0);
          break;
        }

        case 'tour': {
          output.write((await renderTour()) + '\n');
          return;
        }

        case 'explain': {
          const packArg = process.argv[3] ?? '';
          output.write((await renderExplain(packArg)) + '\n');
          return;
        }

        case 'validate': {
          const packArg = process.argv[3] ?? '';
          const selectorArg = process.argv[4] ?? '';
          const result = validateLesson(packArg, selectorArg);
          output.write(result.message + '\n');
          process.exit(result.ok ? 0 : 1);
          return;
        }

        case 'refresh-pack': {
          const packArg = process.argv[3] ?? '';
          if (!packArg) {
            output.write('Usage: marvel refresh-pack <pack>\n');
            process.exit(1);
            return;
          }
          const report = buildRefreshReport(packArg);
          output.write(renderRefreshReport(report) + '\n');
          return;
        }

        case 'codex-hook': {
          const codexHookType = process.argv[3] ?? '';
          const { handleCodexHook } = await import('./codex-adapter');
          result = await handleCodexHook(codexHookType, parsedInput);
          break;
        }

        case 'generate-settings': {
          const writeFlag = process.argv.includes('--write') || process.argv.includes('-w');
          if (writeFlag) {
            writeSettings();
          } else {
            output.write(generateSettings() + '\n');
          }
          return;
        }

        case 'setup-token': {
          // Interactive flow: walks the user through `claude setup-token`
          // and persists the resulting token in marvel/security/local.json.
          // Exit 0 if a token is now resolvable (env or persisted), 1 if not.
          const { resolveOAuthToken, readPersistedToken } = await import('./lib/oauth-token');
          await resolveOAuthToken('interactive');
          const finalToken = readPersistedToken() ?? process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null;
          // ESLint's no-fallthrough rule doesn't recognize `process.exit()`
          // as unconditional, so we compute exit status here and exit on a
          // single line that clearly terminates the case.
          const ok = finalToken != null;
          output.write(
            ok
              ? 'MARVEL: Claude Code OAuth token is configured.\n'
              : 'MARVEL: no token saved. SDK will fall back to keychain auth.\n',
          );
          process.exit(ok ? 0 : 1);
          break;
        }

        default:
          logDebug(`Unknown hook type: ${hookType}, returning empty result`);
          result = {};
          break;
      }

    // Write output — always emit valid JSON so Claude Code gets a response.
    //
    // Critical: do NOT filter on specific top-level keys here. Requiring
    // `systemMessage` or `hookSpecificOutput` would silently drop shapes like
    // `{ continue: false }`, `{ stopReason }`, and legacy
    // `{ decision: "approve" }` whenever marvel-hook.sh falls back to direct
    // CLI execution (daemon down/cold), while the daemon path, which
    // JSON.stringifies the handler return, would still send them.
    if (result && typeof result === 'object') {
      output.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      output.write('{}\n');
    }

    await settleTelemetry();
    process.exit(0);
  } catch (error) {
    logError(
      'CLI execution failed',
      error instanceof Error ? error : undefined,
      buildHookContext('cli'),
    );
    output.write('{}\n');
    process.exit(hookType === 'pre-tool-use' ? 1 : 0);
  }
}

// Run if executed directly
if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
