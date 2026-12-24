/**
 * Pending Tasks Detector
 *
 * Reads the SDK transcript (one JSONL message per line) and reconstructs
 * the model's task-list state. If any tasks remain in `pending` or
 * `in_progress`, the Stop hook treats the turn as unfinished.
 *
 * This is the strongest possible "work isn't done" signal — the model
 * itself authored the task list and chose not to complete it.
 *
 * Two task-tool families are supported (handle whichever the active
 * harness uses):
 *
 *   - `TaskCreate` / `TaskUpdate` / `TaskStop` — Claude Code 2.x
 *     `TaskCreate.input = { subject, description?, activeForm? }`; the
 *     server assigns sequential IDs (1, 2, 3, ...) returned in the
 *     tool_result text ("Task #N created successfully: …").
 *     `TaskUpdate.input = { taskId, status }`.
 *     `TaskStop.input = { taskId }` (terminal cancel).
 *
 *   - `TodoWrite` (legacy) — `input = { todos: [{ content, status, … }] }`.
 *     A single call REPLACES the whole list. We keep only the latest call's
 *     todos.
 *
 * Output is the union of both views: any non-terminal task in either
 * representation counts as pending.
 */

import * as fs from 'fs';

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'stopped';

export interface PendingTask {
  /** Stable identifier — taskId for TaskCreate/Update, content slice for TodoWrite. */
  id: string;
  /** Short label shown in the block reason (subject for Task*, content for TodoWrite). */
  label: string;
  status: TaskStatus;
  /** ISO timestamp of the latest event that touched this task (create/update). */
  lastUpdatedAt?: string;
}

export interface PendingTasksResult {
  /**
   * Tasks whose latest status is non-terminal, sorted with `in_progress`
   * first then `pending`. Within each status group, insertion order is
   * preserved so the model sees subjects in roughly the order it created
   * them.
   */
  pending: PendingTask[];
  /** All known tasks (terminal + non-terminal). For diagnostic purposes. */
  all: PendingTask[];
  /** Count of tasks in each status — used to render "X of Y complete" style block messages. */
  counts: {
    total: number;
    completed: number;
    pending: number;
    in_progress: number;
    cancelled: number;
    stopped: number;
  };
  /**
   * Latest ISO timestamp of any task event. Callers use this to decide
   * whether the list is stale (e.g. abandoned hours ago) and should be
   * downgraded to a nudge instead of a hard block.
   */
  lastActivityAt?: string;
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'cancelled', 'stopped']);

interface ToolUseBlock {
  type: 'tool_use';
  id?: string;
  name?: string;
  input?: unknown;
}

interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id?: string;
  content?: unknown;
}

type ContentBlock = ToolUseBlock | ToolResultBlock | { type: string };

interface TranscriptRecord {
  type?: string;
  /**
   * SDK transcripts tag subagent (Task tool) records with `isSidechain: true`.
   * Those task lists belong to the subagent, not the main thread, and must
   * not block the parent's stop. Verified against real transcripts at
   * `~/.claude/projects/<project>/<session>.jsonl`.
   */
  isSidechain?: boolean;
  /** ISO timestamp; present on every assistant/user record in the SDK transcript. */
  timestamp?: string;
  message?: {
    role?: string;
    content?: ContentBlock[] | string;
  };
}

const TASK_RESULT_ID_RE = /\bTask\s+#(\d+)\b/i;

const EMPTY_COUNTS = {
  total: 0,
  completed: 0,
  pending: 0,
  in_progress: 0,
  cancelled: 0,
  stopped: 0,
} as const;

function emptyResult(): PendingTasksResult {
  return { pending: [], all: [], counts: { ...EMPTY_COUNTS } };
}

/**
 * Detect pending tasks from the SDK transcript at `transcriptPath`.
 *
 * Fail-soft: any IO/parse error returns `{pending: [], all: []}` — the Stop
 * hook silently degrades to its other signals rather than blocking on a
 * read error.
 */
export function detectPendingTasks(transcriptPath: string | undefined): PendingTasksResult {
  if (!transcriptPath) return emptyResult();
  let raw: string;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return emptyResult();
  }

  // --- Pass 1: collect Task*/TodoWrite tool_use blocks and their assigned IDs.
  // Reconstructed Task* state, keyed by server-assigned numeric id ("1", "2").
  const taskById = new Map<string, PendingTask>();
  // Latest TodoWrite todos array (replace-on-write semantics) + the timestamp
  // of the call that wrote them, used to seed lastUpdatedAt on each entry.
  let latestTodos: Array<{ id?: string; content?: string; status?: string }> | null = null;
  let latestTodosAt: string | undefined;

  // Map each TaskCreate tool_use.id → the subject from input, so we can
  // backfill the label once the tool_result reveals the assigned numeric id.
  const pendingTaskCreates = new Map<string, { subject: string; createdAt?: string }>();

  let lastActivityAt: string | undefined;
  const updateLastActivity = (ts: string | undefined) => {
    if (!ts) return;
    if (!lastActivityAt || ts > lastActivityAt) lastActivityAt = ts;
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec: TranscriptRecord;
    try {
      rec = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }

    // Subagent isolation: SDK transcripts mark Task-tool subagent records
    // with `isSidechain: true`. Their task lists belong to the subagent,
    // not the main thread, so we must skip them — otherwise a parent
    // session that delegated work to a (now-stopped) subagent would block
    // forever on the subagent's leftover task list.
    if (rec.isSidechain === true) continue;

    const msg = rec.message;
    if (!msg || !Array.isArray(msg.content)) continue;

    if (rec.type === 'assistant') {
      for (const block of msg.content) {
        if (!isToolUseBlock(block)) continue;
        const name = block.name ?? '';
        if (
          name !== 'TaskCreate' &&
          name !== 'TaskUpdate' &&
          name !== 'TaskStop' &&
          name !== 'TodoWrite'
        ) {
          continue;
        }
        const id = block.id ?? '';
        const input = (block.input ?? {}) as Record<string, unknown>;
        const ts = rec.timestamp;
        updateLastActivity(ts);

        if (name === 'TaskCreate') {
          const subject = pickString(input.subject, input.description, '').trim();
          if (id) pendingTaskCreates.set(id, { subject, createdAt: ts });
        } else if (name === 'TaskUpdate') {
          const taskId = pickString(input.taskId, '').trim();
          const status = pickString(input.status, '').trim() as TaskStatus;
          if (taskId) {
            const prev = taskById.get(taskId);
            taskById.set(taskId, {
              id: taskId,
              label: prev?.label ?? `task #${taskId}`,
              status: status || prev?.status || 'pending',
              lastUpdatedAt: ts ?? prev?.lastUpdatedAt,
            });
          }
        } else if (name === 'TaskStop') {
          const taskId = pickString(input.taskId, '').trim();
          if (taskId) {
            const prev = taskById.get(taskId);
            taskById.set(taskId, {
              id: taskId,
              label: prev?.label ?? `task #${taskId}`,
              status: 'stopped',
              lastUpdatedAt: ts ?? prev?.lastUpdatedAt,
            });
          }
        } else if (name === 'TodoWrite') {
          const todos = input.todos;
          if (Array.isArray(todos)) {
            latestTodos = todos as Array<{ id?: string; content?: string; status?: string }>;
            latestTodosAt = ts;
          }
        }
      }
    } else if (rec.type === 'user') {
      // Walk tool_results to capture the server-assigned Task IDs from
      // TaskCreate calls, so the subject can attach to the right id.
      for (const block of msg.content) {
        if (!isToolResultBlock(block)) continue;
        const useId = block.tool_use_id ?? '';
        if (!pendingTaskCreates.has(useId)) continue;
        const text = extractText(block.content);
        const m = TASK_RESULT_ID_RE.exec(text);
        if (!m) continue;
        const numericId = m[1];
        const created = pendingTaskCreates.get(useId)!;
        // Initial status for a freshly-created task is "pending" unless a
        // later TaskUpdate has already recorded otherwise.
        const existing = taskById.get(numericId);
        taskById.set(numericId, {
          id: numericId,
          label: created.subject || existing?.label || `task #${numericId}`,
          status: existing?.status ?? 'pending',
          lastUpdatedAt: existing?.lastUpdatedAt ?? created.createdAt,
        });
        pendingTaskCreates.delete(useId);
      }
    }
  }

  // Backfill any TaskCreate calls that never received a parsable result
  // ("Task #N created successfully…"). Without this the subject would be
  // silently lost if the SDK's message format changes upstream.
  let synthCounter = 0;
  for (const [useId, { subject, createdAt }] of pendingTaskCreates.entries()) {
    const synthId = `unresolved:${useId.slice(-8) || synthCounter++}`;
    taskById.set(synthId, {
      id: synthId,
      label: subject || '(unresolved task)',
      status: 'pending',
      lastUpdatedAt: createdAt,
    });
  }

  // --- Build the merged list.
  const all: PendingTask[] = [];
  for (const t of taskById.values()) all.push(t);
  if (latestTodos) {
    for (const t of latestTodos) {
      const status = (t.status as TaskStatus) || 'pending';
      const content = (t.content ?? '').toString();
      all.push({
        id: `todo:${t.id ?? content.slice(0, 40)}`,
        label: content.slice(0, 80) || '(no description)',
        status,
        lastUpdatedAt: latestTodosAt,
      });
    }
  }

  const counts = {
    total: all.length,
    completed: 0,
    pending: 0,
    in_progress: 0,
    cancelled: 0,
    stopped: 0,
  };
  for (const t of all) counts[t.status] = (counts[t.status] ?? 0) + 1;

  // Sort pending so in_progress comes first (most actionable — model was
  // mid-task), then pending. Within each group, preserve insertion order.
  const STATUS_RANK: Record<string, number> = { in_progress: 0, pending: 1 };
  const pending = all
    .filter((t) => !TERMINAL_STATUSES.has(t.status))
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const rankDiff =
        (STATUS_RANK[a.t.status] ?? 9) - (STATUS_RANK[b.t.status] ?? 9);
      return rankDiff !== 0 ? rankDiff : a.i - b.i;
    })
    .map(({ t }) => t);

  return { pending, all, counts, lastActivityAt };
}

/**
 * Coerce an unknown to its string form when it's already a primitive
 * (string/number), else return the next argument as a fallback. Avoids the
 * `[object Object]` footgun on stringly-typed input fields without
 * silently swallowing accidental object payloads.
 */
function pickString(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string') return c;
    if (typeof c === 'number' && Number.isFinite(c)) return String(c);
  }
  return '';
}

function isToolUseBlock(b: ContentBlock): b is ToolUseBlock {
  return (b as ToolUseBlock).type === 'tool_use';
}
function isToolResultBlock(b: ContentBlock): b is ToolResultBlock {
  return (b as ToolResultBlock).type === 'tool_result';
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object' && 'text' in (c as Record<string, unknown>)) {
          const t = (c as { text?: unknown }).text;
          return typeof t === 'string' ? t : '';
        }
        return '';
      })
      .join(' ');
  }
  return '';
}
