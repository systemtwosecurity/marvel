/**
 * LLM Race Gate
 *
 * One-shot `claude -p` evaluator for the PermissionRequest race orchestrator.
 *
 * Why one-shot vs the persistent WS evaluator (`agent-evaluator.ts`):
 *   - Claude Code 2.1.x rejects a loopback `--sdk-url` ("not an approved
 *     Anthropic endpoint"), so the WS path would fail-ASK on every call.
 *   - One-shot `claude -p` uses the user's existing Claude Code auth, no
 *     localhost socket, no `--sdk-url` flag.
 *   - Trade-off: every call pays process startup and gets no prompt cache
 *     reuse, so it is slower than a persistent evaluator; the caller falls
 *     back to the deterministic answer when a call runs over budget.
 *
 * Recursion guard: spawns with this process's token (recursion-token.ts) in
 * MARVEL_SECURITY_EVAL, so the inner CLI's own MARVEL hooks short-circuit to `allow`.
 *
 * Failure mode: any error / non-zero exit / parse failure / timeout
 * returns `null`. Caller treats `null` as "LLM had no opinion" — same
 * fail-ASK contract as the WS evaluator.
 */

import { spawn } from "node:child_process";
import type { LogContext } from "./logger";
import { logDebug, logWarn } from "./logger";
import { redactSensitive } from "./redact";
import { CHILD_CLAUDE_NO_TOOLS_ARGS } from "./child-claude-args";
import { MARVEL_RECURSION_TOKEN } from "./recursion-token";
import { repoDenyNotes } from "../repo/security-notes";

const racePromptBash = (): string => `You are a security evaluator for a software development environment.
Decide whether a bash command should be allowed, denied, or asked for confirmation.

COMMAND: {command}

Decision rules (be biased toward "allow" for clearly read-only commands):
- allow: read-only operations (grep, ls, cat, head, tail, wc, jq, diff), version checks (--version), git status/diff/log/show/blame/fetch, pnpm/npm list and dev tasks, gh read operations, build/test/lint/typecheck via Nx, AWS/kubectl/docker read verbs (get-, describe-, list-, logs, ps).
- deny: destructive root-fs ops (rm -rf /, rm -rf ~, system dirs), force push to main, credential exfiltration (curl ... | sh), DROP DATABASE${repoDenyNotes()}.
- ask: anything else uncertain.

Reply with ONLY a JSON object on ONE line. No prose, no markdown:
{"decision":"allow|deny|ask","reason":"<one short sentence>"}`;

const RACE_PROMPT_MCP = `You are a security evaluator for an MCP (Model Context Protocol) tool call.
Decide whether the tool should be allowed, denied, or escalated to the user.

TOOL: {command}
TOOL INPUT (JSON, may be truncated): {description}

Decision rules (be biased toward "allow" for clearly read-only tools):
- allow: read-only verbs — list/get/get-all/retrieve/search/stats/info/status/history/versions/view/show/tree/spec/count, docs-search, authentication flows.
- deny: explicit mutations — create/delete/update/destroy/launch/archive/end/pause/resume/publish/reset/cancel/ship-variant.
- ask: anything else uncertain.

Reply with ONLY a JSON object on ONE line. No prose, no markdown:
{"decision":"allow|deny|ask","reason":"<one short sentence>"}`;

const RACE_PROMPT_GENERIC = `You are a security evaluator for a Claude Code tool call.
Decide whether the tool should be allowed, denied, or escalated to the user.

TOOL: {command}
INPUT (may be truncated): {description}

Default to "ask" unless the tool is unambiguously safe (e.g. reading a file in the user's project).
Reply with ONLY a JSON object on ONE line. No prose, no markdown:
{"decision":"allow|deny|ask","reason":"<one short sentence>"}`;

export type RaceTargetKind = 'bash' | 'mcp' | 'other';

export interface RaceLlmResult {
  decision: "allow" | "deny" | "ask";
  reason: string;
}

/**
 * Run a one-shot `claude -p` evaluation with a hard wall-clock budget.
 *
 * Returns null on:
 *   - timeout (process killed at deadline)
 *   - non-zero exit
 *   - JSON parse failure
 *   - missing/invalid `decision` field
 *
 * The caller uses null to mean "no LLM opinion" — same as the legacy
 * fail-ASK contract.
 */
export function evaluateBashCommandClaudeP(
  command: string,
  description: string | undefined,
  budgetMs: number,
  context?: LogContext,
  kind: RaceTargetKind = 'bash',
): Promise<RaceLlmResult | null> {
  return new Promise((resolve) => {
    const template =
      kind === 'mcp'
        ? RACE_PROMPT_MCP
        : kind === 'other'
          ? RACE_PROMPT_GENERIC
          : racePromptBash();
    const prompt = template
      // Functions, so a `$&` or `$'` in the text is not read as a replacement pattern.
      .replace('{command}', () => command)
      .replace('{description}', () => description ?? 'No description');

    const startedAt = Date.now();
    let resolved = false;
    const finish = (v: RaceLlmResult | null, why: string) => {
      if (resolved) return;
      resolved = true;
      logDebug(
        `LLM race gate ${v ? `→ ${v.decision}` : "→ null"} in ${
          Date.now() - startedAt
        }ms (${why}); cmd=${redactSensitive(command).slice(0, 80)}`,
        context,
      );
      resolve(v);
    };

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(
        "claude",
        [
          "-p",
          "--model",
          "haiku",
          "--output-format",
          "json",
          // This child is handed an UNTRUSTED command string to classify, so it
          // must not be able to act on it.
          ...CHILD_CLAUDE_NO_TOOLS_ARGS,
          "--no-session-persistence",
          "--max-budget-usd",
          "0.05",
          prompt,
        ],
        {
          env: { ...process.env, MARVEL_SECURITY_EVAL: MARVEL_RECURSION_TOKEN,
            // Stops this spawn recording our own prompt as guidance.
            // marvel-hook.sh suppresses only the capture hooks on this marker —
            // never the security gates, which still run in the child.
            MARVEL_SUPPRESS_CAPTURE: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logWarn(`LLM race gate spawn failed: ${msg}`, context);
      return finish(null, "spawn-failed");
    }

    // Hard deadline. Sends SIGTERM, then SIGKILL after 250ms grace.
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* already dead */
          }
        }, 250).unref();
      } catch {
        /* already dead */
      }
      finish(null, `timeout-${budgetMs}ms`);
    }, budgetMs);
    timer.unref();

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      logWarn(`LLM race gate process error: ${err.message}`, context);
      finish(null, "proc-error");
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (resolved) return;
      if (code !== 0) {
        logWarn(
          `LLM race gate exited ${code}: ${stderr.slice(0, 200)}`,
          context,
        );
        return finish(null, `exit-${code}`);
      }
      finish(parseClaudePResponse(stdout, context), "parsed");
    });
  });
}

/**
 * `claude -p --output-format json` returns a wrapper object whose
 * `result` field is the model's text. We require that text to be a
 * single-line JSON `{decision, reason}`. Anything else → null.
 *
 * Exported for direct unit testing: the caller's test seam replaces the whole
 * evaluator, so tests through it never reach this parser.
 *
 * Text with more than one `"decision":` fragment (e.g. the model narrates "I
 * considered deny but went with allow") is rejected as ambiguous, because a
 * first-match regex could pick the wrong one.
 */
export function parseClaudePResponse(
  stdout: string,
  context?: LogContext,
): RaceLlmResult | null {
  try {
    const wrapper = JSON.parse(stdout) as { result?: unknown };
    const result = typeof wrapper.result === "string" ? wrapper.result : "";

    // Reject ambiguous output with multiple decision fragments.
    const decisionCount = (result.match(/"decision"\s*:/g) ?? []).length;
    if (decisionCount > 1) {
      logWarn(
        `LLM race gate response has ${decisionCount} decision fragments — rejecting as ambiguous`,
        context,
      );
      return null;
    }

    // The model may wrap its JSON in code fences or extra prose despite
    // the prompt; pull the first {…} block defensively.
    const match = result.match(/\{[^{}]*"decision"[^{}]*\}/);
    if (!match) {
      logWarn(`LLM race gate response missing decision JSON: ${result.slice(0, 200)}`, context);
      return null;
    }
    const decoded = JSON.parse(match[0]) as Partial<RaceLlmResult>;
    if (
      decoded.decision !== "allow" &&
      decoded.decision !== "deny" &&
      decoded.decision !== "ask"
    ) {
      return null;
    }
    return {
      decision: decoded.decision,
      reason: typeof decoded.reason === "string" ? decoded.reason : "",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn(`LLM race gate parse error: ${msg}`, context);
    return null;
  }
}
