/**
 * Claude Code Settings Schema Types
 *
 * TypeScript types that match Claude Code's hook configuration schema.
 * These provide compile-time safety when generating or validating settings.json.
 *
 * Reference: https://code.claude.com/docs/en/hooks
 */

import type { HookEvent } from "../sdk-types";

// Re-export SDK's HookEvent as HookEventType for backward compatibility
export type HookEventType = HookEvent;

// Tool names that can be matched in PreToolUse/PostToolUse.
// MCP tools follow pattern mcp__<server>__<tool>, so this is kept as string.
export type ToolName = string;

// SessionStart matcher values
export type SessionStartMatcher = "startup" | "resume" | "clear" | "compact";

// SessionEnd matcher values
export type SessionEndMatcher =
  | "clear"
  | "logout"
  | "prompt_input_exit"
  | "bypass_permissions_disabled"
  | "other";

// Notification matcher values
export type NotificationMatcher =
  | "permission_prompt"
  | "idle_prompt"
  | "auth_success"
  | "elicitation_dialog";

// Hook handler types
export type HookHandlerType = "command" | "prompt" | "agent";

// Base fields common to all hook handlers
interface BaseHookHandler {
  timeout?: number;
  statusMessage?: string;
}

// Command hook handler - executes a shell command
export interface CommandHookHandler extends BaseHookHandler {
  type: "command";
  command: string;
  async?: boolean;
  onFailure?: "continue" | "block";
}

// Prompt hook handler - single-turn LLM evaluation
export interface PromptHookHandler extends BaseHookHandler {
  type: "prompt";
  prompt: string;
  model?: string;
}

// Agent hook handler - multi-turn LLM with tool access
export interface AgentHookHandler extends BaseHookHandler {
  type: "agent";
  prompt: string;
  model?: string;
}

export type HookHandler = CommandHookHandler | PromptHookHandler | AgentHookHandler;

/**
 * Matcher group - defines when hooks fire
 *
 * IMPORTANT: The `matcher` field is a REGEX STRING, not an object.
 * - Use "Edit|Write|Read" to match multiple tools
 * - Use "Bash" to match a single tool
 * - Use "mcp__.*" to match all MCP tools
 * - Omit matcher or use "*" to match all occurrences
 */
export interface MatcherGroup {
  /**
   * Regex pattern string to filter when hooks fire.
   * What it filters depends on the event type:
   * - PreToolUse/PostToolUse: tool name
   * - SessionStart: startup reason
   * - Notification: notification type
   *
   * MUST be a string, not an object like {"tools": [...]}
   */
  matcher?: string;
  hooks: HookHandler[];
}

// Full hooks configuration
export interface HooksConfiguration {
  SessionStart?: MatcherGroup[];
  UserPromptSubmit?: MatcherGroup[];
  PreToolUse?: MatcherGroup[];
  PostToolUse?: MatcherGroup[];
  PostToolUseFailure?: MatcherGroup[];
  PermissionRequest?: MatcherGroup[];
  Notification?: MatcherGroup[];
  PostToolBatch?: MatcherGroup[];
  MessageDisplay?: MatcherGroup[];
  SubagentStart?: MatcherGroup[];
  SubagentStop?: MatcherGroup[];
  Stop?: MatcherGroup[];
  PreCompact?: MatcherGroup[];
  SessionEnd?: MatcherGroup[];
  TeammateIdle?: MatcherGroup[];
  TaskCompleted?: MatcherGroup[];
}

// Full settings.json schema
export interface ClaudeSettings {
  plansDirectory?: string;
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  hooks?: HooksConfiguration;
  disableAllHooks?: boolean;
}

// Validation result
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

// Hand-maintained list of valid hook event names — must match the SDK's
// `HOOK_EVENTS` runtime tuple. Cannot be derived at runtime here because
// @anthropic-ai/claude-agent-sdk is ESM-only and ts-jest's CJS pipeline
// can't transform it (this file is imported transitively by jest specs
// like queries/status.spec.ts). The drift canary in
// `sdk-types.spec.ts` asserts this array against the SDK's own
// HOOK_EVENTS export ("VALID_HOOK_EVENTS covers every SDK hook event"),
// so a bump that adds an event fails CI here rather than silently
// rejecting a valid settings file. HookEventType aliases the SDK union,
// so an omission is NOT a type error — the test is the only guard.
//
// Last verified against @anthropic-ai/claude-agent-sdk 0.3.354.
export const VALID_HOOK_EVENTS: readonly HookEventType[] = [
  "ConfigChange",
  "CwdChanged",
  "DirectoryAdded",
  "Elicitation",
  "ElicitationResult",
  "FileChanged",
  "InstructionsLoaded",
  "Interrupt",
  "MessageDisplay",
  "Notification",
  "PermissionDenied",
  "PermissionRequest",
  "PostCompact",
  "PostModelSwitch",
  "PostToolBatch",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PreModelSwitch",
  "PreSkillShellCommand",
  "PreToolUse",
  "SessionEnd",
  "SessionStart",
  "Setup",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "TaskCompleted",
  "TaskCreated",
  "TeammateIdle",
  "UserPromptExpansion",
  "UserPromptSubmit",
  "WorktreeCreate",
  "WorktreeRemove",
] as const;

// Valid SDK events MARVEL deliberately does NOT subscribe to. `Setup` has its
// own init/maintenance entry point (not routed through
// marvel/tools/hooks/scripts/marvel-hook.sh);
// `MessageDisplay` arrived in the 0.3.x SDK and has no handler yet;
// `DirectoryAdded` (added in 0.3.220) is workspace topology — a directory
// joining the session, e.g. /add-dir — with no lesson to inject, correction to
// capture, or run state to advance. They are excluded from the /marvel-status
// "missing hooks" calc so a deliberate non-subscription doesn't read as a
// misconfiguration. Both /marvel-status implementations divide by
// EXPECTED_HOOK_EVENTS (lib/marvel-status.ts and queries/status.ts), so an
// entry here keeps the ratio honest rather than inflating the denominator.
//
// This list is NOT identical to `intentionallyUnsubscribed` in sdk-types.spec.ts:
// that one is keyed on kebab-case handler names and additionally covers
// worktree-create/worktree-remove. Those two ARE routed at runtime
// (marvel/tools/hooks/scripts/marvel-hook.sh:53-57) and ARE subscribed in
// .claude/settings.json — they
// are excluded from the spec's *unhandled-events* check for a different reason
// than these are excluded from the status denominator. Do NOT add them here.
// The symptom is NOT an absurd ratio — getConfiguredHooks filters the numerator
// to this same set, so adding them prints a clean 26/26. That is the danger:
// two genuinely-routed, genuinely-subscribed hooks would drop out of the watch
// set entirely, and /marvel-status would report full health while no longer
// checking them. Silent shrinkage, not a visible contradiction. The two lists
// overlap by coincidence, not by contract — they are not a synced pair.
export const INTENTIONALLY_UNSUBSCRIBED_EVENTS: readonly HookEventType[] = [
  "Setup",
  "MessageDisplay",
  "DirectoryAdded",
  // PreModelSwitch/PostModelSwitch arrived in 0.3.280. Neither is routed by
  // marvel-hook.sh nor subscribed in .claude/settings.json, and a model change
  // mid-session carries no lesson to inject, correction to capture, or run
  // state to advance. Listing them keeps /marvel-status from reporting two
  // permanent "missing" hooks. Remove an entry here the moment it gets a
  // handler, or the watch set shrinks silently — see the warning above.
  "PreModelSwitch",
  "PostModelSwitch",
  "Interrupt",
  // Unlike the others, this one can refuse a command: it fires for shell written
  // inside a skill or command file, with no tool call for the Bash gate to match.
  // Route it through that gate before a repo skill uses inline shell.
  "PreSkillShellCommand",
] as const;

// Valid events MARVEL DOES intend to subscribe — the denominator for the
// /marvel-status "X/Y hooks configured" health check (the unsubscribed set is
// not a misconfiguration, so it shouldn't count against the ratio).
export const EXPECTED_HOOK_EVENTS: readonly HookEventType[] = VALID_HOOK_EVENTS.filter(
  (e) => !INTENTIONALLY_UNSUBSCRIBED_EVENTS.includes(e),
);

// Events that don't support matchers
export const MATCHERLESS_EVENTS: readonly HookEventType[] = [
  "UserPromptSubmit",
  "Stop",
  "TeammateIdle",
  "TaskCompleted",
] as const;

// Valid handler types
export const VALID_HANDLER_TYPES: readonly HookHandlerType[] = [
  "command",
  "prompt",
  "agent",
] as const;
