import { OUTSIDE_SKILLS_FOOTER, findOutsideSkillProblems } from './categories';
import { AUTO_BASE, causedBy, readChange, type Change, type ChangeMode, type Problem } from './change';
import { UPDATE_BASELINE_FLAG, lessonsCheck } from './lessons';
import { findDanglingRefs, findUnclosedFences, renderFindings, renderUnclosedFences } from './refs';
import { readRepo, type ProjectTargets } from './repo';
import { repoConfig } from '../repo/config';
import { misnamedSkills } from './rules';
import { WRITE_FLAG, skillsCheck } from './skills';
import { findStageDrift } from './stages';

export const CHECK_USAGE = [
  `Usage: cli.cjs check refs [--staged | --base <ref|${AUTO_BASE}>]`,
  '       cli.cjs check stages',
  `       cli.cjs check lessons [${UPDATE_BASELINE_FLAG}]`,
  `       cli.cjs check skills [${WRITE_FLAG}]`,
].join('\n');

export class CheckUsageError extends Error {}

export interface CheckResult {
  output: string;
  ok: boolean;
}

export interface CheckOptions {
  /** Where `--base auto` learns whether it runs in GitHub Actions, and on which event. */
  env?: Readonly<Record<string, string | undefined>>;
  readTargets?: (root: string) => ProjectTargets;
}

interface Section {
  problems: Problem[];
  footer: (count: number) => string;
}

function unknownCheck(args: readonly string[]): CheckUsageError {
  return new CheckUsageError(args.length === 0 ? 'check needs a subcommand' : `Unknown check: ${args.join(' ')}`);
}

/** Null fails every problem; a mode fails only the problems that change caused and warns about the rest. */
function refsMode(args: readonly string[]): ChangeMode | null {
  const [, flag, value, ...rest] = args;
  if (flag === undefined) return null;
  if (flag === '--staged' && value === undefined) return { type: 'staged' };
  if (flag === '--base' && value !== undefined && rest.length === 0) return { type: 'base', ref: value };
  throw unknownCheck(args);
}

function renderSections(sections: readonly Section[]): string[] {
  return sections
    .filter((section) => section.problems.length > 0)
    .map(({ problems, footer }) => `${problems.map((problem) => problem.text).join('')}\n${footer(problems.length)}`);
}

function refsSections(root: string, options: CheckOptions, skipTargetsIn?: (file: string) => boolean): Section[] {
  const repo = readRepo(root, options.readTargets);
  return [
    {
      problems: findUnclosedFences(repo).map((fence) => ({ text: renderUnclosedFences([fence]), files: [fence.file] })),
      footer: (count) =>
        `${count} unclosed code fence(s). Everything after one is read as code and goes unchecked: close it.\n`,
    },
    {
      problems: findDanglingRefs(repo, { skipTargetsIn }).map((finding) => ({
        text: renderFindings([finding]),
        files: [finding.file],
        missing: finding.missing,
      })),
      footer: (count) => `${count} dangling reference(s). Point each at what exists now, or delete the sentence.\n`,
    },
    {
      problems: (repo.exhaustiveSkills ? misnamedSkills(repo.files) : []).map((name) => ({
        text: `.claude/skills/${name}/SKILL.md:1: skill "${name}" does not start with ${Object.keys(repoConfig().skillNames.prefixes).join(' or ')}\n`,
        files: [...repo.files].filter((file) => file.startsWith(`.claude/skills/${name}/`)),
      })),
      footer: (count) => {
        const { prefixes, fix } = repoConfig().skillNames;
        const uses = Object.entries(prefixes).map(([prefix, use]) => `${prefix} for ${use}`);
        return `${count} skill(s) named without a prefix: ${uses.join(', ')}. ${fix}\n`;
      },
    },
    {
      problems: findOutsideSkillProblems(repo, root).map((problem) => ({ ...problem, text: `${problem.text}\n` })),
      footer: OUTSIDE_SKILLS_FOOTER,
    },
  ];
}

function refsCheck(root: string, mode: ChangeMode | null, options: CheckOptions): CheckResult {
  if (mode === null) {
    const failures = renderSections(refsSections(root, options));
    return { output: failures.join('\n'), ok: failures.length === 0 };
  }

  const change: Change | null = readChange(root, mode, options.env ?? {});
  // Reading the project graph takes seconds, too long for the commit hook to spend on files the commit leaves alone.
  const skipTargetsIn =
    mode.type === 'staged' && change !== null ? (file: string): boolean => !change.changed.has(file) : undefined;
  const sections = refsSections(root, options, skipTargetsIn);
  const split = (caused: boolean): Section[] =>
    sections.map((section) => ({
      ...section,
      problems: section.problems.filter((problem) => causedBy(change, problem) === caused),
    }));
  const failures = renderSections(split(true));
  const warnings = renderSections(split(false));
  const scope =
    change === null
      ? 'There is no change to blame here (on the base branch, or with no base found), so these only warn:'
      : `This change (from ${change.base}) did not cause these, so they only warn:`;
  const output = [...failures, ...(warnings.length > 0 ? [`${scope}\n\n${warnings.join('\n')}`] : [])];
  return { output: output.join('\n'), ok: failures.length === 0 };
}

/** `root` is the checkout to scan. Read-only, except `lessons` and `skills` with their write flags. */
export function runCheck(args: ['refs' | 'stages'], root: string, options?: CheckOptions): CheckResult;
export function runCheck(args: string[], root: string, options?: CheckOptions): CheckResult | Promise<CheckResult>;
export function runCheck(
  args: string[],
  root: string,
  options: CheckOptions = {},
): CheckResult | Promise<CheckResult> {
  const lessons = args[0] === 'lessons' ? lessonsCheck(args.slice(1), root) : undefined;
  if (lessons) return lessons;
  if (args[0] === 'skills') {
    if (args.length > 2 || (args.length === 2 && args[1] !== WRITE_FLAG)) throw unknownCheck(args);
    return skillsCheck(root, args[1] === WRITE_FLAG);
  }
  if (args[0] === 'refs') return refsCheck(root, refsMode(args), options);
  if (args.length !== 1 || args[0] !== 'stages') throw unknownCheck(args);

  const drift = findStageDrift(readRepo(root));
  if (drift.length === 0) return { output: '', ok: true };
  return {
    output: `${drift.join('')}\n${drift.length} stage skill(s) disagree with the stage order. Change the line each finding names, or change the manifest and every skill it orders in the same commit.\n`,
    ok: false,
  };
}
