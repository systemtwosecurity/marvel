/**
 * Trace Recorder
 *
 * Records tool calls and results to trace files.
 */

import { promises as fs } from 'fs';
import { dirname } from 'path';
import { redactObject, truncateObject } from '../lib/redact';

/**
 * Tool call record for trace
 */
export interface ToolCallRecord {
  sequence: number;
  tool: string;
  input_redacted: Record<string, unknown>;
  output_redacted: string | Record<string, unknown>;
  success: boolean;
  error_message?: string;
  duration_ms: number;
  timestamp: string;
}

/**
 * Event log record
 */
export interface EventRecord {
  type: string;
  timestamp: string;
  [key: string]: unknown;
}

/**
 * Sequence counter storage (in-memory for now)
 */
const sequenceCounters = new Map<string, number>();

/**
 * Get next sequence number for a run
 */
export function getNextSequence(runId: string): number {
  const current = sequenceCounters.get(runId) || 0;
  const next = current;
  sequenceCounters.set(runId, current + 1);
  return next;
}

/**
 * Reset sequence counter for a run
 */
export function resetSequence(runId: string): void {
  sequenceCounters.set(runId, 0);
}

/**
 * Ensure directory exists
 */
async function ensureDir(dirPath: string): Promise<void> {
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (error) {
    // Ignore if already exists
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

/**
 * Append tool call to trace
 */
export async function appendToolCall(runId: string, record: ToolCallRecord): Promise<void> {
  const tracePath = `marvel/runs/${runId}/tool_calls.jsonl`;

  // Ensure directory exists
  await ensureDir(dirname(tracePath));

  // Append as JSON line
  const line = JSON.stringify(record) + '\n';
  await fs.appendFile(tracePath, line, 'utf-8');
}

/**
 * Log event to trace
 */
export async function logEvent(
  runId: string,
  event: Omit<EventRecord, 'timestamp'>,
): Promise<void> {
  const tracePath = `marvel/runs/${runId}/events.jsonl`;

  // Ensure directory exists
  await ensureDir(dirname(tracePath));

  // Add timestamp - type assertion needed due to index signature
  const record = {
    ...event,
    timestamp: new Date().toISOString(),
  } as EventRecord;

  // Append as JSON line
  const line = JSON.stringify(record) + '\n';
  await fs.appendFile(tracePath, line, 'utf-8');
}

/**
 * Record tool call execution
 */
export async function recordToolCall(
  runId: string,
  tool: string,
  params: Record<string, unknown>,
  result: unknown,
  startTime: number,
  error?: Error,
): Promise<void> {
  const duration = Date.now() - startTime;

  // Redact and truncate
  const paramsRedacted = redactObject(params);
  const resultRedacted =
    typeof result === 'string' ? result : redactObject(result as Record<string, unknown>);

  const resultTruncated =
    typeof resultRedacted === 'string' ? resultRedacted : truncateObject(resultRedacted, 10 * 1024); // 10KB max

  // Build record
  const record: ToolCallRecord = {
    sequence: getNextSequence(runId),
    tool,
    input_redacted: paramsRedacted,
    output_redacted: resultTruncated,
    success: !error,
    error_message: error?.message,
    duration_ms: duration,
    timestamp: new Date().toISOString(),
  };

  // Write to trace
  await appendToolCall(runId, record);
}

/**
 * Finalize trace on session end
 */
export async function finalizeTrace(runId: string): Promise<void> {
  await logEvent(runId, {
    type: 'trace_finalized',
  });

  // Clean up sequence counter
  sequenceCounters.delete(runId);
}
