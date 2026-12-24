/**
 * Codex hook adapter for MARVEL.
 *
 * The existing MARVEL handlers are written against Claude Code's hook
 * payloads. Codex uses the same broad lifecycle names, but differs in a few
 * important places:
 *   - file edits arrive as `apply_patch` with patch text in tool_input.command
 *   - PreToolUse requires Codex's event-specific output shape
 *   - project/session env vars are Codex-specific
 *
 * This adapter normalizes Codex payloads into the existing MARVEL handlers and
 * filters outputs to the Codex-supported subset.
 */

import * as fs from 'fs';
import * as path from 'path';
import type {
  PermissionRequestHookInput,
  PostCompactHookInput,
  PostToolUseHookInput,
  PreToolUseHookInput,
  SessionStartHookInput,
  StopHookInput,
  SubagentStartHookInput,
  SubagentStopHookInput,
  SyncHookJSONOutput,
  UserPromptSubmitHookInput,
} from './sdk-types';
import { handleSessionStart } from './hooks/session-start';
import { handleUserPromptSubmit } from './hooks/user-prompt-submit';
import { projectFlowBlockReason, skillReadBlockReason } from './lib/project-flow-gate';
import { handlePreToolUse, resetInjectionState } from './hooks/pre-tool-use';
import {
  formatLintBudget,
  handleFormatLint,
  handlePostToolUse,
  type FormatLintBudget,
} from './hooks/post-tool-use';
import { handleStop } from './hooks/stop';
import { handlePermissionRequest } from './hooks/permission-request';
import { handleSubagentStart, handleSubagentStop } from './hooks/lifecycle-hooks';
import { handlePostCompact } from './hooks/observe-only';
import { buildEnhancedContext, loadAllPacks } from './guardrails/pack-loader';
import { validateToolCall } from './guardrails/validator';
import { repoConfig } from './repo/config';
import { changesOfPatch } from './lib/file-changes';
import { GuardrailViolation } from './guardrails/types';
import { findMarvelRoot, findRunDir, getRequestHints, runWithRequestHints, setSessionIdHint } from './lib/paths';
import { rememberRunDir } from './lib/resolve-context';
import { buildSeenIndex, loadSeenLessons, markInjection } from './lib/seen-lessons';
import { buildHookContext, logError } from './lib/logger';

type CodexHookName =
  | 'SessionStart'
  | 'PreToolUse'
  | 'PermissionRequest'
  | 'PostToolUse'
  | 'UserPromptSubmit'
  | 'Stop'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact';

type AdditionalContextHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'PostToolUse';

interface CodexHookInput {
  session_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  hook_event_name?: string;
  model?: string;
  turn_id?: string;
  source?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  prompt?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string | null;
  agent_id?: string;
  agent_type?: string;
  permission_mode?: string;
  agent_transcript_path?: string | null;
  trigger?: string;
}

interface ToolInputMap {
  command?: string;
  file_path?: string;
  description?: string | null;
  [key: string]: unknown;
}

const CODEX_SESSION_CACHE = path.join('runs', '.cache', 'codex-sessions.json');
const MAX_CODEX_ADDITIONAL_CONTEXT_CHARS = 9000;
const MAX_CODEX_CONTEXT_BLOCKS = 100;
/** A path below one of `promptPathRoots`, wherever a prompt names it. */
function pathInPrompt(): RegExp {
  const roots = repoConfig().promptPathRoots.join('|') || '(?!)';
  return new RegExp(
    String.raw`(?:^|[\s\x60"'(])((?:\.\/)?(?:${roots})\/[A-Za-z0-9_./@+-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|md|mdx|ya?ml|sql|tf|sh))`,
    'g',
  );
}

export function toCodexEvent(hookType: string): CodexHookName | null {
  switch (hookType) {
    case 'session-start':
      return 'SessionStart';
    case 'pre-tool-use':
      return 'PreToolUse';
    case 'permission-request':
      return 'PermissionRequest';
    case 'post-tool-use':
      return 'PostToolUse';
    case 'user-prompt-submit':
      return 'UserPromptSubmit';
    case 'stop':
      return 'Stop';
    case 'subagent-start':
      return 'SubagentStart';
    case 'subagent-stop':
      return 'SubagentStop';
    case 'pre-compact':
      return 'PreCompact';
    case 'post-compact':
      return 'PostCompact';
    default:
      return null;
  }
}

/**
 * Shell-like tools need no mapping: Codex serializes `tool_name: "Bash"` for
 * all of them (`HookToolName::bash()` in `codex-rs/core/src/tools/hook_names.rs`,
 * used by the shell_command and exec_command handlers), deliberately matching
 * Claude Code so hook configs port across. `apply_patch` is the one that does
 * not — it serializes under its own name and carries `Write`/`Edit` only as
 * matcher aliases, so the payload name must be translated here.
 */
function normalizeToolName(input: CodexHookInput): string | undefined {
  if (input.tool_name === 'apply_patch') {
    return 'Edit';
  }
  return input.tool_name;
}

function asToolInput(input: unknown): ToolInputMap {
  if (input && typeof input === 'object') {
    return input as ToolInputMap;
  }
  return {};
}

export function extractApplyPatchPaths(command: string | undefined): string[] {
  if (!command) return [];

  const paths = new Set<string>();
  const fileLineRe = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
  let match: RegExpExecArray | null;

  while ((match = fileLineRe.exec(command)) !== null) {
    const filePath = match[1]?.trim();
    if (filePath) {
      paths.add(filePath);
    }
  }

  return [...paths];
}

function normalizeForMarvel(input: CodexHookInput): CodexHookInput {
  const toolInput = asToolInput(input.tool_input);

  if (input.tool_name !== 'apply_patch') {
    return {
      ...input,
      tool_name: normalizeToolName(input),
      tool_input: toolInput,
    };
  }

  const filePaths = extractApplyPatchPaths(toolInput.command);
  return {
    ...input,
    tool_name: 'Edit',
    tool_input: {
      ...toolInput,
      file_path: filePaths[0],
      codex_apply_patch_paths: filePaths,
    },
  };
}

function mergeAdditionalContext(
  base: SyncHookJSONOutput,
  extra: string | null,
  hookEventName: AdditionalContextHookEvent,
): SyncHookJSONOutput {
  if (!extra) return base;

  const existing = base.hookSpecificOutput as
    | { additionalContext?: string; hookEventName?: string }
    | undefined;
  const existingContext =
    typeof existing?.additionalContext === 'string' ? existing.additionalContext : '';
  const additionalContext = existingContext ? `${existingContext}\n\n${extra}` : extra;

  return {
    ...base,
    hookSpecificOutput: {
      ...existing,
      hookEventName,
      additionalContext,
    },
  };
}

function asAdditionalContext(output: SyncHookJSONOutput): string | null {
  const hookSpecificOutput = output.hookSpecificOutput as
    | { additionalContext?: string }
    | undefined;
  if (typeof hookSpecificOutput?.additionalContext === 'string') {
    return hookSpecificOutput.additionalContext;
  }
  if (typeof output.systemMessage === 'string') {
    return output.systemMessage;
  }
  return null;
}

export function combineAdditionalContexts(contexts: string[]): string {
  const separator = '\n\n';
  const retainedContexts =
    contexts.length > MAX_CODEX_CONTEXT_BLOCKS
      ? [
          ...contexts.slice(0, MAX_CODEX_CONTEXT_BLOCKS - 1),
          `_(${contexts.length - MAX_CODEX_CONTEXT_BLOCKS + 1} additional contexts omitted)_`,
        ]
      : contexts;
  const combined = retainedContexts.join(separator);
  if (combined.length <= MAX_CODEX_ADDITIONAL_CONTEXT_CHARS) return combined;

  const totalSeparators = separator.length * Math.max(0, retainedContexts.length - 1);
  const perContext = Math.floor(
    (MAX_CODEX_ADDITIONAL_CONTEXT_CHARS - totalSeparators) / retainedContexts.length,
  );
  const marker = '\n_(truncated)_';
  return retainedContexts
    .map((context) => {
      if (context.length <= perContext) return context;
      if (perContext <= marker.length) return marker.slice(0, perContext);
      const contentLimit = perContext - marker.length;
      const lineBoundary = context.lastIndexOf('\n', contentLimit);
      const cut = lineBoundary > 0 ? lineBoundary : contentLimit;
      return `${context.slice(0, cut)}${marker}`;
    })
    .join(separator);
}

export function convertSessionStartOutput(output: SyncHookJSONOutput): SyncHookJSONOutput {
  const additionalContext = asAdditionalContext(output);
  if (!additionalContext) return {};

  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  };
}

export function filterPreToolUseOutput(output: SyncHookJSONOutput): SyncHookJSONOutput {
  const specific = output.hookSpecificOutput as
    | {
        permissionDecision?: string;
        permissionDecisionReason?: string;
        additionalContext?: string;
      }
    | undefined;

  if (specific?.permissionDecision === 'deny') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: specific.permissionDecisionReason ?? 'Blocked by MARVEL policy',
        ...(specific.additionalContext ? { additionalContext: specific.additionalContext } : {}),
      },
    };
  }

  const message = specific?.additionalContext ?? output.systemMessage;
  if (message) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: message,
      },
    };
  }

  return {};
}

function codexSessionMapPath(marvelRoot: string): string {
  return path.join(marvelRoot, CODEX_SESSION_CACHE);
}

function readSessionMap(marvelRoot: string): Record<string, string> {
  try {
    const filePath = codexSessionMapPath(marvelRoot);
    if (!fs.existsSync(filePath)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeSessionMap(marvelRoot: string, map: Record<string, string>): void {
  const filePath = codexSessionMapPath(marvelRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(map, null, 2) + '\n', {
    mode: 0o600,
  });
}

function restoreCodexRunDir(input: CodexHookInput): void {
  if (!input.session_id) return;
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) return;

  const map = readSessionMap(marvelRoot);
  const runDir = map[input.session_id];
  if (runDir && fs.existsSync(runDir)) {
    if (getRequestHints().via !== 'daemon') process.env.MARVEL_RUN_DIR = runDir;
    rememberRunDir(input.session_id, runDir);
  }
}

function persistCodexRunDir(input: CodexHookInput): void {
  if (!input.session_id) return;
  const marvelRoot = findMarvelRoot();
  const runDir = findRunDir(input.session_id);
  if (!marvelRoot || !runDir) return;

  const map = readSessionMap(marvelRoot);
  map[input.session_id] = runDir;
  writeSessionMap(marvelRoot, map);
}

function removeCodexRunDir(input: CodexHookInput): void {
  if (!input.session_id) return;
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) return;

  const map = readSessionMap(marvelRoot);
  delete map[input.session_id];
  writeSessionMap(marvelRoot, map);
}

function extractPromptFilePaths(prompt: string, cwd?: string): string[] {
  const candidates = new Set<string>();

  for (const [, named] of prompt.matchAll(pathInPrompt())) {
    const filePath = named.replace(/^\.\//, '');

    const absolute = cwd ? path.join(cwd, filePath) : filePath;
    if (!cwd || fs.existsSync(absolute)) {
      candidates.add(filePath);
    }
  }

  return [...candidates].slice(0, 2);
}

async function buildPromptLessonContext(input: CodexHookInput): Promise<string | null> {
  const prompt = input.prompt ?? '';
  if (!prompt) return null;

  const paths = extractPromptFilePaths(prompt, input.cwd);
  if (paths.length === 0) return null;

  // Share the run's seen-index with every other channel, for two reasons:
  //
  // `handleUserPromptSubmit` has already run for this same prompt and marked
  // what it injected by SUBJECT. Without the index, a prompt that also names a
  // file would render the same lesson twice in one `additionalContext`.
  //
  // Unless this channel records what it showed, a lesson delivered here is
  // delivered again on the next edit as if unseen.
  const runDir = findRunDir(input.session_id);
  const seenState = runDir ? loadSeenLessons(runDir) : null;
  const seenIndex = seenState ? buildSeenIndex(seenState) : undefined;

  const blocks: string[] = [];
  const shownByPack: Record<string, string[]> = {};
  for (const filePath of paths) {
    const context = await buildEnhancedContext(filePath, [], {
      seenIndex,
      currentSeq: (seenState?.injectionSeq ?? 0) + 1,
      emitSeenSummary: false,
    });
    if (context?.block) {
      blocks.push(context.block);
      for (const [packName, keys] of Object.entries(context.shownByPack)) {
        shownByPack[packName] = [...(shownByPack[packName] ?? []), ...keys];
      }
    }
  }

  if (runDir && Object.keys(shownByPack).length > 0) {
    markInjection(runDir, shownByPack);
  }

  return blocks.length > 0 ? combineAdditionalContexts(blocks) : null;
}

async function validateApplyPatch(input: CodexHookInput): Promise<SyncHookJSONOutput> {
  if (input.tool_name !== 'apply_patch') return {};

  const toolInput = asToolInput(input.tool_input);
  const filePaths = extractApplyPatchPaths(toolInput.command);
  if (filePaths.length === 0) return {};

  try {
    const { mergedGuardrails } = await loadAllPacks();
    for (const filePath of filePaths) {
      validateToolCall('Edit', { file_path: filePath }, mergedGuardrails);
    }
  } catch (error) {
    if (!(error instanceof GuardrailViolation)) {
      logError(
        'Codex apply_patch validation failed (fail-open)',
        error,
        buildHookContext('pre-tool-use', input),
      );
      return {};
    }

    const reason = error instanceof Error ? error.message : 'Blocked by MARVEL edit guardrails';
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  }

  return {};
}

async function runPreToolUseForApplyPatch(input: CodexHookInput): Promise<SyncHookJSONOutput> {
  if (input.tool_name !== 'apply_patch') return {};

  const toolInput = asToolInput(input.tool_input);
  const filePaths = extractApplyPatchPaths(toolInput.command);
  if (filePaths.length === 0) return {};

  const changes = changesOfPatch(toolInput.command ?? '');
  const contexts: string[] = [];
  for (const filePath of filePaths) {
    const change = changes.find((c) => c.path === filePath || c.moveTo === filePath);
    const result = await handlePreToolUse({
      ...input,
      tool_name: 'Edit',
      tool_input: {
        ...toolInput,
        file_path: filePath,
        codex_apply_patch_paths: filePaths,
        // The edit's text as Claude Code sends it: what a lesson's content trigger and ranking read.
        old_string: change?.removed,
        new_string: change?.added,
      },
    } as PreToolUseHookInput);
    const filtered = filterPreToolUseOutput(result);
    const specific = filtered.hookSpecificOutput as { permissionDecision?: string } | undefined;
    if (specific?.permissionDecision === 'deny') return filtered;
    const context = asAdditionalContext(filtered);
    if (context) contexts.push(context);
  }

  return contexts.length > 0
    ? {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: combineAdditionalContexts(contexts),
        },
      }
    : {};
}

function runPostToolUseForApplyPatch(input: CodexHookInput): SyncHookJSONOutput {
  if (input.tool_name !== 'apply_patch') {
    return handlePostToolUse(input as PostToolUseHookInput);
  }

  const toolInput = asToolInput(input.tool_input);
  const filePaths = extractApplyPatchPaths(toolInput.command);
  for (const filePath of filePaths) {
    handlePostToolUse({
      ...input,
      tool_name: 'Edit',
      tool_input: { ...toolInput, file_path: filePath },
    } as PostToolUseHookInput);
  }

  return {};
}

/**
 * One format-lint budget for a whole patch, under the daemon's 50 s for a Codex PostToolUse: a budget per file would
 * let a patch of several files run past it, and a `--fix` would then rewrite a file after the hook had answered.
 */
export const APPLY_PATCH_FORMAT_LINT_BUDGET_MS = 45_000;

/** Formats and lints every file a patch touched, all within `budget`; a file reached after it runs out is not run. */
export async function runFormatLintForApplyPatch(
  input: CodexHookInput,
  budget: FormatLintBudget,
): Promise<SyncHookJSONOutput> {
  if (input.tool_name !== 'apply_patch') return {};

  const toolInput = asToolInput(input.tool_input);
  const filePaths = extractApplyPatchPaths(toolInput.command);
  const contexts: string[] = [];

  for (const filePath of filePaths) {
    const result = await handleFormatLint(
      {
        ...input,
        tool_name: 'Edit',
        tool_input: { ...toolInput, file_path: filePath },
      } as PostToolUseHookInput,
      budget,
    );
    if (result.decision === 'block') return result;
    const context = asAdditionalContext(result);
    if (context) contexts.push(context);
  }

  return contexts.length > 0
    ? {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: combineAdditionalContexts(contexts),
        },
      }
    : {};
}

export function mergeCodexPostToolOutputs(
  result: SyncHookJSONOutput,
  lintResult: SyncHookJSONOutput,
): SyncHookJSONOutput {
  if (lintResult.decision === 'block') return lintResult;
  return mergeAdditionalContext(result, asAdditionalContext(lintResult), 'PostToolUse');
}

export async function handleCodexHook(
  hookType: string,
  rawInput: CodexHookInput,
): Promise<SyncHookJSONOutput> {
  const event = toCodexEvent(hookType);
  if (!event) return {};

  const input = normalizeForMarvel({
    ...rawInput,
    hook_event_name: rawInput.hook_event_name ?? event,
  });

  // Only a one-shot process owns its environment. The daemon can be serving
  // another session (including a Claude request) at the same time.
  const hints = getRequestHints();
  if (hints.via !== 'daemon' && input.session_id) {
    process.env.MARVEL_SESSION_ID = input.session_id;
    process.env.CLAUDE_SESSION_ID = input.session_id;
    setSessionIdHint(input.session_id);
  }
  if (hints.via !== 'daemon' && input.cwd) {
    process.env.MARVEL_PROJECT_ROOT = input.cwd;
    process.env.CLAUDE_PROJECT_DIR = input.cwd;
    process.env.MARVEL_ROOT = path.join(input.cwd, 'marvel');
  }

  return runWithRequestHints({ ...hints, runtime: 'codex', cwd: input.cwd, sessionId: input.session_id }, async () => {
    try {
      if (event !== 'SessionStart' || input.source === 'compact') {
        restoreCodexRunDir(input);
      }

      switch (event) {
        case 'SessionStart': {
          const result = await handleSessionStart(input as SessionStartHookInput);
          persistCodexRunDir(input);
          return convertSessionStartOutput(result);
        }

        case 'UserPromptSubmit': {
          // Two different retrievals, deliberately both: the handler selects
          // lessons by SUBJECT (it has no path), while buildPromptLessonContext
          // fires only when the prompt names a file that exists and selects by
          // PATH. A prompt describing work in prose reaches only the first; one
          // quoting a file reaches both, which is the case where the path-gated
          // lessons are the more specific answer.
          const result = await handleUserPromptSubmit(input as UserPromptSubmitHookInput);
          const promptContext = await buildPromptLessonContext(input);
          for (const [, skill] of (rawInput.prompt ?? '').matchAll(/\$(marvel-[a-z-]+)/g)) {
            const reason = projectFlowBlockReason(rawInput.transcript_path, skill);
            if (reason) return { decision: 'block', reason };
          }
          return mergeAdditionalContext(result, promptContext, 'UserPromptSubmit');
        }

        case 'PreToolUse': {
          const stageReason = skillReadBlockReason(
            rawInput.transcript_path,
            (rawInput.tool_input as { command?: unknown } | undefined)?.command,
          );
          if (stageReason && rawInput.tool_name !== 'apply_patch') {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: stageReason,
              },
            };
          }
          const patchDecision = await validateApplyPatch(rawInput);
          if (asAdditionalContext(patchDecision) || patchDecision.hookSpecificOutput) {
            return patchDecision;
          }
          const result =
            rawInput.tool_name === 'apply_patch'
              ? await runPreToolUseForApplyPatch(rawInput)
              : await handlePreToolUse(input as PreToolUseHookInput);
          return filterPreToolUseOutput(result);
        }

        case 'PermissionRequest':
          return await handlePermissionRequest(input as PermissionRequestHookInput);

        case 'PostToolUse': {
          const budget = formatLintBudget(APPLY_PATCH_FORMAT_LINT_BUDGET_MS);
          const result = runPostToolUseForApplyPatch(
            rawInput.tool_name === 'apply_patch' ? rawInput : input,
          );
          const lintResult = await runFormatLintForApplyPatch(rawInput, budget);
          return mergeCodexPostToolOutputs(result, lintResult);
        }

        case 'Stop': {
          const result = await handleStop(input as StopHookInput);
          if (!(result as { decision?: string }).decision) {
            removeCodexRunDir(input);
          }
          return result;
        }

        // Preload MARVEL lessons into a starting subagent, chosen by its
        // agent_type. Docs constraint: SubagentStart output cannot block — the
        // handler only ever returns additionalContext or {}, so pass it through.
        case 'SubagentStart':
          return await handleSubagentStart(input as SubagentStartHookInput);

        // Terminal subagent record (start→stop outcome pair). Returns {}.
        case 'SubagentStop':
          return handleSubagentStop(input as SubagentStopHookInput);

        // Audit-only, mirrors the Claude CLI's inline pre-compact handling.
        case 'PreCompact':
          resetInjectionState(input.session_id);
          return {};

        case 'PostCompact':
          return handlePostCompact(input as PostCompactHookInput);

        default:
          return {};
      }
    } catch (error) {
      const ctx = buildHookContext(hookType, rawInput);
      logError('Codex MARVEL adapter failed (fail-open)', error, ctx);
      return {};
    }
  });
}
