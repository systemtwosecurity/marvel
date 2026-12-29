/**
 * Leak guard for the long-lived hooks daemon.
 *
 * The daemon's only planned exit is the last `session-end`, and Claude Code
 * skips that hook whenever a session dies instead of exiting: a closed
 * terminal, a crash, a `kill`, or a worktree deleted under a running session.
 * Without this guard, each skipped `session-end` would leave a daemon and its
 * warm eval child running with nothing to stop them, so the daemon polls
 * `decideReap` to catch those cases itself.
 */

import * as fs from 'fs';

// MARVEL_DAEMON_REAP_INTERVAL_MS exists so daemon-lifecycle.spec.ts can drive
// real reaper ticks in seconds; nothing else sets it.
export const REAP_INTERVAL_MS = Number(process.env.MARVEL_DAEMON_REAP_INTERVAL_MS) || 60_000;
// Only an empty daemon idles out. Any hook revives a missing daemon, so the
// cost of exiting is one cold start, while a daemon with registered sessions
// stays up for as long as those sessions' owners are alive.
export const EMPTY_IDLE_SHUTDOWN_MS = 30 * 60_000;

export interface ReapState {
  projectDir: string | undefined;
  /** session_id -> pid of the Claude Code process that registered it. */
  sessionOwners: ReadonlyMap<string, number>;
  activeSessionCount: number;
  lastRequestAt: number;
  now: number;
}

export type ReapDecision =
  | { kind: 'shutdown'; reason: 'project-dir-removed' | 'idle' }
  | { kind: 'release'; sessionIds: string[] }
  | { kind: 'none' };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to another user, so it is alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The owner a daemon request registers, if any. Every session-start registers,
 * a `compact` one included: after a daemon restart, compaction is the first
 * session-start the new daemon sees for a live session.
 */
export function sessionOwnerFrom(
  hook: string,
  ownerPid: unknown,
  input: Record<string, unknown>,
): { sessionId: string; pid: number } | undefined {
  if (hook !== 'session-start') return undefined;
  if (typeof input.session_id !== 'string' || !input.session_id) return undefined;
  if (typeof ownerPid !== 'number' || !Number.isInteger(ownerPid) || ownerPid <= 1) return undefined;
  return { sessionId: input.session_id, pid: ownerPid };
}

export function decideReap(state: ReapState): ReapDecision {
  if (state.projectDir && !fs.existsSync(state.projectDir)) {
    return { kind: 'shutdown', reason: 'project-dir-removed' };
  }

  const orphaned = [...state.sessionOwners]
    .filter(([, pid]) => !isProcessAlive(pid))
    .map(([sessionId]) => sessionId);
  if (orphaned.length > 0) {
    return { kind: 'release', sessionIds: orphaned };
  }

  if (state.activeSessionCount === 0 && state.now - state.lastRequestAt >= EMPTY_IDLE_SHUTDOWN_MS) {
    return { kind: 'shutdown', reason: 'idle' };
  }

  return { kind: 'none' };
}
