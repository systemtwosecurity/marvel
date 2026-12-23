/**
 * Which change a `check refs` problem belongs to. A dangling reference fails only the change that
 * caused it: a path deleted in one pull request must not turn every other open pull request red.
 */
import { execFileSync } from 'child_process';
import { posix } from 'path';
import { gitRevision } from '../lib/git-diff';
import { repoConfig } from '../repo/config';

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;
const PULL_REQUEST_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group']);

export type ChangeMode = { type: 'staged' } | { type: 'base'; ref: string };
/** Chooses the base from the environment: the pull request's base in CI, else the merge-base with the base branch. */
export const AUTO_BASE = 'auto';

export interface Change {
  /** The commit the change is measured from, for the report. */
  base: string;
  /** Every path the change adds, edits or deletes. */
  changed: ReadonlySet<string>;
  /** Every file and directory at the base. */
  atBase: ReadonlySet<string>;
}

export interface Problem {
  text: string;
  /** The files whose edit causes the problem. */
  files: readonly string[];
  /** The repo paths the problem says are missing; one that existed at the base was removed by the change. */
  missing?: readonly string[];
}

/**
 * True when the change caused the problem: it edited a file the problem sits in, or it removed
 * something the problem names. With no change (on main, or no base found) nothing is caused.
 */
export function causedBy(change: Change | null, problem: Problem): boolean {
  if (change === null) return false;
  return (
    problem.files.some((file) => change.changed.has(file)) ||
    (problem.missing ?? []).some((path) => change.atBase.has(path))
  );
}

type Env = Readonly<Record<string, string | undefined>>;

function git(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(root: string, args: string[]): string | null {
  try {
    return git(root, args).trim();
  } catch {
    return null;
  }
}

function nulList(text: string): string[] {
  return text.split('\0').filter((entry) => entry !== '');
}

function filesAndDirectories(files: readonly string[]): Set<string> {
  const all = new Set(files);
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.' && !all.has(dir); dir = posix.dirname(dir)) {
      all.add(dir);
    }
  }
  return all;
}

function treeAt(root: string, commit: string | null): Set<string> {
  if (commit === null) return new Set();
  return filesAndDirectories(nulList(git(root, ['ls-tree', '-r', '-z', '--name-only', commit])));
}

/** The working tree against `base`, untracked files included: the change before it is committed. */
function changeFrom(root: string, base: string): Change {
  const changed = new Set([
    ...nulList(git(root, ['diff', '--name-only', '-z', '--no-renames', base])),
    ...nulList(git(root, ['ls-files', '-z', '--others', '--exclude-standard'])),
  ]);
  return { base, changed, atBase: treeAt(root, base) };
}

function stagedChange(root: string): Change {
  const head = tryGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const changed = new Set(nulList(git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames'])));
  return { base: head ?? 'the empty tree', changed, atBase: treeAt(root, head) };
}

/**
 * GitHub checks a pull request out as a one-commit-deep merge of the branch into its base, so the
 * merge's first parent is the base tip and is fetched on demand. A shallow clone records no
 * parents for that commit, so they are read from the commit object itself.
 */
function pullRequestBase(root: string): string | null {
  const parents = git(root, ['cat-file', '-p', 'HEAD'])
    .split('\n')
    .filter((line) => line.startsWith('parent '))
    .map((line) => line.slice('parent '.length).trim());
  if (parents.length !== 2) return null;
  const base = parents[0];
  if (tryGit(root, ['cat-file', '-e', `${base}^{tree}`]) === null) {
    git(root, ['fetch', '--no-tags', '--quiet', '--depth=1', 'origin', base]);
  }
  return base;
}

function autoChange(root: string, env: Env): Change | null {
  const { baseBranch } = repoConfig();
  if (env.GITHUB_ACTIONS === 'true') {
    if (!PULL_REQUEST_EVENTS.has(env.GITHUB_EVENT_NAME ?? '')) return null;
    const base =
      pullRequestBase(root) ??
      tryGit(root, ['merge-base', 'HEAD', `origin/${env.GITHUB_BASE_REF || baseBranch}`]);
    return base === null ? null : changeFrom(root, base);
  }
  if (tryGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) === baseBranch) return null;
  const base = tryGit(root, ['merge-base', 'HEAD', `origin/${baseBranch}`]);
  return base === null ? null : changeFrom(root, base);
}

/** The change being checked, or null when there is none to blame: on the base branch, or with no base found. */
export function readChange(root: string, mode: ChangeMode, env: Env): Change | null {
  if (mode.type === 'staged') return stagedChange(root);
  if (mode.ref === AUTO_BASE) return autoChange(root, env);
  const base = tryGit(root, ['merge-base', 'HEAD', gitRevision(mode.ref)]);
  if (base === null) throw new Error(`No merge-base between HEAD and ${mode.ref}`);
  return changeFrom(root, base);
}
