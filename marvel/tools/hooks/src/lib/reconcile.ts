/**
 * Reconcile-on-write.
 *
 * The promotion path APPENDS each candidate lesson to a pack. The agent-memory
 * literature is emphatic that this is the biggest divergence from best practice:
 * production memory systems reconcile a candidate against the existing corpus
 * into a TYPED OP — ADD / UPDATE (supersede) / DELETE / NOOP (Mem0, Chhikara
 * 2025) — so duplicates and contradictions don't compound. And the check must be
 * LLM-judged, not content-matched: AgentPoison (NeurIPS 2024) shows content/
 * perplexity filters miss what an LLM consistency check catches, and a
 * deterministic token+polarity detector is too noisy.
 *
 * This module is the engine. A deterministic pre-filter (`selectSimilarLessons`)
 * bounds the LLM's context to the few most-similar existing lessons; an INJECTED
 * classifier judges the op. The classifier is a seam: production shells to
 * `claude -p` (no API key — reuses the promotion generalizer's pattern); tests
 * pass a fake, so the engine is fully testable offline. Nothing here mutates a
 * pack — `marvel-reconcile.ts` emits a human-review report; a person applies via
 * `/marvel-reflect`. Fail-safe by contract: any uncertainty degrades to ADD, so
 * a candidate is never silently lost.
 */

import { spawnSync } from 'child_process';
import { tokenize } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import { CHILD_CLAUDE_NO_TOOLS_ARGS } from './child-claude-args';
import { MARVEL_RECURSION_TOKEN } from './recursion-token';
import { logDebug, logWarn, type LogContext } from './logger';

export type ReconcileOp = 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP';

export interface ReconcileVerdict {
  op: ReconcileOp;
  /** Title of the existing lesson targeted (UPDATE/DELETE/NOOP). Absent for ADD. */
  target?: string;
  /** One-line justification, for the human reviewer. */
  reasoning: string;
}

/** The minimal candidate shape the engine needs (a subset of a promotion candidate). */
export interface ReconcileCandidate {
  pack: string;
  title: string;
  actionable: string;
}

/**
 * The classifier seam. Production = {@link llmReconcileClassifier}; tests pass a
 * deterministic fake. Returns null on failure (the engine then fails safe to ADD).
 */
export type ReconcileClassifier = (
  candidate: ReconcileCandidate,
  similar: Lesson[],
  context: LogContext,
) => ReconcileVerdict | null;

/** Existing lessons to surface to the classifier per candidate. */
export const SIMILAR_K = 5;

/**
 * The K existing lessons most similar to the candidate by token overlap
 * (deterministic — the same `tokenize` primitive pack-loader uses). This bounds the
 * LLM context and is the only similarity heuristic; the LLM makes the call.
 */
export function selectSimilarLessons(
  candidate: ReconcileCandidate,
  existing: Lesson[],
  k: number = SIMILAR_K,
): Lesson[] {
  const candTokens = tokenize(`${candidate.title} ${candidate.actionable}`);
  if (candTokens.size === 0) return [];

  const scored = existing.map((lesson) => {
    const t = tokenize(`${lesson.title} ${lesson.actionable}`);
    let overlap = 0;
    for (const tok of candTokens) if (t.has(tok)) overlap++;
    return { lesson, overlap };
  });

  return scored
    .filter((s) => s.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, k)
    .map((s) => s.lesson);
}

/**
 * The outcome of asking the classifier about one candidate, keeping "judged" apart from "could not be judged".
 * A check must not read a classifier failure as "no conflict"; {@link reconcileCandidate} is the write path and
 * folds the unjudged case into ADD.
 */
export type CandidateJudgement =
  | { judged: true; verdict: ReconcileVerdict; targetLesson?: Lesson }
  | { judged: false; reason: string };

/**
 * Judge one candidate against `existing`. A non-ADD verdict is judged only when it targets one of the lessons
 * offered to the classifier; `targetLesson` is that offered object, so a caller can map it back to its pack.
 */
export function judgeCandidate(
  candidate: ReconcileCandidate,
  existing: Lesson[],
  classify: ReconcileClassifier,
  context: LogContext,
): CandidateJudgement {
  const similar = selectSimilarLessons(candidate, existing);
  if (similar.length === 0) {
    return { judged: true, verdict: { op: 'ADD', reasoning: 'No similar existing lesson — genuinely new.' } };
  }

  let verdict: ReconcileVerdict | null = null;
  try {
    verdict = classify(candidate, similar, context);
  } catch (e) {
    logWarn(`reconcile classifier threw: ${String(e)}`, context);
  }
  if (!verdict) {
    return { judged: false, reason: 'Classifier unavailable — defaulting to ADD (append).' };
  }
  if (verdict.op === 'ADD') return { judged: true, verdict };

  const targetLesson = verdict.target ? similar.find((l) => l.title === verdict.target) : undefined;
  if (!targetLesson) {
    return { judged: false, reason: `Op ${verdict.op} targeted an unlisted lesson — defaulting to ADD.` };
  }
  return { judged: true, verdict, targetLesson };
}

/**
 * Reconcile one candidate → typed op. Fail-safe to ADD: a null classifier or a verdict targeting a lesson that
 * wasn't offered degrade to ADD, matching the append behavior so a candidate is never lost to a reconciliation
 * glitch.
 */
export function reconcileCandidate(
  candidate: ReconcileCandidate,
  existing: Lesson[],
  classify: ReconcileClassifier,
  context: LogContext,
): ReconcileVerdict {
  const judgement = judgeCandidate(candidate, existing, classify, context);
  return judgement.judged ? judgement.verdict : { op: 'ADD', reasoning: judgement.reason };
}

// --- production classifier (claude -p) --------------------------------------

// Sonnet 5.6 for higher-quality ADD/UPDATE/DELETE classification — the verdict
// drives real pack-file mutations under `--apply`, and reconcile runs off the
// hot path (not the Stop hook), so the extra latency is acceptable.
const RECONCILE_MODEL = 'sonnet';
const RECONCILE_TIMEOUT_MS = 30000; // Sonnet is slower than Haiku

// Candidate text is untrusted input to this prompt, and under `--apply` the
// verdict edits pack files. The child therefore runs without tools, and
// `judgeCandidate` rejects a target that was not offered, so an op can only touch
// a lesson already similar to the candidate. `--apply` leaves its edits
// uncommitted: review the diff before committing it.
function buildReconcilePrompt(candidate: ReconcileCandidate, similar: Lesson[]): string {
  const existing = similar
    .map((l, i) => `${i + 1}. TITLE: ${l.title}\n   RULE: ${l.actionable}`)
    .join('\n');
  return [
    'You are a coding-standards librarian reconciling a NEW candidate lesson against existing lessons, which may come from any pack.',
    'Classify the candidate into exactly one operation:',
    '- ADD: genuinely new knowledge not covered by any existing lesson.',
    '- UPDATE: supersedes/refines exactly one existing lesson (same subject, better/corrected guidance).',
    '- DELETE: directly CONTRADICTS one existing lesson such that the existing one should be retired.',
    '- NOOP: duplicates an existing lesson (adds nothing).',
    '',
    `CANDIDATE\nTITLE: ${candidate.title}\nRULE: ${candidate.actionable}`,
    '',
    `EXISTING LESSONS (only these may be targeted):\n${existing}`,
    '',
    'Respond with ONLY JSON: {"op":"ADD|UPDATE|DELETE|NOOP","target":"<exact existing TITLE, or empty for ADD>","reasoning":"<one line>"}',
  ].join('\n');
}

/** Parse the `claude --output-format json` response into a validated verdict. */
export function parseReconcileVerdict(stdout: string, similar: Lesson[]): ReconcileVerdict | null {
  let responseText = stdout;
  try {
    const wrapper = JSON.parse(stdout) as { result?: string };
    if (wrapper.result) responseText = wrapper.result;
  } catch {
    /* not wrapped — use as-is */
  }
  const fence = responseText.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) responseText = fence[1].trim();

  let parsed: { op?: string; target?: string; reasoning?: string };
  try {
    parsed = JSON.parse(responseText.trim()) as typeof parsed;
  } catch {
    return null;
  }

  const op = (parsed.op ?? '').toUpperCase();
  if (op !== 'ADD' && op !== 'UPDATE' && op !== 'DELETE' && op !== 'NOOP') return null;

  const verdict: ReconcileVerdict = {
    op,
    reasoning: parsed.reasoning?.trim() || '(no reasoning given)',
  };
  if (op !== 'ADD') {
    const target = parsed.target?.trim();
    // The target must match an offered lesson exactly; otherwise the engine's
    // guard will fail it safe to ADD.
    verdict.target = target && similar.some((l) => l.title === target) ? target : undefined;
  }
  return verdict;
}

/**
 * Production classifier — shells to `claude -p` (no API key; reuses the
 * promotion generalizer's invocation, including the recursion token that lets
 * the call through MARVEL's own bash gate). Returns null on any failure.
 */
export function llmReconcileClassifier(
  candidate: ReconcileCandidate,
  similar: Lesson[],
  context: LogContext,
): ReconcileVerdict | null {
  const prompt = buildReconcilePrompt(candidate, similar);
  try {
    const result = spawnSync(
      'claude',
      ['-p', prompt, '--model', RECONCILE_MODEL, '--output-format', 'json', ...CHILD_CLAUDE_NO_TOOLS_ARGS],
      {
        timeout: RECONCILE_TIMEOUT_MS,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        input: '',
        env: {
          ...process.env,
          MARVEL_SECURITY_EVAL: MARVEL_RECURSION_TOKEN,
          // Stops this spawn recording our own prompt as guidance.
          // marvel-hook.sh suppresses only the capture hooks on this marker —
          // never the security gates, which still run in the child.
          MARVEL_SUPPRESS_CAPTURE: "1",
          CLAUDE_PROJECT_DIR: undefined,
          MAX_THINKING_TOKENS: undefined,
          // High adaptive reasoning for the correctness-sensitive verdict; set
          // explicitly so the session default (medium) can't leak into this call.
          CLAUDE_CODE_EFFORT_LEVEL: 'high',
        },
      },
    );
    if (result.error || result.status !== 0 || !result.stdout) {
      logDebug('reconcile LLM call failed — defaulting to ADD', context);
      return null;
    }
    return parseReconcileVerdict(result.stdout, similar);
  } catch (e) {
    logWarn(`reconcile LLM error: ${String(e)}`, context);
    return null;
  }
}
