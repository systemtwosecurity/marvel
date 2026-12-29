/**
 * Subagent lesson preloading.
 *
 * SubagentStart (claude-agent-sdk 0.3.x) fires when Claude Code spawns a
 * subagent — the review tiers, Explore, Plan, general-purpose workers. A
 * subagent starts with a fresh context and does NOT inherit the MARVEL lessons
 * the main thread has accumulated.
 *
 * Edit/Write subagents still get per-tool injection through PreToolUse (the hook
 * fires from inside the subagent, with `agent_id` set). But READ-ONLY subagents
 * — reviewers, explorers, planners — never trigger the Edit/Write path, so today
 * they see zero MARVEL context. This module builds a startup lesson block for
 * them, from the packs `packs.agentPacks` lists for its `agent_type`, and
 * records it to the durable injection log so the utility ledger counts
 * subagent injections alongside main-thread ones.
 *
 * Every subagent also gets the Recall affordance, whether or not any lesson was
 * selected. The read-only generic types (`Explore`, `Plan`) have no
 * `packs.agentPacks` entry, and their whole job is the exploring and deciding
 * that injection structurally cannot cover, so the branch that gives them no
 * lessons is the branch where being able to search matters most.
 *
 * A type with no entry that can edit files (`general-purpose`, the builders)
 * gets the session context in place of the bare affordance: the main thread
 * reads it at SessionStart, which never runs for a subagent.
 *
 * Fail-open by contract: a preloading failure must never block a spawn. Only the
 * lessons can fail — the affordance is a constant, so it survives every branch.
 */

import * as fs from 'fs';
import * as path from 'path';
import { frontmatterField } from './frontmatter';
import { findRunDir } from './paths';
import { appendInjection, subagentJoinKey } from './injection-log';
import { lessonKey } from './lesson-key';
import { logDebug, type LogContext } from './logger';
import {
  buildEnhancedContext,
  findProjectRoot,
  getSessionContext,
  loadAllPacks,
  RECALL_AFFORDANCE,
  selectPacksForAgentType,
  type LoadedPack,
} from '../guardrails/pack-loader';
import type { Lesson } from '../guardrails/lesson';

/**
 * Defensive cap on injected context size. SubagentStart's `additionalContext`
 * shares the model's prompt budget; buildEnhancedContext's lesson-count and
 * character limits already keep the block small, so this only ever trips on a
 * pathological pack.
 */
const MAX_SUBAGENT_CONTEXT_CHARS = 6000;

export interface SubagentInjection {
  /** Markdown block to return as `additionalContext`. */
  block: string;
  /** (pack, title) pairs actually injected — mirrors the durable log record. */
  lessons: { pack: string; title: string }[];
  /** Distinct pack names contributing lessons. */
  packs: string[];
}

/**
 * The floor every subagent lands on: the affordance alone, no lessons.
 *
 * Empty `lessons`/`packs` is what keeps the ledger honest — nothing was
 * injected, so nothing is recorded, and the utility numbers still describe
 * lesson injection rather than counting a constant string as a hit.
 */
function affordanceOnly(): SubagentInjection {
  return { block: RECALL_AFFORDANCE, lessons: [], packs: [] };
}

/**
 * The `description` from the agent's `.claude/agents/<type>.md` frontmatter.
 * SubagentStart carries the type but not the task, and the description is the
 * one statement of the agent's job on disk. Absent (a Codex-only agent) means
 * no topic, so lessons rank as they did before.
 */
function agentDescription(agentType: string): string | undefined {
  return agentFrontmatterField(agentType, 'description');
}

function agentFrontmatterField(agentType: string, field: string): string | undefined {
  const file = path.join(findProjectRoot(), '.claude', 'agents', `${agentType}.md`);
  if (!fs.existsSync(file)) return undefined;
  return frontmatterField(fs.readFileSync(file, 'utf8'), field);
}

/** Claude Code's own agent types that have no tool to change a file with. */
const READ_ONLY_BUILT_IN_AGENTS: ReadonlySet<string> = new Set([
  'Explore',
  'Plan',
  'claude-code-guide',
  'web-fetch',
]);

/**
 * Whether an agent of this type can change files. An agent file with no `tools` line has every
 * tool; one with a `tools` line can edit only if the line lists a tool that does. A type with
 * no agent file is one of Claude Code's own, which edit unless listed above.
 */
export function agentEditsFiles(agentType: string): boolean {
  const file = path.join(findProjectRoot(), '.claude', 'agents', `${agentType}.md`);
  if (!fs.existsSync(file)) return !READ_ONLY_BUILT_IN_AGENTS.has(agentType);
  const tools = agentFrontmatterField(agentType, 'tools');
  return tools === undefined || /(?:^|[\s,])(?:\*|Edit|Write|NotebookEdit)(?:[\s,]|$)/.test(tools);
}

export interface SubagentPreload {
  /** The lesson block, without the affordance. Empty when no lesson is shown. */
  block: string;
  lessons: { pack: string; lesson: Lesson }[];
}

const NO_PRELOAD: SubagentPreload = { block: '', lessons: [] };

/**
 * The lessons a starting subagent of `agentType` is shown, chosen from `packs`.
 * `onSkip` hears why a block that was built is not used.
 */
export async function subagentPreload(
  agentType: string,
  packs: LoadedPack[],
  onSkip: (reason: string) => void = () => undefined,
): Promise<SubagentPreload> {
  const relevantPacks = selectPacksForAgentType(agentType, packs);
  if (relevantPacks.length === 0) return NO_PRELOAD;

  // Defense-in-depth: agent_type is the type name you launched (not a hostile
  // boundary), but strip backticks/newlines so an odd value can't break the
  // markdown code-span in the injected header.
  const safeAgentType = agentType.replace(/[`\r\n]/g, '');
  const built = await buildEnhancedContext('', [], {
    preselectedPacks: relevantPacks,
    headerLabel: `subagent \`${safeAgentType}\``,
    skipExtensionGate: true,
    emitSeenSummary: false,
    // This is the only MARVEL context a read-only subagent gets — it never
    // sees the SessionStart prefix where the universal-lesson constitution
    // lives, so those lessons have to ride this block or reach it nowhere.
    includeUniversal: true,
    // Each pack here was listed for this agent by name, so a long lesson in
    // an earlier pack must not leave a later one with nothing.
    firstLessonPerPack: true,
    // Without a topic, a broad pack leads with its generic top lessons.
    editContent: agentDescription(agentType),
  });
  if (!built || !built.block.trim()) return NO_PRELOAD;

  // Fail-safe on an anomalously large block (far beyond the lesson limits
  // buildEnhancedContext enforces). Hard-truncating the
  // string would both cut a lesson mid-line AND desync the durable ledger
  // record (which is built from the full shown set below) from what the
  // subagent actually reads. Drop the lessons instead — the subagent starts
  // with the affordance alone, the safe degradation.
  if (built.block.length > MAX_SUBAGENT_CONTEXT_CHARS) {
    onSkip(
      `subagent injection skipped: block ${built.block.length} > ${MAX_SUBAGENT_CONTEXT_CHARS} chars`,
    );
    return NO_PRELOAD;
  }

  // Resolve the lessons from what was actually rendered — paired with their
  // pack so the ledger correlates each title with the pack it came from
  // (mirrors the pre-tool-use tracking pattern). buildEnhancedContext keys
  // shownByPack with the same lessonKey hash this loop uses, so the two stay
  // in lock-step.
  const lessons: SubagentPreload['lessons'] = [];
  for (const pack of relevantPacks) {
    const shown = built.shownByPack[pack.name];
    if (!shown || shown.length === 0) continue;
    const shownSet = new Set(shown);
    for (const lesson of pack.lessons) {
      if (shownSet.has(lessonKey(lesson))) {
        lessons.push({ pack: pack.name, lesson });
      }
    }
  }
  return lessons.length === 0 ? NO_PRELOAD : { block: built.block, lessons };
}

/**
 * Build the startup context block for a starting subagent: the Recall
 * affordance always, plus ranked lessons when the agent_type maps to packs and
 * the corpus loads.
 */
export async function buildSubagentInjection(
  agentType: string | undefined,
  sessionId: string | undefined,
  context: LogContext,
): Promise<SubagentInjection> {
  if (!agentType) return affordanceOnly();

  try {
    const { packs } = await loadAllPacks();
    const preload = await subagentPreload(agentType, packs, (reason) => logDebug(reason, context));
    if (preload.lessons.length === 0) {
      // SessionStart does not run for a subagent, so an agent that edits files would otherwise
      // work without the situation triggers. The session context opens with the affordance and
      // is held under the hook string cap, which SubagentStart shares.
      return agentEditsFiles(agentType)
        ? { block: await getSessionContext(), lessons: [], packs: [] }
        : affordanceOnly();
    }
    const lessons = preload.lessons.map(({ pack, lesson }) => ({ pack, title: lesson.title }));

    const packNames = [...new Set(lessons.map((l) => l.pack))];

    // Record to the durable injection log so the utility reports see subagent
    // injections too. The `subagent:` file prefix distinguishes them from
    // file-edit injections. Fail-open inside appendInjection.
    const runDir = findRunDir(sessionId);
    if (runDir) {
      appendInjection(runDir, {
        timestamp: new Date().toISOString(),
        file: subagentJoinKey(agentType),
        packs: packNames,
        lessons,
      });
    }

    // Affordance first, matching getSessionContext — and required, not stylistic:
    // the affordance's text describes the lessons "below" it. The size cap above
    // is deliberately measured on the lesson block alone, so a constant that is
    // never the reason a block is oversized can never be the thing dropped.
    return {
      block: `${RECALL_AFFORDANCE}\n\n${preload.block}`,
      lessons,
      packs: packNames,
    };
  } catch (e) {
    logDebug(`subagent injection failed: ${String(e)}`, context);
    return affordanceOnly();
  }
}
