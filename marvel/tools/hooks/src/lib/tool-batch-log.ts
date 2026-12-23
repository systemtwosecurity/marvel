/**
 * Durable per-run tool-batch log.
 *
 * PostToolBatch (claude-agent-sdk 0.3.x) fires exactly once after every tool
 * call in a batch resolves, before the next model request — unlike PostToolUse,
 * which fires per-tool and may run concurrently for parallel calls. It is the
 * clean place to record a per-turn outcome signal: the tool mix and whether the
 * turn changed code.
 *
 * Like the injection log, this is an append-only, fail-open durable sink (not
 * the evicted `recentActivity` ring buffer), so the signal survives the rest of
 * the session. `summarizeToolBatches` is the consumer surfaced in /marvel-status.
 */

import * as fs from 'fs';
import * as path from 'path';
import { recordContext } from './record-context';

/** Tool names that mutate the working tree — used to flag a batch as an edit turn. */
export const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
]);

/** One resolved tool batch. */
export interface ToolBatchRecord {
  /** ISO timestamp of the batch resolution. */
  timestamp: string;
  /** Number of tool calls in the batch. */
  count: number;
  /** Distinct tool names in the batch (sorted). */
  tools: string[];
  /** Whether the batch contained at least one file-mutating tool. */
  edited: boolean;
}

/** Aggregate view of a run's batches. */
export interface ToolBatchSummary {
  batches: number;
  toolCalls: number;
  editBatches: number;
}

/** Path of the durable tool-batch log inside a run directory. */
export function toolBatchLogPath(runDir: string): string {
  return path.join(runDir, 'tool-batches.jsonl');
}

/**
 * Append one batch record (one JSON line). Fail-open: a logging failure must
 * never propagate into the tool path.
 */
export function appendToolBatch(runDir: string, record: ToolBatchRecord): void {
  try {
    fs.appendFileSync(toolBatchLogPath(runDir), JSON.stringify({ ...recordContext(), ...record }) + '\n');
  } catch {
    /* never propagate */
  }
}

/** Read all batch records for a run. [] when absent; skips malformed lines. */
export function readToolBatches(runDir: string): ToolBatchRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(toolBatchLogPath(runDir), 'utf8');
  } catch {
    return [];
  }
  const out: ToolBatchRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as ToolBatchRecord;
      if (rec && typeof rec.count === 'number' && Array.isArray(rec.tools)) {
        out.push(rec);
      }
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

/** Aggregate a run's batches for display. Never throws. */
export function summarizeToolBatches(runDir: string): ToolBatchSummary {
  const records = readToolBatches(runDir);
  return {
    batches: records.length,
    toolCalls: records.reduce((sum, r) => sum + (r.count || 0), 0),
    editBatches: records.filter((r) => r.edited).length,
  };
}
