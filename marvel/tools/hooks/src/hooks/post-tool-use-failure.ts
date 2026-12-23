/**
 * PostToolUseFailure Hook
 *
 * Tracks failed tool calls as complement to post-tool-use, and injects the lessons whose failure
 * trigger matches a Bash command that failed.
 */

import * as path from "path";
import type { PostToolUseFailureHookInput, SyncHookJSONOutput } from "../sdk-types";
import { SESSION_CONTEXT_LIMITS, type RunState } from "../types/implicit-marvel";
import type { EmitDeps } from "../events/emit";
import { findRunDir } from "../lib/paths";
import { safeAppendFile, safeReadJson, safeWriteJson } from "../lib/file-ops";
import { logDebug, buildHookContext } from "../lib/logger";
import { summarize, getInputSummary } from "../lib/tool-summary";
import { scrubForSummary } from "../lib/redact";
import { commandSubject, injectTriggeredLessons } from "../lib/trigger-injection";
import { recordContext } from '../lib/record-context';

/** Lightweight record for failed tool calls (distinct from ToolCallRecord which tracks full redacted I/O). */
interface FailureRecord {
  sequence: number;
  timestamp: string;
  tool: string;
  input_summary: string;
  output_summary?: string;
  success: false;
}

export interface PostToolUseFailureDeps {
  /** How injection records leave the machine. Tests inject a sender; production uses the default. */
  telemetry?: EmitDeps;
}

export async function handlePostToolUseFailure(
  input: PostToolUseFailureHookInput,
  deps: PostToolUseFailureDeps = {},
): Promise<SyncHookJSONOutput> {
  recordFailure(input);
  try {
    // An interrupted command did not fail: the user stopped it.
    if (input.tool_name !== "Bash" || input.is_interrupt) return {};
    const text = commandSubject((input.tool_input ?? {}) as Record<string, unknown>);
    if (!text) return {};
    const block = await injectTriggeredLessons(
      { kind: "failure", text },
      {
        sessionId: input.session_id,
        agentId: input.agent_id,
        maxChars: SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP,
        telemetry: deps.telemetry,
      },
    );
    if (!block) return {};
    return {
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: block },
    };
  } catch {
    // Fail-open
    return {};
  }
}

function recordFailure(input: PostToolUseFailureHookInput): void {
  try {
    const context = buildHookContext("post-tool-use-failure", input);

    const toolName = input.tool_name;
    if (!toolName) return;

    const runDir = findRunDir(input.session_id);
    if (!runDir) {
      logDebug("Run directory not found, skipping failure recording", context);
      return;
    }

    const runJsonPath = path.join(runDir, "run.json");
    const runState = safeReadJson<RunState>(runJsonPath, context);
    if (!runState) {
      logDebug("Run state not found, skipping failure recording", context);
      return;
    }

    const sequence = (runState.toolCallCount || 0) + 1;

    const record: FailureRecord = {
      sequence,
      timestamp: new Date().toISOString(),
      tool: toolName,
      input_summary: getInputSummary({ tool_input: scrubForSummary(input.tool_input) }),
      output_summary: input.error ? summarize(scrubForSummary(input.error)) : undefined,
      success: false,
    };

    const tracePath = path.join(runDir, "tool_calls.jsonl");
    safeAppendFile(tracePath, JSON.stringify({ ...recordContext(), ...record }) + "\n", context);

    runState.toolCallCount = sequence;
    runState.recentActivity = runState.recentActivity || [];
    runState.recentActivity.push({
      type: "tool_failure",
      timestamp: record.timestamp,
      details: { tool: toolName, input_summary: record.input_summary },
    });

    if (runState.recentActivity.length > 20) {
      runState.recentActivity = runState.recentActivity.slice(-20);
    }

    safeWriteJson(runJsonPath, runState, context);
  } catch {
    // Fail-open
  }
}
