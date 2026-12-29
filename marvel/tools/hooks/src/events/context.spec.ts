import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithCwdHint } from '../lib/paths';
import { readGit, resolveCommit, resolveLogPath } from './context';

// The daemon serves every session and subagent in a project from one process, and a subagent can work in another
// worktree. Its hook request carries its own directory, and telemetry must describe that worktree.
describe('readGit for a request from another worktree', () => {
  jest.setTimeout(30_000);

  let root: string;
  let main: string;
  let worktree: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-git-'));
    main = path.join(root, 'main');
    worktree = path.join(root, 'subagent');
    execFileSync('git', ['init', '-q', '-b', 'main', main]);
    git(main, 'config', 'user.email', 'test@example.com');
    git(main, 'config', 'user.name', 'Test');
    git(main, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-qm', 'a');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/subagent', worktree);
    fs.writeFileSync(path.join(worktree, 'b.txt'), 'b\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-qm', 'b');
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("reports the requesting worktree's commit and log path, not the main checkout's", () => {
    const fromSubagent = runWithCwdHint(worktree, () => ({
      commit: resolveCommit(undefined, readGit),
      logPath: resolveLogPath(readGit),
    }));
    const fromMain = runWithCwdHint(main, () => resolveCommit(undefined, readGit));

    expect(fromSubagent).toEqual({
      commit: git(worktree, 'rev-parse', 'HEAD').slice(0, 12),
      logPath: `${git(worktree, 'rev-parse', '--absolute-git-dir')}/marvel/emit.log`,
    });
    expect(fromMain).toBe(git(main, 'rev-parse', 'HEAD').slice(0, 12));
    expect(fromMain).not.toBe(fromSubagent.commit);
  });

  it('sees a new commit straight away', () => {
    fs.writeFileSync(path.join(worktree, 'c.txt'), 'c\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-qm', 'c');

    expect(runWithCwdHint(worktree, () => readGit(['rev-parse', 'HEAD']))).toBe(
      git(worktree, 'rev-parse', 'HEAD'),
    );
  });

  it("answers git config from the requesting worktree's repository", () => {
    git(main, 'config', 'github.user', 'octo-cat');

    expect(runWithCwdHint(worktree, () => readGit(['config', '--get', 'github.user']))).toBe(
      'octo-cat',
    );
  });
});
