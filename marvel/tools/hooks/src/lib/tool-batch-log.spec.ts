/**
 * Tests for the durable PostToolBatch outcome log and its
 * handler.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appendToolBatch,
  readToolBatches,
  summarizeToolBatches,
  toolBatchLogPath,
  type ToolBatchRecord,
} from './tool-batch-log';
import { handlePostToolBatch } from '../hooks/post-tool-batch';

function tmpRunDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function record(over: Partial<ToolBatchRecord> = {}): ToolBatchRecord {
  return {
    timestamp: '2026-06-30T00:00:00.000Z',
    count: 1,
    tools: ['Read'],
    edited: false,
    ...over,
  };
}

describe('tool-batch-log', () => {
  let runDir: string;
  beforeEach(() => {
    runDir = tmpRunDir('marvel-tb-');
  });
  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('appends and reads back records', () => {
    appendToolBatch(runDir, record({ tools: ['Read', 'Grep'], count: 2 }));
    appendToolBatch(runDir, record({ tools: ['Edit'], count: 1, edited: true }));
    const all = readToolBatches(runDir);
    expect(all).toHaveLength(2);
    expect(all[1].edited).toBe(true);
  });

  it('returns [] when the log is absent', () => {
    expect(readToolBatches(runDir)).toEqual([]);
  });

  it('skips malformed lines without poisoning the corpus', () => {
    fs.writeFileSync(
      toolBatchLogPath(runDir),
      `${JSON.stringify(record())}\nnot json\n${JSON.stringify(record({ count: 3 }))}\n`,
    );
    const all = readToolBatches(runDir);
    expect(all).toHaveLength(2);
  });

  it('summarizes batches, tool calls, and edit batches', () => {
    appendToolBatch(runDir, record({ count: 2, edited: false }));
    appendToolBatch(runDir, record({ count: 3, edited: true }));
    appendToolBatch(runDir, record({ count: 1, edited: true }));
    expect(summarizeToolBatches(runDir)).toEqual({
      batches: 3,
      toolCalls: 6,
      editBatches: 2,
    });
  });

  it('fail-open: never throws on an unwritable run dir', () => {
    expect(() =>
      appendToolBatch('/nonexistent/marvel/run/dir', record()),
    ).not.toThrow();
  });
});

describe('handlePostToolBatch', () => {
  let runDir: string;
  const originalRunDir = process.env.MARVEL_RUN_DIR;

  beforeEach(() => {
    runDir = tmpRunDir('marvel-tbh-');
    process.env.MARVEL_RUN_DIR = runDir;
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'test-run', sessionId: 'test' }),
    );
  });
  afterEach(() => {
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('records a batch with the deduped sorted tool mix and edit flag', () => {
    const out = handlePostToolBatch({
      session_id: 'test',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      hook_event_name: 'PostToolBatch',
      tool_calls: [
        { tool_name: 'Read', tool_input: {}, tool_use_id: '1' },
        { tool_name: 'Edit', tool_input: {}, tool_use_id: '2' },
        { tool_name: 'Read', tool_input: {}, tool_use_id: '3' },
      ],
    } as never);

    expect(out).toEqual({});
    const all = readToolBatches(runDir);
    expect(all).toHaveLength(1);
    expect(all[0].tools).toEqual(['Edit', 'Read']);
    expect(all[0].count).toBe(3);
    expect(all[0].edited).toBe(true);
  });

  it('writes nothing for an empty batch', () => {
    handlePostToolBatch({
      session_id: 'test',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      hook_event_name: 'PostToolBatch',
      tool_calls: [],
    } as never);
    expect(fs.existsSync(toolBatchLogPath(runDir))).toBe(false);
  });

  it('flags edited=false for a read-only batch', () => {
    handlePostToolBatch({
      session_id: 'test',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      hook_event_name: 'PostToolBatch',
      tool_calls: [
        { tool_name: 'Read', tool_input: {}, tool_use_id: '1' },
        { tool_name: 'Grep', tool_input: {}, tool_use_id: '2' },
      ],
    } as never);
    expect(readToolBatches(runDir)[0].edited).toBe(false);
  });
});
