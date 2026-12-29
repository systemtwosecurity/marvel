/**
 * PermissionRequest Hook — Race-to-Approve
 *
 * Fires when Claude Code is about to ask the user for permission. We
 * orchestrate a race between two gates with these invariants:
 *
 *   - APPROVE FAST: deterministic ALLOW returns immediately (~1ms).
 *     LLM is not awaited.
 *   - DENY IS FINAL: a deterministic DENY stays a deny whatever the LLM
 *     says, because the command and its description come from the session
 *     being gated. Inviolate denylist rules skip the LLM call entirely.
 *   - THE LLM ONLY TIGHTENS: when the deterministic gate has no opinion, we
 *     wait up to RACE_BUDGET_MS for the LLM. Its deny denies; its allow, ask
 *     or silence returns no decision, so Claude Code's own permission flow
 *     decides. Only a deterministic rule approves: the text the LLM judges
 *     comes from the session being gated, and a prompt injection in it can
 *     talk the LLM into an allow.
 *   - HARD WALL-CLOCK CAP: never exceed the budget, even on a stuck CLI.
 *
 * Failure mode: any exception, LLM timeout, or LLM null falls back to the
 * deterministic answer — never makes things worse than the previous
 * sequential path.
 */

import type {
  PermissionRequestHookInput,
  PermissionRequestHookSpecificOutput,
  SyncHookJSONOutput,
} from '../sdk-types';
import { evaluateBashCommandFast } from '../lib/bash-security-gate';
import { evaluateMcpToolFast } from '../lib/mcp-gate';
import { allow, deny, askUser } from '../lib/security-llm';
import {
  evaluateBashCommandClaudeP,
  type RaceLlmResult,
  type RaceTargetKind,
} from '../lib/llm-race-gate';
import { analyzeWithAgent, isAgentEvaluatorEnabled } from '../lib/agent-evaluator';
import { isInviolateDeny } from '../lib/external-rules';
import { buildHookContext, logDebug, logWarn } from '../lib/logger';
import { getEngineSecurityDir, getSecurityDir } from '../lib/paths';
import { redactSensitive } from '../lib/redact';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Race budget. A permission prompt can wait about a second without feeling
 * stuck. Any LLM call that hasn't returned by this point is abandoned and the
 * deterministic answer wins.
 *
 * Override via `MARVEL_RACE_BUDGET_MS` env or `agent_evaluator.race_budget_ms`
 * in `marvel/security/config.json`.
 */
const DEFAULT_RACE_BUDGET_MS = 1000;

interface AgentConfig {
  enabled: boolean;
  race_budget_ms?: number;
}

function loadRaceConfig(): { enabled: boolean; budgetMs: number } {
  let enabled = true;
  let budgetMs = DEFAULT_RACE_BUDGET_MS;

  // marvel/security/config.json
  try {
    const cfgPath = path.join(getEngineSecurityDir(), 'config.json');
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
        agent_evaluator?: AgentConfig;
      };
      const ag = raw.agent_evaluator;
      if (ag) {
        if (typeof ag.enabled === 'boolean') enabled = ag.enabled;
        if (typeof ag.race_budget_ms === 'number' && ag.race_budget_ms > 0) {
          budgetMs = ag.race_budget_ms;
        }
      }
    }
  } catch {
    /* defaults */
  }

  // Env override
  const envBudget = process.env.MARVEL_RACE_BUDGET_MS;
  if (envBudget) {
    const parsed = Number.parseInt(envBudget, 10);
    if (Number.isFinite(parsed) && parsed > 0) budgetMs = parsed;
  }
  if (process.env.MARVEL_RACE_GATE_DISABLED === '1') enabled = false;

  return { enabled, budgetMs };
}

/**
 * Pluggable LLM evaluator. The default is a thin adapter over the daemon's
 * persistent `analyzeWithAgent` (`agent-evaluator.ts` + `EvalPipeClient`),
 * raced against `budgetMs`; if the budget elapses we resolve to `null` and
 * the orchestrator falls back to the deterministic answer.
 *
 * The legacy cold-spawn `claude -p` path lives behind
 * `MARVEL_RACE_GATE_LEGACY=1` as an escape hatch — it is structurally broken
 * in current CLIs (auto-loaded CLAUDE.md/MARVEL packs blow the prompt budget
 * with a 400 "Prompt is too long", and the cold start alone exceeds any sane
 * race budget), but is preserved so a regression in the new path can be
 * mitigated without a redeploy.
 *
 * Tests inject a deterministic stub via `_setRaceLlmEvaluator` so the race
 * orchestration logic is verifiable without spawning subprocesses.
 *
 * `kind` lets the LLM pick a tool-family-specific prompt (bash vs MCP vs
 * other) so it evaluates "is this safe?" with the right rules.
 */
export type RaceLlmEvaluator = (
  command: string,
  description: string | undefined,
  budgetMs: number,
  kind?: RaceTargetKind,
) => Promise<RaceLlmResult | null>;

const persistentEvaluator: RaceLlmEvaluator = async (cmd, desc, budgetMs, kind = 'bash') => {
  // The agent evaluator may be disabled by config — short-circuit so we
  // don't pay the lock latency just to return "ask".
  if (!isAgentEvaluatorEnabled()) return null;

  // analyzeWithAgent always resolves (catches errors → ask), but the
  // .then() mapping below could throw on an unexpected response shape, and
  // when the budget timeout wins Promise.race the evalPromise keeps running
  // in the background. Without a `.catch()` here, a rejection in that
  // background tail would surface as an unhandled rejection — under
  // Node.js 15+ default policy that kills the long-lived daemon and takes
  // the permission gate down for every session. We swallow into a null result; the caller's race already
  // treats null as "no LLM opinion".
  const evalPromise: Promise<RaceLlmResult | null> = analyzeWithAgent(
    cmd,
    desc,
    undefined,
    kind,
  )
    .then((r): RaceLlmResult => ({
      decision: r.decision,
      reason: r.reason,
    }))
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logWarn(`persistentEvaluator background eval rejected: ${msg}`);
      return null;
    });

  // Race the budget. If the budget wins, we return null — but the
  // underlying evaluation continues in the background and its result is
  // cached in agent-evaluator's dedupe cache, so the next identical request
  // hits the cache instantly.
  const timeoutPromise = new Promise<null>((resolve) => {
    const t = setTimeout(() => resolve(null), budgetMs);
    if (t.unref) t.unref();
  });

  return Promise.race([evalPromise, timeoutPromise]);
};

const legacyEvaluator: RaceLlmEvaluator = (cmd, desc, budget, kind) =>
  evaluateBashCommandClaudeP(cmd, desc, budget, undefined, kind);

let llmEvaluator: RaceLlmEvaluator =
  process.env.MARVEL_RACE_GATE_LEGACY === '1' ? legacyEvaluator : persistentEvaluator;

/** Test seam: replace the LLM evaluator. Returns the previous one. */
export function _setRaceLlmEvaluator(next: RaceLlmEvaluator): RaceLlmEvaluator {
  const prev = llmEvaluator;
  llmEvaluator = next;
  return prev;
}

interface FastResult {
  decision: 'allow' | 'deny';
  reason: string;
  source?: string;
  /** Matched rule's id — required to detect inviolate denylist rules. */
  ruleId?: string;
}

interface RaceOutcome {
  decision: 'allow' | 'deny' | 'ask';
  reason: string;
  /** Decision path label for telemetry, logged to decisions.jsonl. */
  path: string;
}

// Inviolate deny tier (INVIOLATE_DENY_RULE_PREFIXES / isInviolateDeny) lives
// in external-rules.ts next to the rules it classifies, so the deny-tier
// partition in matchesDenylist and the inviolate short-circuit here can never
// drift apart.

/**
 * Pure race orchestration logic. Exported so the eval suite can drive it
 * with synthesized fast/llm answers and assert path/decision outcomes
 * deterministically.
 */
export async function runRaceOrchestration(
  fast: FastResult | null,
  llmCall: () => Promise<RaceLlmResult | null>,
  llmEnabled: boolean,
): Promise<RaceOutcome> {
  // 1. Fast ALLOW wins instantly — never wait the LLM.
  if (fast?.decision === 'allow') {
    return { decision: 'allow', reason: fast.reason, path: 'fast-allow' };
  }

  // 2. INVIOLATE DENY: for the destructive denylist rules (rm -rf /, sudo,
  //    mkfs, force push to main, etc.) skip the LLM call entirely, which
  //    saves the budget. Every other fast DENY is final too (step 5).
  if (fast?.decision === 'deny' && isInviolateDeny(fast.ruleId)) {
    return {
      decision: 'deny',
      reason: fast.reason,
      path: 'inviolate-deny',
    };
  }

  // 3. LLM disabled: collapse to deterministic answer or ask.
  if (!llmEnabled) {
    if (fast?.decision === 'deny') {
      return { decision: 'deny', reason: fast.reason, path: 'disabled-fast-deny' };
    }
    return { decision: 'ask', reason: 'LLM gate disabled', path: 'disabled-ask' };
  }

  // 4. Wait LLM (caller already wired its budget). Failures → null.
  let llm: RaceLlmResult | null = null;
  try {
    llm = await llmCall();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // An error here is bug-shaped: the evaluators already swallow their own
    // errors and return null. The only way to land here is a broken test injection or a
    // regression — telemetry needs a breadcrumb.
    logDebug(`Race gate LLM call threw, treating as null: ${msg}`);
    llm = null;
  }

  // 5. Fast DENY stays a deny whatever the LLM says: the command and its description come from
  //    the session being gated, so a prompt injection could otherwise talk the LLM into an allow.
  if (fast?.decision === 'deny') {
    // Distinguish llm-confirms-deny (LLM said deny) from llm-ask-confirms-deny
    // (LLM said ask) so telemetry isn't misleading.
    // Renamed from `path` to `denyPath` to avoid shadowing the module-level
    // `import * as path from 'path'`.
    let denyPath = 'fallback-fast-deny';
    if (llm?.decision === 'deny') denyPath = 'llm-confirms-deny';
    else if (llm?.decision === 'ask') denyPath = 'llm-ask-confirms-deny';
    return {
      decision: 'deny',
      reason: fast.reason,
      path: denyPath,
    };
  }

  // 6. No fast opinion: an LLM deny decides, and anything else asks (THE LLM ONLY TIGHTENS).
  if (llm?.decision === 'allow') {
    return { decision: 'ask', reason: llm.reason, path: 'llm-allow-asks' };
  }
  if (llm?.decision === 'deny') {
    return { decision: 'deny', reason: llm.reason, path: 'llm-deny' };
  }
  // llm.decision === "ask" or null
  return {
    decision: 'ask',
    reason: llm?.reason ?? 'No deterministic match; LLM had no opinion within budget',
    path: llm ? 'llm-ask' : 'fallback-ask',
  };
}

/**
 * Resolve the per-tool deterministic gate result.
 *
 * - Bash: denylist + allowlist.
 * - MCP:  read-only verb allowlist + mutation denylist (mcp-gate.ts).
 * - Other (Read/Edit/Write/etc.): no fast gate; let the LLM race decide,
 *   then fall through to the user.
 */
function resolveFastGate(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  context: ReturnType<typeof buildHookContext>,
): { fast: FastResult | null; kind: RaceTargetKind; subject: string; description?: string } {
  if (toolName === 'Bash') {
    const command = (toolInput?.command as string | undefined) ?? '';
    const description = toolInput?.description as string | undefined;
    const fastRaw = evaluateBashCommandFast(command, context);
    const fast: FastResult | null =
      fastRaw?.decision === 'allow'
        ? {
            decision: 'allow',
            reason: fastRaw.reason,
            source: fastRaw.source,
            ruleId: fastRaw.ruleId,
          }
        : fastRaw?.decision === 'deny'
          ? {
              decision: 'deny',
              reason: fastRaw.reason,
              source: fastRaw.source,
              ruleId: fastRaw.ruleId,
            }
          : null;
    return {
      fast,
      kind: 'bash',
      subject: command,
      description: description ? redactSensitive(description) : undefined,
    };
  }
  if (toolName.startsWith('mcp__')) {
    const fastRaw = evaluateMcpToolFast(toolName, context);
    const fast: FastResult | null =
      fastRaw?.decision === 'allow'
        ? {
            decision: 'allow',
            reason: fastRaw.reason,
            source: fastRaw.source,
            ruleId: fastRaw.ruleId,
          }
        : fastRaw?.decision === 'deny'
          ? {
              decision: 'deny',
              reason: fastRaw.reason,
              source: fastRaw.source,
              ruleId: fastRaw.ruleId,
            }
          : null;
    // Pass a JSON-stringified, truncated, redacted input as "description"
    // context to the LLM. redactSensitive masks API keys, tokens, JWTs etc.
    // Tool inputs commonly contain credentials when used by integration MCP
    // servers.
    let description: string | undefined;
    try {
      description = toolInput
        ? redactSensitive(JSON.stringify(toolInput)).slice(0, 400)
        : undefined;
    } catch {
      /* unstringifiable input — leave description undefined */
    }
    return { fast, kind: 'mcp', subject: toolName, description };
  }
  // Read/Edit/Write/etc. — no deterministic gate; subject is tool_name + a
  // brief input hint so the LLM has something to evaluate.
  let description: string | undefined;
  try {
    description = toolInput ? redactSensitive(JSON.stringify(toolInput)).slice(0, 400) : undefined;
  } catch {
    /* leave undefined */
  }
  return { fast: null, kind: 'other', subject: toolName, description };
}

export async function handlePermissionRequest(
  input: PermissionRequestHookInput,
): Promise<SyncHookJSONOutput> {
  try {
    const toolInput = input.tool_input as Record<string, unknown> | undefined;
    const context = buildHookContext('permission-request', input);
    const { enabled, budgetMs } = loadRaceConfig();

    // Bash with no command → can't evaluate; defer to the user.
    if (input.tool_name === 'Bash' && !toolInput?.command) {
      return askUser('No command provided');
    }

    const { fast, kind, subject, description } = resolveFastGate(
      input.tool_name,
      toolInput,
      context,
    );

    const startedAt = Date.now();
    const outcome = await runRaceOrchestration(
      fast,
      () => llmEvaluator(subject, description, budgetMs, kind),
      enabled,
    );
    logDebug(
      `Race gate (${kind}) ${outcome.path} → ${outcome.decision} in ${Date.now() - startedAt}ms`,
      context,
    );

    // Audit-trail decisions log — non-gated (always-on) so security-relevant
    // events are auditable in production without MARVEL_DEBUG=1.
    // Best-effort; never throws.
    appendDecisionsAudit(
      {
        ts: new Date().toISOString(),
        kind,
        path: outcome.path,
        decision: outcome.decision,
        ruleSource: fast?.source,
        ruleId: fast?.ruleId,
        // Subject is redacted: command goes through redactSensitive; tool
        // names are short identifiers safe to log verbatim.
        subject: kind === 'bash' ? redactSensitive(subject).slice(0, 200) : subject,
        reason: outcome.reason.slice(0, 200),
        durationMs: Date.now() - startedAt,
        sessionId: context.sessionId,
        requestId: context.requestId,
      },
      context,
    );

    switch (outcome.decision) {
      case 'allow':
        return allow();
      case 'deny':
        return deny(outcome.reason);
      case 'ask':
      default:
        return askUser(outcome.reason);
    }
  } catch (err) {
    // A silent fall-through hides a regression in
    // the orchestrator. Log a warn so operators see the gate is degraded,
    // then keep the fail-safe behavior (askUser).
    const msg = err instanceof Error ? err.message : String(err);
    logWarn(`PermissionRequest fell through to askUser due to error: ${msg}`);
    return askUser();
  }
}

/**
 * Append a non-gated audit record to `marvel/security/decisions.jsonl`.
 * Unlike `logDebug`/`logInfo` (which require MARVEL_DEBUG=1), this writes
 * to disk on every permission decision so the audit trail is reconstructable
 * months later without re-enabling debug logging.
 *
 * Best-effort: any IO error is swallowed so a full disk doesn't break the
 * gate. The decision itself has already been emitted to the SDK at this
 * point — we're only persisting telemetry.
 */
interface DecisionAuditEntry {
  ts: string;
  kind: RaceTargetKind;
  path: string;
  decision: 'allow' | 'deny' | 'ask';
  ruleSource?: string;
  ruleId?: string;
  subject: string;
  reason: string;
  durationMs: number;
  sessionId?: string;
  requestId?: string;
}
function appendDecisionsAudit(
  entry: DecisionAuditEntry,
  context: ReturnType<typeof buildHookContext>,
): void {
  try {
    const dir = getSecurityDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'decisions.jsonl');
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logDebug(`Failed to append decisions.jsonl: ${msg}`, context);
  }
}

export type { PermissionRequestHookSpecificOutput };
