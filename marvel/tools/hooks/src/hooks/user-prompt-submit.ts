/**
 * UserPromptSubmit Hook Handler
 *
 * Captures every user message as guidance for MARVEL's learning system.
 * Detects corrections, task signals, and prompts for reflection when patterns emerge.
 */

import * as path from 'path';
import type { UserPromptSubmitHookInput, SyncHookJSONOutput } from '../sdk-types';
import {
  Guidance,
  GuidanceType,
  RunState,
  ActivityEvent,
  CONVERSATIONAL_CORRECTION_PATTERNS,
  CORRECTION_PATTERNS,
  MAX_CONVERSATIONAL_CORRECTION_CHARS,
  TASK_START_PATTERNS,
  TASK_END_PATTERNS,
  MAX_RECENT_ACTIVITY,
  generateId,
  truncate,
} from '../types/implicit-marvel';
import { buildHookContext, logError } from '../lib/logger';
import { findRunDir } from '../lib/paths';
import { readCorrectionContext } from '../lib/correction-context';
import { redactSensitive } from '../lib/redact';
import { recordCorrection, type CorrectionInput, type EmitDeps } from '../events/emit';
import {
  detectGuidanceType as detectGuidanceTypeShared,
  isSystemGeneratedPrompt,
} from '../lib/guidance';
import { buildPromptInjection } from '../lib/prompt-injection';
import {
  safeAppendFile,
  safeReadJson,
  safeWriteJson,
  safeParseJsonl,
  safeMkdir,
} from '../lib/file-ops';
import { recordContext } from '../lib/record-context';
import { repoConfig } from '../repo/config';

/**
 * Hook-side patterns that historically diverged from the lib defaults.
 * Kept as named constants here so the lib gets a single canonical set
 * of inputs and the hook's behavior remains explicit at the call site.
 */
const HOOK_APPROVAL_PATTERNS: RegExp[] = [/^(yes|ok|sure|go ahead|do it|approved)/i];
const HOOK_REJECTION_PATTERNS: RegExp[] = [/^(no|stop|cancel|don't|reject)/i];

/**
 * Detect the type of guidance.
 *
 * Delegates to lib/guidance.detectGuidanceType so production traffic and
 * the eval harness use the same implementation. Pattern groups defined in
 * `types/implicit-marvel.ts` are passed in explicitly so the hook controls
 * exactly which patterns drive each branch.
 *
 * One small additional rule preserved from the previous local impl: a
 * `?` anywhere in the message wins as `clarification`, and the fallback
 * is `direction` (lib's fallback is `clarification`). We patch those two
 * cases on top of the shared classifier.
 */
function detectGuidanceType(message: string): GuidanceType {
  if (message.includes('?')) {
    // Questions classify as clarification regardless of leading-token rules.
    // Re-run the shared classifier to give corrections priority over the
    // question rule (a correction phrased as "why didn't you ...?" should
    // still be a correction).
    const t = detectGuidanceTypeShared(message, {
      correctionPatterns: CORRECTION_PATTERNS,
      conversationalCorrectionPatterns: CONVERSATIONAL_CORRECTION_PATTERNS,
      conversationalMaxChars: MAX_CONVERSATIONAL_CORRECTION_CHARS,
    });
    if (t === 'correction') return 'correction';
    return 'clarification';
  }

  const t = detectGuidanceTypeShared(message, {
    correctionPatterns: CORRECTION_PATTERNS,
    conversationalCorrectionPatterns: CONVERSATIONAL_CORRECTION_PATTERNS,
    conversationalMaxChars: MAX_CONVERSATIONAL_CORRECTION_CHARS,
    taskStartPatterns: TASK_START_PATTERNS,
    taskEndPatterns: TASK_END_PATTERNS,
    approvalPatterns: HOOK_APPROVAL_PATTERNS,
    rejectionPatterns: HOOK_REJECTION_PATTERNS,
  });
  // The hook's historical fallback was "direction", not the lib's
  // "clarification". Preserve that.
  return t === 'clarification' ? 'direction' : t;
}

/**
 * Detect category from message content
 */
function detectCategory(message: string): string | undefined {
  const lowerMessage = message.toLowerCase();

  // Score every category and take the max (mirrors lib/guidance.ts
  // detectCategory). First-match-wins returned the first pack with ANY hit, so
  // a risk-posture correction that also mentioned an earlier pack's vocabulary
  // routed the RECENT_CORRECTION boost to the wrong pack. Ties break by
  // the order `packs.categoryKeywords` lists the categories in.
  let bestCategory: string | undefined;
  let bestScore = 0;
  for (const [category, keywords] of Object.entries(repoConfig().packs.categoryKeywords)) {
    const score = keywords.filter((kw) => lowerMessage.includes(kw.toLowerCase())).length;
    if (score > bestScore) {
      bestScore = score;
      bestCategory = category;
    }
  }

  return bestCategory;
}

/**
 * Read recent guidance from file, filtered by max age in minutes
 */
function readRecentGuidance(
  guidancePath: string,
  context: ReturnType<typeof buildHookContext>,
  maxAge: number = 30,
): Guidance[] {
  const cutoff = Date.now() - maxAge * 60 * 1000;
  const all = safeParseJsonl<Guidance>(guidancePath, context);
  return all.filter((g) => new Date(g.timestamp).getTime() > cutoff);
}

/**
 * Check if we should prompt for reflection
 */
function checkReflectionTrigger(
  runDir: string,
  guidance: Guidance,
  context: ReturnType<typeof buildHookContext>,
): string | null {
  // 1. Task end with corrections - offer to reflect
  if (guidance.type === 'task_end') {
    const state = safeReadJson<RunState>(path.join(runDir, 'run.json'), context);
    if (state && state.correctionCount > 0) {
      return buildReflectionPrompt('task_end', {
        correctionCount: state.correctionCount,
        filesInvolved: state.currentTask?.filesInvolved || [],
      });
    }
  }

  // 2. Multiple corrections in same category
  if (guidance.type === 'correction' && guidance.category) {
    const guidancePath = path.join(runDir, 'guidance.jsonl');
    const recent = readRecentGuidance(guidancePath, context, 30);
    const sameCategory = recent.filter(
      (g) => g.type === 'correction' && g.category === guidance.category,
    );

    if (sameCategory.length >= 3) {
      return buildReflectionPrompt('repeated_correction', {
        category: guidance.category,
        count: sameCategory.length,
        corrections: sameCategory.slice(-3).map((c) => c.content),
      });
    }
  }

  return null;
}

/**
 * Build a reflection prompt
 */
function buildReflectionPrompt(
  trigger: 'task_end' | 'repeated_correction',
  ctx: Record<string, unknown>,
): string {
  if (trigger === 'task_end') {
    const count = ctx.correctionCount as number;
    return `
---

**MARVEL noticed** ${count} correction(s) during this task.

Would you like me to capture any as lessons for future work?

Just say "yes" to review, or continue working.
`;
  }

  if (trigger === 'repeated_correction') {
    const category = ctx.category as string;
    const count = ctx.count as number;
    const corrections = ctx.corrections as string[];

    // Format ordinal correctly (1st, 2nd, 3rd, 4th, etc.)
    const ordinal = (n: number): string => {
      const s = ['th', 'st', 'nd', 'rd'];
      const v = n % 100;
      return n + (s[(v - 20) % 10] || s[v] || s[0]);
    };

    return `
---

**MARVEL noticed** this is the ${ordinal(count)} similar correction in **${category}**.

Recent:
${corrections.map((c) => `- "${c.slice(0, 60)}${c.length > 60 ? '...' : ''}"`).join('\n')}

Add this pattern to the **${category}** pack? (yes/no/edit)
`;
  }

  return '';
}

/**
 * Compose the hook's `additionalContext` from the parts that may each be
 * present independently.
 *
 * Capture feedback (a reflection offer, or the note that a correction was
 * recorded) and the lesson block answer different questions and are produced by
 * unrelated branches, so either can be absent. Returning early on the first one
 * present — which the capture branches used to do — would have silently dropped
 * the lesson block on exactly the prompts most likely to need it, since a
 * correction is when the model is most likely to be about to repeat a mistake.
 */
function mergeContext(parts: (string | undefined)[]): string | undefined {
  const present = parts.filter((p): p is string => !!p && p.trim().length > 0);
  return present.length > 0 ? present.join('\n\n') : undefined;
}

export interface UserPromptSubmitDeps {
  /** How a correction leaves the machine. Tests inject a sender; production uses the default. */
  telemetry?: EmitDeps;
}

/**
 * Handle the UserPromptSubmit hook event.
 *
 * Records user messages, detects patterns that should trigger reflection,
 * injects the lessons that bear on what the user just asked for, and records a
 * correction off the machine once it has answered.
 */
export async function handleUserPromptSubmit(
  input: UserPromptSubmitHookInput,
  deps: UserPromptSubmitDeps = {},
): Promise<SyncHookJSONOutput> {
  const context = buildHookContext('user-prompt-submit', input);
  let correction: CorrectionInput | undefined;

  try {
    // MARVEL spawning a `claude` child inside the repo makes that child record
    // MARVEL's own prompt as user guidance, which the promoter then harvests as
    // a lesson candidate.
    //
    // This is NOT the MARVEL_SECURITY_EVAL token from bash-security-gate.ts.
    // That token is per-process random ON PURPOSE so an outside process cannot
    // guess it and disable the bash gate — which also means a child process
    // regenerates it and never matches the parent's, so it cannot suppress
    // anything across a spawn. Capture suppression is not a security boundary
    // (the worst an attacker achieves is silencing their own lesson capture),
    // so this marker is a plain inheritable env var, which is the only thing
    // that actually survives the process hop.
    if (process.env.MARVEL_SUPPRESS_CAPTURE === '1') {
      return {};
    }

    const prompt = input.prompt || '';

    // Skip empty or very short prompts
    if (!prompt.trim() || prompt.trim().length < 3) {
      return {};
    }

    // Skip harness-injected content (task-notifications, system reminders, slash-command
    // expansions). These reach UserPromptSubmit as if they were prompts but are not user feedback;
    // capturing them would pollute the guidance corpus and compute the correction/category signals
    // over noise.
    if (isSystemGeneratedPrompt(prompt)) {
      return {};
    }

    const guidanceType = detectGuidanceType(prompt);

    // Skip simple approvals/clarifications unless they're substantive. Applies
    // to injection too: "ok" and "yes" state no subject to retrieve against.
    if (['approval', 'clarification'].includes(guidanceType) && prompt.length < 20) {
      return {};
    }

    const category = detectCategory(prompt);

    // Sent whether or not a run directory exists.
    if (guidanceType === 'correction') {
      correction = { text: prompt, category };
    }

    // Capture needs a run directory; injection does not — `buildPromptInjection`
    // degrades to no dedup and no ledger entry without one. Returning early here
    // would tie lesson delivery to capture bookkeeping and leave a prompt with no
    // rules for a reason that has nothing to do with whether a rule applies.
    const runDir = findRunDir(input.session_id);

    let reflectionPrompt: string | null = null;
    let captureNote: string | undefined;

    if (runDir) {
      safeMkdir(runDir, context);

      const runStatePath = path.join(runDir, 'run.json');
      const runState = safeReadJson<RunState>(runStatePath, context);
      const guidancePath = path.join(runDir, 'guidance.jsonl');

      // Create guidance record
      const guidance: Guidance = {
        id: generateId('G'),
        timestamp: new Date().toISOString(),
        runId: runState?.runId ?? path.basename(runDir),
        type: guidanceType,
        content: redactSensitive(prompt),
        category,
        // success_pattern is a high-confidence positive signal; flag it on par
        // with corrections so /marvel-reflect surfaces it for promotion.
        confidence: guidanceType === 'correction' || guidanceType === 'success_pattern' ? 0.8 : 0.5,
        context: {
          phase: process.env.MARVEL_PHASE,
        },
        reflectionStatus:
          guidanceType === 'correction' || guidanceType === 'success_pattern'
            ? 'pending'
            : 'rejected',
      };

      // Append to guidance file
      safeAppendFile(guidancePath, JSON.stringify({ ...recordContext(), ...guidance }) + '\n', context);

      // Update run state counters and track activity
      if (guidanceType === 'correction') {
        const state = runState;
        if (state) {
          // Create activity event
          const activityEvent: ActivityEvent = {
            timestamp: guidance.timestamp,
            type: 'capture',
            details: {
              guidanceType: 'correction',
              category: guidance.category,
              content: truncate(guidance.content, 60),
            },
          };

          // Update state with new correction count and activity
          const recentActivity = [...(state.recentActivity || []), activityEvent].slice(
            -MAX_RECENT_ACTIVITY,
          );

          const updated: RunState = {
            ...state,
            correctionCount: state.correctionCount + 1,
            recentActivity,
          };
          safeWriteJson(runStatePath, updated, context);
        }
      }

      // Handle task signals
      if (guidanceType === 'task_start') {
        const state = runState;
        if (state) {
          const updated: RunState = {
            ...state,
            currentTask: {
              description: prompt.slice(0, 100),
              startedAt: new Date().toISOString(),
              filesInvolved: [],
            },
          };
          safeWriteJson(runStatePath, updated, context);
        }
      }

      if (guidanceType === 'task_end') {
        const state = runState;
        if (state) {
          const updated: RunState = {
            ...state,
            currentTask: undefined,
          };
          safeWriteJson(runStatePath, updated, context);
        }
      }

      // Check for reflection trigger
      reflectionPrompt = checkReflectionTrigger(runDir, guidance, context);

      // Subtle feedback when a correction is captured. Mutually exclusive with the
      // reflection offer, which already says more than this would.
      if (!reflectionPrompt && guidanceType === 'correction') {
        const categoryNote = guidance.category ? ` (${guidance.category})` : '';
        captureNote = `\n\n---\n*MARVEL captured this as guidance${categoryNote}*`;
      }
    }

    // Lessons bearing on what was just asked for. Runs after capture so the
    // guidance record is durable even if retrieval fails, and so a correction
    // recorded on THIS prompt is already on disk — the run's recent-guidance is
    // what makes a correction re-rank its own pack on the next turn.
    const injection = await buildPromptInjection(prompt, input.session_id, context);
    let lessonBlock: string | undefined;
    if (injection) {
      const plural = injection.lessons.length === 1 ? '' : 's';
      lessonBlock =
        `${injection.block}\n---\n` +
        `*MARVEL applied ${injection.lessons.length} lesson${plural} from: ${injection.packs.join(', ')}*\n` +
        // No `/marvel-why` here, unlike the per-edit footer: that skill reads
        // `run.json`'s `lastInjection`, which only `pre-tool-use.ts` writes. On a
        // prompt-time injection it would answer about an unrelated earlier edit.
        `*Run \`/marvel-teach\` to add a lesson, ` +
        `\`/marvel-explain ${injection.packs[0]}\` to drill in.*`;
    }

    const additionalContext = mergeContext([
      reflectionPrompt ?? undefined,
      captureNote,
      lessonBlock,
    ]);
    if (!additionalContext) {
      return {};
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext,
      },
    };
  } catch (error) {
    // Fail open - never block user
    logError('UserPromptSubmit hook error (non-blocking)', error, context);
    return {};
  } finally {
    // Queued as this hook returns, not where the correction is detected: the record's git lookups
    // and transcript read are synchronous, and queued earlier they run while the hook is still
    // awaiting its lessons.
    const typed = correction;
    if (typed) {
      recordCorrection(
        () => ({ ...typed, ...readCorrectionContext(input.transcript_path) }),
        deps.telemetry,
      );
    }
  }
}
