import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import * as path from 'path';

/**
 * Git facts read from the repository's own files instead of a `git` process, which is slow to spawn and
 * blocks the hooks daemon's event loop when run synchronously.
 *
 * Nothing here is cached: each call reads the files again (a few syscalls), so an answer is never stale. That
 * matters because one daemon serves every session and subagent in a project, and a subagent can sit in another
 * worktree; callers pass the request's own directory.
 *
 * A layout this reader does not handle (reftable ref storage) returns null, and the caller falls back to `git`.
 */
export interface GitDirs {
  /** The checkout's top directory (`git rev-parse --show-toplevel`). */
  workTree: string;
  /** The worktree's git directory (`git rev-parse --absolute-git-dir`). */
  gitDir: string;
  /** Shared by every worktree of the clone (`git rev-parse --git-common-dir`). */
  commonDir: string;
}

export interface Head {
  /** The checked-out branch without `refs/heads/`, or null when HEAD is detached. */
  branch: string | null;
  /** The commit HEAD points at, or null on a branch with no commits yet. */
  sha: string | null;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// These refs belong to one worktree and live in its own git directory; every other ref is shared.
const PER_WORKTREE_REF = /^refs\/(?:bisect|worktree|rewritten)\//;
const MAX_SYMREF_DEPTH = 5;

export function findGitDirs(cwd: string): GitDirs | null {
  // git resolves symlinks in the working directory (getcwd), so its paths are real paths too.
  let dir = realOrNull(cwd);
  while (dir) {
    const dotGit = path.join(dir, '.git');
    const entry = statSync(dotGit, { throwIfNoEntry: false });
    if (entry?.isDirectory()) return withCommonDir(dir, dotGit);
    if (entry?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readOrNull(dotGit) ?? '');
      const gitDir = pointer ? realOrNull(path.resolve(dir, pointer[1].trim())) : null;
      return gitDir ? withCommonDir(dir, gitDir) : null;
    }
    const parent = path.dirname(dir);
    dir = parent === dir ? null : parent;
  }
  return null;
}

export function readHead(dirs: GitDirs): Head | null {
  const head = readOrNull(path.join(dirs.gitDir, 'HEAD'))?.trim();
  if (!head) return null;
  if (!head.startsWith('ref: ')) return SHA.test(head) ? { branch: null, sha: head } : null;
  const ref = head.slice('ref: '.length).trim();
  return { branch: ref.replace(/^refs\/heads\//, ''), sha: resolveRef(dirs, ref) };
}

/** The commit a full ref name (`refs/remotes/origin/main`) points at, from its loose file or `packed-refs`. */
export function resolveRef(dirs: GitDirs, ref: string, depth = 0): string | null {
  const home = PER_WORKTREE_REF.test(ref) ? dirs.gitDir : dirs.commonDir;
  const loose = readOrNull(path.join(home, ref))?.trim();
  if (loose) {
    if (loose.startsWith('ref: ') && depth < MAX_SYMREF_DEPTH) {
      return resolveRef(dirs, loose.slice('ref: '.length).trim(), depth + 1);
    }
    return SHA.test(loose) ? loose : null;
  }
  return packedRef(dirs.commonDir, ref);
}

function packedRef(commonDir: string, ref: string): string | null {
  for (const line of (readOrNull(path.join(commonDir, 'packed-refs')) ?? '').split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0 && line.slice(space + 1) === ref && SHA.test(line.slice(0, space))) return line.slice(0, space);
  }
  return null;
}

function withCommonDir(workTree: string, gitDir: string): GitDirs | null {
  const pointer = readOrNull(path.join(gitDir, 'commondir'))?.trim();
  const commonDir = pointer ? realOrNull(path.resolve(gitDir, pointer)) : gitDir;
  if (!commonDir || existsSync(path.join(commonDir, 'reftable'))) return null;
  return { workTree, gitDir: realOrNull(gitDir) ?? gitDir, commonDir };
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function realOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}
