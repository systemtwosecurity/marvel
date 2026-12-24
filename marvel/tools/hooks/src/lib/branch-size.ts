/**
 * Branch-size measurement for the Stop hook's scope nudge.
 *
 * Answers "how much authored code has this branch added on top of its base?"
 * so the Stop policy can prompt a scope re-check before a PR grows past the
 * point where review and CI churn dominate. All git IO lives here; the policy
 * evaluator stays pure and receives the measurement as an input.
 */

import { execGitAsync } from './git-diff';
import { findGitDirs, readHead, resolveRef } from './git-files';
import { isAuthoredSource } from './source-paths';
import { repoConfig } from '../repo/config';

/**
 * One budget for the whole measurement, not per call: the git fallback makes
 * up to six calls, and a per-call bound would not compose into one.
 */
const MEASUREMENT_BUDGET_MS = 2000;

/** Enough for every branch a daemon's worktrees move through in its life. */
const MAX_REMEMBERED = 100;

/** Results by the exact commits they were measured on, so a turn with no new commit runs no git. */
const remembered = new Map<string, BranchSize>();

function budgetedGit(cwd: string, deadline: number) {
  return (args: string[]): Promise<string> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error('branch-size measurement budget exhausted'));
    return execGitAsync(args, cwd, remaining);
  };
}

/** Candidate bases, first that resolves wins, with the full ref each one names. */
function baseRefs(): ReadonlyMap<string, string> {
  return new Map(
    [repoConfig().baseBranch, 'main', 'master'].flatMap((branch) => [
      [`origin/${branch}`, `refs/remotes/origin/${branch}`],
      [branch, `refs/heads/${branch}`],
    ]),
  );
}

export interface BranchSize {
  /** Branch under measurement. */
  branch: string;
  /** Base ref the diff was taken against. */
  base: string;
  /** Lines added to authored source files, relative to the merge base. */
  addedLines: number;
  /** Authored source files touched. */
  changedFiles: number;
}

/**
 * `--numstat` compresses renames the way `--stat` does, so a moved file
 * arrives as `packages/app/{dist/a.js => src/a.js}` rather than a plain path.
 * The directory fragments `isAuthoredSource` matches on (`/dist/`, and
 * friends) do not survive that compression, so build output would count as
 * authored source. Expand to the destination path before classifying.
 */
function renameDestination(filePath: string): string {
  const expanded = filePath.replace(/\{(.*?) => (.*?)\}/, '$2');
  const parts = expanded.split(' => ');
  return parts[parts.length - 1].replace(/\/{2,}/g, '/');
}

/**
 * `isAuthoredSource` matches slash-delimited fragments (`/dist/`), a shape
 * that assumes the absolute paths its other callers pass. numstat paths are
 * repo-relative, so a root-level `dist/bundle.js` or `.nx/cache/x` would slip
 * through unmatched. Anchor with a leading slash before classifying.
 */
function classifiablePath(filePath: string): string {
  return `/${renameDestination(filePath)}`;
}

/**
 * Added lines per file from `--numstat`, restricted to authored source.
 *
 * Additions only, deliberately: deletions are not review burden in the same
 * way, and counting them would discourage large cleanup PRs. Binary files
 * report `-` for both counts and contribute nothing.
 */
export function parseNumstatAddedLines(numstat: string): { added: number; files: number } {
  let added = 0;
  let files = 0;
  for (const line of numstat.split('\n')) {
    if (!line.trim()) continue;
    const [addedRaw, , filePath] = line.split('\t');
    if (!filePath || addedRaw === '-') continue;
    if (!isAuthoredSource(classifiablePath(filePath))) continue;
    const n = Number.parseInt(addedRaw, 10);
    if (!Number.isFinite(n)) continue;
    added += n;
    files += 1;
  }
  return { added, files };
}

async function resolveBase(git: (args: string[]) => Promise<string>): Promise<string | null> {
  for (const candidate of baseRefs().keys()) {
    try {
      await git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
      return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Measure the current branch against its base, or `null` when there is
 * nothing meaningful to measure: not a repo, detached HEAD, sitting on the
 * base branch itself, or no base ref present. Every failure path returns
 * `null` so a broken or slow git costs one advisory, never a turn.
 *
 * The branch, HEAD and base commits come from the repository's files. The
 * diff runs only when one of them changed since the last measurement, and
 * asynchronously, so it never blocks the hooks daemon.
 */
export async function measureBranchSize(cwd: string): Promise<BranchSize | null> {
  const dirs = findGitDirs(cwd);
  const head = dirs && readHead(dirs);
  if (!dirs || !head) return measureWithGit(cwd);
  const candidates = baseRefs();
  if (!head.branch || !head.sha || candidates.has(head.branch)) return null;

  const base = [...candidates].map(([name, ref]) => ({ name, sha: resolveRef(dirs, ref) })).find(
    (candidate) => candidate.sha,
  );
  if (!base) return null;

  const key = [dirs.commonDir, head.branch, head.sha, base.name, base.sha].join('\0');
  const known = remembered.get(key);
  if (known) return known;

  const git = budgetedGit(cwd, Date.now() + MEASUREMENT_BUDGET_MS);
  const size = await diffSize(git, head.branch, base.name, `${base.sha}...${head.sha}`);
  if (size) {
    if (remembered.size >= MAX_REMEMBERED) remembered.clear();
    remembered.set(key, size);
  }
  return size;
}

/** A layout the file reader does not handle (reftable refs): ask git for every fact. */
async function measureWithGit(cwd: string): Promise<BranchSize | null> {
  const git = budgetedGit(cwd, Date.now() + MEASUREMENT_BUDGET_MS);

  let branch: string;
  try {
    branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    return null;
  }
  if (!branch || branch === 'HEAD') return null;
  if (baseRefs().has(branch)) return null;

  const base = await resolveBase(git);
  if (!base) return null;
  return diffSize(git, branch, base, `${base}...HEAD`);
}

async function diffSize(
  git: (args: string[]) => Promise<string>,
  branch: string,
  base: string,
  range: string,
): Promise<BranchSize | null> {
  let numstat: string;
  try {
    numstat = await git(['diff', '--no-ext-diff', '--no-color', '--numstat', range]);
  } catch {
    return null;
  }

  const { added, files } = parseNumstatAddedLines(numstat);
  return { branch, base, addedLines: added, changedFiles: files };
}
