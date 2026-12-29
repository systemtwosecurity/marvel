/**
 * Claude Code 2.1.x Hook Type Definitions
 *
 * Type definitions for hook input/output schemas introduced in Claude Code 2.1.x
 * Reference: https://code.claude.com/docs/en/hooks
 */

/**
 * Common input fields present in all hook events
 */
export interface HookInputBase {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  permission_mode?: 'default' | 'plan' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions';
  hook_event_name?: string;
}

/**
 * PreToolUse hook input
 */
export interface PreToolUseHookInput extends HookInputBase {
  hook_event_name: 'PreToolUse';
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id?: string;
}

/**
 * PostToolUse hook input
 */
export interface PostToolUseHookInput extends HookInputBase {
  hook_event_name: 'PostToolUse';
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response: unknown;
  tool_use_id?: string;
}

/**
 * UserPromptSubmit hook input
 */
export interface UserPromptSubmitHookInput extends HookInputBase {
  hook_event_name: 'UserPromptSubmit';
  prompt: string;
}

/**
 * Setup hook input
 */
export interface SetupHookInput extends HookInputBase {
  hook_event_name: 'Setup';
  trigger?: 'init' | 'maintenance';
}

/**
 * PermissionRequest hook input
 */
export interface PermissionRequestHookInput extends HookInputBase {
  hook_event_name: 'PermissionRequest';
  tool_name: string;
  tool_input: Record<string, unknown>;
}

/**
 * Stop hook input
 */
export interface StopHookInput extends HookInputBase {
  hook_event_name: 'Stop' | 'SubagentStop';
  stop_hook_active?: boolean;
}

/**
 * SessionStart hook input
 */
export interface SessionStartHookInput extends HookInputBase {
  hook_event_name: 'SessionStart';
  agent_type?: string;
  working_directory?: string;
}

/**
 * PreCompact hook input
 */
export interface PreCompactHookInput extends HookInputBase {
  hook_event_name: 'PreCompact';
  trigger?: 'manual' | 'auto';
}

// ============================================================================
// Output Types
// ============================================================================

/**
 * Common output fields for all hooks
 */
export interface HookOutputBase {
  /** Whether to continue execution (default: true) */
  continue?: boolean;
  /** Message shown when continue is false */
  stopReason?: string;
  /** Hide from transcript (default: false) */
  suppressOutput?: boolean;
  /** Warning message to user (non-blocking) */
  systemMessage?: string;
}

/**
 * PreToolUse hook-specific output
 */
export interface PreToolUseHookSpecificOutput {
  hookEventName: 'PreToolUse';
  /** Permission decision: allow bypasses permission system, deny blocks, ask prompts user */
  permissionDecision?: 'allow' | 'deny' | 'ask';
  /** Reason for the permission decision */
  permissionDecisionReason?: string;
  /** Modify the tool input before execution */
  updatedInput?: Record<string, unknown>;
  /** Additional context injected into Claude's conversation */
  additionalContext?: string;
}

/**
 * PostToolUse hook-specific output
 */
export interface PostToolUseHookSpecificOutput {
  hookEventName: 'PostToolUse';
  /** Additional context for Claude after tool execution */
  additionalContext?: string;
}

/**
 * UserPromptSubmit hook-specific output
 */
export interface UserPromptSubmitHookSpecificOutput {
  hookEventName: 'UserPromptSubmit';
  /** Additional context added when user submits prompt */
  additionalContext?: string;
}

/**
 * Setup hook-specific output
 */
export interface SetupHookSpecificOutput {
  hookEventName: 'Setup';
  /** Additional context loaded during initialization */
  additionalContext?: string;
}

/**
 * SessionStart hook-specific output
 */
export interface SessionStartHookSpecificOutput {
  hookEventName: 'SessionStart';
  /** Additional context loaded during session start */
  additionalContext?: string;
}

/**
 * PermissionRequest hook-specific output
 */
export interface PermissionRequestHookSpecificOutput {
  hookEventName: 'PermissionRequest';
  decision?: {
    /** Allow or deny the permission request */
    behavior: 'allow' | 'deny';
    /** Modify the tool input (optional) */
    updatedInput?: Record<string, unknown>;
    /** Message shown when denying */
    message?: string;
    /** Interrupt on deny */
    interrupt?: boolean;
  };
}

/**
 * Combined hook output type for PreToolUse
 */
export interface PreToolUseHookOutput extends HookOutputBase {
  hookSpecificOutput?: PreToolUseHookSpecificOutput;
}

/**
 * Combined hook output type for PostToolUse
 */
export interface PostToolUseHookOutput extends HookOutputBase {
  /** Block further processing */
  decision?: 'block';
  /** Reason for blocking */
  reason?: string;
  hookSpecificOutput?: PostToolUseHookSpecificOutput;
}

/**
 * Combined hook output type for UserPromptSubmit
 */
export interface UserPromptSubmitHookOutput extends HookOutputBase {
  /** Block the prompt submission */
  decision?: 'block';
  /** Reason for blocking */
  reason?: string;
  hookSpecificOutput?: UserPromptSubmitHookSpecificOutput;
}

/**
 * Combined hook output type for Setup
 */
export interface SetupHookOutput extends HookOutputBase {
  hookSpecificOutput?: SetupHookSpecificOutput;
}

/**
 * Combined hook output type for SessionStart
 */
export interface SessionStartHookOutput extends HookOutputBase {
  hookSpecificOutput?: SessionStartHookSpecificOutput;
}

/**
 * Combined hook output type for PermissionRequest
 */
export interface PermissionRequestHookOutput extends HookOutputBase {
  hookSpecificOutput?: PermissionRequestHookSpecificOutput;
}

/**
 * Combined hook output type for Stop
 */
export interface StopHookOutput extends HookOutputBase {
  /** Block Claude from stopping (continue working) */
  decision?: 'block';
  /** Reason why Claude should continue */
  reason?: string;
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Create a PreToolUse output that allows the action with optional context
 */
export function allowWithContext(context?: string): PreToolUseHookOutput {
  if (!context) {
    return {};
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      additionalContext: context,
    },
  };
}

/**
 * Create a PreToolUse output that denies the action
 */
export function denyWithReason(reason: string): PreToolUseHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Create a PostToolUse output with additional context
 */
export function postToolContext(context: string): PostToolUseHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: context,
    },
  };
}

/**
 * Create a UserPromptSubmit output with additional context
 */
export function promptContext(context: string): UserPromptSubmitHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: context,
    },
  };
}

/**
 * Create a Setup output with additional context
 */
export function setupContext(context: string): SetupHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'Setup',
      additionalContext: context,
    },
  };
}

/**
 * Create a SessionStart output with additional context
 */
export function sessionStartContext(context: string): SessionStartHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: context,
    },
  };
}
