/**
 * Evaluation SDK Client
 *
 * In-process implementation of IEvalSession backed by
 * `@anthropic-ai/claude-agent-sdk`'s `query()`. Replaces the subprocess +
 * NDJSON pipe path (`EvalPipeClient`) so we cut:
 *
 *   - CLI cold-start (~1–2s per spawn)
 *   - stream-json serialization round-trips
 *   - the `claude -p` agent-loop scaffold's per-call overhead
 *
 * Auth: uses `CLAUDE_CODE_OAUTH_TOKEN` from the environment when present —
 * subscription-billed against the Max/Pro plan that issued the token via
 * `claude setup-token`. `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` take
 * precedence in the SDK's selection order, so `applyOAuthEnv` drops them from
 * the child's environment. That environment is a copy:
 * `process.env` stays as it is, since changing it would race with concurrent
 * SDK consumers.
 *
 * Persistence: one `query()` call lives for the daemon's lifetime. We stream
 * user messages into it via a writable async iterable; the SDK keeps the
 * underlying CLI subprocess warm and the prompt cache hot across turns.
 *
 * Concurrency: a single in-flight evaluation per session. The caller
 * (agent-evaluator.withEvalLock) already serializes; the runtime check here
 * is belt-and-suspenders.
 *
 * Failure mode: any iterator throw, abort, or result parse failure rejects
 * the in-flight evaluate() and marks the session dead. The caller creates a
 * fresh session on the next evaluate().
 */

// Type-only imports keep this file from triggering Jest's ESM transform on
// the SDK's `.mjs` entrypoint. The runtime `query` function is loaded lazily
// inside `start()` via dynamic `import()`, so the static-import chain that
// reaches this module from agent-evaluator (and from there into many spec
// files) doesn't pull the SDK package in. Tests that don't exercise the
// SDK path can therefore continue to import their dependencies normally.
import type {
  Options as SdkOptions,
  Query as SdkQuery,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  query as SdkQueryFn,
} from '@anthropic-ai/claude-agent-sdk';
import { isValidSecurityDecision, type AgentSecurityDecision } from './evaluation-schemas';
import { logDebug, logWarn } from './logger';
import { MARVEL_RECURSION_TOKEN } from './recursion-token';
import type {
  EvalPipeClientOptions,
  EvalPrompt,
  EvalSessionResult,
  IEvalSession,
} from './eval-pipe-client';
import { applyOAuthEnv, isAuthError, markTokenInvalid, resolveOAuthToken } from './oauth-token';

/**
 * Boundary marker the SDK recognizes inside `systemPrompt: string[]` to mark
 * the cache cut between the static (cacheable) prefix and dynamic suffix.
 * We don't import the constant directly (it's value-side, not type-side, and
 * we keep the SDK behind a dynamic import). The literal is fixed-API per
 * the SDK docs and verified in `node_modules/.../sdk.d.ts`.
 */
const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__';

/**
 * Token-usage detail captured from `SDKResultMessage.usage`. Logged so we
 * can verify the prompt cache is hitting (cacheReadTokens > 0 on the
 * second+ call) without re-running the eval.
 */
export interface EvalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/**
 * Test seam — same idea as `_setSpawnImpl` for the pipe client. When set,
 * this stub overrides the lazy-loaded SDK `query` and lets tests drive the
 * client without spawning the real SDK process.
 */
export type QueryFn = typeof SdkQueryFn;
let queryImplOverride: QueryFn | null = null;
export function _setQueryImpl(next: QueryFn | null): QueryFn | null {
  const prev = queryImplOverride;
  queryImplOverride = next;
  return prev;
}

/**
 * Lazy SDK loader. Importing `@anthropic-ai/claude-agent-sdk` at module top
 * level pulls its `.mjs` entrypoint into Jest's resolver and breaks any
 * spec that transitively imports this module. Loading on first start()
 * defers that to runtime — production hits it once per daemon, tests never.
 */
async function resolveQuery(): Promise<QueryFn> {
  if (queryImplOverride) return queryImplOverride;
  const sdk = (await import('@anthropic-ai/claude-agent-sdk')) as {
    query: QueryFn;
  };
  return sdk.query;
}

interface PendingEvaluation {
  resolve: (result: EvalSessionResult & { usage?: EvalUsage }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  startTime: number;
  prevCostUsd: number;
  prevNumTurns: number;
}

/**
 * Manually-driven async iterable. The SDK's streaming-input mode reads
 * `SDKUserMessage`s from an `AsyncIterable`; we push to it from `evaluate()`
 * and resolve pending reads from the SDK side.
 *
 * Implementation: classic single-consumer producer queue. The SDK is the
 * only consumer (one for-await loop inside `consumeMessages`), and only one
 * evaluation is in flight at a time, so the simple queue is sufficient — no
 * fan-out, no cancellation tokens, no backpressure beyond array length.
 */
class UserMessageStream implements AsyncIterable<SDKUserMessage> {
  private readonly buffer: SDKUserMessage[] = [];
  private waiter: { resolve: (value: IteratorResult<SDKUserMessage>) => void } | null = null;
  private done = false;

  push(msg: SDKUserMessage): void {
    if (this.done) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve({ value: msg, done: false });
    } else {
      this.buffer.push(msg);
    }
  }

  end(): void {
    this.done = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        if (this.buffer.length > 0) {
          const value = this.buffer.shift()!;
          return Promise.resolve({ value, done: false });
        }
        if (this.done) {
          return Promise.resolve({
            value: undefined as unknown as SDKUserMessage,
            done: true,
          });
        }
        const { promise, resolve } = Promise.withResolvers<IteratorResult<SDKUserMessage>>();
        this.waiter = { resolve };
        return promise;
      },
    };
  }
}

export class EvalSdkClient implements IEvalSession {
  private inputStream: UserMessageStream | null = null;
  private query: SdkQuery | null = null;
  private abortController: AbortController | null = null;
  private consuming: Promise<void> | null = null;
  private _alive = false;
  private _sessionId = '';
  /** Resolved model id from the SDK's init envelope (e.g. `claude-haiku-4-5-…`). */
  private resolvedModel = '';
  private cumulativeCostUsd = 0;
  private cumulativeNumTurns = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private pendingEvaluation: PendingEvaluation | null = null;
  private readonly initialEnv: NodeJS.ProcessEnv;

  constructor(private readonly options: EvalPipeClientOptions) {
    // Snapshot env at construction so concurrent env mutations elsewhere
    // can't change what we pass to the SDK after start().
    this.initialEnv = { ...process.env };
  }

  get isAlive(): boolean {
    return this._alive;
  }

  /** No listening socket — kept on the IEvalSession contract for parity. */
  get port(): number {
    return 0;
  }

  get totalCostUsd(): number {
    return this.cumulativeCostUsd;
  }

  get sessionId(): string {
    return this._sessionId;
  }

  async start(): Promise<number> {
    if (this._alive) return 0;

    this.inputStream = new UserMessageStream();
    this.abortController = new AbortController();

    // Resolve the Claude Code OAuth token (env > local.json > null) so the
    // SDK's bundled CLI authenticates against the user's subscription. The
    // daemon mode never prompts; if no token is available we let the SDK
    // fall back to its keychain credential.
    const token = await resolveOAuthToken('daemon');
    const childEnv = applyOAuthEnv({ ...this.initialEnv }, token);

    const sdkOpts: SdkOptions = {
      model: this.options.model,
      // Tools the security evaluator may use to investigate referenced files.
      allowedTools: ['Read', 'Grep', 'Glob'],
      tools: ['Read', 'Grep', 'Glob'],
      // dontAsk = deny if not pre-approved. Combined with the allowed-tools
      // list above, only Read/Grep/Glob can run; everything else is denied
      // without prompting (we are headless).
      permissionMode: 'dontAsk',
      // Custom system prompt fully replaces the default. We use the array
      // form with SYSTEM_PROMPT_DYNAMIC_BOUNDARY so the SDK marks the
      // entire prompt as cacheable (everything before the boundary). After
      // the first turn, every subsequent eval gets cache_read on the system
      // prompt + tool definitions.
      systemPrompt: [this.options.systemPrompt, SYSTEM_PROMPT_DYNAMIC_BOUNDARY],
      // Don't write session JSONL to ~/.claude/projects (saves a few ms per
      // turn and avoids leaking eval prompts into the user's session list).
      persistSession: false,
      // No CLAUDE.md / .claude/settings.json discovery. Empty array =
      // SDK isolation mode.
      settingSources: [],
      // Reject any MCP server config we don't explicitly enable (we don't
      // enable any).
      strictMcpConfig: true,
      mcpServers: {},
      // Bound the agent loop. Most evals finish in 0–1 turns; cap at 4 so a
      // pathological prompt can't burn the cost cap.
      maxTurns: 4,
      // Keep cwd off the user's project so any accidental Read attempts
      // can't leak source. Also matches the pipe client's behavior.
      cwd: this.initialEnv.HOME ?? process.cwd(),
      env: {
        ...childEnv,
        MARVEL_SECURITY_EVAL: MARVEL_RECURSION_TOKEN,
        CLAUDE_PROJECT_DIR: '',
        // Allow nested invocation when the parent is itself Claude Code.
        CLAUDECODE: undefined,
        MAX_THINKING_TOKENS: undefined,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'marvel-hooks/0.1.0',
      },
      stderr: (data: string) => {
        const text = data.trim();
        if (text) logDebug(`[sdk-eval stderr] ${text.slice(0, 500)}`);
      },
      abortController: this.abortController,
    };

    let query: SdkQuery;
    try {
      const queryFn = await resolveQuery();
      query = queryFn({
        prompt: this.inputStream,
        options: sdkOpts,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._alive = false;
      throw new Error(`Failed to start SDK query: ${msg}`, { cause: err });
    }

    this.query = query;
    this._alive = true;
    // The consumer loop ends when the input stream ends (close()) or the abort
    // controller fires; whenClosed() hands it to shutdown.
    this.consuming = this.consumeReportingFailure();

    return Promise.resolve(0);
  }

  evaluate(
    prompt: string | EvalPrompt,
    _jsonSchema: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<EvalSessionResult> {
    if (this.pendingEvaluation) {
      return Promise.reject(new Error('Concurrent evaluations not supported on one SDK session'));
    }
    if (!this._alive || !this.inputStream) {
      return Promise.reject(new Error('SDK session not alive'));
    }

    this.resetIdleTimer();

    // Build user-message content. With a structured prompt we emit two
    // text blocks: the static rubric (with cache_control: ephemeral so
    // the API caches everything up to and including this block) and the
    // per-call dynamic body (no cache_control, varies every turn). The
    // first block must be byte-identical across calls of the same kind
    // for the cache to hit.
    //
    // TTL choice: the SDK applies cache_control with `ttl: '1h'` on the
    // system-prompt boundary. The API requires that 1h cache_control
    // blocks precede any 5m blocks within a single request — so if we
    // used the default 5m here, the API would reject with a TTL-ordering
    // 400. Setting our user-message marker to 1h aligns with the SDK's
    // system-prompt cache and keeps the ordering invariant: all blocks
    // are 1h. Practically: a 1-hour TTL also amortizes better across
    // longer dev sessions where evals fire intermittently.
    //
    // Plain-string prompts are sent as a single block (no caching) for
    // back-compat with callers that haven't migrated.
    const content: Array<{
      type: 'text';
      text: string;
      cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
    }> =
      typeof prompt === 'string'
        ? [{ type: 'text', text: prompt }]
        : [
            {
              type: 'text',
              text: prompt.staticRubric,
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
            { type: 'text', text: prompt.dynamicBody },
          ];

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
      if (timer.unref) timer.unref();

      this.pendingEvaluation = {
        resolve: (r) => resolve(r),
        reject,
        timer,
        startTime: Date.now(),
        prevCostUsd: this.cumulativeCostUsd,
        prevNumTurns: this.cumulativeNumTurns,
      };

      try {
        this.inputStream!.push({
          type: 'user',
          message: {
            role: 'user',
            content,
          },
          parent_tool_use_id: null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        clearTimeout(timer);
        this.pendingEvaluation = null;
        reject(new Error(`Failed to enqueue user message: ${msg}`));
      }
    });
  }

  close(): void {
    this._alive = false;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.failPending(new Error('Session closing'));
    if (this.inputStream) {
      this.inputStream.end();
      this.inputStream = null;
    }
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* already aborted */
      }
      this.abortController = null;
    }
    this.query = null;
  }

  whenClosed(): Promise<void> {
    return this.consuming ?? Promise.resolve();
  }

  private async consumeReportingFailure(): Promise<void> {
    try {
      await this.consumeMessages();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logWarn(`[sdk-eval] consumer loop ended with error: ${msg}`);
      this.failPending(new Error(`SDK query failed: ${msg}`));
      this._alive = false;
    }
  }

  private async consumeMessages(): Promise<void> {
    if (!this.query) return;
    for await (const msg of this.query) {
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: SDKMessage): void {
    if (msg.type === 'system' && msg.subtype === 'init') {
      // First turn captures session_id + the resolved model id (so we can
      // verify --model haiku actually selected a Haiku variant). Later turns
      // reuse both.
      const init = msg as { session_id?: string; model?: string };
      if (typeof init.session_id === 'string') this._sessionId = init.session_id;
      if (typeof init.model === 'string' && init.model) this.resolvedModel = init.model;
      return;
    }
    if (msg.type === 'result') {
      this.handleResult(msg);
    }
    // assistant / partial / tool_progress / etc. — ignored; we only surface
    // the terminal result envelope for security-eval purposes.
  }

  private handleResult(msg: SDKResultMessage): void {
    const pending = this.pendingEvaluation;
    if (!pending) {
      logWarn('[sdk-eval] received result with no pending evaluation');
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

    if (msg.subtype !== 'success' || msg.is_error) {
      const detail = 'result' in msg ? String(msg.result ?? '').slice(0, 200) : '';
      const errMsg = `SDK returned error result: ${msg.subtype} — ${detail}`;
      // If the SDK reports an auth failure, clear the persisted token so the
      // next session re-resolves (env or interactive prompt). Mark the
      // session dead via close() — agent-evaluator will create a fresh
      // session on the next evaluate(), giving the new token a chance.
      if (isAuthError(errMsg) || isAuthError(msg.subtype)) {
        markTokenInvalid();
        logWarn('[sdk-eval] auth failure detected; cleared persisted token');
      }
      pending.reject(new Error(errMsg));
      return;
    }

    const decision = this.extractDecision(msg);
    if (!decision) {
      pending.reject(new Error('Result missing parseable security decision'));
      return;
    }

    const usage: EvalUsage = {
      inputTokens: Number(msg.usage?.input_tokens ?? 0),
      outputTokens: Number(msg.usage?.output_tokens ?? 0),
      cacheCreationTokens: Number(msg.usage?.cache_creation_input_tokens ?? 0),
      cacheReadTokens: Number(msg.usage?.cache_read_input_tokens ?? 0),
    };

    pending.resolve({
      decision,
      costUsd: costDelta,
      durationMs: Date.now() - pending.startTime,
      numTurns: turnsDelta,
      usage,
      model: this.resolvedModel || undefined,
    });
  }

  /**
   * Pull an AgentSecurityDecision from a result envelope. Mirror of the pipe
   * client's behavior: prefer schema-validated `structured_output`, fall
   * back to parsing JSON from the `result` text when the model wrote raw
   * JSON per its system prompt.
   */
  private extractDecision(msg: SDKResultMessage): AgentSecurityDecision | null {
    const so = (msg as { structured_output?: unknown }).structured_output;
    if (so && isValidSecurityDecision(so)) return so;

    const text = 'result' in msg && typeof msg.result === 'string' ? msg.result : '';
    if (!text) return null;
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;

    try {
      const parsed = JSON.parse(match[0]) as Record<string, unknown>;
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
          typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 1,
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
      logDebug('[sdk-eval] idle timeout — closing session');
      this.close();
    }, this.options.idleTimeoutMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }
}
