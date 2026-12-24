/**
 * `cli conflicts`: whether a lesson contradicts or supersedes a lesson in any pack, judged by the reconcile
 * classifier. Run on a new lesson before it is appended, or with `--since <ref>` on every lesson added or changed
 * since that ref. Exit 0: checked, no conflict. Exit 1: at least one conflict. Exit 2: the check did not run for at
 * least one lesson, which is never reported as "no conflict".
 */
import { readFile } from 'fs/promises';
import { type Lesson } from '../guardrails/lesson';
import { findProjectRoot, loadAllPacks } from '../guardrails/pack-loader';
import { execFileText } from '../lib/exec-file-text';
import { lessonId } from '../lib/lesson-key';
import { buildHookContext } from '../lib/logger';
import { judgeCandidate, type ReconcileClassifier, type ReconcileOp } from '../lib/reconcile';

export const CONFLICTS_USAGE = 'Usage: cli.cjs conflicts [--file <lesson.json>] | --since <git-ref>  # no --file reads the lesson row from stdin';

export const CONFLICT_RESOLUTIONS = [
  'Resolve each conflict one of four ways; the person adding the lesson decides:',
  '  1. Scope both lessons so each applies to its own case (applies_to, applies_when or the rule text).',
  '  2. Update the old lesson to the new guidance, and drop the new one.',
  '  3. Retire the old lesson, and keep the new one.',
  '  4. Drop the new lesson; the old one stands.',
].join('\n');

export const EXIT = { clean: 0, conflict: 1, notChecked: 2 } as const;
type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** The verdicts that mean an existing lesson gives other guidance on the same subject. */
const CONFLICT_OPS: ReadonlySet<ReconcileOp> = new Set(['DELETE', 'UPDATE']);

const LESSONS_PATHSPEC = 'marvel/packs/*/lessons.jsonl';
const GIT_TIMEOUT_MS = 30_000;

export interface ConflictsDeps {
  classify: ReconcileClassifier;
  readStdin?: () => Promise<string>;
}

interface PackLessonRef {
  pack: string;
  lesson: Lesson;
}

interface Candidate {
  label: string;
  pack: string;
  title: string;
  actionable: string;
  /** The corpus row this candidate is, left out of what it is checked against. */
  self?: Lesson;
}

class NotCheckedError extends Error {}

export async function runConflicts(args: string[], deps: ConflictsDeps): Promise<{ output: string; exitCode: ExitCode }> {
  try {
    const { packs } = await loadAllPacks();
    const corpus: PackLessonRef[] = packs.flatMap((p) => p.lessons.map((lesson) => ({ pack: p.name, lesson })));
    const candidates = await readCandidates(args, corpus, deps);
    return checkCandidates(candidates, corpus, deps.classify, packs.length);
  } catch (error) {
    if (!(error instanceof NotCheckedError)) throw error;
    return { output: `NOT CHECKED: ${error.message}\n${CONFLICTS_USAGE}\n`, exitCode: EXIT.notChecked };
  }
}

async function readCandidates(args: string[], corpus: PackLessonRef[], deps: ConflictsDeps): Promise<Candidate[]> {
  const [flag, value, ...rest] = args;
  if (rest.length > 0 || (flag !== undefined && !value)) throw new NotCheckedError(`unexpected arguments: ${args.join(' ')}`);
  if (flag === '--since') return changedSince(value, corpus);
  if (flag === '--file') return [candidateFromRow(await readText(value), value)];
  if (flag !== undefined) throw new NotCheckedError(`unknown argument: ${flag}`);
  if (!deps.readStdin) throw new NotCheckedError('no lesson given');
  return [candidateFromRow(await deps.readStdin(), 'stdin')];
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    throw new NotCheckedError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function candidateFromRow(text: string, source: string): Candidate {
  let row: { title?: unknown; actionable?: unknown };
  try {
    row = JSON.parse(text) as typeof row;
  } catch {
    throw new NotCheckedError(`${source} is not one JSON lesson row`);
  }
  if (typeof row?.title !== 'string' || !row.title.trim() || typeof row.actionable !== 'string' || !row.actionable.trim()) {
    throw new NotCheckedError(`${source} needs a lesson row with a title and an actionable`);
  }
  return { label: `"${row.title}"`, pack: '', title: row.title, actionable: row.actionable };
}

/** Every lesson row a `git diff <ref>` adds to a pack's lessons.jsonl: a new row or the new side of a changed one. */
async function changedSince(ref: string, corpus: PackLessonRef[]): Promise<Candidate[]> {
  if (ref.startsWith('-')) throw new NotCheckedError(`"${ref}" is not a git ref`);
  const root = findProjectRoot();
  let diff: string;
  try {
    diff = await execFileText(
      'git',
      // Pinned prefixes: the user's diff.noprefix or diff.mnemonicPrefix would otherwise change the `+++` header.
      ['diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', ref, '--', LESSONS_PATHSPEC],
      { cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new NotCheckedError(`git diff ${ref} failed${stderr ? `: ${stderr}` : ''}`);
  }

  const candidates: Candidate[] = [];
  let pack: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      pack = /^\+\+\+ b\/marvel\/packs\/([^/]+)\/lessons\.jsonl$/.exec(line)?.[1];
      continue;
    }
    if (!line.startsWith('+') || !line.slice(1).trim()) continue;
    if (!pack) throw new NotCheckedError(`git diff ${ref} added a lesson row under a file header this command cannot read`);
    const candidate = candidateFromRow(line.slice(1), `a row added to marvel/packs/${pack}/lessons.jsonl`);
    const self = corpus.find((ref) => ref.pack === pack && ref.lesson.title === candidate.title)?.lesson;
    candidates.push({ ...candidate, pack, label: `${pack}: "${candidate.title}"`, self });
  }
  return candidates;
}

function checkCandidates(
  candidates: Candidate[],
  corpus: PackLessonRef[],
  classify: ReconcileClassifier,
  packCount: number,
): { output: string; exitCode: ExitCode } {
  const context = buildHookContext('conflicts');
  const packOf = new Map(corpus.map((ref) => [ref.lesson, ref.pack]));
  const lines: string[] = [];
  let conflicts = 0;
  let notChecked = 0;

  for (const candidate of candidates) {
    const existing = corpus
      .map((ref) => ref.lesson)
      .filter(
        (lesson) =>
          lesson !== candidate.self &&
          !(lesson.title === candidate.title && lesson.actionable === candidate.actionable),
      );
    const judgement = judgeCandidate(
      { pack: candidate.pack, title: candidate.title, actionable: candidate.actionable },
      existing,
      classify,
      context,
    );
    if (!judgement.judged) {
      notChecked += 1;
      lines.push(`NOT CHECKED ${candidate.label}`, `  ${judgement.reason}`);
      continue;
    }
    const { verdict, targetLesson } = judgement;
    if (!targetLesson || !CONFLICT_OPS.has(verdict.op)) {
      lines.push(`ok ${candidate.label}: ${verdict.op}${targetLesson ? ` of "${targetLesson.title}"` : ''}`);
      continue;
    }
    conflicts += 1;
    const pack = packOf.get(targetLesson) ?? '?';
    lines.push(
      `CONFLICT ${candidate.label}`,
      `  existing lesson: ${pack}: "${targetLesson.title}" (id ${lessonId(pack, targetLesson.title)})`,
      `  verdict: ${verdict.op}: ${verdict.reasoning}`,
    );
  }

  const summary = `Checked ${candidates.length} ${candidates.length === 1 ? 'lesson' : 'lessons'} against the lessons of ${packCount} packs: ${conflicts} conflicts, ${notChecked} not checked.`;
  const output = [summary, ...lines, ...(conflicts > 0 ? ['', CONFLICT_RESOLUTIONS] : [])].join('\n');
  const exitCode = notChecked > 0 ? EXIT.notChecked : conflicts > 0 ? EXIT.conflict : EXIT.clean;
  return { output: `${output}\n`, exitCode };
}
