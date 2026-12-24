/**
 * Evaluation Pipe Client
 *
 * Owns ONE persistent `claude -p --input-format stream-json --output-format
 * stream-json` subprocess and exchanges NDJSON over its stdin/stdout. Each
 * `evaluate()` writes a single user-message line and awaits the matching
 * `{type:"result"}` envelope. The same process is reused across the daemon's
 * lifetime, so the Anthropic prompt cache hits on every turn after the first.
 *
 * Why pipes instead of `--sdk-url ws://127.0.0.1:N`:
 *   CLI 2.1.x rejects loopback `--sdk-url` with "not an approved Anthropic
 *   endpoint" (verified on 2.1.122). Plain stream-json over stdin/stdout
 *   accepts multi-turn — verified by sending two user messages and reading
 *   two `result` envelopes from a single process.
 *
 * Concurrency: the CLI processes one in-flight user message at a time per
 * session. Callers MUST serialize evaluations (the `withEvalLock` in
 * agent-evaluator.ts already does this).
 *
 * Failure mode: any spawn failure / process death / parse failure / timeout
 * rejects the in-flight evaluate() and marks the session dead. The caller
 * (agent-evaluator.ts) will create a fresh session on the next evaluate().
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'os';
import type { AgentSecurityDecision } from './evaluation-schemas';
import { isValidSecurityDecision } from './evaluation-schemas';
import { logDebug, logWarn } from './logger';
import { MARVEL_RECURSION_TOKEN } from './recursion-token';

/**
 * Persistent evaluation session — transport-agnostic interface.
 *
 * Implemented by both the (now-unused) WS server and the pipe client. Tests
 * inject stubs that satisfy this contract without spawning a CLI.
 */
/**
 * Structured prompt passed to `evaluate()`. The two halves let SDK-backed
 * clients place a cache_control:ephemeral marker on the static rubric so
 * everything up to (but not including) `dynamicBody` is cached. The pipe
 * client just concatenates them — caching is a no-op there.
 *
 * `prompt: string` is also accepted for back-compat (legacy callers).
 */
export interface EvalPrompt {
  /** Static, identical across calls of the same kind. Cached. */
  staticRubric: string;
  /** Per-call payload (command + description). Never cached. */
  dynamicBody: string;
}

export interface IEvalSession {
  /**
   * Spawn the CLI and prepare for evaluations. Returns 0 (no port; kept for
   * compatibility with the legacy WS interface).
   */
  start(): Promise<number>;
  evaluate(
    prompt: string | EvalPrompt,
    jsonSchema: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<EvalSessionResult>;
  close(): void;
  /** Settles once the work close() ended has wound down; never rejects. */
  whenClosed(): Promise<void>;
  readonly isAlive: boolean;
  readonly port: number;
  readonly totalCostUsd: number;
  readonly sessionId: string;
}

export interface EvalSessionResult {
  decision: AgentSecurityDecision;
  costUsd: number; // delta for this evaluation
  durationMs: number;
  numTurns: number; // delta for this evaluation
  /**
   * Token-usage detail for this evaluation. Populated by clients that have
   * access to the API response (currently `EvalSdkClient`). The legacy pipe
   * client doesn't surface this — leaving it undefined is fine; the logger
   * defaults to zero.
   *
   * The cache fields are the load-bearing ones: cacheReadTokens > 0 on the
   * second+ evaluation in a session is what we use to confirm the prompt
   * cache is hitting.
   */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  };
  /** Resolved model id from the API (e.g. `claude-haiku-4-5-…`). */
  model?: string;
}

interface NdjsonMessage {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
  session_id?: string;
}

interface PendingEvaluation {
  resolve: (result: EvalSessionResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  startTime: number;
  prevCostUsd: number;
  prevNumTurns: number;
}

export interface EvalPipeClientOptions {
  model: string;
  /**
   * Custom system prompt that fully replaces the default. Setting this
   * suppresses CLAUDE.md auto-discovery and dynamic system-prompt sections,
   * keeping the prompt small enough to avoid "Prompt is too long" 400s.
   */
  systemPrompt: string;
  /** Idle close timeout — closes the session if no evaluation in this long. */
  idleTimeoutMs: number;
}

/**
 * Spawn helper indirection so tests can inject a stub child without launching
 * the real Claude CLI. The default uses the real `claude` binary on PATH.
 */
export type SpawnFn = (
  command: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
) => ChildProcess;

const defaultSpawn: SpawnFn = (cmd, args, opts) => spawn(cmd, args, opts);

let spawnImpl: SpawnFn = defaultSpawn;

/** Test seam: replace the spawn function. Returns the previous one. */
export function _setSpawnImpl(next: SpawnFn): SpawnFn {
  const prev = spawnImpl;
  spawnImpl = next;
  return prev;
}

export class EvalPipeClient implements IEvalSession {
  private cliProcess: ChildProcess | null = null;
  private _alive = false;
  private _sessionId = '';
  private cumulativeCostUsd = 0;
  private cumulativeNumTurns = 0;
  private buffer = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private pendingEvaluation: PendingEvaluation | null = null;

  constructor(private readonly options: EvalPipeClientOptions) {}

  get isAlive(): boolean {
    return this._alive;
  }

  /** Pipes have no listening port — kept on the interface for compat. */
  get port(): number {
    return 0;
  }

  get totalCostUsd(): number {
    return this.cumulativeCostUsd;
  }

  get sessionId(): string {
    return this._sessionId;
  }

  start(): Promise<number> {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      this.options.model,
      '--no-session-persistence',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      'Read',
      '--allowedTools',
      'Grep',
      '--allowedTools',
      'Glob',
      // Suppress all MCP servers. Without this, the user's globally-configured
      // MCP servers load, and enough tool schemas overflow the context window
      // and surface as a 400 "Prompt is too long" on the first eval.
      '--strict-mcp-config',
      // Drop skill/slash-command system-prompt sections: a security evaluation
      // doesn't need them, and their size grows with every installed skill.
      '--disable-slash-commands',
      // Override the default system prompt completely. This also suppresses
      // CLAUDE.md auto-discovery (per --bare's docs: "Explicitly provide
      // context via: --system-prompt[-file]").
      // Note: --exclude-dynamic-system-prompt-sections is intentionally NOT
      // set — the CLI ignores it whenever --system-prompt is present.
      '--system-prompt',
      this.options.systemPrompt,
    ];

    // --resume is intentionally NOT passed: it requires a persisted session
    // on disk, which --no-session-persistence prevents. Our prompt-cache
    // strategy is "keep the same subprocess alive across evals" (see
    // multi-turn test in eval-pipe-client.spec), not session resumption.

    let proc: ChildProcess;
    try {
      proc = spawnImpl('claude', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        // cwd=tmpdir + CLAUDE_PROJECT_DIR="" — defends against CLAUDE.md
        // auto-discovery in case --system-prompt isn't enough.
        cwd: os.tmpdir(),
        env: {
          ...process.env,
          MARVEL_SECURITY_EVAL: MARVEL_RECURSION_TOKEN,
          CLAUDE_PROJECT_DIR: '',
          // Allow nested claude invocation (would otherwise refuse).
          CLAUDECODE: undefined,
          MAX_THINKING_TOKENS: undefined,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to spawn claude CLI: ${msg}`, { cause: err });
    }

    this.cliProcess = proc;
    this._alive = true;
    this.buffer = '';

    proc.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdout(String(chunk));
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = String(chunk).trim();
      if (text) logDebug(`[pipe-cli stderr] ${text.slice(0, 500)}`);
    });

    proc.on('error', (err) => {
      logWarn(`[pipe-cli] process error: ${err.message}`);
      this.failPending(new Error(`CLI process error: ${err.message}`));
      this._alive = false;
    });

    proc.on('exit', (code, signal) => {
      logDebug(`[pipe-cli] exit code=${code} signal=${signal ?? 'none'}`);
      this._alive = false;
      this.failPending(new Error(`CLI exited (code=${code}, signal=${signal ?? 'none'})`));
      this.cliProcess = null;
    });

    return Promise.resolve(0);
  }

  async evaluate(
    prompt: string | EvalPrompt,
    _jsonSchema: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<EvalSessionResult> {
    // Single in-flight only. The caller (agent-evaluator.withEvalLock)
    // already enforces this; the runtime check is belt-and-suspenders.
    if (this.pendingEvaluation) {
      throw new Error('Concurrent evaluations not supported on one pipe session');
    }
    if (!this._alive || !this.cliProcess?.stdin?.writable) {
      throw new Error('Pipe session not alive');
    }

    // Pipe path doesn't have access to cache_control markers (stream-json
    // is a single text channel). Just concatenate static + dynamic.
    const promptText =
      typeof prompt === 'string' ? prompt : `${prompt.staticRubric}${prompt.dynamicBody}`;

    this.resetIdleTimer();

    return new Promise<EvalSessionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingEvaluation) {
          this.pendingEvaluation = null;
          // A late result from the timed-out prompt would otherwise resolve
          // the next evaluate() with a decision for a different command.
          this.close();
          reject(new Error(`Evaluation timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      // Don't pin the event loop on this timer.
      if (timer.unref) timer.unref();

      this.pendingEvaluation = {
        resolve,
        reject,
        timer,
        startTime: Date.now(),
        prevCostUsd: this.cumulativeCostUsd,
        prevNumTurns: this.cumulativeNumTurns,
      };

      // stream-json input format: each message must be the API-style
      // `{role, content}` shape inside a `{type:"user", message}` envelope.
      // (Same shape the WS path uses; flat strings are rejected.)
      const line = JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: promptText }],
        },
      });
      try {
        this.cliProcess!.stdin!.write(line + '\n');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        clearTimeout(timer);
        this.pendingEvaluation = null;
        reject(new Error(`Failed to write to CLI stdin: ${msg}`));
      }
    });
  }

  /** close() sends the CLI child SIGTERM and does not wait for it to exit; this client does not track that exit. */
  whenClosed(): Promise<void> {
    return Promise.resolve();
  }

  close(): void {
    this._alive = false;

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    this.failPending(new Error('Session closing'));

    if (this.cliProcess) {
      try {
        this.cliProcess.stdin?.end();
      } catch {
        /* stdin may already be closed */
      }
      try {
        this.cliProcess.kill('SIGTERM');
      } catch {
        /* already dead */
      }
      this.cliProcess = null;
    }
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: NdjsonMessage;
      try {
        msg = JSON.parse(trimmed) as NdjsonMessage;
      } catch {
        logWarn(`[pipe-cli] non-JSON output line: ${trimmed.slice(0, 120)}`);
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: NdjsonMessage): void {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init' && typeof msg.session_id === 'string') {
          this._sessionId = msg.session_id;
        }
        return;
      case 'result':
        this.handleResult(msg);
        return;
      // assistant / message / text / stream_event / keep_alive / tool_progress —
      // intermediate streaming envelopes; ignore. The terminal `result` is
      // the only one we surface.
      default:
        return;
    }
  }

  private handleResult(msg: NdjsonMessage): void {
    const pending = this.pendingEvaluation;
    if (!pending) {
      logWarn('[pipe-cli] received result with no pending evaluation');
      return;
    }
    this.pendingEvaluation = null;
    clearTimeout(pending.timer);

    const totalCostUsd = msg.total_cost_usd ?? 0;
    const totalNumTurns = msg.num_turns ?? 0;
    const costDelta = totalCostUsd - pending.prevCostUsd;
    const turnsDelta = totalNumTurns - pending.prevNumTurns;
    this.cumulativeCostUsd = totalCostUsd;
    this.cumulativeNumTurns = totalNumTurns;

    if (msg.is_error) {
      pending.reject(
        new Error(
          `CLI returned error result: ${msg.subtype ?? 'unknown'} — ${(msg.result ?? '').slice(0, 200)}`,
        ),
      );
      return;
    }

    const decision = this.extractDecision(msg);
    if (!decision) {
      pending.reject(new Error('Result missing parseable security decision'));
      return;
    }

    pending.resolve({
      decision,
      costUsd: costDelta,
      durationMs: Date.now() - pending.startTime,
      numTurns: turnsDelta,
    });
  }

  /**
   * Pull an AgentSecurityDecision from a result envelope. We accept two
   * shapes so the client works with or without `--json-schema` enforcement:
   *
   *   1. `structured_output` field (preferred — schema-enforced by CLI)
   *   2. JSON object embedded in the `result` text field (fallback)
   *
   * The fallback exists because we instruct the model in the system prompt
   * to reply as a single-line JSON object; even without server-side schema
   * enforcement, a compliant model produces valid JSON we can parse.
   */
  private extractDecision(msg: NdjsonMessage): AgentSecurityDecision | null {
    // Preferred: structured_output set by CLI when --json-schema is honored.
    if (msg.structured_output && isValidSecurityDecision(msg.structured_output)) {
      return msg.structured_output;
    }

    // Fallback: parse the first JSON object out of the result text.
    const text = typeof msg.result === 'string' ? msg.result : '';
    if (!text) return null;
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;

    try {
      const parsed = JSON.parse(match[0]) as Record<string, unknown>;
      // The simpler {decision, reason} shape (used by the cold-spawn race
      // gate prompt) doesn't include confidence/reasoning/investigated. Pad
      // it to the AgentSecurityDecision shape with safe defaults so the
      // agent-evaluator's downstream confidence-asymmetry code keeps working.
      const decision = parsed.decision;
      if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') {
        return null;
      }
      const candidate: AgentSecurityDecision = {
        decision,
        reasoning:
          typeof parsed.reasoning === 'string'
            ? parsed.reasoning
            : typeof parsed.reason === 'string'
              ? parsed.reason
              : '',
        confidence:
          typeof parsed.confidence === 'number'
            ? Math.max(0, Math.min(1, parsed.confidence))
            : // No confidence reported → default to high (1) so the
              // agent-evaluator's low-confidence-deny-becomes-ask rule
              // doesn't wrongly downgrade an LLM allow/deny.
              1,
        investigated: Array.isArray(parsed.investigated)
          ? parsed.investigated.filter((x): x is string => typeof x === 'string')
          : [],
        suggested_rule: this.parseSuggestedRule(parsed.suggested_rule),
      };
      return isValidSecurityDecision(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  private parseSuggestedRule(raw: unknown): AgentSecurityDecision['suggested_rule'] | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const r = raw as Record<string, unknown>;
    if (typeof r.type !== 'string' || !['prefix', 'regex', 'contains'].includes(r.type)) {
      return undefined;
    }
    if (typeof r.pattern !== 'string') return undefined;
    if (typeof r.reason !== 'string') return undefined;
    return {
      type: r.type as 'prefix' | 'regex' | 'contains',
      pattern: r.pattern,
      reason: r.reason,
    };
  }

  private failPending(err: Error): void {
    if (this.pendingEvaluation) {
      clearTimeout(this.pendingEvaluation.timer);
      this.pendingEvaluation.reject(err);
      this.pendingEvaluation = null;
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      logDebug('[pipe-cli] idle timeout — closing session');
      this.close();
    }, this.options.idleTimeoutMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }
}
