/**
 * Injection by the three triggers code matches: a Bash command about to run, the new text of an
 * edit, and a Bash command that failed. Each lesson is injected once per run and trigger kind, in
 * each agent's own context.
 */
import { recordLessonInjections, type EmitDeps } from '../events/emit';
import {
  CODE_TRIGGER_FIELDS,
  codeTriggerFires,
  type CodeTriggerKind,
  type Lesson,
} from '../guardrails/lesson';
import { loadAllPacks, type LoadedPack, type PackLesson } from '../guardrails/pack-loader';
import { decayInfo } from './decay';
import { appendInjection, triggerJoinKey } from './injection-log';
import { lessonId } from './lesson-key';
import { findRunDir } from './paths';
import { loadSeenLessons, markTriggered, triggeredKey } from './seen-lessons';

export const TRIGGER_INJECTION_LIMITS = {
  /** Lessons one trigger kind injects on one tool call. */
  MAX_LESSONS: 3,
} as const;

export interface TriggerSubject {
  kind: CodeTriggerKind;
  /** The command, or the edit's new text. */
  text: string;
  /** The file being edited: a content trigger may be limited to some suffixes. */
  filePath?: string;
}

const HEADINGS: Record<CodeTriggerKind, string> = {
  command: '## MARVEL rules for this command',
  content: '## MARVEL rules for what this edit adds',
  failure: '## MARVEL rules for this failure',
};

/** The text a command or failure trigger is matched against, for a Bash tool call. */
export function commandSubject(toolInput: Record<string, unknown>): string | undefined {
  const command = toolInput.command;
  if (typeof command !== 'string' || !command.trim()) return undefined;
  const backgrounds = toolInput.run_in_background === true && !/&\s*$/.test(command);
  return backgrounds ? `${command} &` : command;
}

/** What an Edit or Write adds. `old_string` is left out: it is the text being replaced. */
export function newTextOf(toolInput: Record<string, unknown>): string | undefined {
  const added = [toolInput.new_string, toolInput.content].filter(
    (value): value is string => typeof value === 'string' && value !== '',
  );
  return added.length > 0 ? added.join('\n') : undefined;
}

function fires(lesson: Lesson, { kind, text, filePath }: TriggerSubject): boolean {
  const trigger = lesson[CODE_TRIGGER_FIELDS[kind]];
  if (!trigger) return false;
  if (kind === 'content') {
    const extensions = lesson.applies_on_content?.extensions;
    if (extensions && !extensions.some((extension) => filePath?.endsWith(extension))) return false;
  }
  return codeTriggerFires(trigger, text) && !decayInfo(lesson).excluded;
}

/** The lessons of `packs` whose trigger of the subject's kind fires on it. */
export function lessonsTriggered(packs: LoadedPack[], subject: TriggerSubject): PackLesson[] {
  return packs.flatMap((pack) =>
    pack.lessons
      .filter((lesson) => fires(lesson, subject))
      .map((lesson) => ({ pack: pack.name, lesson })),
  );
}

const entry = ({ pack, lesson }: PackLesson): string =>
  `- **${lesson.title}** _(${pack}, \`${lessonId(pack, lesson.title)}\`)_\n  ${lesson.actionable}`;

// Eval-harness callers may have no run directory, so repeats are held in memory for them.
const injectedWithoutRun = new Set<string>();

export function clearTriggerInjectionCache(): void {
  injectedWithoutRun.clear();
}

export interface TriggerInjectionOptions {
  sessionId?: string;
  /** Set when the tool call comes from inside a subagent. */
  agentId?: string;
  /** Room left in the hook's output string. A lesson that does not fit waits for a later call. */
  maxChars: number;
  /** Ids of lessons the same hook output already states in full: said once, not twice. */
  alreadyInOutput?: ReadonlySet<string>;
  telemetry?: EmitDeps;
}

/** The block to inject for `subject`, or undefined when no trigger fires on something new. */
export async function injectTriggeredLessons(
  subject: TriggerSubject,
  options: TriggerInjectionOptions,
): Promise<string | undefined> {
  const { packs } = await loadAllPacks();
  const fired = lessonsTriggered(packs, subject);
  if (fired.length === 0) return undefined;

  const runDir = findRunDir(options.sessionId);
  const key = triggeredKey(subject.kind, options.agentId);
  const memoryKey = (id: string): string => `${options.sessionId ?? ''}|${key}|${id}`;
  const already = new Set(runDir ? (loadSeenLessons(runDir).triggered?.[key] ?? []) : []);
  const isNew = ({ pack, lesson }: PackLesson): boolean => {
    const id = lessonId(pack, lesson.title);
    return runDir ? !already.has(id) : !injectedWithoutRun.has(memoryKey(id));
  };

  const heading = HEADINGS[subject.kind];
  const shown: PackLesson[] = [];
  const statedAlready: PackLesson[] = [];
  let block = heading;
  for (const candidate of fired.filter(isNew)) {
    if (options.alreadyInOutput?.has(lessonId(candidate.pack, candidate.lesson.title))) {
      statedAlready.push(candidate);
      continue;
    }
    if (shown.length === TRIGGER_INJECTION_LIMITS.MAX_LESSONS) break;
    const next = `${block}\n\n${entry(candidate)}`;
    if (next.length > options.maxChars) continue;
    block = next;
    shown.push(candidate);
  }
  const ids = shown.map(({ pack, lesson }) => lessonId(pack, lesson.title));
  // A lesson the output states already has reached the agent at the moment its trigger fired.
  const delivered = [...ids, ...statedAlready.map(({ pack, lesson }) => lessonId(pack, lesson.title))];
  if (runDir) markTriggered(runDir, key, delivered);
  else for (const id of delivered) injectedWithoutRun.add(memoryKey(id));
  if (shown.length === 0) return undefined;

  if (runDir) {
    appendInjection(runDir, {
      timestamp: new Date().toISOString(),
      file: triggerJoinKey(subject.kind),
      packs: [...new Set(shown.map(({ pack }) => pack))],
      lessons: shown.map(({ pack, lesson }) => ({ pack, title: lesson.title })),
    });
  }
  recordLessonInjections(
    shown.map(({ pack }, index) => ({ lessonId: ids[index], pack, trigger: subject.kind })),
    options.telemetry,
  );
  return block;
}
