/**
 * Observe-only Hook Handlers
 *
 * MARVEL subscribes to every SDK hook event so we can study how they fire
 * before deciding how to use them. These handlers do not change Claude Code
 * behavior — they emit a structured log line and return `{}`.
 *
 * Add a real handler under `src/hooks/<event>.ts` and move the registry
 * entry there once a use case emerges.
 */

import type {
  ConfigChangeHookInput,
  CwdChangedHookInput,
  ElicitationHookInput,
  ElicitationResultHookInput,
  FileChangedHookInput,
  InstructionsLoadedHookInput,
  PermissionDeniedHookInput,
  PostCompactHookInput,
  StopFailureHookInput,
  SyncHookJSONOutput,
  TaskCreatedHookInput,
} from "../sdk-types";
import { buildHookContext, logDebug } from "../lib/logger";

/**
 * Generic observe-only handler factory. Logs a structured event and returns
 * an empty SyncHookJSONOutput (no decision, no additionalContext).
 *
 * The handler captures whatever extra fields the SDK input has beyond the
 * BaseHookInput keys so we can audit shape + frequency in the log file.
 */
function observe<TInput extends { hook_event_name: string }>(
  hookKey: string,
  fields: (input: TInput) => Record<string, unknown>,
) {
  return (input: TInput): SyncHookJSONOutput => {
    try {
      const context = buildHookContext(hookKey, input);
      logDebug(`[observe-only] ${input.hook_event_name}`, {
        ...context,
        ...fields(input),
      });
    } catch {
      // Logging failure must never propagate.
    }
    return {};
  };
}

export const handleConfigChange = observe<ConfigChangeHookInput>(
  "config-change",
  (i) => ({ source: i.source, filePath: i.file_path }),
);

export const handleCwdChanged = observe<CwdChangedHookInput>(
  "cwd-changed",
  (i) => ({ oldCwd: i.old_cwd, newCwd: i.new_cwd }),
);

export const handleElicitation = observe<ElicitationHookInput>(
  "elicitation",
  (i) => ({
    mcpServer: i.mcp_server_name,
    mode: i.mode,
    elicitationId: i.elicitation_id,
  }),
);

export const handleElicitationResult = observe<ElicitationResultHookInput>(
  "elicitation-result",
  (i) => ({
    mcpServer: i.mcp_server_name,
    action: i.action,
    elicitationId: i.elicitation_id,
  }),
);

export const handleFileChanged = observe<FileChangedHookInput>(
  "file-changed",
  (i) => ({ filePath: i.file_path, event: i.event }),
);

export const handleInstructionsLoaded = observe<InstructionsLoadedHookInput>(
  "instructions-loaded",
  (i) => ({
    filePath: i.file_path,
    memoryType: i.memory_type,
    loadReason: i.load_reason,
  }),
);

export const handlePermissionDenied = observe<PermissionDeniedHookInput>(
  "permission-denied",
  (i) => ({ toolName: i.tool_name, reason: i.reason }),
);

export const handlePostCompact = observe<PostCompactHookInput>(
  "post-compact",
  (i) => ({ trigger: i.trigger, summaryLen: i.compact_summary?.length ?? 0 }),
);

export const handleStopFailure = observe<StopFailureHookInput>(
  "stop-failure",
  (i) => ({ error: i.error, hasDetails: Boolean(i.error_details) }),
);

export const handleTaskCreated = observe<TaskCreatedHookInput>(
  "task-created",
  (i) => ({
    taskId: i.task_id,
    teammateName: i.teammate_name,
  }),
);

// NOTE: worktree-create / worktree-remove are deliberately NOT observed here.
// Unlike every other event, WorktreeCreate's stdout is a bare worktree path
// (not JSON), and configuring the hook disables Claude Code's native git
// worktree creation — so returning observe-only `{}` makes Claude Code treat
// `{}` as the worktree path and abort. They are handled by the shell entry
// point instead: marvel-hook.sh -> scripts/agent-worktree.sh.
