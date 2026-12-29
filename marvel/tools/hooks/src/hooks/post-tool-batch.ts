/**
 * PostToolBatch Hook
 *
 * Fires once after every tool call in a batch resolves, before the next model
 * request. Records a compact, durable per-batch outcome signal — the tool mix
 * and whether the turn changed code — to `tool-batches.jsonl`. Surfaced in
 * /marvel-status via summarizeToolBatches.
 *
 * Observe-with-substrate: never alters Claude Code behavior (returns {}), and is
 * fail-open — a logging failure must never disrupt the turn.
 */

import type { PostToolBatchHookInput, SyncHookJSONOutput } from '../sdk-types';
import { findRunDir } from '../lib/paths';
import { buildHookContext, logDebug } from '../lib/logger';
import { appendToolBatch, EDIT_TOOLS } from '../lib/tool-batch-log';

export function handlePostToolBatch(
  input: PostToolBatchHookInput,
): SyncHookJSONOutput {
  const context = buildHookContext('post-tool-batch', input);
  try {
    const calls = Array.isArray(input.tool_calls) ? input.tool_calls : [];
    if (calls.length === 0) return {};

    const tools = [...new Set(calls.map((c) => c.tool_name).filter(Boolean))].sort();
    const edited = calls.some((c) => EDIT_TOOLS.has(c.tool_name));

    const runDir = findRunDir(input.session_id);
    if (runDir) {
      appendToolBatch(runDir, {
        timestamp: new Date().toISOString(),
        count: calls.length,
        tools,
        edited,
      });
    }
  } catch (e) {
    logDebug(`post-tool-batch logging failed: ${String(e)}`, context);
  }
  return {};
}
