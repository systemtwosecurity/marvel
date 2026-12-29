/**
 * Security LLM Helpers
 *
 * Shared types + helpers for the security gate's LLM second-opinion path.
 * The actual LLM evaluation lives in `agent-evaluator.ts` (long-lived
 * Claude CLI subprocess for low latency); this module provides:
 *
 *   - `LlmAnalysisResult` / `SuggestedRule` shape produced by the evaluator
 *   - `escapeForPrompt` for value escaping in prompt templates
 *   - `logDecision` / `logSuggestion` audit-trail writers
 *   - `allow` / `deny` / `askUser` SDK-shaped output helpers used by
 *     `permission-request.ts`
 *   - `preToolUseAsk` / `unreadableInputResponse`: the PreToolUse ask, and the
 *     fail-ask answer for a payload that is empty, cut off or has no tool name
 *     (PermissionRequest `{}` already means ask, so it keeps `{}`)
 *
 * Any evaluation path added here must ask the user on every error, as
 * `agent-evaluator.ts` does. It must never fall back to `allow`.
 */

import * as fs from "fs";
import * as path from "path";
import type { SyncHookJSONOutput, PermissionRequestHookSpecificOutput } from "../sdk-types";
import type { LogContext } from "./logger";
import { logDebug, logWarn } from "./logger";
import { getSecurityDir } from "./paths";
import { redactSensitive } from "./redact";

const MODEL = "sonnet";

// Structured rule suggestion from LLM evaluation
export interface SuggestedRule {
  type: "prefix" | "regex" | "contains";
  pattern: string;
  reason: string;
}

// Result shape produced by the LLM evaluator (agent-evaluator.ts).
export interface LlmAnalysisResult {
  decision: "allow" | "deny" | "ask";
  reason: string;
  suggestions?: {
    allow?: Array<{ pattern: string; reason: string }>;
    deny?: Array<{ pattern: string; reason: string }>;
  };
  suggestedRule?: SuggestedRule;
}

/**
 * Escape JSON control characters in a string before embedding it in a
 * prompt template. This is a SYNTACTIC escape only — it prevents the
 * value from breaking the JSON shape of the prompt; it does NOT defend
 * against semantic prompt injection, so an escaped value is still
 * untrusted input to the model.
 */
export function escapeForPrompt(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

/**
 * Log a rule suggestion to the suggestions file.
 * This allows humans to review and potentially add rules.
 */
export function logSuggestion(
  command: string,
  suggestions: LlmAnalysisResult["suggestions"],
  context?: LogContext
): void {
  if (!suggestions) return;

  const suggestionsPath = path.join(getSecurityDir(), "suggestions.jsonl");

  // Ensure directory exists
  const dir = path.dirname(suggestionsPath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  } catch {
    logWarn(`Failed to create suggestions directory: ${dir}`, context);
    return;
  }

  const entry = {
    timestamp: new Date().toISOString(),
    command: redactSensitive(command),
    suggestions,
  };

  try {
    fs.appendFileSync(suggestionsPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    logDebug("Logged rule suggestion", context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarn(`Failed to log suggestion: ${message}`, context);
  }
}

/**
 * Log a security decision for batch analysis.
 * Enables reviewing decisions over time to improve rules and prompts.
 */
export function logDecision(
  command: string,
  description: string | undefined,
  decision: "allow" | "deny" | "ask",
  reasoning: string,
  durationMs: number,
  context?: LogContext
): void {
  const decisionsPath = path.join(getSecurityDir(), "decisions.jsonl");

  // Ensure directory exists
  const dir = path.dirname(decisionsPath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  } catch {
    logWarn(`Failed to create decisions directory: ${dir}`, context);
    return;
  }

  const entry = {
    timestamp: new Date().toISOString(),
    command: redactSensitive(command),
    description: description ? redactSensitive(description) : null,
    decision,
    reasoning,
    durationMs,
    model: MODEL,
  };

  try {
    fs.appendFileSync(decisionsPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    logDebug(`Logged security decision: ${decision}`, context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarn(`Failed to log decision: ${message}`, context);
  }
}

/**
 * Create an "allow" decision response.
 * SDK allow has no message field — only updatedInput and updatedPermissions.
 */
export function allow(): SyncHookJSONOutput {
  const decision: PermissionRequestHookSpecificOutput = {
    hookEventName: "PermissionRequest",
    decision: {
      behavior: "allow",
    },
  };
  return { hookSpecificOutput: decision };
}

/**
 * Create a "deny" decision response.
 */
export function deny(reason: string): SyncHookJSONOutput {
  const decision: PermissionRequestHookSpecificOutput = {
    hookEventName: "PermissionRequest",
    decision: {
      behavior: "deny",
      message: reason,
    },
  };
  return { hookSpecificOutput: decision };
}

/**
 * Return empty output to let Claude Code ask the user.
 * In the SDK, there is no "ask" behavior — returning {} means no decision was made.
 */
export function askUser(_message?: string): SyncHookJSONOutput {
  return {};
}

/**
 * Create a PreToolUse "ask" response. A PreToolUse `{}` hands the call to
 * Claude Code's own resolver, which can run it unprompted, so a security gate
 * that could not evaluate must ask explicitly.
 */
export function preToolUseAsk(reason: string): SyncHookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: reason,
    },
  };
}

export const BASH_INSPECTION_FAILURE_REASON =
  "Bash inspection failed: user confirmation required";

const UNREADABLE_INPUT_REASON =
  "Hook input missing or unreadable: user confirmation required";

/**
 * Response for a hook whose stdin payload was empty or could not be parsed.
 * PermissionRequest needs nothing: `{}` there already shows the dialog.
 */
export function unreadableInputResponse(hook: string | undefined): SyncHookJSONOutput {
  return hook === "pre-tool-use" ? preToolUseAsk(UNREADABLE_INPUT_REASON) : {};
}

