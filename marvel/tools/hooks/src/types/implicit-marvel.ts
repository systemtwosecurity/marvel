/**
 * Implicit MARVEL Type Definitions
 *
 * Types for the implicit MARVEL system that works transparently
 * through hooks without requiring explicit commands.
 */

import { execSync } from 'child_process';
import { accessSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { repoConfig } from '../repo/config';

/**
 * Activity event types for tracking MARVEL operations
 */
export type ActivityEventType =
  | 'injection'
  | 'capture'
  | 'reflection'
  | 'refresh'
  | 'tool_call'
  | 'tool_failure'
  | 'compaction'
  | 'subagent_start'
  | 'subagent_stop'
  | 'notification'
  | 'teammate_idle'
  | 'task_completed';

/**
 * Activity event for tracking MARVEL operations
 */
export interface ActivityEvent {
  timestamp: string;
  type: ActivityEventType;
  details: {
    // For injections
    file?: string;
    packs?: string[];
    lessonCount?: number;
    /**
     * Correctly-paired (pack, lesson title) entries actually shown in this
     * injection. The utility ledger reads this; pairing each title with the
     * pack it came from avoids the old packs×titles cross-product and is the
     * field the producer must populate for the ledger to be non-empty.
     */
    lessons?: { pack: string; title: string }[];
    // For captures
    guidanceType?: GuidanceType;
    category?: string;
    content?: string;
    // For relevance tracking (last injection)
    relevanceScores?: PackRelevance[];
    // For tool calls / failures
    tool?: string;
    input_summary?: string;
    // For lifecycle events (subagent, notification, teammate, task)
    [key: string]: unknown;
  };
}

/**
 * Run state persisted across the session
 */
export interface RunState {
  runId: string;
  sessionId?: string;
  transcriptPath?: string;
  startedAt: string;
  endedAt?: string;
  /** Guidance rows already archived; a resumed run archives only the rows after them. */
  archivedGuidanceCount?: number;
  endReason?: string;

  // Pack context
  activePacks: string[];
  packVersions: Record<string, string>;

  // Counters
  toolCallCount: number;
  correctionCount: number;

  // Reflection tracking
  lastReflectionAt?: string;
  pendingLessons: number;

  // Task tracking
  currentTask?: {
    description: string;
    startedAt: string;
    filesInvolved: string[];
  };

  // Activity tracking for visibility
  recentActivity: ActivityEvent[];
  packInjectionCounts: Record<string, number>;
  lastInjection?: {
    file: string;
    packs: string[];
    relevanceScores: PackRelevance[];
    lessons: string[];
  };
}

/**
 * Maximum number of recent activity events to keep
 */
export const MAX_RECENT_ACTIVITY = 20;

/**
 * Guidance types for capturing user feedback
 */
export type GuidanceType =
  | 'correction'
  | 'direction'
  | 'task_start'
  | 'task_end'
  | 'clarification'
  | 'approval'
  | 'rejection'
  /**
   * High-confidence positive signal: "that worked" / "it's fixed" / "perfect,
   * keep doing that". Distinct from `task_end` which only marks a boundary.
   * Used by /marvel-reflect to surface success-pattern lesson candidates.
   */
  | 'success_pattern';

/**
 * Guidance event structure
 */
export interface Guidance {
  id: string;
  timestamp: string;
  runId: string;

  // Classification
  type: GuidanceType;
  content: string;

  // Analysis
  category?: string;
  confidence: number;

  // Context
  context: {
    phase?: string;
    recentFile?: string;
    recentTool?: string;
    toolCallSequence?: number;
  };

  // Reflection status
  reflectionStatus: 'pending' | 'promoted' | 'rejected' | 'deferred';
  promotedTo?: string;
}

/**
 * Enhanced lesson with source tracking
 */
export interface EnhancedLesson {
  id: string;
  timestamp: string;
  runId?: string;

  // Classification
  category: string;
  confidence: number;
  recurrence: number;

  // Content
  title: string;
  description: string;
  actionable: string;

  // Source tracking
  source: {
    type:
      | 'user_guidance'
      | 'guardrail_violation'
      | 'verification_failure'
      | 'ci_failure'
      | 'review_comment'
      | 'production_error';
    reference?: string;
    userWords?: string;
  };

  // Examples
  examples?: {
    before?: string;
    after?: string;
    file?: string;
  };
}

/**
 * Pack relevance scoring result
 */
export interface PackRelevance {
  packName: string;
  score: number;
  reasons: string[];
}

/**
 * Potential lesson extracted from guidance
 */
export interface PotentialLesson {
  category: string;
  corrections: Guidance[];
  confidence: number;
  suggestedTitle: string;
}

/**
 * Session statistics for reflection
 */
export interface SessionStats {
  correctionCount: number;
  toolCallCount: number;
  filesInvolved: string[];
  durationMinutes: number;
  tasksCompleted: number;
}

/**
 * Relevance scoring weights
 */
export const RELEVANCE_WEIGHTS = {
  FILE_PATTERN_MATCH: 15,
  /**
   * references.code_paths is documentation metadata, not a scope declaration —
   * kept below MIN_RELEVANCE_SCORE so a broad code_paths list alone can never
   * select a pack. It is still a nonzero file signal that conversation boosts
   * may amplify.
   */
  REFERENCE_PATH_MATCH: 5,
  EXTENSION_MATCH: 10,
  RECENT_CORRECTION: 20,
  CATEGORY_MATCH: 8,
  DEPENDENCY_BOOST: 3,
  SENSITIVE_PATH: 20,
} as const;

/**
 * Injection limits
 */
export const INJECTION_LIMITS = {
  MAX_PACKS: 3,
  /** Per *injection*, not per run — a run can span days of edits. */
  MAX_LESSONS_PER_PACK: 5,
  MAX_TOTAL_LESSONS: 10,
  MIN_RELEVANCE_SCORE: 10,
  /**
   * Lessons admitted on one edit from packs outside the MAX_PACKS cut because their
   * `applies_to.paths` names the file. Half of PER_EDIT_LIMITS.MAX_LESSONS, so the packs that
   * won the cut still speak on the same edit.
   */
  MAX_PATH_NAMED_LESSONS: 2,
} as const;

/**
 * Budget for the PreToolUse Edit/Write block.
 *
 * Separate from INJECTION_LIMITS.MAX_TOTAL_LESSONS, which the subagent preload
 * also reads: the two channels fire at different rates against different
 * ceilings, so one shared number would let the per-edit block overrun its own
 * while the preload stayed within its.
 *
 * MAX_CHARS is the binding constraint — it is measured on the rendered lesson
 * entries, so a few long lessons cost the same as many short ones. MAX_LESSONS
 * only bounds the count once the entries are small enough for it to bite.
 */
export const PER_EDIT_LIMITS = {
  /** Lessons rendered in one per-edit block, across all packs. */
  MAX_LESSONS: 4,
  /** Hard ceiling on the rendered lesson entries (~400 tokens). */
  MAX_CHARS: 1600,
} as const;

/**
 * Per-field ceilings applied to a lesson's own text when it is loaded.
 *
 * These bound what a single row can spend of a shared budget, on both channels
 * that render corpus text into a prompt. The per-edit block's own ceiling is
 * deliberately short-circuited for the first lesson of a block so MARVEL never
 * goes silent, so without these an overlong row would be injected in full on
 * every edit.
 */
export const LESSON_FIELD_LIMITS = {
  /** Rendered inside `- **…**`, so it can never start a line. */
  TITLE: 200,
  /** A review workflow that puts lessons in a prompt itself has to cut them at the same length. */
  ACTIONABLE: 600,
  /**
   * Provenance fields (`scope`, `context.files_affected`, validation dates) that
   * the load path leaves raw. Only `mcp/lesson-search.ts` returns them, and it
   * sanitizes and bounds them there; a file path or an ISO date needs far less
   * room than an actionable.
   */
  METADATA: 200,
  /** One index line in the session context; see `Lesson.applies_when`. */
  APPLIES_WHEN: 110,
  /** Returned only by a lookup of one lesson by id, so it does not spend a shared budget. */
  DESCRIPTION: 3000,
} as const;

/**
 * Budget for the UserPromptSubmit block.
 *
 * Tighter than the per-edit budget on purpose. A prompt is a weaker signal than
 * an open file — it names a subject but not a language, a layer, or a file — so
 * the same number of slots buys less certainty, and the cost of a wrong lesson
 * is paid at the top of a turn where the model is still deciding what to do.
 *
 * The ranking puts the best matches first, so a fourth slot buys a lesson it
 * has already judged worse than three that fit.
 */
export const PROMPT_INJECTION_LIMITS = {
  /** Lessons rendered in one prompt-time block, across all packs. */
  MAX_LESSONS: 3,
  /** Hard ceiling on the rendered lesson entries (~300 tokens). */
  MAX_CHARS: 1200,
} as const;

/**
 * Budget for re-surfacing a lesson the model has already been shown this run.
 *
 * A lesson is muted for REMINDER_COOLDOWN injections after it is shown, then
 * becomes eligible again in title-only form. That form is what bounds the
 * cost: a reminder is one line of an already-authored title, and the whole
 * section is hard-capped at MAX_CHARS regardless of how many are due.
 */
export const REINJECTION_LIMITS = {
  /** Injections a lesson sits out before it may return as a reminder. */
  REMINDER_COOLDOWN: 3,
  /** Reminders emitted in one block, across all packs. */
  MAX_REMINDERS: 3,
  /** Hard ceiling on the rendered reminder section (~120 tokens). */
  MAX_CHARS: 480,
  /**
   * Words in a lesson title. A reminder renders the title alone, so anything
   * longer either overflows the section or arrives as a fragment that no longer
   * states a rule. Enforced by the lesson validator at authoring time.
   */
  MAX_TITLE_WORDS: 15,
} as const;

/**
 * Bounds on the constitution — lessons marked `scope: 'universal'`, which apply
 * regardless of which file is open.
 *
 * These are listed once in the session prefix, each by the moment it applies,
 * instead of competing for per-edit slots. They match every file, so in those
 * slots the same rules would be re-sent on every edit and crowd out the
 * file-specific lessons.
 *
 * There is no count cap: every universal lesson is listed, and one that is
 * about particular files is scoped to them instead of being left out. The only
 * bound is the size of the session context as a whole, and it is not ours to
 * raise. Claude Code replaces a hook's `additionalContext` over
 * HOOK_STRING_CAP with a file path and a 2,000-character preview, which would
 * lose the session-policy lessons and the constitution together.
 */
export const SESSION_CONTEXT_LIMITS = {
  /** Claude Code's ceiling on one hook output string. No setting raises it. */
  HOOK_STRING_CAP: 10_000,
  /**
   * What `getSessionContext` may fill. The rest of HOOK_STRING_CAP is
   * SessionStart's own heading, which carries the run id, and its
   * pack-validation line.
   */
  MAX_CHARS: 9_750,
} as const;

/**
 * Correction detection patterns
 */
const MAX_CORRECTION_CONTRAST_CHARS = 512;

export const CORRECTION_PATTERNS = [
  /^no[,.]?\s/i,
  /^don'?t\s/i,
  /^not\s(?!\s*sure\s+(?:if|whether)\b)/i,
  /^instead[,.]?\s/i,
  /^actually[,.]?\s/i,
  /^use\s+\S+\s+(not|instead)/i,
  /^that'?s\s+(wrong|incorrect|not right)/i,
  /^please\s+(don'?t|stop|avoid)/i,
  // Mid-sentence corrections, which the start-anchored patterns above miss
  // ("you used tabs but we use spaces", "this belongs in the model not the
  // view", "use === not ==").
  /\buse\s+\S+\s+not\s+\S+/i,
  /\bbut\s+we\s+use\b/i,
  new RegExp(String.raw`\bbelongs?\s+in\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\bnot\b`, 'i'),
  // A bare /should be/ over-fires on neutral statements ("this should be
  // fine"); require contrastive or past-regret context instead.
  /\bshouldn'?t\s+be\b/i,
  /\bshould'?ve\s+been\b/i,
  new RegExp(String.raw`\bshould\s+be\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\bnot\b`, 'i'),
  /wrong\s+(way|approach|pattern)/i,
  new RegExp(
    String.raw`\bthere(?:'s|s| is)\s+no\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\b(?:it(?:'s|s| is)|they(?:'re|re| are))\s+just\b`,
    'i',
  ),
  new RegExp(
    String.raw`\bi\s+think\s+(?:that|the|this)\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\b(?:will|would)\s+(?:just|only)\b`,
    'i',
  ),
  new RegExp(
    String.raw`\b(?:dead|not used(?: anymore)?)\b[\s\S]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\bwe\s+only\s+use\b`,
    'i',
  ),
  new RegExp(
    String.raw`\bi\s+(?:made|ran|used|wrote)\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\bthough\b[^.!?]{0,${MAX_CORRECTION_CONTRAST_CHARS}}\bbut\b`,
    'i',
  ),
  // Risk-posture / scope-bound corrections: "that's overkill", "this is out of
  // scope" and "the drafts are scope creeping" set durable operating
  // constraints, not one-off steering. Bare vocabulary matches would also fire
  // on task prompts ABOUT scope ("write a guide to scope creep") and on
  // questions ("list what is out of scope"), so each pattern requires complaint
  // context. Only the demonstrative/copula-gated patterns live here (safe at any
  // length); the ordinary-word ones are in CONVERSATIONAL_CORRECTION_PATTERNS.
  /\b(?:that'?s|that\s+is|this\s+is|it'?s|seems(?:\s+like)?|feels(?:\s+like)?|way|pure)\s+(?:overkill|over-?engineer(?:ed|ing)?)\b/i,
  /\b(?:is|are|was|were)\s+scope[\s-]creeping\b/i,
  /\b(?:that'?s|that\s+is|this\s+is|it'?s|seems(?:\s+like)?|feels(?:\s+like)?|looks\s+like|pure|classic)\s+scope[\s-]creep(?:ing|s)?\b/i,
  /\b(?:that'?s|it'?s|this\s+is)\s+out\s+of\s+scope\b|(?<!\bwhat\s)(?<!\bwhich\s)\b(?:is|are|was|were|seems|feels)\s+(?:way\s+)?out\s+of\s+scope\b/i,
];

/**
 * Longest prompt that can still be *conversational* feedback rather than a
 * briefing document. Above this a prompt is a spec, a review brief, or a pasted
 * agent report — prose that quotes contrast words ("shouldn't", "we don't need
 * to") without correcting anything the model just did.
 *
 * Precision matters here because `correction_rate` is the noise signal: a false
 * correction is charged against every lesson injected in the window.
 */
export const MAX_CONVERSATIONAL_CORRECTION_CHARS = 600;

/**
 * Correction patterns that only mean "correction" inside short, conversational
 * prose — applied to prompts at or under `MAX_CONVERSATIONAL_CORRECTION_CHARS`.
 *
 * Kept separate from `CORRECTION_PATTERNS` because those are either
 * start-anchored or carry their own contrast requirement, so they are safe at
 * any length. These are not: they key on ordinary words whose corrective force
 * comes from being said back to the model in a sentence or two.
 */
export const CONVERSATIONAL_CORRECTION_PATTERNS = [
  // Re-specifying after a misread: "what I'm getting at is…", "…is what I meant".
  /\b(?:what|all)\s+i(?:'m|m|\s+am)\s+(?:asking|getting\s+at|saying|after|trying)\b/i,
  /\bi\s+(?:meant|mean)\b/i,
  // Contradicting a claim the model just made about the repo.
  /\b(?:we|you|it|that|this|they|there)(?:'s|s)?\s+(?:already|actually)\s+(?:do|does|did|have|has|is|are|was|were|use|uses|used|ran|run)\b/i,
  /\bwe\s+never\s+(?:ran|did|do|use|used|had|have|added|built)\b/i,
  /\bi\s+think\s+(?:there'?s|theres|there\s+(?:are|were|has|have))\b/i,
  // Overriding a course already taken.
  /\b(?:lets|let's|we|you|i)\s+actually\b/i,
  /(?<!\b(?:says?|said|saying|claims?)\s)(?<!\b(?:says?|said|saying|claims?)\s+that\s)\b(?:we|you)\s+(?:don'?t|do\s+not)\s+(?:need|have)\s+to\b/i,
  /\bshould\s?n'?t\b/i,
  // The model reported success and the user is saying it didn't take.
  /\bstill\s+(?:failing|fails|broken|not\s+working|doesn'?t|does\s+not|wrong|there|missing|happening)\b/i,
  /\bthat'?s\s+not\s+(?:what|how|the|quite)\b/i,
  // Risk-posture bounds in ordinary words — corrective when said TO the
  // model, quotation when pasted inside a spec or review brief, so they are
  // length-gated here rather than in CORRECTION_PATTERNS.
  /\bdon'?t\s+be\s+paranoid\b/i,
  /\b(?:being|too|overly)\s+paranoid\b/i,
  // Reported speech ("the README says we don't need…", "…says that we don't
  // need…") is a fact relay, not the user setting a bound. The lookbehind is
  // variable-length to absorb an optional "that"; the separate first-person
  // pattern below re-admits "I'd say we don't need…", which IS the user
  // hedging a bound.
  /(?<!\b(?:says?|said|saying|claims?)\s)(?<!\b(?:says?|said|saying|claims?)\s+that\s)\bwe\s+don'?t\s+need\b/i,
  /\bi(?:'d|\s+would)?\s+say\s+we\s+don'?t\s+need\b/i,
  // Multi-word objects fire ("keep the blast radius narrow"); an instruction
  // chained to a task ("keep it simple and add the endpoint") does not.
  /\bkeep\s+(?:it|this|that|the\s+[\w\s-]{1,30}?)\s+(?:narrow|small|minimal|simple)\b(?!\s*,?\s*and\b)/i,
];

/**
 * Task start patterns
 */
export const TASK_START_PATTERNS = [
  /^(help|can you|please|i need|let'?s|i want to)\s+(me\s+)?(add|create|build|implement|fix|update|modify|change|refactor)/i,
  /^(add|create|build|implement|fix|update|modify)\s+/i,
];

/**
 * Task end patterns
 */
export const TASK_END_PATTERNS = [
  /^(thanks|thank you|done|that'?s\s+(all|it|perfect)|perfect|great|looks good)/i,
  /^(ship it|lgtm|merge it)/i,
];

/** Resolve a detector category (a `packs.categoryKeywords` key) to the pack directory name it should boost. */
export function resolveCategoryToPack(category: string): string {
  return repoConfig().packs.categoryAlias[category] ?? category;
}

/**
 * Every keyword of the categories that resolve to the given pack directory. A plain lookup by pack
 * name would miss a pack whose directory is named differently from its category.
 */
export function getCategoryKeywordsForPack(packName: string): string[] {
  return Object.entries(repoConfig().packs.categoryKeywords).flatMap(([category, keywords]) =>
    resolveCategoryToPack(category) === packName ? keywords : [],
  );
}

/**
 * Generate a unique ID with prefix
 */
export function generateId(prefix: string): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const random = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${date}-${random}`;
}

/**
 * Generate a run ID (basic format without branch)
 */
export function generateRunId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const time = now.toISOString().slice(11, 19).replace(/:/g, '');
  const random = Math.random().toString(36).slice(2, 6);
  return `${date}-${time}-${random}`;
}

/**
 * Sanitize a branch name for filesystem safety
 * - Replaces `/` with `-`
 * - Removes special characters that are unsafe for paths
 * - Truncates to maxLength characters
 */
export function sanitizeBranchName(branch: string, maxLength: number = 50): string {
  return branch
    .replace(/\//g, '-') // Replace slashes with dashes
    .replace(/[^a-zA-Z0-9._-]/g, '') // Remove unsafe characters
    .slice(0, maxLength);
}

/**
 * Get the current git branch name.
 *
 * Anchors the spawn to the project root so it still works when the user
 * `cd`s outside the repo mid-session. Resolution order for the cwd:
 *   1. Explicit `cwd` arg (e.g. session-start passing the resolved repoRoot).
 *   2. CLAUDE_PROJECT_DIR env var Claude Code sets at session start.
 *   3. process.cwd() — last resort; returns null if outside any git repo.
 *
 * Returns null if not in a git repo or on error.
 */
export function getCurrentBranch(cwd?: string): string | null {
  const anchored = cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: anchored,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return branch || null;
  } catch {
    // Not in a git repo or git not available
    return null;
  }
}

/**
 * Generate a branch-safe run ID
 *
 * Format: {sanitized-branch}--{date}-{time}-{random}
 * Example: main--20260121-143052-abc123
 *          feature-auth--20260121-143052-def456
 *
 * Falls back to basic format if branch detection fails.
 */
export function generateBranchSafeRunId(cwd?: string): { runId: string; branch: string | null } {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const time = now.toISOString().slice(11, 19).replace(/:/g, '');
  const random = Math.random().toString(36).slice(2, 6);

  const branch = getCurrentBranch(cwd);

  if (branch) {
    const safeBranch = sanitizeBranchName(branch);
    return {
      runId: `${safeBranch}--${date}-${time}-${random}`,
      branch,
    };
  }

  // Fallback to basic format
  return {
    runId: `${date}-${time}-${random}`,
    branch: null,
  };
}

/**
 * Format a timestamp as relative time
 */
export function formatTimeAgo(timestamp: string): string {
  const diff = Date.now() - new Date(timestamp).getTime();
  const minutes = Math.floor(diff / 60000);

  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Truncate a string to a maximum length
 */
export function truncate(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str;
  return str.slice(0, maxLength - 3) + '...';
}

/**
 * Find the project root by walking up the directory tree looking for marvel/packs or marvel/runs.
 * Exported for use in tests and other modules that need to find MARVEL directories.
 */
export function findProjectRoot(): string {
  // First try environment variable
  if (process.env.CLAUDE_PROJECT_DIR) {
    return process.env.CLAUDE_PROJECT_DIR;
  }

  // Walk up from cwd looking for marvel/ directory
  let current = process.cwd();
  const root = path.parse(current).root;

  while (current !== root) {
    const marvelDir = path.join(current, 'marvel');
    try {
      accessSync(marvelDir);
      return current;
    } catch {
      current = path.dirname(current);
    }
  }

  // Fallback to cwd if not found
  return process.cwd();
}

/**
 * Find the most recent run directory with a run.json file.
 * Used as fallback when MARVEL_RUN_DIR env var is not set
 * (e.g., due to process isolation in hooks).
 */
export async function findMostRecentRunDir(): Promise<{ runDir: string; runId: string } | null> {
  const projectRoot = findProjectRoot();
  const runsDir = path.join(projectRoot, 'marvel', 'runs');

  try {
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    const runDirs: { name: string; mtime: number }[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const runJsonPath = path.join(runsDir, entry.name, 'run.json');
      try {
        const stat = await fs.stat(runJsonPath);
        runDirs.push({ name: entry.name, mtime: stat.mtimeMs });
      } catch {
        // No run.json in this directory
      }
    }

    if (runDirs.length === 0) return null;

    // Sort by modification time, most recent first
    runDirs.sort((a, b) => b.mtime - a.mtime);

    return {
      runDir: path.join(runsDir, runDirs[0].name),
      runId: runDirs[0].name,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// External Rule & Security Types
// ============================================================================

/**
 * External rule format for allowlist/denylist
 */
export interface ExternalRule {
  id: string;
  /**
   * How `pattern` is matched. `force-push-main` names one of the built-in rules in
   * `FORCE_PUSH_MAIN_RULES` (`force-push-main.ts`); rule files cannot use it.
   */
  type: 'regex' | 'prefix' | 'contains' | 'force-push-main';
  pattern: string;
  reason: string;
  /**
   * Allow rules only: patterns that take the allow back. Each is tried on the line and on every command it runs with
   * the quotes removed. The rule does not allow a line that cannot be parsed, or when one of these is not usable.
   */
  unless?: string[];
  /**
   * Deny rules with `matchExecutedCommands`: programs whose arguments may hold prose, so an argument with a space or
   * an operator in it counts as one opaque word.
   */
  opaqueArgumentsOf?: string[];
  /**
   * Match the pattern against each command the line runs (`getExecutedCommands`: wrappers
   * removed, words unquoted) instead of the raw line and its `&&`/`||`/`;` segments. Deny rules
   * only: one matching command is enough to deny, but it can never vouch for the whole line, so an
   * allow rule ignores the flag. A line `getExecutedCommands` throws on matches, with three
   * exceptions. A line whose only refusal is a shell reading its script from stdin matches only
   * `deny-shell-stdin-script`. A heredoc body line whose `)` may end a substitution matches only
   * `deny-heredoc-close-paren`. `deny-ansi-c-quoting` reads only the line's own parse: it matches a
   * `$'` outside single quotes, comments and quoted-delimiter heredoc bodies, or a line that parse
   * refuses, and not a refusal from a nested script such as `bash -c \$\'a\'`, which the shell
   * unquotes to the script `$'a'`.
   */
  matchExecutedCommands?: boolean;
  /**
   * Allow rules only: do not cover a command holding an unquoted glob word (`sed -n 1p *`). The
   * rule reads words with their quotes removed, so it cannot tell `*` from `'*'` itself, and a glob
   * can expand to a file named like an option (`-i`).
   */
  refuseGlobOperands?: boolean;
  /**
   * Allow rules only: do not cover a line that names a file the gate protects (`protected-writes.ts`). For a program
   * that can write a file it is given.
   */
  refuseProtectedPaths?: boolean;
  /** Allow rules only: cover the command only where `marvel/` is the engine's own checkout, since it runs code there. */
  engineCheckoutOnly?: boolean;
}

/**
 * Rule file structure
 */
export interface RuleFile {
  rules: ExternalRule[];
}

/**
 * LLM response with rule suggestions
 */
export interface SecurityEvaluationResponse {
  decision: 'allow' | 'deny' | 'ask';
  reason: string;
  source: 'allowlist' | 'denylist' | 'llm' | 'error';
  /**
   * The matched rule's id, when source is `allowlist` / `denylist`.
   * Used downstream by the race orchestrator to detect inviolate denylist
   * IDs (e.g. `deny-rm-rf-*`) that the LLM second-opinion cannot override.
   */
  ruleId?: string;
  suggestions?: {
    allow?: Array<{ pattern: string; reason: string }>;
    deny?: Array<{ pattern: string; reason: string }>;
  };
}

// ============================================================================
// Promotion Pipeline Types
// ============================================================================

/**
 * Candidate for promoting guidance to a lesson
 */
export interface LessonCandidate {
  guidance: Guidance;
  suggestedPack: string;
  suggestedLesson: Lesson;
  confidence: number;
}

/**
 * Simplified lesson format for writing to lessons.jsonl
 */
export interface Lesson {
  timestamp: string;
  run_id?: string;
  category: string;
  title: string;
  description: string;
  actionable: string;
}

/**
 * Report generated by the promotion pipeline
 */
export interface PromotionReport {
  domain: { candidates: LessonCandidate[]; totalGuidance: number };
}
