/**
 * PreToolUse Hook — Consolidated Single Handler
 *
 * Runs before every tool execution. Responsibilities:
 * 1. Bash security gate (allowlist / denylist / LLM evaluation)
 * 2. Command warnings from `marvel/repo.json`
 * 3. This repository's edit gates and nudges
 * 4. Pack lesson injection for Edit/Write operations
 *
 * The handler asks for confirmation when it cannot inspect Bash or identify
 * the tool from the input. Other tool checks are advisory on hook failure.
 */

import * as path from 'path';
import type { PreToolUseHookInput, SyncHookJSONOutput } from '../sdk-types';
import type { RunState, Guidance, PackRelevance } from '../types/implicit-marvel';
import { MAX_RECENT_ACTIVITY, SESSION_CONTEXT_LIMITS } from '../types/implicit-marvel';
import type { ActivityEvent } from '../types/implicit-marvel';
import { buildHookContext, logDebug, logError, type LogContext } from '../lib/logger';
import { findRunDir } from '../lib/paths';
import { safeReadJson, safeWriteJson, safeParseJsonl } from '../lib/file-ops';
import { evaluateBashCommandFast } from '../lib/bash-security-gate';
import {
  BASH_INSPECTION_FAILURE_REASON,
  preToolUseAsk,
  unreadableInputResponse,
} from '../lib/security-llm';
import { isStyleDeny } from '../lib/external-rules';
import { appendInjection, editJoinKey } from '../lib/injection-log';
import { rewriteStyleCommand } from '../lib/style-rewrite';
import { repoConfig } from '../repo/config';
import { repoExtensions } from '../repo/extensions';
import type { EditContext } from '../repo/types';
import {
  buildEnhancedContext,
  loadAllPacks,
  calculateAllRelevance,
  selectRelevantPacks,
  findProjectRoot,
} from '../guardrails/pack-loader';
import {
  buildSeenIndex,
  emptySeenLessons,
  loadSeenLessons,
  markInjection,
  recordInjection,
  resetSeenLessons,
  type SeenLessonsState,
} from '../lib/seen-lessons';
import { lessonId, lessonKey } from '../lib/lesson-key';
import { projectFlowBlockReason, skillName } from '../lib/project-flow-gate';
import { settingsNudge } from '../lib/settings-nudge';
import { recordLessonInjections, type EmitDeps } from '../events/emit';
import {
  clearTriggerInjectionCache,
  commandSubject,
  injectTriggeredLessons,
  newTextOf,
  type TriggerSubject,
} from '../lib/trigger-injection';

/**
 * The lessons shown in sessions that have no run directory to record them in, kept for this process's lifetime. Keyed
 * by session and not by file, or every new file is shown the same top lessons again.
 */
const seenWithoutRun = new Map<string, SeenLessonsState>();

function seenWithoutRunFor(sessionKey: string): SeenLessonsState {
  const existing = seenWithoutRun.get(sessionKey);
  if (existing) return existing;
  const state = emptySeenLessons();
  seenWithoutRun.set(sessionKey, state);
  return state;
}

export function clearInjectionCache(): void {
  seenWithoutRun.clear();
  clearTriggerInjectionCache();
}

export function resetInjectionState(sessionId?: string): void {
  clearInjectionCache();
  const runDir = findRunDir(sessionId);
  if (runDir) resetSeenLessons(runDir);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GUIDANCE_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Read recent guidance entries from the current run's guidance.jsonl.
 * Returns entries from the last 30 minutes. Never throws.
 */
function readRecentGuidance(context: LogContext, sessionId?: string): Guidance[] {
  try {
    const runDir = findRunDir(sessionId);
    if (!runDir) return [];

    const guidancePath = path.join(runDir, 'guidance.jsonl');
    const allGuidance = safeParseJsonl<Guidance>(guidancePath, context);
    const cutoff = Date.now() - GUIDANCE_MAX_AGE_MS;

    return allGuidance.filter((g) => new Date(g.timestamp).getTime() > cutoff);
  } catch {
    return [];
  }
}

/**
 * Track an injection event in the run state (run.json).
 * Updates counters, activity log, and lastInjection. Never throws.
 */
function trackInjection(
  filePath: string,
  packNames: string[],
  lessonCount: number,
  relevanceScores: PackRelevance[],
  lessonPairs: { pack: string; title: string }[],
  context: LogContext,
  sessionId?: string,
): void {
  try {
    const runDir = findRunDir(sessionId);
    if (!runDir) return;

    const statePath = path.join(runDir, 'run.json');
    const state = safeReadJson<RunState>(statePath, context);
    if (!state) return;

    // Build activity event
    const activityEvent: ActivityEvent = {
      timestamp: new Date().toISOString(),
      type: 'injection',
      details: {
        file: path.basename(filePath),
        packs: packNames,
        lessonCount,
        // Each title is paired with its pack so the utility ledger (summarizeRun)
        // can correlate the right lesson with the right pack.
        lessons: lessonPairs,
      },
    };

    // Persist the injection to the durable log too. recentActivity (below) is a small
    // ring buffer that soon evicts injection events, so the utility ledger reads
    // injections.jsonl instead. Append-only + fail-open; never breaks the edit.
    appendInjection(runDir, {
      timestamp: activityEvent.timestamp,
      file: editJoinKey(filePath),
      packs: packNames,
      lessons: lessonPairs,
    });

    // Update pack injection counts
    const packInjectionCounts = { ...state.packInjectionCounts };
    for (const pack of packNames) {
      packInjectionCounts[pack] = (packInjectionCounts[pack] || 0) + 1;
    }

    // Append activity event, cap at MAX_RECENT_ACTIVITY
    const recentActivity = [...(state.recentActivity || []), activityEvent].slice(
      -MAX_RECENT_ACTIVITY,
    );

    const updated: RunState = {
      ...state,
      // NOTE: Do not increment toolCallCount here — handlePostToolUse already
      // increments it for every tool call. Incrementing here would double-count
      // Edit/Write operations that trigger pack injection.
      recentActivity,
      packInjectionCounts,
      lastInjection: {
        file: filePath,
        packs: packNames,
        relevanceScores,
        lessons: lessonPairs.map((l) => l.title),
      },
    };

    safeWriteJson(statePath, updated, context);
  } catch {
    // Tracking failure must never propagate
  }
}

/**
 * The text of the pending edit, for content-aware lesson ranking. Each field is
 * capped independently so a large `content` can't crowd out the `new_string`
 * that says what actually changed.
 */
const EDIT_CONTENT_MAX_CHARS = 4000;

function editTextOf(toolInput: Record<string, unknown>): string | undefined {
  const parts = [toolInput.old_string, toolInput.new_string, toolInput.content]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.slice(0, EDIT_CONTENT_MAX_CHARS));
  return parts.length > 0 ? parts.join('\n') : undefined;
}

const BLOCK_SEPARATOR = '\n\n';

function triggerSubjectOf(
  toolName: string,
  toolInput: Record<string, unknown>,
): TriggerSubject | undefined {
  if (toolName === 'Bash') {
    const text = commandSubject(toolInput);
    return text ? { kind: 'command', text } : undefined;
  }
  if (toolName !== 'Edit' && toolName !== 'Write') return undefined;
  const text = newTextOf(toolInput);
  const filePath = toolInput.file_path;
  return text && typeof filePath === 'string' ? { kind: 'content', text, filePath } : undefined;
}

function renderWarnings(warnings: string[]): string {
  return '## MARVEL Warnings\n\n' + warnings.map((w) => `- ${w}`).join('\n');
}

/**
 * The path-triggered block for an Edit or Write: lessons of the packs selected for the file.
 * Undefined on every quiet path, so the caller still delivers warnings and other triggers.
 */
async function pathInjectionBlock(
  toolInput: Record<string, unknown>,
  context: LogContext,
  sessionId: string | undefined,
  telemetry: EmitDeps | undefined,
): Promise<{ block: string; lessonIds: Set<string> } | undefined> {
  const filePath = toolInput.file_path as string;
  const injectionRunDir = findRunDir(sessionId);

  // Read recent guidance from the run directory
  const recentGuidance = readRecentGuidance(context, sessionId);

  // Resolve the run dir up front so the persisted seen-lessons map
  // can be consulted (per-run dedup, survives daemon restarts).
  const seenState = injectionRunDir
    ? loadSeenLessons(injectionRunDir)
    : seenWithoutRunFor(sessionId ?? '');
  const seenIndex = buildSeenIndex(seenState);

  // Load packs and calculate relevance
  const { packs } = await loadAllPacks();
  const relevanceScores = calculateAllRelevance(filePath, packs, recentGuidance);
  const relevantPacks = selectRelevantPacks(filePath, packs, recentGuidance, {
    alreadyShown: (pack, lesson) => seenIndex.get(pack)?.has(lessonKey(lesson)) ?? false,
  });

  // Build the dedup-aware MARVEL Context block. Lessons already shown
  // earlier in this run are omitted entirely.
  // Reuse the packs already selected above instead of re-scoring.
  const built = await buildEnhancedContext(filePath, recentGuidance, {
    seenIndex,
    currentSeq: seenState.injectionSeq + 1,
    preselectedPacks: relevantPacks,
    emitSeenSummary: false,
    editContent: editTextOf(toolInput),
  });

  if (built && relevantPacks.length > 0) {
    const newLessonsCount = Object.values(built.shownByPack).reduce(
      (sum, keys) => sum + keys.length,
      0,
    );
    const reminderCount = Object.values(built.remindedByPack).reduce(
      (sum, keys) => sum + keys.length,
      0,
    );
    const suppressedCount = Object.values(built.suppressedByPack).reduce((sum, n) => sum + n, 0);

    // Record the injection event before any early return. A silent
    // injection still advances the run's ordinal — otherwise a quiet
    // stretch freezes the clock and no lesson comes off cooldown.
    // Reminders restart the cooldown alongside newly-shown lessons.
    const recorded: Record<string, string[]> = { ...built.shownByPack };
    for (const [packName, keys] of Object.entries(built.remindedByPack)) {
      recorded[packName] = [...(recorded[packName] ?? []), ...keys];
    }
    if (injectionRunDir) markInjection(injectionRunDir, recorded);
    else recordInjection(seenState, recorded);

    if (newLessonsCount === 0 && reminderCount === 0) return undefined;

    // Reminded packs count as injected: the model saw those titles on this
    // edit. Omitting them would log a packs:[] record, which the adherence
    // join reads as "no injection" and scores into the baseline arm, so a
    // reminder-only edit would contaminate the control group it is
    // measured against and shadow the file's real earlier injection.
    const packNames = [
      ...new Set([...Object.keys(built.shownByPack), ...Object.keys(built.remindedByPack)]),
    ];
    // Resolve titles from the keys actually rendered rather than the raw
    // pack lessons. Map keys → titles via each pack's lesson list using
    // the same lessonKey hash buildEnhancedContext uses internally, so the
    // two stay in lock-step. Reminded keys count exactly like shown ones:
    // the utility ledger derives every per-lesson counter from this array,
    // so leaving reminders out would keep them out of the inject_count
    // denominator — a lesson re-surfaced *because* it keeps mattering
    // would look artificially clean and dodge demotion, while the pack-level
    // views above count the same exposure.
    const lessonPairs: { pack: string; title: string }[] = [];
    for (const pack of relevantPacks) {
      const shown = [
        ...(built.shownByPack[pack.name] ?? []),
        ...(built.remindedByPack[pack.name] ?? []),
      ];
      if (shown.length === 0) continue;
      const shownSet = new Set(shown);
      for (const lesson of pack.lessons) {
        if (shownSet.has(lessonKey(lesson))) {
          // Pair each title with the pack it came from so the utility
          // ledger correlates them correctly (no packs×titles cross-product).
          lessonPairs.push({ pack: pack.name, title: lesson.title });
        }
      }
    }

    // Track the injection in run state. Use the count of *newly
    // shown* lessons so /marvel-status reflects only what the
    // model actually saw in this injection.
    trackInjection(
      filePath,
      packNames,
      newLessonsCount,
      relevanceScores,
      lessonPairs,
      context,
      sessionId,
    );

    // Build footer. The hint line is intentionally short
    // and only emitted when an injection actually happens, so it costs
    // nothing on the fast path.
    // A reminder-only injection has no newly-shown packs, so name the
    // packs the reminders came from instead — an empty pack list and an
    // `undefined` drill-in target would be worse than no footer.
    const footerPacks = packNames.length > 0 ? packNames : Object.keys(built.remindedByPack);
    const packList = footerPacks.join(', ');
    const plural = newLessonsCount !== 1 ? 's' : '';
    const reminderNote = reminderCount > 0 ? `, ${reminderCount} re-surfaced` : '';
    const dedupNote =
      suppressedCount > 0 ? ` (+${suppressedCount} already-shown this run, suppressed)` : '';
    const footer = `\n\n---\n*MARVEL applied ${newLessonsCount} lesson${plural}${reminderNote} from: ${packList}${dedupNote}*\n*Run \`/marvel-why\` to see why these were selected, \`/marvel-teach\` to add one, \`/marvel-explain ${footerPacks[0]}\` to drill in.*`;

    const shownInFull = relevantPacks.flatMap((pack) => {
      const shown = new Set(built.shownByPack[pack.name] ?? []);
      return pack.lessons
        .filter((lesson) => shown.has(lessonKey(lesson)))
        .map((lesson) => ({
          lessonId: lessonId(pack.name, lesson.title),
          pack: pack.name,
          trigger: 'path' as const,
        }));
    });
    recordLessonInjections(shownInFull, telemetry);

    return {
      block: built.block + footer,
      lessonIds: new Set(shownInFull.map((shown) => shown.lessonId)),
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export interface PreToolUseDeps {
  /** How injection records leave the machine. Tests inject a sender; production uses the default. */
  telemetry?: EmitDeps;
}

export async function handlePreToolUse(
  input: PreToolUseHookInput,
  deps: PreToolUseDeps = {},
): Promise<SyncHookJSONOutput> {
  if (typeof input?.tool_name !== 'string' || !input.tool_name) {
    return unreadableInputResponse('pre-tool-use');
  }
  try {
    const context = buildHookContext('pre-tool-use', input);
    const toolName = input.tool_name;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const warnings: string[] = [];
    let additionalContext: string | undefined;
    let shownByPath: Set<string> | undefined;

    // Captured Bash decision from the fast deterministic gate. We DO NOT
    // return immediately on allow/deny — that would skip the warning
    // collection below and the model would never see those reminders for
    // allowlisted commands (`pnpm build` matches allow-pnpm-safe and can
    // still carry a warning). Deny is the one case where we COULD short-
    // circuit safely (the command won't run), but we still collect
    // warnings so the model sees why it's being blocked AND any other
    // hygiene feedback in one shot.
    let bashDecision: { kind: 'deny'; reason: string } | { kind: 'allow'; reason: string } | null =
      null;
    // An in-flight convention rewrite (npm→pnpm, python→uv) to emit via updatedInput.
    let bashRewrite: { rewritten: string; note: string } | null = null;

    if (toolName === 'Skill') {
      const reason = projectFlowBlockReason(input.transcript_path, skillName(toolInput));
      return reason
        ? {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: reason,
            },
          }
        : {};
    }

    // ------------------------------------------------------------------
    // Bash tool checks
    // ------------------------------------------------------------------
    if (toolName === 'Bash') {
      const command = (toolInput.command as string) || '';

      // Fast deterministic gate (denylist / allowlist).
      // No LLM here — that lives in PermissionRequest. When no
      // deterministic layer matches we emit no permissionDecision (Claude
      // Code's own resolver — `auto` mode etc. — runs and may invoke
      // PermissionRequest for the LLM second-opinion).
      try {
        const secResult = evaluateBashCommandFast(command, context);
        if (secResult?.decision === 'deny') {
          if (isStyleDeny(secResult.ruleId)) {
            // A style/convention deny (npm/python/pip/yarn) — try to AUTO-REWRITE the
            // command to the approved tool (pnpm/uv) in-flight via updatedInput. If the
            // command is too ambiguous to rewrite safely, warn and let
            // PermissionRequest decide, which denies it with the rule's reason.
            const rw = rewriteStyleCommand(command, secResult.reason);
            if (rw) {
              bashRewrite = rw;
            } else {
              warnings.push(`${secResult.reason} (will require approval)`);
            }
          } else {
            bashDecision = { kind: 'deny', reason: secResult.reason };
          }
        } else if (secResult?.decision === 'allow') {
          bashDecision = { kind: 'allow', reason: secResult.reason };
        }
      } catch (err) {
        logError('Bash inspection failed', err, context);
        return preToolUseAsk(BASH_INSPECTION_FAILURE_REASON);
      }

      // This repository's command warnings
      try {
        const trimmed = command.trim();
        for (const { pattern, message } of repoConfig().commandWarnings) {
          if (new RegExp(pattern).test(trimmed)) warnings.push(message);
        }
      } catch {
        // Non-critical
      }
    }

    // ------------------------------------------------------------------
    // Edit / Write tool — this repository's edit gates, then its nudges. A deny
    // returns at once: the write must not run, and the reason is what the model reads.
    // ------------------------------------------------------------------
    if (toolName === 'Edit' || toolName === 'Write') {
      const editContext = (): EditContext => ({
        toolName,
        toolInput,
        projectRoot: findProjectRoot(),
        cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
        // Looked up only when read, so a failed lookup cannot open a gate that never asks for it.
        get runDir() {
          return findRunDir(input.session_id);
        },
        sessionId: input.session_id,
      });
      for (const editGate of repoExtensions.editGates) {
        try {
          const denied = editGate(editContext());
          if (denied) {
            logDebug(`PreToolUse edit gate denied: ${denied.gate}`, context);
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: denied.reason,
              },
            };
          }
        } catch (err) {
          logError('Edit gate error (fail-open)', err, context);
        }
      }
      for (const editNudge of [settingsNudge, ...repoExtensions.editNudges]) {
        try {
          const nudge = editNudge(editContext());
          if (nudge) warnings.push(nudge);
        } catch {
          // Non-critical
        }
      }
    }

    // ------------------------------------------------------------------
    // Edit / Write tool — pack lesson injection
    // ------------------------------------------------------------------
    if ((toolName === 'Edit' || toolName === 'Write') && toolInput.file_path) {
      try {
        const pathInjection = await pathInjectionBlock(
          toolInput,
          context,
          input.session_id,
          deps.telemetry,
        );
        additionalContext = pathInjection?.block;
        shownByPath = pathInjection?.lessonIds;
      } catch (err) {
        const health = logError('Pack injection error (fail-open)', err, context);
        additionalContext = health?.notifyModel;
        // Fail-open: proceed without injected context
      }
    }

    // ------------------------------------------------------------------
    // Command and content triggers. A denied command does not run, so it gets none.
    // ------------------------------------------------------------------
    const subject = triggerSubjectOf(toolName, toolInput);
    if (subject && bashDecision?.kind !== 'deny') {
      try {
        const pending = [
          warnings.length > 0 ? renderWarnings(warnings) : undefined,
          additionalContext,
          bashRewrite?.note,
        ].filter((part): part is string => part !== undefined);
        const used = pending.reduce((sum, part) => sum + part.length + BLOCK_SEPARATOR.length, 0);
        const block = await injectTriggeredLessons(subject, {
          sessionId: input.session_id,
          agentId: input.agent_id,
          maxChars: SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP - used,
          alreadyInOutput: shownByPath,
          telemetry: deps.telemetry,
        });
        if (block) {
          additionalContext = additionalContext
            ? `${additionalContext}${BLOCK_SEPARATOR}${block}`
            : block;
        }
      } catch (err) {
        logError('Trigger injection error (fail-open)', err, context);
      }
    }

    // ------------------------------------------------------------------
    // Build output
    // ------------------------------------------------------------------
    let systemMessage: string | undefined;
    if (warnings.length > 0) {
      systemMessage = renderWarnings(warnings);
    }

    // Nothing to report and no permission decision — fast path
    if (!systemMessage && !additionalContext && !bashDecision && !bashRewrite) {
      return {};
    }

    // Merge warnings + additionalContext into a single string carried on
    // hookSpecificOutput.additionalContext, because the model needs to see
    // the warnings: Claude Code adds `additionalContext` to the model's
    // context and shows `systemMessage` to the user only
    // (https://code.claude.com/docs/en/hooks, "JSON output").
    const merged = (() => {
      if (systemMessage && additionalContext) {
        return `${systemMessage}\n\n${additionalContext}`;
      }
      return systemMessage ?? additionalContext;
    })();

    // A convention auto-rewrite: allow the (rewritten) command and replace its
    // args in-flight via updatedInput, so the approved tool runs without an approval
    // round-trip. Takes precedence over a plain decision (it IS the decision for this command).
    if (bashRewrite) {
      const ctx = merged ? `${bashRewrite.note}\n\n${merged}` : bashRewrite.note;
      logDebug(`PreToolUse output ready (style rewrite): ${bashRewrite.rewritten}`, context);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          permissionDecisionReason: bashRewrite.note,
          updatedInput: { command: bashRewrite.rewritten },
          additionalContext: ctx,
        },
      };
    }

    // If we have a Bash decision, emit it on hookSpecificOutput together
    // with any additionalContext + permissionDecisionReason. The
    // permissionDecision field and additionalContext can coexist on
    // PreToolUseHookSpecificOutput.
    if (bashDecision) {
      const out: SyncHookJSONOutput = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: bashDecision.kind,
          permissionDecisionReason: bashDecision.reason,
          ...(merged ? { additionalContext: merged } : {}),
        },
      };
      logDebug('PreToolUse output ready (with permission decision)', context);
      return out;
    }

    // No Bash decision — just deliver warnings / pack context.
    if (merged) {
      logDebug('PreToolUse output ready (context only)', context);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: merged,
        },
      };
    }

    return {};
  } catch (err) {
    const fallback: SyncHookJSONOutput =
      input.tool_name === 'Bash' ? preToolUseAsk(BASH_INSPECTION_FAILURE_REASON) : {};
    try {
      const context = buildHookContext('pre-tool-use', input);
      const health = logError('PreToolUse top-level error', err, context);
      if (health?.notifyModel) {
        return {
          hookSpecificOutput: {
            ...fallback.hookSpecificOutput,
            hookEventName: 'PreToolUse',
            additionalContext: health.notifyModel,
          },
        };
      }
    } catch {
      // Even logging must not propagate
    }
    return fallback;
  }
}
