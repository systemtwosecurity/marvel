#!/usr/bin/env node
/**
 * MARVEL Hooks Daemon
 *
 * Per-project daemon for low-latency hook invocation.
 * Keyed on CLAUDE_PROJECT_DIR hash — one daemon per project directory.
 *
 * WARNING: CLAUDE_CODE_SESSION_ID is unique per subagent (NOT inherited from
 * parent). Using it as daemon key causes a daemon-per-subagent leak.
 * Only CLAUDE_PROJECT_DIR is stable across all hook invocations.
 *
 * Multi-session aware:
 *   - Tracks Claude sessions in a Set and Codex activity by idle time
 *   - Every session-start runs its own init, so each session_id owns its own
 *     run; a resume or a compaction keeps the session_id and so keeps the run
 *   - session-end finalizes that session's run; eval shutdown + self-termination
 *     only when the last Claude session leaves and Codex is idle
 *   - A session that dies without session-end is released once its owning
 *     Claude Code process is gone; see lib/daemon-reaper.ts
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { handleSessionStart } from './hooks/session-start';
import { handleSessionEnd } from './hooks/session-end';
import { handleCodexHook } from './codex-adapter';
import { clearInjectionCache, resetInjectionState } from './hooks/pre-tool-use';
import { HOOK_HANDLERS, type HookHandler } from './hooks/registry';
import { clearSession } from './lib/agent-registry';
import { clearRunDir } from './lib/resolve-context';
import { shutdownEvalSession, warmupEvalSession } from './lib/agent-evaluator';
import { serialTicker } from './lib/serial-ticker';
import { decideReap, EMPTY_IDLE_SHUTDOWN_MS, REAP_INTERVAL_MS, sessionOwnerFrom } from './lib/daemon-reaper';
import { buildHookContext, generateRequestId, logDebug, logError, logWarn } from './lib/logger';
import { getTempDir, runWithRequestHints } from './lib/paths';
import { peekHookName } from './lib/daemon-request';
import { hintsFromHookInput, recordHookRequest } from './lib/record-context';
import {
  BASH_INSPECTION_FAILURE_REASON,
  preToolUseAsk,
  unreadableInputResponse,
} from './lib/security-llm';
import { settleTelemetry } from './events/emit';
import type { SessionEndHookInput, SessionStartHookInput, SyncHookJSONOutput } from './sdk-types';
import type { HookInputBase } from './types/claude-code-2.1';

// Per-daemon paths derived from daemon_id (project hash).
// Short prefixes ("p-" for files, "mhd-{uid}" for dir) keep the full socket
// path well under the macOS sun_path limit of 104 bytes.
function getSocketPath(daemonId: string): string {
  return path.join(getTempDir(), `p-${daemonId}.sock`);
}

function getPidPath(daemonId: string): string {
  return path.join(getTempDir(), `p-${daemonId}.pid`);
}

interface HookRequest {
  hook: string;
  runtime?: 'codex' | 'claude';
  input_json?: string;
  input: Record<string, unknown>;
  request_id?: string;
  /** Sent by marvel-hook.sh on session-start: the Claude Code process that ran the hook. */
  owner_pid?: unknown;
}

// ── Multi-session tracking ──────────────────────────────────────────
// The daemon is shared by all sessions in a project directory (main sessions,
// peer CLI sessions, subagents). Active session_ids decide when eval shuts
// down: when the last session leaves, or the reaper finds the daemon leaked
// (see lib/daemon-reaper.ts).
const activeSessions = new Set<string>();
const sessionOwners = new Map<string, number>();
let lastRequestAt = Date.now();
// Codex Stop ends a turn. It has no matching SessionEnd registration in
// .codex/hooks.json, so use the existing idle reaper instead of pinning a PID.
let lastCodexAt = 0;
const codexActive = () => Date.now() - lastCodexAt < EMPTY_IDLE_SHUTDOWN_MS;
let terminating = false;
const inFlightRequests = new Set<Promise<void>>();
// The request whose handler is being invoked. handleRequest assigns it
// immediately before the synchronous handler call, so a handler that reads it
// before its first await sees its own request and can exclude it from the
// in-flight drain instead of waiting on itself until the handler timeout.
let currentRequestPromise: Promise<void> | null = null;

// Daemon-only handler map: composes the shared stateless registry with
// state-bearing wrappers (session-start/-end, pre-compact).
// The CLI mounts the same registry without these wrappers — a one-shot
// process can't share state across invocations anyway.
const handlers: Record<string, HookHandler> = {
  ...HOOK_HANDLERS,
  'session-start': async (input: SessionStartHookInput) => {
    const sid = input.session_id;
    if (activeSessions.size === 0) clearInjectionCache();
    if (sid) activeSessions.add(sid);
    const result = await handleSessionStart(input);
    warmupEvalSession();
    return result;
  },
  'session-end': async (input: SessionEndHookInput) => {
    const ownRequest = currentRequestPromise;
    const sid = input.session_id;
    if (sid) await releaseSession(sid, ownRequest, input);
    else if (activeSessions.size === 0) await releaseLastSession(ownRequest, undefined);
    return {};
  },
  'pre-compact': (input: HookInputBase) => {
    resetInjectionState(input.session_id);
    return {};
  },
};

// `ownRequest` is the request running this release, if any: it can't settle
// until the release returns, so awaiting it would self-deadlock.
async function releaseSession(
  sid: string,
  ownRequest: Promise<void> | null,
  endInput?: SessionEndHookInput,
): Promise<void> {
  activeSessions.delete(sid);
  sessionOwners.delete(sid);
  handleSessionEnd(
    endInput ?? {
      session_id: sid,
      hook_event_name: 'SessionEnd',
      reason: 'other',
      transcript_path: '',
      cwd: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
    },
  );
  clearSession(sid);
  clearRunDir(sid);

  if (activeSessions.size > 0) {
    logDebug('session-end: session leaving, daemon stays alive', {
      hookType: 'session-end',
      sessionId: sid,
    });
    return;
  }

  await releaseLastSession(ownRequest, sid);
}

async function releaseLastSession(
  ownRequest: Promise<void> | null,
  sid: string | undefined,
): Promise<void> {
  // Already shutting down (a session that joined during shutdown has now left
  // too): its run is finalized by releaseSession, and the pending timer finishes the job.
  if (terminating || codexActive()) return;
  logDebug('session-end: last session leaving, shutting down', {
    hookType: 'session-end',
    sessionId: sid,
  });
  await terminateDaemon(ownRequest, { abortIfSessionJoins: true });
}

async function terminateDaemon(
  ownRequest: Promise<void> | null,
  { abortIfSessionJoins }: { abortIfSessionJoins: boolean },
): Promise<void> {
  if (terminating) return;
  terminating = true;
  await shutdownEvalSession();
  const otherRequests = [...inFlightRequests].filter((p) => p !== ownRequest);
  if (otherRequests.length > 0) {
    await Promise.allSettled(otherRequests);
  }
  // After the other requests: one still in flight can record an injection of its own.
  await settleTelemetry();
  // The delay lets the last response reach the caller (nc) before the process
  // exits and removes the socket. A session-start can register during it (a
  // `/clear` ends one session and starts the next back to back), so the check
  // runs when the timer fires, not before it is armed.
  setTimeout(() => {
    if (abortIfSessionJoins && (activeSessions.size > 0 || codexActive() || inFlightRequests.size > 0)) {
      logDebug('shutdown aborted: a session registered while shutting down', {
        hookType: 'daemon',
      });
      terminating = false;
      warmupEvalSession();
      return;
    }
    process.kill(process.pid, 'SIGTERM');
  }, 500);
}

async function reapLeakedSessions(): Promise<void> {
  if (terminating) return;
  const decision = decideReap({
    projectDir: process.env.CLAUDE_PROJECT_DIR,
    sessionOwners,
    activeSessionCount: activeSessions.size,
    lastRequestAt,
    now: Date.now(),
  });
  if (decision.kind === 'shutdown') {
    logDebug(`reaper: shutting down (${decision.reason})`, { hookType: 'daemon' });
    // A removed project dir has no session left to serve, so nothing aborts it.
    await terminateDaemon(null, { abortIfSessionJoins: decision.reason === 'idle' });
    return;
  }
  if (decision.kind === 'release') {
    for (const sessionId of decision.sessionIds) {
      if (terminating) break;
      logDebug('reaper: releasing session whose Claude Code process exited', {
        hookType: 'daemon',
        sessionId,
      });
      await releaseSession(sessionId, null);
    }
  }
}

/** Never rejects: the request's own tracked promise adopts it. */
async function answerRequest(
  socket: net.Socket,
  line: string,
  requestPromise: Promise<void>,
): Promise<void> {
  try {
    const response = await handleRequest(line, requestPromise);
    socket.write(response + '\n');
    // Close connection after responding so nc reads the response
    // Each hook invocation opens a new connection
    socket.end();
  } catch {
    // Ensure socket closes even on handler failure
    socket.end();
  } finally {
    inFlightRequests.delete(requestPromise);
    if (currentRequestPromise === requestPromise) {
      currentRequestPromise = null;
    }
  }
}

async function handleRequest(data: string, self: Promise<void>): Promise<string> {
  const fallbackRequestId = generateRequestId();
  let request: HookRequest | null = null;

  try {
    request = JSON.parse(data) as HookRequest;
  } catch {
    logWarn('Failed to parse daemon request JSON', {
      requestId: fallbackRequestId,
    });
    return JSON.stringify(unreadableInputResponse(peekHookName(data)));
  }

  const requestId = request?.request_id || fallbackRequestId;
  if (!request?.hook || typeof request.hook !== 'string') {
    logWarn('Daemon request missing hook type', { requestId });
    return JSON.stringify({});
  }

  // The native client quotes stdin to keep multiline and truncated payloads
  // inside a single frame. Legacy nc callers still supply the input object.
  if (typeof request.input_json === 'string') {
    try {
      request.input = JSON.parse(request.input_json.trim() || '{}') as Record<string, unknown>;
    } catch {
      return JSON.stringify(unreadableInputResponse(request.hook));
    }
  }
  const input = request.input && typeof request.input === 'object' ? request.input : {};
  const codex = request.runtime === 'codex';
  lastRequestAt = Date.now();
  if (codex) lastCodexAt = lastRequestAt;

  const owner = codex ? undefined : sessionOwnerFrom(request.hook, request.owner_pid, input);
  if (owner) sessionOwners.set(owner.sessionId, owner.pid);

  // Propagate session_id and cwd from hook input via AsyncLocalStorage.
  // Both are bound to this request's async context inside the
  // `runWithRequestHints` frame below, so concurrent daemon requests each
  // see their own values — no cross-request clobber even when handlers
  // await downstream work.
  const inputSessionId = typeof input.session_id === 'string' ? input.session_id : undefined;

  const inputCwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : undefined;

  const context = buildHookContext(request.hook, input, { requestId });

  const hook = request.hook;
  const handler = codex ? () => handleCodexHook(hook, input) : handlers[hook];
  if (!handler) {
    logWarn(`Unknown hook type: ${request.hook}`, context);
    return JSON.stringify({});
  }

  // Per-hook timeout: security hooks (pre-tool-use, permission-request) need
  // longer because they run agent evaluations (CLI spawn + Haiku inference).
  //
  // Timeout chain (each layer must fire before its parent):
  //   evaluation_timeout_ms (15s, config.json) — evaluator returns fail-ask
  //     (covers init + evaluate; cold-start init counts against this budget)
  //   < HANDLER_TIMEOUT_MS_SECURITY (20s) — daemon returns fail-ask
  //   < nc -w 25 (marvel-hook.sh) — shell falls back to direct execution
  //   < Claude Bash PreToolUse timeout (60s) — covers the whole wrapper
  //
  // This ordering ensures the innermost layer produces a proper fail-safe
  // response rather than an outer layer returning {} (silent passthrough).
  //
  // format-lint gets the longer timeout too: it awaits its format and lint
  // commands, which the default could cut off. Its own budget
  // (FORMAT_LINT_BUDGET_MS) is shorter than this, so its commands are killed
  // and it answers with what it has before this timeout answers {}.
  const HANDLER_TIMEOUT_MS_DEFAULT = 9000;
  const HANDLER_TIMEOUT_MS_SECURITY = 20000;
  const SECURITY_HOOKS = new Set(['pre-tool-use', 'permission-request']);
  const isSecurity = SECURITY_HOOKS.has(request.hook);
  // Codex allows 60 s on these events, including multi-file apply_patch formatting.
  const longCodexHook = codex && (hook === 'post-tool-use' || hook === 'session-start');
  const handlerTimeoutMs = longCodexHook
    ? 50_000
    : isSecurity || hook === 'format-lint' ? HANDLER_TIMEOUT_MS_SECURITY : HANDLER_TIMEOUT_MS_DEFAULT;

  const startTime = Date.now();
  // The entire handler invocation runs inside the async-store frame so any
  // awaited work (Promise.race, nested promises, setTimeout callbacks) sees
  // the same hints. AsyncLocalStorage propagates through await boundaries.
  const hints = { ...hintsFromHookInput(request.hook, requestId, input, 'daemon'), cwd: inputCwd, sessionId: inputSessionId };
  return runWithRequestHints({ ...hints, runtime: codex ? 'codex' : 'claude' }, async () => {
    let timedOut = false;
    try {
      logDebug('Daemon handling hook request', context);
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      currentRequestPromise = self;
      const output = await Promise.race([
        Promise.resolve(handler(input)).then((result) => {
          clearTimeout(timeoutId);
          return result;
        }),
        new Promise<SyncHookJSONOutput>((resolve) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            logError(
              `Handler timeout after ${handlerTimeoutMs}ms`,
              new Error('handler timeout'),
              context,
            );
            // Security hooks: return fail-ask instead of passthrough ({})
            // so the user is prompted rather than silently allowing the command.
            if (request.hook === 'pre-tool-use') {
              resolve(preToolUseAsk('Security evaluation timed out — user confirmation required'));
            } else if (request.hook === 'permission-request') {
              // PermissionRequest "ask user" = return {} (no decision).
              // Claude Code treats missing decision as "ask the user".
              resolve({});
            } else {
              resolve({});
            }
          }, handlerTimeoutMs);
        }),
      ]);
      const durationMs = Date.now() - startTime;
      logDebug('Daemon handled hook request', { ...context, durationMs });
      recordHookRequest({ durationMs, outcome: timedOut ? 'timeout' : 'ok' });
      return JSON.stringify(output || {});
    } catch (error) {
      const durationMs = Date.now() - startTime;
      recordHookRequest({ durationMs, outcome: 'error' });
      logError('Hook handler failed in daemon', error, {
        ...context,
        durationMs,
      });
      return JSON.stringify(
        hook === 'pre-tool-use' && input.tool_name === 'Bash'
          ? preToolUseAsk(BASH_INSPECTION_FAILURE_REASON)
          : {},
      );
    }
  });
}

function startDaemon(daemonId: string): void {
  const socketPath = getSocketPath(daemonId);
  const pidPath = getPidPath(daemonId);

  // Guard: verify socket path fits within macOS sun_path (104 bytes incl. null)
  if (socketPath.length > 103) {
    logError(
      `Socket path too long (${socketPath.length} chars, max 103): ${socketPath}`,
      new Error('Socket path exceeds macOS sun_path limit'),
      { hookType: 'daemon', daemonId },
    );
    process.exit(1);
  }

  // Single-daemon-per-project guard. Concurrent shell sessions racing to
  // start a daemon would otherwise leave duplicate processes running for
  // the same daemonId — each holding a warm pipe-cli session, multiplying
  // memory and warmup cost. If the pid file points at a live process,
  // exit cleanly; the existing daemon will service this socket too.
  if (fs.existsSync(pidPath)) {
    try {
      const existingPid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
      if (Number.isFinite(existingPid) && existingPid > 0 && existingPid !== process.pid) {
        try {
          process.kill(existingPid, 0); // signal 0 = liveness check
          logDebug(`Another daemon is already running (pid=${existingPid}); exiting`, {
            hookType: 'daemon',
            daemonId,
          });
          process.exit(0);
        } catch {
          // Stale pid file — owning process is dead. Fall through and reclaim.
          logDebug(`Reclaiming stale pid file (dead pid=${existingPid})`, {
            hookType: 'daemon',
            daemonId,
          });
        }
      }
    } catch {
      // Unreadable pid file — treat as stale and continue.
    }
  }

  // Remove stale socket if exists
  if (fs.existsSync(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      logDebug('Failed to remove stale socket', {
        hookType: 'daemon',
        daemonId,
        filePath: socketPath,
      });
    }
  }

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let buffer = '';
    let dispatched = false;
    socket.setEncoding('utf8');
    // A client can close between negotiation and its request.
    socket.on('end', () => {
      if (!dispatched) socket.end();
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString();

      // Newline-delimited JSON protocol
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line === '{"hook":"marvel-client-v1"}') {
          socket.write('v1\n');
          continue;
        }
        if (line.trim()) {
          dispatched = true;
          // Created before handleRequest runs so the request can identify
          // itself (see currentRequestPromise).
          const { promise: requestPromise, resolve: settle } = Promise.withResolvers<void>();
          inFlightRequests.add(requestPromise);
          settle(answerRequest(socket, line, requestPromise));
        }
      }
    });

    socket.on('error', () => {
      // Client disconnected, ignore
    });
  });

  server.listen(socketPath, () => {
    fs.writeFileSync(pidPath, process.pid.toString(), { mode: 0o600 });
    fs.chmodSync(socketPath, 0o600);
    logDebug('Daemon listening', {
      daemonId,
      hookType: 'daemon',
    });
    // Pre-spawn the eval session at daemon startup so the first permission
    // request doesn't pay cold-start spawn latency. session-start also calls
    // this, but only fires once per Claude Code session — when the daemon
    // restarts mid-session (crash, manual restart) session-start never fires
    // again, leaving the next eval to pay full cold-start.
    warmupEvalSession();
    const reapTick = serialTicker(reapLeakedSessions, (error) => {
      logError('reaper tick failed', error, { hookType: 'daemon' });
    });
    setInterval(reapTick, REAP_INTERVAL_MS).unref();
  });

  server.on('error', (err) => {
    logError('Daemon server error', err, { daemonId, hookType: 'daemon' });
    process.exit(1);
  });

  // Graceful shutdown
  const shutdown = () => {
    server.close();
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    } catch {
      logDebug('Failed to clean up daemon files during shutdown', {
        hookType: 'daemon',
        daemonId,
      });
    }
    logDebug('Daemon shutdown complete', { daemonId, hookType: 'daemon' });
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

function stopDaemon(daemonId: string): void {
  const pidPath = getPidPath(daemonId);
  const socketPath = getSocketPath(daemonId);

  if (fs.existsSync(pidPath)) {
    try {
      const pid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
      process.kill(pid, 'SIGTERM');
    } catch {
      logDebug('Failed to kill daemon process (may already be dead)', {
        hookType: 'daemon',
        daemonId,
        filePath: pidPath,
      });
    }
    try {
      fs.unlinkSync(pidPath);
    } catch {
      logDebug('Failed to remove pid file', {
        hookType: 'daemon',
        daemonId,
        filePath: pidPath,
      });
    }
  }

  if (fs.existsSync(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      logDebug('Failed to remove socket file', {
        hookType: 'daemon',
        daemonId,
        filePath: socketPath,
      });
    }
  }
}

function statusDaemon(daemonId: string): void {
  const pidPath = getPidPath(daemonId);
  const socketPath = getSocketPath(daemonId);

  if (!fs.existsSync(pidPath)) {
    console.log(`[marvel-daemon] Not running for daemon ${daemonId}`);
    process.exit(1);
  }

  const pid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);

  try {
    process.kill(pid, 0); // Check if process exists
    console.log(`[marvel-daemon] Running (pid: ${pid}, daemon: ${daemonId})`);
    console.log(`[marvel-daemon] Socket: ${socketPath}`);
  } catch {
    console.log(`[marvel-daemon] Stale PID file for daemon ${daemonId}`);
    fs.unlinkSync(pidPath);
    process.exit(1);
  }
}

// CLI
const command = process.argv[2];
const daemonId = process.argv[3];

if (!daemonId && command !== 'cleanup') {
  console.error('Usage: daemon.cjs <start|stop|status> <daemon_id>');
  console.error('       daemon.cjs cleanup');
  process.exit(1);
}

switch (command) {
  case 'start':
    startDaemon(daemonId);
    break;
  case 'stop':
    stopDaemon(daemonId);
    break;
  case 'status':
    statusDaemon(daemonId);
    break;
  case 'cleanup': {
    // Clean up all stale daemons from secure temp dir (current + legacy naming)
    const tempDir = getTempDir();
    const files = fs
      .readdirSync(tempDir)
      .filter((f) => f.startsWith('p-') || f.startsWith('mhd-') || f.startsWith('marvel-hooks-'));
    let cleanedCount = 0;
    for (const file of files) {
      try {
        fs.unlinkSync(path.join(tempDir, file));
        cleanedCount++;
      } catch {
        logDebug('Failed to clean up file during cleanup', {
          hookType: 'daemon',
          filePath: path.join(tempDir, file),
        });
      }
    }
    console.log(`[marvel-daemon] Cleaned up ${cleanedCount}/${files.length} files`);
    break;
  }
  default:
    console.error('Usage: daemon.cjs <start|stop|status|cleanup> [daemon_id]');
    process.exit(1);
}
