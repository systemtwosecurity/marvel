import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findGitDirs, readHead, resolveRef } from './git-files';

// Real repositories, with git itself as the oracle: every answer read from files must match `git rev-parse`.
describe('git facts read from files', () => {
  jest.setTimeout(30_000);

  let root: string;
  let repo: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

  const commit = (cwd: string, file: string) => {
    fs.writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', file);
  };

  const expectSameAsGit = (cwd: string) => {
    const dirs = findGitDirs(cwd);
    expect(dirs).toEqual({
      workTree: git(cwd, 'rev-parse', '--show-toplevel'),
      gitDir: git(cwd, 'rev-parse', '--absolute-git-dir'),
      commonDir: git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    });
    expect(readHead(dirs!)).toEqual({
      branch: git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'),
      sha: git(cwd, 'rev-parse', 'HEAD'),
    });
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-files-'));
    repo = path.join(root, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    commit(repo, 'a.txt');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('matches git in an ordinary repository, from the root and from a subdirectory', () => {
    fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });

    expectSameAsGit(repo);
    expectSameAsGit(path.join(repo, 'src', 'deep'));
  });

  it("matches git in a linked worktree, which has its own HEAD and shares the clone's refs", () => {
    const worktree = path.join(root, 'worktree');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/other', worktree);
    commit(worktree, 'b.txt');

    expectSameAsGit(worktree);
    expectSameAsGit(repo);
    expect(readHead(findGitDirs(worktree)!)?.sha).not.toBe(readHead(findGitDirs(repo)!)?.sha);
  });

  it('resolves refs that git has packed', () => {
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(repo, 'pack-refs', '--all');
    const dirs = findGitDirs(repo)!;

    expect(fs.existsSync(path.join(dirs.commonDir, 'refs', 'heads', 'main'))).toBe(false);
    expect(resolveRef(dirs, 'refs/remotes/origin/main')).toBe(git(repo, 'rev-parse', 'origin/main'));
    expectSameAsGit(repo);
  });

  it('reports a detached HEAD as no branch, with its commit', () => {
    git(repo, 'checkout', '-q', '--detach');

    expect(readHead(findGitDirs(repo)!)).toEqual({ branch: null, sha: git(repo, 'rev-parse', 'HEAD') });
  });

  it('reports a branch with no commits yet as having no commit', () => {
    git(repo, 'checkout', '-q', '--orphan', 'empty');

    expect(readHead(findGitDirs(repo)!)).toEqual({ branch: 'empty', sha: null });
  });

  it('finds nothing outside a repository', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'git-files-none-'));
    try {
      expect(findGitDirs(outside)).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
