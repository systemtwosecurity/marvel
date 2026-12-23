/**
 * SDK Type Re-exports
 *
 * Type-only re-exports from @anthropic-ai/claude-agent-sdk.
 * Zero runtime cost -- ensures our hooks match what Claude Code sends/expects.
 *
 * Rule: never hand-roll a hook input/output shape. Always re-export here and
 * import from this module so the compiler catches SDK schema drift.
 */

export type {
  // Hook event discriminator
  HookEvent,

  // Permission decision discriminator (PreToolUse: 'allow' | 'deny' | 'ask' | 'defer')
  HookPermissionDecision,

  // Base input (common fields: session_id, transcript_path, cwd, permission_mode?, agent_id?, agent_type?)
  BaseHookInput,

  // Discriminated union of all hook inputs
  HookInput,

  // Individual hook input types -- existing
  PreToolUseHookInput,
  PostToolUseHookInput,
  PostToolUseFailureHookInput,
  UserPromptSubmitHookInput,
  SessionStartHookInput,
  SessionEndHookInput,
  StopHookInput,
  PermissionRequestHookInput,
  PreCompactHookInput,
  SubagentStartHookInput,
  SubagentStopHookInput,
  NotificationHookInput,
  TeammateIdleHookInput,
  TaskCompletedHookInput,

  // Individual hook input types -- added in 0.2.116
  PermissionDeniedHookInput,
  PostCompactHookInput,
  StopFailureHookInput,
  TaskCreatedHookInput,
  ElicitationHookInput,
  ElicitationResultHookInput,
  ConfigChangeHookInput,
  InstructionsLoadedHookInput,
  WorktreeCreateHookInput,
  WorktreeRemoveHookInput,
  CwdChangedHookInput,
  FileChangedHookInput,
  UserPromptExpansionHookInput,
  SetupHookInput,

  // Individual hook input types -- added in 0.3.x (claude-agent-sdk 0.3.187)
  PostToolBatchHookInput,
  PostToolBatchToolCall,

  // Sync hook output (the shape we return from handlers)
  SyncHookJSONOutput,

  // Hook-specific output types (nested in hookSpecificOutput) -- existing
  PreToolUseHookSpecificOutput,
  PostToolUseHookSpecificOutput,
  PostToolUseFailureHookSpecificOutput,
  UserPromptSubmitHookSpecificOutput,
  SessionStartHookSpecificOutput,
  PermissionRequestHookSpecificOutput,

  // Hook-specific output types -- added in 0.2.116
  PermissionDeniedHookSpecificOutput,
  ElicitationHookSpecificOutput,
  ElicitationResultHookSpecificOutput,
  CwdChangedHookSpecificOutput,
  FileChangedHookSpecificOutput,
  WorktreeCreateHookSpecificOutput,
  UserPromptExpansionHookSpecificOutput,
  SetupHookSpecificOutput,
  SubagentStartHookSpecificOutput,
  NotificationHookSpecificOutput,

  // Permission update primitives used by allow() helpers + permission_suggestions
  PermissionUpdate,
  PermissionUpdateDestination,
  PermissionRuleValue,
} from "@anthropic-ai/claude-agent-sdk";

// Runtime constant -- the canonical list of SDK hook events.
// Re-exported as a value so we can iterate it at boot for telemetry/registry checks.
export { HOOK_EVENTS } from "@anthropic-ai/claude-agent-sdk";
