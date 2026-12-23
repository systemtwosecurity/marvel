import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { measureBranchSize, parseNumstatAddedLines } from './branch-size';

describe('parseNumstatAddedLines', () => {
  it('sums added lines across authored source files', () => {
    const numstat = ['12\t3\tsrc/a.ts', '40\t0\tsrc/b.py', '5\t5\tdocs/notes.md'].join('\n');
    expect(parseNumstatAddedLines(numstat)).toEqual({ added: 57, files: 3 });
  });

  it('ignores deletions so a large cleanup PR is not nudged to split', () => {
    const numstat = ['0\t900\tsrc/dead.ts', '10\t400\tsrc/live.ts'].join('\n');
    expect(parseNumstatAddedLines(numstat).added).toBe(10);
  });

  it('excludes build output sitting at the repo root, where numstat paths have no leading slash', () => {
    const numstat = ['900\t0\tdist/bundle.js', '40\t0\t.nx/cache/thing.js', '12\t0\tsrc/a.ts'].join(
      '\n',
    );
    expect(parseNumstatAddedLines(numstat)).toEqual({ added: 12, files: 1 });
  });

  it('classifies a rename by its destination, not the compressed numstat form', () => {
    expect(parseNumstatAddedLines('60\t0\t{src => dist}/bundle.ts').added).toBe(0);
    expect(parseNumstatAddedLines('60\t0\t{dist => src}/bundle.ts').added).toBe(60);
  });

  it('excludes lockfiles, build output, and generated paths', () => {
    const numstat = [
      '4000\t0\tpnpm-lock.yaml',
      '900\t0\tapps/site/dist/bundle.js',
      '700\t0\tpackages/types/src/generated/client.ts',
      '600\t0\tservices/api/proto/thing_pb2.py',
      '80\t0\tpackages/types/src/schema.d.ts',
      '25\t1\tservices/api/src/real.ts',
    ].join('\n');
    expect(parseNumstatAddedLines(numstat)).toEqual({ added: 25, files: 1 });
  });

  it('skips binary files, which report a dash instead of a count', () => {
    const numstat = ['-\t-\tapps/site/public/logo.png', '7\t0\tsrc/a.ts'].join('\n');
    expect(parseNumstatAddedLines(numstat)).toEqual({ added: 7, files: 1 });
  });

  it('returns zero for an empty diff', () => {
    expect(parseNumstatAddedLines('')).toEqual({ added: 0, files: 0 });
  });
});

describe('measureBranchSize', () => {
  // Each case spawns a dozen git processes against a throwaway repo. Under a
  // loaded machine (the full suite runs these in parallel with other spawning
  // specs) that outruns jest's 5s default, which fails the case for timing
  // rather than for behavior.
  jest.setTimeout(30_000);

  let repo: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });

  const commit = (file: string, lines: number, message: string) => {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${'const x = 1;\n'.repeat(lines)}`);
    git('add', '-A');
    git('commit', '-m', message);
  };

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-size-'));
    execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    commit('src/base.ts', 5, 'base');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('counts only what the branch added, even after the base moves ahead', async () => {
    git('checkout', '-b', 'feat/thing');
    commit('src/feature.ts', 30, 'feature work');
    git('checkout', 'main');
    commit('src/unrelated.ts', 400, 'someone else lands on main');
    git('checkout', 'feat/thing');

    expect(await measureBranchSize(repo)).toEqual({
      branch: 'feat/thing',
      base: 'main',
      addedLines: 30,
      changedFiles: 1,
    });
  });

  it('ignores a file the base deleted, rather than counting it as re-added', async () => {
    commit('src/legacy.ts', 300, 'legacy file both sides start with');
    git('checkout', '-b', 'feat/keep');
    commit('src/feature.ts', 30, 'feature work');
    git('checkout', 'main');
    fs.rmSync(path.join(repo, 'src/legacy.ts'));
    git('add', '-A');
    git('commit', '-m', 'delete legacy on main');
    git('checkout', 'feat/keep');

    // A two-dot range would render the base-side deletion as 300 lines added
    // on the HEAD side, inflating the branch past a bucket it never reached.
    expect((await measureBranchSize(repo))?.addedLines).toBe(30);
  });

  it('returns null on a detached HEAD', async () => {
    const base = git('rev-parse', 'HEAD').trim();
    git('checkout', '-b', 'feat/thing');
    commit('src/feature.ts', 30, 'feature work');
    git('checkout', base);

    // `rev-parse --abbrev-ref HEAD` yields the literal 'HEAD', which resolves
    // as a revision, so without the guard this returns a populated BranchSize
    // naming a branch called HEAD rather than failing.
    expect(await measureBranchSize(repo)).toBeNull();
  });

  it('returns null while sitting on the base branch', async () => {
    expect(await measureBranchSize(repo)).toBeNull();
  });

  it('classifies a rename by its destination, so source moved into build output stops counting', async () => {
    commit('src/bundle.ts', 200, 'authored source');
    git('checkout', '-b', 'feat/move');
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.renameSync(path.join(repo, 'src/bundle.ts'), path.join(repo, 'dist/bundle.ts'));
    fs.appendFileSync(path.join(repo, 'dist/bundle.ts'), 'const y = 2;\n'.repeat(60));
    git('add', '-A');
    git('commit', '-m', 'move bundle into dist');

    expect((await measureBranchSize(repo))?.addedLines).toBe(0);
  });

  it('measures again after a new commit, though the branch is the same', async () => {
    git('checkout', '-b', 'feat/grow');
    commit('src/one.ts', 10, 'first');
    expect((await measureBranchSize(repo))?.addedLines).toBe(10);

    commit('src/two.ts', 15, 'second');

    expect((await measureBranchSize(repo))?.addedLines).toBe(25);
  });

  it("measures a subagent's linked worktree on its own branch", async () => {
    const worktree = `${repo}-subagent`;
    git('worktree', 'add', '-q', '-b', 'feat/subagent', worktree);
    try {
      fs.writeFileSync(path.join(worktree, 'src', 'agent.ts'), 'const x = 1;\n'.repeat(12));
      execFileSync('git', ['add', '-A'], { cwd: worktree, stdio: 'ignore' });
      execFileSync('git', ['commit', '-qm', 'agent work'], { cwd: worktree, stdio: 'ignore' });

      expect(await measureBranchSize(worktree)).toEqual({
        branch: 'feat/subagent',
        base: 'main',
        addedLines: 12,
        changedFiles: 1,
      });
      expect(await measureBranchSize(repo)).toBeNull();
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  it('finds a base that git has packed', async () => {
    git('checkout', '-b', 'feat/packed');
    commit('src/feature.ts', 7, 'feature');
    git('pack-refs', '--all');

    expect((await measureBranchSize(repo))?.addedLines).toBe(7);
  });
});
