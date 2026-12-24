import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { execFileText } from './exec-file-text';

/**
 * Environment for a hook-spawned git, with the ambient GIT_* variables
 * stripped. Git honors `GIT_DIR`/`GIT_WORK_TREE` over the `cwd` option, and
 * the MARVEL daemon is long-lived: it inherits the environment of whichever
 * shell started it, so one leaked `GIT_DIR` from a git-hook context would pin
 * every later measurement to the wrong worktree for the daemon's whole life.
 * GIT_EXEC_PATH survives — a child git needs it to find git-core.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_EXEC_PATH') continue;
    env[key] = value;
  }
  return env;
}

const GIT_CONFIG_ARGS = ['-c', 'color.ui=false', '-c', 'core.quotePath=false'];
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Run git for a hook, capturing stdout. Throws on non-zero exit; callers
 * decide what a failure means.
 *
 * `-c color.ui=false`: a developer's `color.ui = always` would wrap output in
 * ANSI escapes and an anchored parse would silently match nothing, turning the
 * advisory off with no error. `-c core.quotePath=false` keeps a non-ASCII path
 * as itself rather than C-quoted octal, so path classification sees the real
 * path. `--no-ext-diff`/`--no-color` on a diff call neutralize a configured
 * `diff.external` for the same reason.
 *
 * `timeoutMs` bounds a single call: the sibling subprocesses in post-tool-use.ts
 * bound themselves (runCommand 15s, getProjectRoot 5s), and a stalled git
 * (fsmonitor, NFS) must not hang the user's edit on the PostToolUse critical
 * path. A caller making several calls in a row is responsible for its own
 * aggregate budget — the per-call bound does not compose into one.
 */
export function execGit(args: string[], cwd: string, timeoutMs = 5000): string {
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf-8',
    env: gitEnv(),
    maxBuffer: GIT_MAX_BUFFER,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** A ref or range a caller gave, refused when git would read it as an option (`--output=<file>` makes git write one). */
export function gitRevision(value: string): string {
  if (value.startsWith('-')) throw new Error(`"${value}" is not a git ref or range`);
  return value;
}

/** `execGit` for a hook that runs in the daemon, which must not block its event loop. */
export function execGitAsync(
  args: string[],
  cwd: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<string> {
  return execFileText('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: gitEnv(),
    maxBuffer: GIT_MAX_BUFFER,
    timeout: timeoutMs,
    signal,
  });
}

/**
 * The 1-based line numbers a unified diff marks as added, read from its hunk
 * headers (`@@ -a,b +c,d @@`). With `--unified=0` every added line sits in a
 * hunk of its own, so the header alone locates them; a `+c,0` hunk is a pure
 * deletion and contributes nothing. Pure — the whole point is to test the diff
 * parse without a git process.
 */
export function parseHunkAddedLines(diff: string): Set<number> {
  const added = new Set<number>();
  const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
  for (const line of diff.split('\n')) {
    const m = header.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) added.add(start + i);
  }
  return added;
}

function everyLine(filePath: string): Set<number> {
  try {
    const n = readFileSync(filePath, 'utf-8').split('\n').length;
    return new Set(Array.from({ length: n }, (_, i) => i + 1));
  } catch {
    return new Set();
  }
}

/**
 * Lines of `filePath` that differ from HEAD in the working tree. `git diff` is
 * the source of truth for what changed — no string-matching the edit payload, so
 * duplicate blocks, `replace_all`, and formatter rewrites all resolve correctly
 * by construction.
 *
 * Scope: this is EVERY uncommitted change to the file vs HEAD, not strictly the
 * single edit that fired the hook. On a file that already had pending edits,
 * those lines are in scope too — an accepted tradeoff of keying on HEAD.
 *
 * A new/untracked file (empty diff, absent from the index) counts entirely. Any
 * git failure — unborn HEAD, not a repo, a stalled or broken git — returns an
 * empty set, which fails safe: the caller emits no advisory rather than scoring
 * the whole pre-existing file.
 */
export async function changedLineNumbers(
  filePath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<Set<number>> {
  let diff: string;
  try {
    diff = await execGitAsync(
      ['diff', '--no-ext-diff', '--no-color', '--unified=0', 'HEAD', '--', filePath],
      cwd,
      undefined,
      signal,
    );
  } catch {
    return new Set();
  }
  if (diff.trim()) return parseHunkAddedLines(diff);
  try {
    await execGitAsync(['ls-files', '--error-unmatch', '--', filePath], cwd, undefined, signal);
    return new Set();
  } catch {
    // A stopped ls-files says nothing about whether the file is tracked.
    return signal?.aborted ? new Set() : everyLine(filePath);
  }
}
