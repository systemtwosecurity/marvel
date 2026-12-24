import * as fs from 'fs';
import * as path from 'path';
import { findGitDirs, readHead } from './git-files';
import { findRunDir, getRequestHints, type RequestHints } from './paths';

/**
 * Who and where a run record came from. Every session's subagents share the parent's session id and its daemon, so
 * without these fields a run's records are one stream nobody can attribute to an agent or a worktree.
 */
export interface RecordContext {
  /** Absent for the main session. */
  agent_id?: string;
  agent_type?: string;
  hook?: string;
  request_id?: string;
  tool_use_id?: string;
  permission_mode?: string;
  via?: 'daemon' | 'cli';
  cwd?: string;
  /** The checkout the request came from: a subagent's own worktree, when it has one. */
  worktree?: string;
  branch?: string;
  /** Short commit HEAD pointed at when the record was written. */
  head?: string;
}

const SHORT_SHA_LENGTH = 12;
const HOOK_REQUESTS_FILE = 'hook-requests.jsonl';

/** The hints a hook request carries, read from Claude Code's hook input. */
export function hintsFromHookInput(
  hook: string,
  requestId: string | undefined,
  payload: unknown,
  via: 'daemon' | 'cli',
): RequestHints {
  // A hook can receive an empty or cut-off payload; the handler decides what that means, so this must not throw.
  const input: Record<string, unknown> = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  return {
    cwd: text(input.cwd),
    sessionId: text(input.session_id),
    agentId: text(input.agent_id),
    agentType: text(input.agent_type),
    hook,
    requestId,
    toolName: text(input.tool_name),
    toolUseId: text(input.tool_use_id),
    permissionMode: text(input.permission_mode),
    via,
  };
}

/** The fields to put on a run record. The git facts come from the repository's files, so this starts no process. */
export function recordContext(): RecordContext {
  const hints = getRequestHints();
  const context: RecordContext = {
    agent_id: hints.agentId,
    agent_type: hints.agentType,
    hook: hints.hook,
    request_id: hints.requestId,
    tool_use_id: hints.toolUseId,
    permission_mode: hints.permissionMode,
    via: hints.via,
    cwd: hints.cwd,
  };
  const dirs = hints.cwd ? findGitDirs(hints.cwd) : null;
  if (dirs) {
    const head = readHead(dirs);
    context.worktree = dirs.workTree;
    context.branch = head?.branch ?? undefined;
    context.head = head?.sha?.slice(0, SHORT_SHA_LENGTH);
  }
  return withoutEmpty(context);
}

export interface HookRequestOutcome {
  durationMs: number;
  outcome: 'ok' | 'timeout' | 'error';
}

/**
 * One line per handled hook request in the session's run folder: which hook, for which agent and tool, in which
 * worktree, how long it took and how it ended. Best effort: a run folder that cannot be written changes nothing.
 */
export function recordHookRequest({ durationMs, outcome }: HookRequestOutcome): void {
  const hints = getRequestHints();
  const runDir = hints.sessionId ? findRunDir(hints.sessionId) : null;
  if (!runDir) return;
  const record = {
    timestamp: new Date().toISOString(),
    ...recordContext(),
    tool: hints.toolName,
    duration_ms: durationMs,
    outcome,
  };
  try {
    fs.appendFileSync(
      path.join(runDir, HOOK_REQUESTS_FILE),
      `${JSON.stringify(withoutEmpty(record))}\n`,
    );
  } catch {
    // The request record is diagnostics only.
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function withoutEmpty<T extends object>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
}
