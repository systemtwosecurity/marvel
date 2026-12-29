/**
 * Lifecycle Hooks
 *
 * Lightweight handlers for subagent, notification, teammate, and task events.
 * Each logs the event to recentActivity in run.json.
 */

import * as path from "path";
import type {
  SubagentStartHookInput,
  SubagentStopHookInput,
  NotificationHookInput,
  TeammateIdleHookInput,
  TaskCompletedHookInput,
  SyncHookJSONOutput,
} from "../sdk-types";
import type { RunState, ActivityEventType } from "../types/implicit-marvel";
import { findRunDir } from "../lib/paths";
import { safeReadJson, safeWriteJson, safeAppendFile } from "../lib/file-ops";
import { logDebug, buildHookContext, type LogContext } from "../lib/logger";
import { buildSubagentInjection } from "../lib/subagent-injection";
import { recordContext } from '../lib/record-context';

/**
 * Append a subagent lifecycle event to a dedicated jsonl. This is the
 * ground-truth source the Stop policy reads when the daemon's in-memory
 * `runState.recentActivity` is missing — e.g., when the daemon crashed
 * between `subagent_start` and `Stop`. Activity events still write to
 * run.json for fast paths; this file is the authoritative archive.
 *
 * Schema: one JSON object per line:
 *   { type: "subagent_start" | "subagent_stop" | ..., timestamp, agent_id?, agent_type?, agent_transcript_path? }
 */
function appendSubagentEvent(
  runDir: string,
  activityType: ActivityEventType,
  data: Record<string, unknown>,
  context: LogContext,
): void {
  if (
    activityType !== "subagent_start" &&
    activityType !== "subagent_stop"
  ) {
    return;
  }
  const entry = {
    ...recordContext(),
    type: activityType,
    timestamp: new Date().toISOString(),
    ...data,
  };
  safeAppendFile(
    path.join(runDir, "subagents.jsonl"),
    JSON.stringify(entry) + "\n",
    context,
  );
}

function logActivity(
  activityType: ActivityEventType,
  data: Record<string, unknown>,
  context: LogContext,
  sessionId?: string,
): void {
  try {
    const runDir = findRunDir(sessionId);
    if (!runDir) {
      logDebug(`Run directory not found, skipping ${activityType}`, context);
      return;
    }

    // Subagent events get an additional, append-only durability path so
    // a daemon crash between subagent_start and Stop doesn't lose the
    // in-flight signal. recentActivity is bounded; subagents.jsonl is not.
    appendSubagentEvent(runDir, activityType, data, context);

    const runJsonPath = path.join(runDir, "run.json");
    const runState = safeReadJson<RunState>(runJsonPath, context);
    if (!runState) {
      logDebug(`Run state not found, skipping ${activityType}`, context);
      return;
    }

    runState.recentActivity = runState.recentActivity || [];
    runState.recentActivity.push({
      type: activityType,
      timestamp: new Date().toISOString(),
      details: data,
    });

    if (runState.recentActivity.length > 20) {
      runState.recentActivity = runState.recentActivity.slice(-20);
    }

    safeWriteJson(runJsonPath, runState, context);
  } catch {
    // Fail-open: lifecycle events are non-critical
  }
}

/**
 * Preload MARVEL context into the starting subagent.
 * Read-only subagents (reviewers, Explore, Plan) never trigger the PreToolUse
 * Edit/Write injection path, so without this they start with zero MARVEL
 * context. Always returns `additionalContext`: lessons from the packs
 * `packs.agentPacks` lists for the agent_type, and the Recall affordance either way — a
 * subagent with no lessons is precisely the one that needs to know it can
 * search for them. Fail-open: errors inside buildSubagentInjection degrade to
 * the affordance alone.
 */
export async function handleSubagentStart(
  input: SubagentStartHookInput,
): Promise<SyncHookJSONOutput> {
  const context = buildHookContext("subagent-start", input);
  logActivity("subagent_start", { agent_id: input.agent_id, agent_type: input.agent_type }, context, input.session_id);

  const injection = await buildSubagentInjection(input.agent_type, input.session_id, context);
  return {
    hookSpecificOutput: {
      hookEventName: "SubagentStart",
      additionalContext: injection.block,
    },
  };
}

export function handleSubagentStop(input: SubagentStopHookInput): SyncHookJSONOutput {
  const context = buildHookContext("subagent-stop", input);
  // Capture the subagent's terminal signal (agent_type +
  // a truncated last_assistant_message) alongside the transcript path, so the
  // start→stop pair is a complete outcome record the ledger can later mine for
  // ExpeL-style success/failure contrast. last_assistant_message avoids parsing
  // the transcript for the common case.
  logActivity(
    "subagent_stop",
    {
      agent_id: input.agent_id,
      agent_type: input.agent_type,
      agent_transcript_path: input.agent_transcript_path,
      last_assistant_message: truncateMessage(input.last_assistant_message),
    },
    context,
    input.session_id,
  );
  return {};
}

/** Trim a subagent's final message to a bounded outcome marker (never the whole transcript). */
function truncateMessage(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const trimmed = message.trim();
  return trimmed.length > 280 ? `${trimmed.slice(0, 280)}…` : trimmed;
}

export function handleNotification(input: NotificationHookInput): SyncHookJSONOutput {
  const context = buildHookContext("notification", input);
  logActivity("notification", { message: input.message, title: input.title, notification_type: input.notification_type }, context, input.session_id);
  return {};
}

export function handleTeammateIdle(input: TeammateIdleHookInput): SyncHookJSONOutput {
  const context = buildHookContext("teammate-idle", input);
  logActivity("teammate_idle", { teammate_name: input.teammate_name }, context, input.session_id);
  return {};
}

export function handleTaskCompleted(input: TaskCompletedHookInput): SyncHookJSONOutput {
  const context = buildHookContext("task-completed", input);
  logActivity("task_completed", { task_id: input.task_id, task_subject: input.task_subject }, context, input.session_id);
  return {};
}
