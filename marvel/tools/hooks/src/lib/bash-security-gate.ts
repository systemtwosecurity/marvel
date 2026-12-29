/**
 * Bash Security Gate
 *
 * Main security gate for Bash commands.
 * Decision flow:
 * 1. Denylist hit → deny (no LLM)
 * 2. Allowlist hit → allow (no LLM)
 * 3. Else → LLM evaluation via `claude -p` → deny/ask (an LLM allow asks)
 *
 * Nothing is learned: an approval, whoever gives it, never becomes a rule. Auto mode's classifier
 * can approve a command the LLM asked about, and PostToolUse cannot tell that approval from a
 * user's, so a learned rule could carry a prompt injection's command into every later session.
 * marvel/security/learned.jsonl is no longer read.
 *
 * THREAT MODEL: This gate is a FOOTGUN/ACCIDENT guard plus naive-prompt-injection
 * deterrence — NOT an adversarial containment boundary. Matching is literal /
 * regex / contains (external-rules.ts matchesRule), so encoded or indirected
 * payloads bypass it by design: base64-decode piped to a shell, alias/function
 * indirection, or write-a-script-then-execute. A determined adversary is
 * explicitly out of scope (STOP_POLICY.md). Where real containment is required,
 * pair this with OS-level controls (restricted shell, container, read-only
 * mounts). Same framing as the inline note in external-rules.ts (deny-rm-rf-root).
 */

import type { SecurityEvaluationResponse } from "../types/implicit-marvel";
import type { LogContext } from "./logger";
import { logDebug, logWarn } from "./logger";
import { matchesAllowlist, matchesDenylist } from "./external-rules";
import { analyzeWithAgent, isAgentEvaluatorEnabled } from "./agent-evaluator";
import { MARVEL_RECURSION_TOKEN } from "./recursion-token";
/**
 * Check if we're in a recursive security evaluation call.
 * This prevents infinite loops when the LLM evaluation itself triggers Bash commands.
 *
 * Only the per-process runtime token matches. A fixed value such as `"1"` is
 * NOT accepted, because anyone able to set an env var could then switch the
 * gate off. Internal callers all set the token via `MARVEL_RECURSION_TOKEN`;
 * any other value falls through to the normal denylist/allowlist pipeline.
 */
function isRecursiveCall(): boolean {
  return process.env.MARVEL_SECURITY_EVAL === MARVEL_RECURSION_TOKEN;
}

/**
 * Fast deterministic gate: denylist / allowlist only.
 * Returns null when none of the deterministic layers match — caller should
 * defer to Claude Code's permission resolver (e.g. `permissionDecision: "defer"`)
 * rather than running the LLM. The LLM second-opinion belongs in
 * PermissionRequest, not PreToolUse.
 */
export function evaluateBashCommandFast(
  command: string,
  context: LogContext
): SecurityEvaluationResponse | null {
  if (isRecursiveCall()) {
    // Recursion guard: when MARVEL_SECURITY_EVAL=<token> is set AND the token
    // matches the daemon's runtime token, this call is the inner `claude -p`
    // we just spawned for an LLM evaluation. Returning "allow" here breaks
    // the loop. The token check prevents an
    // attacker who simply exports `MARVEL_SECURITY_EVAL=1` from disabling
    // the entire denylist — they would also need to know the random
    // per-daemon token, which is only ever placed into the spawned child's
    // env by `llm-race-gate.ts`.
    logDebug("Recursion guard triggered (fast gate) - allowing", context);
    return {
      decision: "allow",
      reason: "Recursive security evaluation call",
      source: "allowlist",
      ruleId: "recursion-guard",
    };
  }

  // Denylist first — hard block, never delegated.
  const denyRule = matchesDenylist(command, context);
  if (denyRule) {
    logDebug(`Fast gate denylist match: ${denyRule.id}`, context);
    return {
      decision: "deny",
      reason: denyRule.reason,
      source: "denylist",
      ruleId: denyRule.id,
    };
  }

  const allowRule = matchesAllowlist(command, context);
  if (allowRule) {
    logDebug(`Fast gate allowlist match: ${allowRule.id}`, context);
    return {
      decision: "allow",
      reason: allowRule.reason,
      source: "allowlist",
      ruleId: allowRule.id,
    };
  }

  return null;
}

/**
 * Full security gate: deterministic layers + LLM evaluation.
 *
 * The deterministic layers (denylist / allowlist) are also
 * available standalone via `evaluateBashCommandFast` for hot-path callers
 * (PreToolUse). We re-run them here so that single-call sites
 * (e.g. tests, future direct callers) still get the full pipeline.
 *
 * @param command - The bash command to evaluate
 * @param description - Optional description of the command's purpose
 * @param context - Logging context
 * @returns Security evaluation result
 */
export async function evaluateBashCommand(
  command: string,
  description: string | undefined,
  context: LogContext
): Promise<SecurityEvaluationResponse | null> {
  // Deterministic layers first (denylist / allowlist).
  const fast = evaluateBashCommandFast(command, context);
  if (fast) return fast;

  // LLM evaluation (no list matches)
  // If the agent evaluator is disabled, return null (no opinion) so the
  // calling hook returns {} and Claude Code's native permissions take over.
  if (!isAgentEvaluatorEnabled()) {
    logDebug("Agent evaluator disabled, deferring to native permissions", context);
    return null;
  }

  logDebug("No list match, evaluating with LLM", context);
  try {
    const llmResult = await analyzeWithAgent(command, description, context);
    // The LLM can only tighten: an allow asks, as in permission-request.ts.
    const decision = llmResult.decision === "allow" ? "ask" : llmResult.decision;

    return {
      decision,
      reason: llmResult.reason,
      source: "llm",
      suggestions: llmResult.suggestions,
    };
  } catch (error) {
    // Fail-ask: on LLM error, prompt user for confirmation
    const message = error instanceof Error ? error.message : String(error);
    logWarn(`LLM evaluation failed, asking user: ${message}`, context);

    return {
      decision: "ask",
      reason: "Security check unavailable - user confirmation required",
      source: "error",
    };
  }
}
