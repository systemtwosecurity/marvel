/**
 * Shared Hook Handler Registry
 *
 * Single source of truth for the kebab-case hook key → handler mapping.
 * Both `cli.ts` (one-shot) and `daemon.ts` (long-lived) import this registry
 * so we can't add a hook to one entry point and forget the other.
 *
 * State-bearing handlers (session-start, session-end, pre-compact) are NOT
 * in this map — those entry points compose extra logic in their own files.
 */

import type { HookInput, SyncHookJSONOutput } from "../sdk-types";
import type { HookInputBase } from "../types/claude-code-2.1";

import { handleSessionStart } from "./session-start";
import { handleUserPromptSubmit } from "./user-prompt-submit";
import { handlePreToolUse } from "./pre-tool-use";
import { handlePostToolUse, handleFormatLint } from "./post-tool-use";
import { handlePostToolBatch } from "./post-tool-batch";
import { handleStop } from "./stop";
import { handlePermissionRequest } from "./permission-request";
import { handleUserPromptExpansion } from "./user-prompt-expansion";
import { handlePostToolUseFailure } from "./post-tool-use-failure";
import { handlePromote } from "./promote";
import {
  handleSubagentStart,
  handleSubagentStop,
  handleNotification,
  handleTeammateIdle,
  handleTaskCompleted,
} from "./lifecycle-hooks";
import {
  handleConfigChange,
  handleCwdChanged,
  handleElicitation,
  handleElicitationResult,
  handleFileChanged,
  handleInstructionsLoaded,
  handlePermissionDenied,
  handlePostCompact,
  handleStopFailure,
  handleTaskCreated,
} from "./observe-only";

/**
 * A hook handler accepts the raw input object Claude Code sends and returns
 * a SyncHookJSONOutput (or a Promise of one). The registry is keyed on a
 * runtime kebab-case string, so it cannot narrow the input per entry: each
 * handler declares its own input type (an SDK hook input, or HookInputBase for
 * the repo's own hooks). The method signature makes the parameter bivariant,
 * which is what lets those handlers fit this one type.
 */
export type HookHandler = {
  handle(input: HookInput | HookInputBase): SyncHookJSONOutput | Promise<SyncHookJSONOutput>;
}['handle'];

/**
 * Stateless handler map. Used by both the daemon and the CLI.
 * State-bearing entries (`session-start`, `session-end`, `pre-compact`)
 * are intentionally omitted — those have lifecycle/coordination logic
 * that lives in the calling entry point.
 */
export const HOOK_HANDLERS = {
  // Active handlers — actually shape Claude Code behavior.
  "user-prompt-submit": handleUserPromptSubmit,
  "pre-tool-use": handlePreToolUse,
  "post-tool-use": handlePostToolUse,
  "format-lint": handleFormatLint,
  stop: handleStop,
  "permission-request": handlePermissionRequest,
  "post-tool-use-failure": handlePostToolUseFailure,
  promote: handlePromote,
  "subagent-start": handleSubagentStart,
  "subagent-stop": handleSubagentStop,
  notification: handleNotification,
  "teammate-idle": handleTeammateIdle,
  "task-completed": handleTaskCompleted,

  // Observe-only handlers — log structured events and return {}. We
  // subscribe so we have data to inform the next round of behavioral
  // changes; promote to a real handler when a use case emerges.
  "post-tool-batch": handlePostToolBatch,
  "config-change": handleConfigChange,
  "cwd-changed": handleCwdChanged,
  elicitation: handleElicitation,
  "elicitation-result": handleElicitationResult,
  "file-changed": handleFileChanged,
  "instructions-loaded": handleInstructionsLoaded,
  "permission-denied": handlePermissionDenied,
  "post-compact": handlePostCompact,
  "stop-failure": handleStopFailure,
  "task-created": handleTaskCreated,
  "user-prompt-expansion": handleUserPromptExpansion,
  // NOTE: worktree-create / worktree-remove are intentionally NOT here. They
  // speak a bare-path (not JSON) contract and are handled directly by
  // marvel-hook.sh -> scripts/agent-worktree.sh, never routed through this
  // JSON daemon/CLI. Returning `{}` for them (as an observe-only handler would)
  // makes Claude Code treat `{}` as the worktree path and abort.
} as const satisfies Record<string, HookHandler>;

export type StatelessHookKey = keyof typeof HOOK_HANDLERS;

/** Re-exported for entry points that need the raw functions. */
export {
  handleSessionStart,
  handlePreToolUse,
  handlePermissionRequest,
};
