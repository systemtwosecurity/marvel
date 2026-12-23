/**
 * PostToolUse Hook Handlers
 *
 * Two exported handlers:
 * 1. handlePostToolUse  - main post-tool-use logic (trace, security learning, session state)
 * 2. handleFormatLint   - format/lint auto-fix on edited files
 *
 * Both are fail-open: errors return {} and never throw.
 */

import { existsSync, readFileSync, realpathSync } from 'fs';
import * as path from 'path';
import { isDesignModeEdit } from '../lib/design-mode';
import type { PostToolUseHookInput, SyncHookJSONOutput } from '../sdk-types';
import type { RunState } from '../types/implicit-marvel';
import { buildHookContext, logDebug, logError, type LogContext } from '../lib/logger';
import { findRunDir, getCwdHint } from '../lib/paths';
import { safeReadJson, safeWriteJson, safeAppendFile } from '../lib/file-ops';
import { summarize, getInputSummary } from '../lib/tool-summary';
import { scrubForSummary } from '../lib/redact';
import { reconcileLintEmission } from '../lib/seen-lint-results';
import { appendEditOutcome, editJoinKey, type EditOutcomeRecord } from '../lib/injection-log';
import { fileLengthGuidance } from '../lib/file-length-guidance';
import { shouldSkipPath } from '../lib/source-paths';
import { lessonWriteWarning } from '../guardrails/lesson-file-validation';
import {
  scanCommentHygieneAdded,
  formatCommentHygieneFindings,
  isCommentHygieneCandidate,
  isCommentHygieneEnabled,
} from '../lib/comment-hygiene';
import { changedLineNumbers, execGitAsync } from '../lib/git-diff';
import { execFileText, type ExecFileTextError } from '../lib/exec-file-text';
import {
  detectVerification,
  parseVerificationEvidence,
  recordVerification,
} from '../lib/verification-outcome';
import { recordContext } from '../lib/record-context';
import { repoConfig } from '../repo/config';
import { repoExtensions } from '../repo/extensions';
import type { AntiPatternWarning } from '../repo/types';

// ---------------------------------------------------------------------------
// Format/Lint Configuration
// ---------------------------------------------------------------------------

const COMMAND_TIMEOUT_MS = 15_000;
const GIT_ROOT_TIMEOUT_MS = 5000;
/**
 * One budget for a whole format-lint run, under the daemon's 20 s for this hook: when it runs out, the running command
 * is killed, so a `--fix` never rewrites the file after the hook has answered.
 */
export const FORMAT_LINT_BUDGET_MS = 18_000;

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

function isWithinProject(filePath: string, projectRoot: string): boolean {
  try {
    const relative = path.relative(realpathSync(projectRoot), realpathSync(filePath));
    return (
      relative === '' ||
      (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  } catch {
    return false;
  }
}

/**
 * Get the project root directory.
 *
 * Resolution order — same priority as lib/resolve-context so the project
 * root tracks the active worktree even when the user `cd`s outside it:
 *   1. Per-request cwd hint bound by the daemon's AsyncLocalStorage frame
 *      (input.cwd from the SDK 2.1+ hook payload).
 *   2. CLAUDE_PROJECT_DIR env var Claude Code sets at session start.
 *   3. `git rev-parse --show-toplevel` run inside that anchored cwd.
 *   4. process.cwd() as a last resort.
 */
async function getProjectRoot(signal: AbortSignal): Promise<string> {
  const anchored = getCwdHint() || process.env.CLAUDE_PROJECT_DIR;
  if (anchored) return anchored;
  return (await gitTopLevel(process.cwd(), signal)) ?? process.cwd();
}

async function repositoryRoot(dir: string, signal: AbortSignal): Promise<string> {
  return (await gitTopLevel(dir, signal)) ?? dir;
}

async function gitTopLevel(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    return (await execGitAsync(['rev-parse', '--show-toplevel'], cwd, GIT_ROOT_TIMEOUT_MS, signal)).trim() || undefined;
  } catch {
    return undefined;
  }
}

interface CommandResult {
  success: boolean;
  /** The budget ran out before or while the command ran: neither a pass nor a failure of the file. */
  stopped?: boolean;
  error?: string;
  output?: string;
}

/** Runs a format, lint or typecheck command on one file, without a shell, killed if the budget runs out. */
async function runCommand(
  command: string,
  filePath: string,
  cwd: string,
  budget: FormatLintBudget,
): Promise<CommandResult> {
  if (budget.signal.aborted) {
    return { success: false, stopped: true, error: `not run, the ${budget.ms} ms format-lint budget ran out` };
  }
  try {
    const [file, ...args] = command.split(' ');
    const output = await execFileText(file, [...args, filePath], {
      cwd,
      timeout: COMMAND_TIMEOUT_MS,
      signal: budget.signal,
    });
    return { success: true, output };
  } catch (err) {
    if (budget.signal.aborted) {
      return { success: false, stopped: true, error: `stopped when the ${budget.ms} ms format-lint budget ran out` };
    }
    const execError = err as ExecFileTextError;
    const stderr = execError.stderr || '';
    const stdout = execError.stdout || '';
    const errorOutput = stderr || stdout || execError.message || 'Unknown error';
    return { success: false, error: errorOutput };
  }
}

// ---------------------------------------------------------------------------
// handlePostToolUse - main post-tool-use handler
// ---------------------------------------------------------------------------

/**
 * Main PostToolUse handler.
 *
 * Handles:
 * - Bash: security learning, pre-commit tracking, git commit reset
 * - Edit/Write: pre-commit invalidation on code file changes
 * - All tools: trace recording (tool_calls.jsonl, run state update)
 *
 * Fail-open: errors return {} and never throw.
 */
export function handlePostToolUse(input: PostToolUseHookInput): SyncHookJSONOutput {
  let context: LogContext = { hookType: 'post-tool-use' };
  try {
    context = buildHookContext('post-tool-use', input);
    const toolName = input.tool_name;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const command = toolName === 'Bash' ? (toolInput?.command as string | undefined) : undefined;

    // --- Record tool call to trace (all tools) ---
    const runDir = findRunDir(input.session_id);
    if (runDir) {
      const inputSummary = getInputSummary({ tool_input: scrubForSummary(input.tool_input) });
      const traceRecord = {
        ...recordContext(),
        timestamp: new Date().toISOString(),
        tool: toolName,
        input_summary: inputSummary,
        response_summary: summarize(scrubForSummary(input.tool_response)),
      };

      safeAppendFile(
        path.join(runDir, 'tool_calls.jsonl'),
        JSON.stringify(traceRecord) + '\n',
        context,
      );

      // Capture a verification-outcome verdict for verification Bash
      // commands (nx lint/test/build/typecheck, oxfmt --check, tsc --noEmit).
      // Read-only — verdicts are folded into outcome.json at Stop and surfaced
      // in /marvel-status. Indeterminate results are skipped (recorded nothing).
      if (command) {
        const kind = detectVerification(command);
        if (kind) {
          const evidence = parseVerificationEvidence(input.tool_response);
          if (evidence.passed !== null) {
            recordVerification(runDir, {
              timestamp: new Date().toISOString(),
              kind,
              command,
              passed: evidence.passed,
              ...(evidence.exitCode !== undefined ? { exitCode: evidence.exitCode } : {}),
              ...(evidence.outputTail ? { outputTail: evidence.outputTail } : {}),
            });
          }
        }
      }

      // Update run state
      const runStatePath = path.join(runDir, 'run.json');
      const runState = safeReadJson<RunState>(runStatePath, context);
      if (runState) {
        runState.toolCallCount = (runState.toolCallCount || 0) + 1;

        // Add activity event
        if (!runState.recentActivity) {
          runState.recentActivity = [];
        }
        runState.recentActivity.push({
          timestamp: new Date().toISOString(),
          type: 'tool_call',
          details: {
            tool: toolName,
            input_summary: inputSummary,
          },
        });

        // Keep recent activity bounded
        const MAX_RECENT = 20;
        if (runState.recentActivity.length > MAX_RECENT) {
          runState.recentActivity = runState.recentActivity.slice(-MAX_RECENT);
        }

        safeWriteJson(runStatePath, runState, context);
      }

      logDebug(`Recorded tool call: ${toolName}`, context);
    }

    return {};
  } catch (error) {
    logError('post-tool-use handler failed (non-blocking)', error, context);
    return {};
  }
}

// ---------------------------------------------------------------------------
// Anti-pattern scanner — lightweight regex checks on written files
// ---------------------------------------------------------------------------

/**
 * Anti-pattern rules. Each has:
 * - id: unique key for dedup/config
 * - regex: pattern to match against each line
 * - message: warning shown to the model
 * - extensions: file extensions this rule applies to (undefined = all code files)
 * - exclude: skip files matching these path fragments
 */
const ANTI_PATTERN_RULES: Array<{
  id: string;
  regex: RegExp;
  message: string;
  extensions?: string[];
  exclude?: string[];
}> = [
  {
    id: 'weak-assertion-called-only',
    regex: /expect\([^)]+\)\.toHaveBeenCalled\(\)/,
    message:
      "Use `.toHaveBeenCalledWith(...)` to verify arguments — `.toHaveBeenCalled()` alone doesn't prove correct invocation",
    extensions: ['.spec.ts', '.test.ts', '.spec.tsx', '.test.tsx'],
  },
];

/**
 * Scan a file for anti-patterns after Edit/Write.
 * Returns warnings (non-blocking) to inject as additionalContext.
 */
function scanAntiPatterns(filePath: string, editedText?: string): AntiPatternWarning[] {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  return scanContentForAntiPatterns(filePath, content, editedText);
}

/** The built-in rules, then this repository's own scans. `editedText` is what the Edit or Write put in the file. */
export function scanContentForAntiPatterns(
  filePath: string,
  content: string,
  editedText?: string,
): AntiPatternWarning[] {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const warnings: AntiPatternWarning[] = [];

  const lines = content.split('\n');

  for (const rule of ANTI_PATTERN_RULES) {
    // Extension filter
    if (rule.extensions && !rule.extensions.some((e) => normalizedPath.endsWith(e))) {
      continue;
    }
    // Exclude filter
    if (rule.exclude && rule.exclude.some((frag) => normalizedPath.includes(frag))) {
      continue;
    }

    for (let i = 0; i < lines.length; i++) {
      if (rule.regex.test(lines[i])) {
        warnings.push({
          line: i + 1,
          pattern: rule.id,
          message: rule.message,
        });
      }
    }
  }

  return [
    ...warnings,
    ...repoExtensions.editScans.flatMap((scan) => {
      try {
        return scan(filePath, content, editedText);
      } catch (error) {
        logError('A repository edit scan failed (continuing)', error, { hookType: 'post-tool-use' });
        return [];
      }
    }),
  ];
}

/**
 * Format anti-pattern warnings into a markdown string for additionalContext.
 */
function formatAntiPatternWarnings(fileName: string, warnings: AntiPatternWarning[]): string {
  // Deduplicate by pattern (show max 3 per pattern)
  const byPattern = new Map<string, AntiPatternWarning[]>();
  for (const w of warnings) {
    const existing = byPattern.get(w.pattern) ?? [];
    existing.push(w);
    byPattern.set(w.pattern, existing);
  }

  const lines: string[] = [`## Anti-Pattern Warnings for \`${fileName}\``, ''];

  for (const [, patternWarnings] of byPattern) {
    const shown = patternWarnings.slice(0, 3);
    for (const w of shown) {
      lines.push(`- **Line ${w.line}**: ${w.message}`);
    }
    if (patternWarnings.length > 3) {
      lines.push(`  *(+${patternWarnings.length - 3} more)*`);
    }
  }

  lines.push('');
  lines.push(
    'Fix these if they are in code you just wrote. If pre-existing or intentional, ignore.',
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// handleFormatLint - format and lint handler
// ---------------------------------------------------------------------------

/**
 * Format and lint hook.
 *
 * Runs format and lint commands on modified files based on file type.
 * Fail-open: errors are logged but never block Claude Code.
 */
let formatLintQueue: Promise<SyncHookJSONOutput> = Promise.resolve({});

export interface FormatLintBudget {
  ms: number;
  signal: AbortSignal;
}

/** A budget that starts now. One budget can cover several files, as one Codex `apply_patch` does. */
export function formatLintBudget(ms: number = FORMAT_LINT_BUDGET_MS): FormatLintBudget {
  return { ms, signal: AbortSignal.timeout(ms) };
}

/**
 * Runs after every format-lint already queued, because the daemon serves edits concurrently and two fixers must never
 * rewrite a file at once. A default budget starts now, as the daemon's handler timeout does, so time
 * spent waiting in the queue counts against it.
 */
export function handleFormatLint(
  input: PostToolUseHookInput,
  budget: FormatLintBudget = formatLintBudget(),
): Promise<SyncHookJSONOutput> {
  formatLintQueue = formatLintQueue.then(() => formatLint(input, budget));
  return formatLintQueue;
}

async function formatLint(input: PostToolUseHookInput, budget: FormatLintBudget): Promise<SyncHookJSONOutput> {
  let context: LogContext = { hookType: 'format-lint' };
  try {
    context = buildHookContext('format-lint', input);
    const toolName = input.tool_name;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

    // Only run for Edit/Write operations on files
    if ((toolName !== 'Edit' && toolName !== 'Write') || !toolInput?.file_path) {
      return {};
    }

    const filePath = toolInput.file_path as string;

    // Skip generated/dependency files
    if (shouldSkipPath(filePath)) {
      return {};
    }

    // Skip if file doesn't exist
    if (!existsSync(filePath)) {
      return {};
    }

    // Validate a lesson row where it is written, so the author hears about an
    // over-budget title now rather than when the pack is next loaded. `.jsonl` has
    // no edit check, so returning here is the whole handling for this path.
    const lessonWarning = lessonWriteWarning(filePath);
    if (lessonWarning) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: lessonWarning,
        },
      };
    }

    // Get file extension and handler
    const ext = path.extname(filePath).toLowerCase();
    const { editChecks } = repoConfig();
    const handler = Object.hasOwn(editChecks, ext) ? editChecks[ext] : undefined;

    // The advisory comment-hygiene scan covers source files even when no
    // formatter handler exists for them (e.g. .go). Bail only when there is
    // neither a formatter nor a hygiene-eligible source file.
    // Honor the kill switch here too, so a disabled feature restores the prior
    // early-return for formatterless source files (.sh/.go) instead of running
    // the rest of the handler for a scan that will no-op anyway.
    const hygieneEligible = isCommentHygieneEnabled() && isCommentHygieneCandidate(filePath);
    if (!handler && !hygieneEligible) {
      return {};
    }

    const projectRoot = await getProjectRoot(budget.signal);
    if (!isWithinProject(filePath, projectRoot)) {
      return {};
    }
    const results: string[] = [];
    const errors: string[] = [];
    const outcome: EditOutcomeRecord = {
      timestamp: new Date().toISOString(),
      file: editJoinKey(filePath),
    };
    // Design mode defers format and lint to the end of the session, so each live edit stays fast.
    const checks = isDesignModeEdit(filePath) ? undefined : handler;

    // Run format command
    if (checks?.format) {
      const formatResult = await runCommand(checks.format, filePath, projectRoot, budget);
      if (!formatResult.stopped) outcome.formatOk = formatResult.success;
      if (formatResult.success) {
        results.push(`formatted (${checks.description})`);
      } else {
        results.push('format failed');
        errors.push(`Format: ${formatResult.error?.slice(0, 500)}`);
      }
    }

    // Run lint command
    if (checks?.lint) {
      const lintResult = await runCommand(
        checks.lint,
        filePath,
        await repositoryRoot(projectRoot, budget.signal),
        budget,
      );
      if (!lintResult.stopped) outcome.lintOk = lintResult.success;
      if (lintResult.success) {
        results.push('linted');
      } else {
        results.push('lint failed');
        errors.push(`Lint: ${lintResult.error?.slice(0, 500)}`);
      }
    }

    if (checks?.typecheck) {
      const realFile = realpathSync(filePath);
      // Run from the edited file's repository root, so a baseline's relative paths match.
      const fileRoot = await repositoryRoot(path.dirname(realFile), budget.signal);
      if (!checks.typecheckRequires || existsSync(path.join(fileRoot, checks.typecheckRequires))) {
        const typecheckResult = await runCommand(checks.typecheck, realFile, fileRoot, budget);
        if (!typecheckResult.success) errors.push(`Type check: ${typecheckResult.error?.slice(0, 1500)}`);
      }
    }

    // Adherence telemetry: what became of the edit the injected lessons
    // preceded. Written for every handled edit, injected or not — the
    // un-injected edits are the baseline.
    const outcomeRunDir = findRunDir(input.session_id);
    if (outcomeRunDir) appendEditOutcome(outcomeRunDir, outcome);

    // Run anti-pattern scan (non-blocking)
    const editedText = toolName === 'Edit' ? toolInput.new_string : toolInput.content;
    const antiPatternWarnings = scanAntiPatterns(filePath, typeof editedText === 'string' ? editedText : undefined);
    const locWarning = fileLengthGuidance(realpathSync(filePath), outcomeRunDir);

    // Build response — combine format/lint errors and anti-pattern warnings
    const fileName = path.basename(filePath);
    const sections: string[] = [];

    if (errors.length > 0) {
      // Per-run dedup: if the same lint output already fired for this
      // file inside the dedup window, suppress the full block and emit
      // a one-line pointer instead.
      // Falls back to always-emit when no run dir is resolvable (e.g.,
      // eval harness) so behavior is unchanged in those cases.
      const lintRunDir = findRunDir(input.session_id);
      const decision = lintRunDir
        ? reconcileLintEmission(lintRunDir, filePath, errors.join('\n'))
        : { shouldEmit: true, priorHits: 0 };

      if (decision.shouldEmit) {
        sections.push(`## Format/Lint Results for \`${fileName}\`

**Status**: Completed with issues that couldn't be auto-fixed

### Issues Found:
${errors.map((e) => `- ${e}`).join('\n')}

### Guidance:
If you're making multiple edits to this file, **complete ALL your planned edits first** before addressing these issues. They may resolve themselves or change as you complete your work.`);
      } else {
        const noun = decision.priorHits === 1 ? 'time' : 'times';
        sections.push(
          `_(MARVEL: lint findings for \`${fileName}\` unchanged from prior emission — ${decision.priorHits} ${noun} now. Output suppressed; re-emits on change or after the dedup window.)_`,
        );
      }
    }

    if (antiPatternWarnings.length > 0) {
      sections.push(formatAntiPatternWarnings(fileName, antiPatternWarnings));
    }

    // Advisory comment-hygiene scan (non-blocking, fail-open). `git diff` against
    // HEAD is the source of truth for the lines this working tree changed (all
    // uncommitted changes to the file, not strictly this one edit), so the scan
    // never flags the unchanged context an Edit carries and stays correct under
    // duplicate blocks, replace_all, and the formatter's own rewrite.
    if (hygieneEligible) {
      const added = await changedLineNumbers(filePath, projectRoot, budget.signal);
      if (added.size > 0) {
        const content = readFileSync(filePath, 'utf-8');
        const hygieneFindings = scanCommentHygieneAdded(filePath, content, added);
        if (hygieneFindings.length > 0) {
          sections.push(formatCommentHygieneFindings(fileName, hygieneFindings));
        }
      }
    }

    if (locWarning) {
      sections.push(locWarning);
    }

    if (sections.length > 0) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: sections.join('\n\n'),
        },
      };
    }

    return {};
  } catch (error) {
    logError('format-lint handler failed (non-blocking)', error, context);
    return {};
  }
}
