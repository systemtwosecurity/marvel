import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gitEnv } from '../lib/git-diff';
import { repoConfig } from '../repo/config';
import { repoExtensions } from '../repo/extensions';
import type { TaskScope, VerifyPlanner } from '../repo/types';
import { commandsPlanner } from './commands-planner';
import { changedFiles } from './scope';
import {
  git,
  shellJoin,
  spawnTool,
  TAIL_HEADING,
  tail,
  VerifyError,
  type RunTool,
  type ToolOptions,
  type ToolResult,
} from './tool';

export { git, spawnTool, type RunTool, type ToolResult } from './tool';

export interface VerifyOptions {
  cwd: string;
  runTool?: RunTool;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
  /** Decides what to run. Defaults to this repository's planner, else to `verify.commands`. */
  planner?: VerifyPlanner;
}

export const plannerOf = (options: VerifyOptions): VerifyPlanner =>
  options.planner ?? repoExtensions.verifyPlanner ?? commandsPlanner();

const PROJECT_NAME = /^[@a-zA-Z0-9_][a-zA-Z0-9_@./-]*$/;
export const RECEIPT_DIR = 'marvel/verify-receipts';

/**
 * The tree a commit of everything on disk would have: tracked, modified and untracked files.
 * Built in a throwaway copy of the index, so the real index and staging are left alone.
 */
function workingTreeHash(root: string, scratch: string): string {
  const index = join(mkdtempSync(join(scratch, 'index-')), 'index');
  const liveIndex = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  if (existsSync(liveIndex)) copyFileSync(liveIndex, index);
  const env = { ...gitEnv(), GIT_INDEX_FILE: index };
  git(root, ['add', '--all'], env);
  return git(root, ['write-tree'], env);
}

/** A commit of `tree` on top of HEAD, reachable from no ref: the test selectors read files at a commit. */
function treeCommit(root: string, tree: string): string {
  const env = {
    ...gitEnv(),
    GIT_AUTHOR_NAME: 'marvel verify',
    GIT_AUTHOR_EMAIL: 'verify@marvel.invalid',
    GIT_COMMITTER_NAME: 'marvel verify',
    GIT_COMMITTER_EMAIL: 'verify@marvel.invalid',
  };
  return git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', 'marvel verify: the files on disk'], env);
}

export function receiptPath(root: string, tree: string): string {
  return join(git(root, ['rev-parse', '--absolute-git-dir']), RECEIPT_DIR, `${tree}.json`);
}

interface TaskRecord {
  project: string;
  target: string;
  scope: TaskScope;
  requested: string;
  executed: string;
  exitCode: number;
}

/** Returns the process exit code: 0 when every task passed, 1 otherwise. */
export async function runVerify(args: string[], options: VerifyOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text));
  const scratch = mkdtempSync(join(tmpdir(), 'marvel-verify-'));
  try {
    return await verify(args, options.cwd, options.runTool ?? spawnTool, plannerOf(options), write, scratch);
  } catch (error) {
    // Never rethrown: the CLI's outer handler exits 0, which a caller reads as verified.
    if (!(error instanceof VerifyError)) {
      writeError(
        `verify: NOT VERIFIED; stopped on an error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    writeError(`verify: ${error.message}\n${error.showUsage ? `${plannerOf(options).usage}\n` : ''}`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function verify(
  args: string[],
  cwd: string,
  runTool: RunTool,
  planner: VerifyPlanner,
  write: (text: string) => void,
  scratch: string,
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    write(`${planner.usage}\n`);
    return 0;
  }
  const invalid = args.find((arg) => !PROJECT_NAME.test(arg));
  if (invalid !== undefined) {
    throw new VerifyError(`"${invalid}" is not a project name`, true);
  }

  let root: string;
  let base: string;
  const baseRef = `origin/${repoConfig().baseBranch}`;
  try {
    root = git(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new VerifyError('not inside a git repository');
  }
  try {
    base = git(root, ['merge-base', baseRef, 'HEAD']);
  } catch {
    throw new VerifyError(`no merge base with ${baseRef}; fetch it, or set baseBranch in marvel/repo.json, and run again`);
  }
  let tree: string;
  try {
    tree = workingTreeHash(root, scratch);
  } catch (error) {
    throw new VerifyError(
      `could not hash the working tree: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  write(`verify: base ${base}, tree ${tree}\n`);

  const report = (requested: string[], executed: string[], result: ToolResult): void =>
    write(
      `\nrequested: ${shellJoin(requested)}\nexecuted:  ${shellJoin(executed)}\nexit code: ${result.exitCode}\n${TAIL_HEADING}\n${tail(result.output)}\n`,
    );

  let head: string | undefined;
  const plan = await planner.plan(
    {
      root,
      base,
      head: () => (head ??= treeCommit(root, tree)),
      scratch,
      runTool,
      runSelector: async (requested: string[], executed: string[], options: ToolOptions) => {
        const result = await runTool(executed, root, options);
        report(requested, executed, result);
        return result;
      },
      note: (line: string) => write(`verify: ${line}\n`),
    },
    changedFiles(root, base, tree),
    args,
  );

  const tasks: TaskRecord[] = [];
  for (const task of plan.tasks) {
    const result = await runTool(task.executed, root);
    report(task.requested, task.executed, result);
    tasks.push({
      project: task.project,
      target: task.target,
      scope: task.scope,
      requested: shellJoin(task.requested),
      executed: shellJoin(task.executed),
      exitCode: result.exitCode,
    });
  }

  const failed = tasks.filter((task) => task.exitCode !== 0);
  const receipt = receiptPath(root, tree);
  write(`\nverify: ${tasks.length} task(s) run, ${failed.length} failed, ${plan.skipped.length} skipped\n`);
  if (failed.length) {
    rmSync(receipt, { force: true });
    for (const task of failed) write(`verify: FAILED ${task.requested} (exit ${task.exitCode})\n`);
    write('verify: NOT VERIFIED; no receipt written\n');
    return 1;
  }
  const treeAfter = workingTreeHash(root, scratch);
  if (treeAfter !== tree) {
    write(
      `verify: files changed while the tasks ran (tree is now ${treeAfter}); no receipt written. Run verify again.\n`,
    );
    return 1;
  }
  mkdirSync(join(receipt, '..'), { recursive: true });
  writeFileSync(
    receipt,
    `${JSON.stringify(
      {
        tree,
        base,
        verifiedAt: new Date().toISOString(),
        projects: plan.projects,
        tasks,
        skipped: plan.skipped,
        selection: plan.selection,
      },
      null,
      2,
    )}\n`,
  );
  write(`verify: VERIFIED tree ${tree}\nverify: receipt ${receipt}\n`);
  return 0;
}
