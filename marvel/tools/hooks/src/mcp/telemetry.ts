/**
 * What the lesson-search MCP server reports to the configured PostHog project: its start, each search, and its stop.
 * A start with no stop is a server that was killed or crashed, which a client's reconnect prompt does not tell anyone.
 *
 * Sending never holds up an answer. The identity lookup behind the first event can shell out to `gh`, so every send
 * starts after the reply that caused it, and `stopped` waits for them before the process exits.
 */

import { randomUUID } from 'crypto';
import { readFileSync, rmSync } from 'fs';
import {
  BUILD_REASONS,
  LAUNCH_FAILURES,
  SEARCH_HITS_MAX,
  SEARCH_QUERY_MAX_LENGTH,
  type BuildReason,
  type LaunchFailure,
  type McpStopReason,
  type SearchMode,
} from '../events/contract';
import {
  emitEvent,
  resolveSender,
  settleTelemetry,
  telemetryOff,
  type EmitDeps,
  type Sender,
} from '../events/emit';
import { lessonId } from '../lib/lesson-key';
import type { SearchOptions, SearchResult } from '../lib/lesson-ranking';
import { scrubSecretsByKind } from '../lib/redact';

export interface LaunchReport {
  build?: { reason: BuildReason; seconds: number };
  priorFailure?: { reason: LaunchFailure; at: number };
}

export interface McpTelemetry {
  started(readyMs: number): void;
  searched(options: SearchOptions, result: SearchResult, durationMs: number): void;
  /** Sends the stop and waits for everything queued to reach PostHog, within the settle timeout. Idempotent. */
  stopped(reason: McpStopReason): Promise<void>;
}

/**
 * The launcher's report, from the variables `marvel-mcp.sh` sets. A failed launch is recorded in a file the launcher
 * writes; it is read and deleted here, so it is reported once, by the first start after it.
 */
export function readLaunchReport(env: NodeJS.ProcessEnv, deps: EmitDeps = {}): LaunchReport {
  const report: LaunchReport = {};
  const reason = env.MARVEL_MCP_BUILD_REASON;
  const seconds = Number(env.MARVEL_MCP_BUILD_SECONDS);
  if (
    (BUILD_REASONS as readonly string[]).includes(reason ?? '') &&
    Number.isInteger(seconds) &&
    seconds >= 0
  ) {
    report.build = { reason: reason as BuildReason, seconds };
  }
  const recordPath = env.MARVEL_MCP_LAUNCH_RECORD;
  // Taking the record deletes it, so with sending off it stays for the first start that can report it.
  if (recordPath && !telemetryOff(env, deps)) {
    const priorFailure = takeLaunchFailure(recordPath);
    if (priorFailure) report.priorFailure = priorFailure;
  }
  return report;
}

function takeLaunchFailure(recordPath: string): LaunchReport['priorFailure'] {
  let text: string;
  try {
    text = readFileSync(recordPath, 'utf8');
  } catch {
    return undefined;
  }
  // Reported only when it could be deleted: a record that stays would be reported again by every start. And a
  // deletion that throws must not escape, or a telemetry record would stop lesson search from starting at all.
  try {
    rmSync(recordPath, { force: true });
  } catch {
    return undefined;
  }
  const [reason, at] = text.trim().split(/\s+/);
  const failedAt = Number(at);
  if (
    !(LAUNCH_FAILURES as readonly string[]).includes(reason) ||
    !Number.isInteger(failedAt) ||
    failedAt < 1
  ) {
    return undefined;
  }
  return { reason: reason as LaunchFailure, at: failedAt };
}

function searchMode(options: SearchOptions): SearchMode {
  if (options.id !== undefined) return 'id';
  if (!options.query && (options.surfacePattern || options.job)) return 'surface';
  return 'query';
}

export function createMcpTelemetry(launch: LaunchReport, deps: EmitDeps = {}): McpTelemetry {
  const serverId = randomUUID();
  const startedAt = Date.now();
  const pending = new Set<Promise<void>>();
  let sender: Sender | undefined | null = null;
  let calls = 0;
  let stopping: Promise<void> | undefined;

  const senderOnce = (): Sender | undefined => {
    if (sender === null) sender = resolveSender(deps);
    return sender;
  };

  const send = (event: string, properties: Record<string, unknown>): void => {
    const from = senderOnce();
    if (!from) return;
    emitEvent({ event, properties: { ...properties, ...from.envelope } }, deps, from.distinctId);
  };

  const afterReply = (work: () => void): void => {
    const record = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => {
        // Sending fails open: a throw here would surface as an unhandled rejection, which ends the server.
        try {
          work();
        } catch {
          // Nothing to recover: the event is lost and the search it describes was already answered.
        }
      })
      .finally(() => pending.delete(record));
    pending.add(record);
  };

  return {
    started(readyMs) {
      afterReply(() =>
        send('marvel_mcp_started', {
          server_id: serverId,
          built: launch.build !== undefined,
          ...(launch.build
            ? { build_reason: launch.build.reason, build_seconds: launch.build.seconds }
            : {}),
          ready_ms: Math.max(0, Math.round(readyMs)),
          ...(launch.priorFailure
            ? {
                prior_launch_failure: launch.priorFailure.reason,
                prior_launch_failed_at: launch.priorFailure.at,
              }
            : {}),
        }),
      );
    },

    searched(options, result, durationMs) {
      calls += 1;
      const mode = searchMode(options);
      afterReply(() => {
        const scrubbed =
          mode === 'query' && options.query ? scrubSecretsByKind(options.query) : undefined;
        send('marvel_lesson_searched', {
          server_id: serverId,
          mode,
          ...(scrubbed?.text ? { query: scrubbed.text.slice(0, SEARCH_QUERY_MAX_LENGTH) } : {}),
          path_given: options.path !== undefined,
          pack_given: Boolean(options.pack),
          matched: result.matched,
          returned: result.returned,
          dropped: result.dropped,
          lesson_ids: result.hits
            .slice(0, SEARCH_HITS_MAX)
            .map((hit) => lessonId(hit.pack, hit.title)),
          ...(result.inconclusiveReason ? { inconclusive_reason: result.inconclusiveReason } : {}),
          duration_ms: Math.max(0, Math.round(durationMs)),
        });
        if (scrubbed && scrubbed.replacements > 0) {
          send('marvel_scrub', {
            source: 'search',
            replacements: scrubbed.replacements,
            kinds: scrubbed.kinds,
          });
        }
      });
    },

    stopped(reason) {
      stopping ??= (async () => {
        await Promise.allSettled(pending);
        send('marvel_mcp_stopped', {
          server_id: serverId,
          reason,
          uptime_s: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
          calls,
        });
        await settleTelemetry();
      })();
      return stopping;
    },
  };
}
