/**
 * Per-run verification outcome label.
 *
 * A weak, AGGREGATE diagnostic of whether a session's OWN verification commands
 * passed — the positive, verifiable signal the lesson-utility loop is missing
 * (corrections are only a negative proxy). This is explicitly NOT per-edit
 * causal credit: it answers "did this run's lint/test/build/format checks
 * pass, and did the user have to correct?", folded into one label at Stop.
 *
 * Pipeline:
 *   PostToolUse — detectVerification(command) classifies a Bash command;
 *     parseVerificationPassed(tool_response) reads pass/fail; a confident verdict
 *     is appended to <runDir>/verifications.jsonl (indeterminate → skipped).
 *   Stop — gradeOutcome(verdicts, correctionCount) folds them into one label,
 *     written to <runDir>/outcome.json.
 *   /marvel-status — surfaces the live grade.
 *
 * CI status is deliberately out of scope (post-push, async — not available at
 * Stop).
 */

import * as fs from "fs";
import * as path from "path";
import { redactSensitive } from "./redact";
import { recordContext } from './record-context';
import { repoConfig } from '../repo/config';

export type VerificationKind = "lint" | "test" | "build" | "typecheck" | "format";

export interface VerificationVerdict {
  timestamp: string;
  kind: VerificationKind;
  command: string;
  passed: boolean;
  exitCode?: number;
  outputTail?: string;
}

export type RunOutcomeLabel = "pass" | "mixed" | "fail" | "no-verification";

export interface RunOutcome {
  label: RunOutcomeLabel;
  verifications: number;
  passed: number;
  failed: number;
  corrections: number;
  computedAt: string;
}

const COMMAND_MAX = 200;
const OUTPUT_TAIL_MAX = 2000;
const NX_SUBCOMMANDS = new Set(["run", "run-many", "affected"]);

/** Peel package-manager / runner prefixes so detection sees the bare tool. */
function stripRunner(command: string): string {
  return command
    .trim()
    .replace(
      /^(?:pnpm\s+exec\s+|pnpm\s+run\s+|pnpm\s+dlx\s+|pnpm\s+|npm\s+exec\s+|npm\s+run\s+|npm\s+|npx\s+|yarn\s+|bunx\s+|bun\s+x\s+|bun\s+)+/i,
      "",
    );
}

/** Collect the Nx target tokens a command runs (from `-t a,b`, `--target=a`, a
 * direct `nx <target> <proj>`, or a `proj:target` token). */
function nxTargets(command: string): string[] {
  const tokens = command.split(/[\s,=]+/).filter(Boolean);
  const nxIdx = tokens.indexOf("nx");
  if (nxIdx === -1) return [];
  const after = tokens.slice(nxIdx + 1);
  const targets = new Set<string>();

  for (let i = 0; i < after.length; i++) {
    if (after[i] === "-t" || after[i] === "--target" || after[i] === "--targets") {
      for (let j = i + 1; j < after.length && !after[j].startsWith("-"); j++) {
        targets.add(after[j]);
      }
    }
  }
  // Direct form: `nx test foo` — first non-flag token that isn't a subcommand.
  const first = after.find((t) => !t.startsWith("-"));
  if (first && !NX_SUBCOMMANDS.has(first)) targets.add(first);
  // `nx run proj:target`
  for (const t of after) {
    const m = t.match(/^[\w.-]+:([\w-]+)$/);
    if (m) targets.add(m[1]);
  }
  return [...targets];
}

/**
 * Classify a Bash command as a verification command, or null. Recognizes Nx
 * lint/test/build/typecheck (run/run-many/affected and direct, incl. `py:*`
 * targets), `oxfmt --check` or `--list-different`, and `tsc --noEmit` or `tsgo --noEmit`. Returns the highest-signal
 * kind when several run together (test > build > typecheck > lint). A command none of these
 * match is tried against `verificationCommands` in `marvel/repo.json`.
 */
export function detectVerification(
  command: string,
  configured = repoConfig().verificationCommands,
): VerificationKind | null {
  if (!command) return null;
  const trimmed = command.trim();
  return (
    detectBuiltIn(command) ??
    configured.find(({ pattern }) => new RegExp(pattern).test(trimmed))?.kind ??
    null
  );
}

function detectBuiltIn(command: string): VerificationKind | null {
  const c = stripRunner(command);

  if (/\boxfmt\b/.test(c) && /(?:^|\s)--(?:check|list-different)(?:\s|$)/.test(c)) return "format";
  if (/\bts(?:c|go)\b/.test(c) && /--no-?emit/i.test(c)) return "typecheck";

  if (!/\bnx\b/.test(c)) return null;
  const targets = nxTargets(c);
  if (targets.length === 0) return null;
  const has = (re: RegExp) => targets.some((t) => re.test(t));
  // `py:check` is taken to include the tests, so it counts as the test signal.
  if (has(/^(?:py:)?test$|^py:check$/)) return "test";
  if (has(/^build$/)) return "build";
  if (has(/^(?:py:)?type-?check$/)) return "typecheck";
  if (has(/^(?:py:)?lint$/)) return "lint";
  return null;
}

/** Extract a text blob + any explicit error flag from an arbitrary tool_response. */
function extractResponse(toolResponse: unknown): {
  text: string;
  explicitFail: boolean | null;
  interrupted: boolean;
  exitCode?: number;
} {
  if (toolResponse == null) return { text: "", explicitFail: null, interrupted: false };
  if (typeof toolResponse === "string") {
    return { text: toolResponse, explicitFail: null, interrupted: false };
  }
  if (typeof toolResponse !== "object") {
    // A bare number/boolean tool_response carries no parseable output — treat as
    // indeterminate rather than stringifying it (avoids no-base-to-string).
    return { text: "", explicitFail: null, interrupted: false };
  }

  const o = toolResponse as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["stdout", "stderr", "output", "content", "text", "result", "message"]) {
    if (typeof o[key] === "string") parts.push(o[key]);
  }

  let explicitFail: boolean | null = null;
  if (o.is_error === true || o.isError === true || o.success === false) explicitFail = true;
  else if (o.success === true || o.is_error === false) explicitFail = false;
  const code = o.exitCode ?? o.exit_code ?? o.code;
  if (typeof code === "number") explicitFail = code !== 0;

  return {
    text: parts.length > 0 ? parts.join("\n") : JSON.stringify(o),
    explicitFail,
    interrupted: o.interrupted === true,
    ...(typeof code === "number" ? { exitCode: code } : {}),
  };
}

export function parseVerificationEvidence(toolResponse: unknown): {
  passed: boolean | null;
  exitCode?: number;
  outputTail?: string;
} {
  const { text, exitCode } = extractResponse(toolResponse);
  const outputTail = text ? redactSensitive(text).slice(-OUTPUT_TAIL_MAX) : undefined;
  return {
    passed: parseVerificationPassed(toolResponse),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(outputTail ? { outputTail } : {}),
  };
}

/**
 * Read pass/fail from a verification command's tool_response. Conservative:
 * returns null (caller records nothing) when the result is indeterminate, so a
 * mis-parse never pollutes the outcome. Prefers an explicit error flag/exit
 * code, then anchored Nx/oxfmt output markers.
 */
export function parseVerificationPassed(toolResponse: unknown): boolean | null {
  const { text, explicitFail, interrupted } = extractResponse(toolResponse);
  if (interrupted) return null; // user aborted — not a verification result
  if (explicitFail === true) return false;

  if (text) {
    // oxfmt --check
    if (/All matched files use the correct format/i.test(text)) return true;
    if (/Format issues found in above/i.test(text)) return false;

    // Nx
    if (
      /Failed tasks:|Running target \S+ failed|\bNX\b[^\n]*\bfailed\b|\bRan target\b[^\n]*\bfailed\b/i.test(
        text,
      )
    ) {
      return false;
    }
    if (/Successfully ran target/i.test(text)) return true;

    // Generic fallbacks
    if (/\bcommand failed\b|\bexit code [1-9]\d*\b/i.test(text)) return false;
  }

  if (explicitFail === false) return true;
  return null;
}

/**
 * Fold a run's verification verdicts + its correction count into one graded
 * label. Pass requires verifications that all passed AND no user corrections;
 * a clean-but-corrected run is `mixed` (the user still had to intervene).
 */
export function gradeOutcome(
  verdicts: VerificationVerdict[],
  correctionCount: number,
  computedAt: string,
): RunOutcome {
  const verifications = verdicts.length;
  const passed = verdicts.filter((v) => v.passed).length;
  const failed = verifications - passed;

  let label: RunOutcomeLabel;
  if (verifications === 0) label = "no-verification";
  else if (failed > 0 && passed === 0) label = "fail";
  else if (failed > 0) label = "mixed";
  else label = correctionCount > 0 ? "mixed" : "pass";

  return { label, verifications, passed, failed, corrections: correctionCount, computedAt };
}

// --- persistence (best-effort; never throws) -------------------------------

const VERIFICATIONS_FILE = "verifications.jsonl";
const OUTCOME_FILE = "outcome.json";

/** Append a verdict to <runDir>/verifications.jsonl. */
export function recordVerification(runDir: string, verdict: VerificationVerdict): void {
  try {
    const boundedVerdict = {
      ...recordContext(),
      ...verdict,
      command: redactSensitive(verdict.command).slice(0, COMMAND_MAX),
      ...(verdict.outputTail
        ? { outputTail: redactSensitive(verdict.outputTail).slice(-OUTPUT_TAIL_MAX) }
        : {}),
    };
    fs.appendFileSync(
      path.join(runDir, VERIFICATIONS_FILE),
      JSON.stringify(boundedVerdict) + "\n",
    );
  } catch {
    /* best-effort */
  }
}

export function readVerifications(runDir: string): VerificationVerdict[] {
  try {
    const raw = fs.readFileSync(path.join(runDir, VERIFICATIONS_FILE), "utf8");
    const out: VerificationVerdict[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as VerificationVerdict);
      } catch {
        /* skip malformed */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Write the folded outcome to <runDir>/outcome.json (atomic). */
export function writeRunOutcome(runDir: string, outcome: RunOutcome): void {
  try {
    const dest = path.join(runDir, OUTCOME_FILE);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(outcome, null, 2) + "\n");
    fs.renameSync(tmp, dest);
  } catch {
    /* best-effort */
  }
}

export function readRunOutcome(runDir: string): RunOutcome | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, OUTCOME_FILE), "utf8")) as RunOutcome;
  } catch {
    return null;
  }
}
