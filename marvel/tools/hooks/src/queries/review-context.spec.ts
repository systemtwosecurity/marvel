import { execFileSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot } from '../guardrails/pack-loader';
import { repoConfig } from '../repo/config';
import { generateReviewContext } from './review-context';

jest.mock('child_process');
jest.mock('../guardrails/pack-loader', () => ({
  loadAllPacks: jest.fn().mockResolvedValue({ packs: [] }),
  calculatePackRelevance: jest.fn().mockReturnValue({ score: 0, reasons: [] }),
  sortLessonsByRelevance: jest.fn().mockReturnValue([]),
  findProjectRoot: jest.fn(),
}));

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const mockedExecFileSync = jest.mocked(execFileSync);
const mockedExecSync = execSync as jest.MockedFunction<typeof execSync>;

/** Answers each git call from its arguments, so a test names the files one mode's diff returns. */
function fakeGit(answers: Record<string, string>): void {
  mockedExecFileSync.mockImplementation((_file, args) => {
    const command = (args ?? []).join(' ');
    const key = Object.keys(answers).find((prefix) => command.startsWith(prefix));
    if (key === undefined) throw new Error(`unexpected git ${command}`);
    return answers[key];
  });
}

const gitCalls = (): string[] => mockedExecFileSync.mock.calls.map(([, args]) => (args ?? []).join(' '));

beforeEach(() => {
  jest.clearAllMocks();
  mockedExecSync.mockReturnValue('main');
  jest.mocked(findProjectRoot).mockReturnValue(REPO_ROOT);
});

describe('review-context modes', () => {
  it('reviews everything the branch adds to its base, committed, uncommitted and untracked', async () => {
    fakeGit({
      'merge-base origin/main HEAD': 'abc123',
      'diff abc123 --name-status': 'M\tapps/gateway/src/committed.ts\nA\tapps/gateway/src/unstaged.ts',
      'ls-files --others --exclude-standard': 'apps/gateway/src/untracked.ts',
    });

    const output = await generateReviewContext([]);

    expect(output).toContain('## Changed Files (3)');
    expect(output).toContain('apps/gateway/src/committed.ts');
    expect(output).toContain('apps/gateway/src/unstaged.ts');
    expect(output).toContain('apps/gateway/src/untracked.ts');
  });

  it('reviews only the index with --staged', async () => {
    fakeGit({ 'diff --cached --name-status': 'M\tstaged-file.ts' });

    const output = await generateReviewContext(['--staged']);

    expect(gitCalls()).toEqual(['diff --cached --name-status']);
    expect(output).toContain('## Changed Files (1)');
    expect(output).toContain('staged-file.ts');
  });

  it('reviews an explicit git range without asking for the PR base', async () => {
    fakeGit({ 'diff HEAD~1..HEAD --name-status': 'M\tfocused-file.ts' });

    const output = await generateReviewContext(['HEAD~1..HEAD']);

    expect(mockedExecSync).not.toHaveBeenCalled();
    expect(output).toContain('## Base Branch\nHEAD~1..HEAD');
    expect(output).toContain('focused-file.ts');
  });

  it('reviews the same range through --range', async () => {
    fakeGit({ 'diff HEAD~2..HEAD --name-status': 'M\trange-file.ts' });

    expect(await generateReviewContext(['--range', 'HEAD~2..HEAD'])).toContain('range-file.ts');
  });

  it('reviews against an explicit stacked-PR base with --base', async () => {
    fakeGit({ 'diff feat/parent...HEAD --name-status': 'M\tstack-file.ts' });

    const output = await generateReviewContext(['--base', 'feat/parent']);

    expect(output).toContain('## Base Branch\nfeat/parent');
    expect(output).toContain('stack-file.ts');
  });

  it('reviews only the commits since the last reviewed sha with --delta', async () => {
    fakeGit({ 'diff 0a1b2c3..HEAD --name-status': 'M\tfix-file.ts' });

    const output = await generateReviewContext(['--delta', '0a1b2c3']);

    expect(output).toContain('## Base Branch\n0a1b2c3..HEAD');
    expect(output).toContain('fix-file.ts');
  });

  it.each([
    [['--deep'], 'diff abc123 --name-status'],
    [['--deep', '--staged'], 'diff --cached --name-status'],
    [['--delta', '0a1b2c3', '--deep'], 'diff 0a1b2c3..HEAD --name-status'],
  ])('takes --deep beside %j without changing the diff', async (args, expectedDiff) => {
    fakeGit({
      'merge-base': 'abc123',
      'ls-files': '',
      diff: 'M\tdeep-file.ts',
    });

    expect(await generateReviewContext(args)).toContain('deep-file.ts');
    expect(gitCalls()).toContain(expectedDiff);
  });

  it('names the pull request in verify mode and reads no diff', async () => {
    const output = await generateReviewContext(['--verify', 'PR', '42']);

    expect(output).toContain('## Mode: Verify\nPR: 42');
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });

  it.each([
    [['--slice', '2'], '--slice'],
    [['--unknown'], '--unknown'],
    [['--base'], '--base'],
    [['--staged', '--base', 'main'], '--staged'],
    [['-Oorder'], '-Oorder'],
    [['--base', '-Oorder'], '--base'],
  ])('rejects %j instead of silently reviewing the default diff', async (args, named) => {
    await expect(generateReviewContext(args)).rejects.toThrow(`Unknown review-context argument: ${named}`);
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });

  it('passes a branch name to git as an argument, never through a shell', async () => {
    mockedExecSync.mockReturnValue('feat/$(id)');
    fakeGit({
      'merge-base origin/feat/$(id) HEAD': 'abc123',
      'diff abc123 --name-status': 'M\tfile1.ts',
      'ls-files': '',
    });

    expect(await generateReviewContext([])).toContain('file1.ts');
    expect(mockedExecSync.mock.calls.filter(([command]) => command.includes('git '))).toEqual([]);
  });

  it('reports no changes when the mode has an empty diff', async () => {
    fakeGit({ 'diff --cached --name-status': '' });

    expect(await generateReviewContext(['--staged'])).toContain('## No Changes Detected');
  });
});

describe('review-context roster', () => {
  const roster = (output: string): string => output.slice(output.indexOf('## Review Agents'));

  it('lists the reviewers from the agent files, with each conditional reviewer beside its select_when', async () => {
    fakeGit({ 'diff --cached --name-status': 'M\tservices/worker/agents/report/run.py' });

    const agents = roster(await generateReviewContext(['--staged']));

    expect(agents).toContain('**Always:** review-correctness, review-testing\n');
    const asyncPython = fs.readFileSync(
      path.join(REPO_ROOT, '.claude', 'agents', 'review-async-python.md'),
      'utf-8',
    );
    const selectWhen = /^select_when: '(.+)'$/m.exec(asyncPython)?.[1];
    expect(selectWhen).toBeTruthy();
    expect(agents).toContain(`- review-async-python: ${selectWhen}`);
  });

  it('makes the security reviewer mandatory for an auth path and leaves it conditional elsewhere', async () => {
    fakeGit({ 'diff --cached --name-status': 'M\tapps/gateway/src/auth/auth.guard.ts' });
    expect(roster(await generateReviewContext(['--staged']))).toMatch(/^\*\*Always:\*\* .*review-security/m);

    fakeGit({ 'diff --cached --name-status': 'M\tapps/gateway/src/orders/orders.service.ts' });
    const elsewhere = roster(await generateReviewContext(['--staged']));
    expect(elsewhere).not.toMatch(/^\*\*Always:\*\* .*review-security/m);
    expect(elsewhere).toContain('- review-security: ');
  });

  it('adds the architecture reviewer when a file is deleted or renamed', async () => {
    fakeGit({ 'diff --cached --name-status': 'M\tapps/gateway/src/a.ts' });
    expect(roster(await generateReviewContext(['--staged']))).not.toContain('review-architecture');

    fakeGit({ 'diff --cached --name-status': 'D\tapps/gateway/src/a.ts' });
    expect(roster(await generateReviewContext(['--staged']))).toMatch(/^\*\*Always:\*\* .*review-architecture/m);

    fakeGit({ 'diff --cached --name-status': 'R087\tapps/gateway/src/a.ts\tapps/gateway/src/b.ts' });
    const renamed = await generateReviewContext(['--staged']);
    expect(roster(renamed)).toMatch(/^\*\*Always:\*\* .*review-architecture/m);
    expect(renamed).toContain('## Changed Files (1)\napps/gateway/src/b.ts');
  });

  it('runs no test reviewer on a change with no executable file', async () => {
    fakeGit({ 'diff --cached --name-status': 'M\tdocs/setup.md' });

    expect(roster(await generateReviewContext(['--staged']))).toContain('**Always:** review-correctness\n');
  });
});

describe('review.alwaysPacks', () => {
  it('names packs that still exist in marvel/packs', () => {
    // These bypass relevance scoring, so a name that matches no pack is a
    // silent no-op rather than an error.
    const packsDir = path.join(__dirname, '..', '..', '..', '..', 'packs');
    const onDisk = fs
      .readdirSync(packsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(packsDir, e.name, 'pack.json')))
      .map((e) => e.name);

    expect(onDisk).toEqual(expect.arrayContaining(repoConfig().review.alwaysPacks));
  });
});
