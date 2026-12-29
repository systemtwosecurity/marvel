/**
 * `check lessons`: for every lesson in every pack, whether any delivery path can put it in front
 * of an agent. A lesson no path delivers is reachable only by search, which nothing prompts.
 *
 * Each path is asked through the function the hooks themselves call, so this cannot drift from
 * what is injected:
 * - session start: `selectSessionLessons`, the selection `getSessionContext` renders;
 * - an edit: `selectRelevantPacks` then `injectableLessons`, as PreToolUse does for Edit and Write;
 * - a starting subagent: `subagentPreload` for each key of `packs.agentPacks`;
 * - a command, an edit's content, a failure: the lesson carries that trigger, which
 *   `lessonsTriggered` matches for PreToolUse and PostToolUseFailure.
 *
 * "Can deliver" means the lesson is a candidate on that path. On an edit the per-block ranking
 * still decides which candidates are shown, so this is a floor, not a delivery rate.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  CODE_TRIGGER_FIELDS,
  CODE_TRIGGER_KINDS,
  type CodeTriggerKind,
  type Lesson,
} from '../guardrails/lesson';
import {
  agentTypePacks,
  calculatePackRelevance,
  injectableLessons,
  isMandatoryPack,
  lessonAppliesToFile,
  loadAllPacks,
  loadedLessonLines,
  packsNamingFile,
  selectRelevantPacks,
  selectSessionLessons,
  type LoadedPack,
} from '../guardrails/pack-loader';
import { decayInfo } from '../lib/decay';
import { runWithCwdHint } from '../lib/paths';
import { eligibleLessons } from '../lib/prompt-injection';
import { subagentPreload } from '../lib/subagent-injection';
import { INJECTION_LIMITS } from '../types/implicit-marvel';
import type { CheckResult } from './command';
import { readRepo } from './repo';

export const LESSONS_BASELINE = 'marvel/tools/hooks/src/check/lessons-baseline.json';
export const UPDATE_BASELINE_FLAG = '--update-baseline';

export type DeliveryPath = 'session' | 'edit' | 'subagent' | CodeTriggerKind;

export interface LessonDelivery {
  pack: string;
  lesson: Lesson;
  paths: DeliveryPath[];
  /** Why no path delivers it. Empty when one does. */
  why: string;
}

interface BaselineEntry {
  pack: string;
  title: string;
  why: string;
}

/**
 * A cheap necessary condition for `selectRelevantPacks` to take `pack` for `file`. It restates
 * three facts of that function: a pack it is not forced to take needs a score or a lesson whose
 * paths name the file, and the only thing other packs can add is a boost to a score already
 * above zero. The spec pins it to `selectRelevantPacks` over the real packs.
 */
export function mayBeSelected(pack: LoadedPack, file: string): boolean {
  return (
    isMandatoryPack(pack, file) ||
    calculatePackRelevance(file, pack).score > 0 ||
    packsNamingFile(file, [pack]).length > 0
  );
}

function editCandidates(packs: LoadedPack[], files: Iterable<string>): Set<Lesson> {
  const delivered = new Set<Lesson>();
  // Session-policy packs are never selected for an edit, so their lessons would stay pending
  // and force the pack scoring below on every file.
  const pending = packs
    .filter((pack) => pack.metadata.inject_policy !== 'session')
    .map((pack) => ({
      pack,
      waiting: { ...pack, lessons: injectableLessons(pack, '', { skipExtensionGate: true }) },
    }));

  for (const file of files) {
    // Scoring every pack against every file is too slow to run on a commit, so it runs only
    // where it can change the answer: an undelivered lesson applies to the file, and its
    // pack can be selected for it.
    const wanted = pending.filter(
      ({ pack, waiting }) =>
        injectableLessons(waiting, file).length > 0 && mayBeSelected(pack, file),
    );
    if (wanted.length === 0) continue;
    // Each pass is one more edit of the file in a run that was shown the lessons before it:
    // the lessons that name the file take turns, a few an edit, until none is left to show.
    let reachedMore = true;
    while (reachedMore) {
      reachedMore = false;
      // A pack taken for a lesson that names the file comes back cut down to those lessons.
      const selected = new Map(
        selectRelevantPacks(file, packs, [], {
          alreadyShown: (_pack, lesson) => delivered.has(lesson),
        }).map((pack) => [pack.name, new Set(pack.lessons)]),
      );
      for (const { pack, waiting } of wanted) {
        const taken = selected.get(pack.name);
        if (!taken) continue;
        const reached = new Set(
          injectableLessons(waiting, file).filter((lesson) => taken.has(lesson)),
        );
        if (reached.size === 0) continue;
        reachedMore = true;
        for (const lesson of reached) delivered.add(lesson);
        waiting.lessons = waiting.lessons.filter((lesson) => !reached.has(lesson));
      }
    }
  }
  return delivered;
}

async function subagentCandidates(packs: LoadedPack[]): Promise<Set<Lesson>> {
  const delivered = new Set<Lesson>();
  for (const agentType of agentTypePacks().keys()) {
    for (const { lesson } of (await subagentPreload(agentType, packs)).lessons) delivered.add(lesson);
  }
  return delivered;
}

/** Whether the lesson's trigger of `kind` can fire in a repository holding `files`. */
function canTrigger(lesson: Lesson, kind: CodeTriggerKind, files: readonly string[]): boolean {
  if (!lesson[CODE_TRIGGER_FIELDS[kind]] || decayInfo(lesson).excluded) return false;
  const extensions = kind === 'content' ? lesson.applies_on_content?.extensions : undefined;
  return (
    !extensions || files.some((file) => extensions.some((extension) => file.endsWith(extension)))
  );
}

function whyUndelivered(pack: LoadedPack, lesson: Lesson, files: readonly string[]): string {
  if (lesson.scope === 'universal') {
    return 'universal, and the session context has no room left for it';
  }
  if (pack.metadata.inject_policy === 'session') {
    return `its pack is stated at session start only, which shows at most ${INJECTION_LIMITS.MAX_LESSONS_PER_PACK} of its lessons`;
  }
  if (!files.some((file) => lessonAppliesToFile(lesson, file))) {
    return 'its scope matches no file in the repository';
  }
  return 'no edit selects its pack for a file it applies to';
}

/** Which paths can deliver each lesson of `packs` in a repository holding `files`. */
export async function lessonDelivery(
  packs: LoadedPack[],
  files: readonly string[],
): Promise<LessonDelivery[]> {
  const session = selectSessionLessons(packs);
  const candidates: Record<DeliveryPath, Set<Lesson>> = {
    // A universal lesson is delivered by its line in the list: the line is what an agent is
    // given unprompted, and the rule is one exact lookup from it.
    session: new Set([
      ...session.packs.flatMap((section) => section.lessons),
      ...session.universal.map(({ lesson }) => lesson),
    ]),
    edit: editCandidates(packs, files),
    subagent: await subagentCandidates(packs),
    ...(Object.fromEntries(
      CODE_TRIGGER_KINDS.map((kind) => [
        kind,
        new Set(
          packs.flatMap((pack) => pack.lessons.filter((lesson) => canTrigger(lesson, kind, files))),
        ),
      ]),
    ) as Record<CodeTriggerKind, Set<Lesson>>),
  };
  const order: DeliveryPath[] = ['session', 'edit', 'subagent', ...CODE_TRIGGER_KINDS];
  // A prompt match is not counted as a path: whether it fires depends on the words of a
  // prompt nobody has typed yet. It is named, so the reader knows what is left.
  const promptable = new Set(eligibleLessons(packs).flatMap((pack) => pack.lessons));

  return packs.flatMap((pack) =>
    pack.lessons.map((lesson) => {
      const paths = order.filter((path) => candidates[path].has(lesson));
      const why =
        whyUndelivered(pack, lesson, files) +
        (promptable.has(lesson) ? '; only a user prompt that matches it can surface it' : '');
      return { pack: pack.name, lesson, paths, why: paths.length === 0 ? why : '' };
    }),
  );
}

const lessonsFile = (pack: string): string => `marvel/packs/${pack}/lessons.jsonl`;
const baselineKey = (entry: { pack: string; title: string }): string => `${entry.pack}\0${entry.title}`;

function readBaseline(root: string): BaselineEntry[] {
  const file = join(root, LESSONS_BASELINE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as BaselineEntry[]) : [];
}

function lineOf(root: string, packs: LoadedPack[]): (delivery: LessonDelivery) => number {
  const lines = new Map<string, number[]>();
  for (const pack of packs) {
    const kept = loadedLessonLines(readFileSync(join(root, lessonsFile(pack.name)), 'utf8'));
    if (kept.length !== pack.lessons.length) {
      throw new Error(`${lessonsFile(pack.name)} changed while it was being checked`);
    }
    lines.set(pack.name, kept);
  }
  return ({ pack, lesson }) => {
    const index = packs.find((candidate) => candidate.name === pack)?.lessons.indexOf(lesson) ?? -1;
    return lines.get(pack)?.[index] ?? 0;
  };
}

/** The check for the arguments after `lessons`, or undefined when they are not its own. */
export function lessonsCheck(args: string[], root: string): Promise<CheckResult> | undefined {
  if (args.length === 0) return checkLessons(root, false);
  if (args.length === 1 && args[0] === UPDATE_BASELINE_FLAG) return checkLessons(root, true);
  return undefined;
}

/**
 * `update` drops the baseline entries that are delivered now, or gone. It never adds one: an
 * entry is a recorded reason, written by hand, so a lesson that newly reaches no agent fails
 * the check until it gets a trigger or its reason.
 */
async function checkLessons(root: string, update: boolean): Promise<CheckResult> {
  // The packs must come from the checkout whose files are listed, whatever directory the
  // caller's session points at.
  const { packs } = await runWithCwdHint(root, () => loadAllPacks());
  const withLessons = packs.filter((pack) => pack.lessons.length > 0);
  const deliveries = await runWithCwdHint(root, () =>
    lessonDelivery(packs, [...readRepo(root).files].sort()),
  );
  const undelivered = deliveries.filter((delivery) => delivery.paths.length === 0);

  const current = new Set(undelivered.map(({ pack, lesson }) => baselineKey({ pack, title: lesson.title })));
  if (update) {
    const kept = readBaseline(root).filter((entry) => current.has(baselineKey(entry)));
    writeFileSync(join(root, LESSONS_BASELINE), `${JSON.stringify(kept, null, 2)}\n`);
  }
  const baseline = readBaseline(root);
  const known = new Set(baseline.map(baselineKey));
  const line = lineOf(root, withLessons);

  const fresh = undelivered.filter(({ pack, lesson }) => !known.has(baselineKey({ pack, title: lesson.title })));
  const stale = baseline.filter((entry) => !current.has(baselineKey(entry)));

  const count = (path: DeliveryPath): number =>
    deliveries.filter((delivery) => delivery.paths.includes(path)).length;
  const summary =
    `${deliveries.length} lessons: ${count('session')} at session start, ${count('edit')} on an edit, ` +
    `${count('subagent')} at subagent start, ${count('command')} on a command, ` +
    `${count('content')} on an edit's content, ${count('failure')} on a failure, ` +
    `${undelivered.length} by no path ` +
    `(${undelivered.length - fresh.length} in the baseline, ${fresh.length} new).\n`;

  const sections: string[] = [];
  if (fresh.length > 0) {
    const findings = fresh.map(
      (delivery) =>
        `${lessonsFile(delivery.pack)}:${line(delivery)}: "${delivery.lesson.title}" is not delivered by any path (${delivery.why})\n`,
    );
    sections.push(
      `${findings.join('')}\n${fresh.length} lesson(s) reach no agent. Scope each to the files it governs with applies_to, give it a command, content or failure trigger, or give a universal one its situation trigger (applies_when).\n`,
    );
  }
  if (stale.length > 0) {
    const findings = stale.map(
      (entry) => `${LESSONS_BASELINE}: "${entry.title}" (${entry.pack}) is delivered now, or is gone\n`,
    );
    sections.push(
      `${findings.join('')}\n${stale.length} baseline entry(ies) out of date. Run \`check lessons ${UPDATE_BASELINE_FLAG}\`.\n`,
    );
  }
  return { output: [...sections, summary].join('\n'), ok: sections.length === 0 };
}
