import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCheck, type CheckResult } from './command';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DOC = '.claude/skills/marvel-alpha/references/guide.md';
const OTHER_DOC = '.claude/rules/other.md';
const WARN_HEADING = 'did not cause these, so they only warn';

/** A repo whose `main` holds one skill, a source file and two docs that name only what exists. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'check-change-'));
  roots.push(root);
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  const write = (files: Record<string, string>): void => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  };
  const commit = (message: string): void => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
  };
  const refs = (...flags: string[]): CheckResult =>
    runCheck(['refs', ...flags], root, { env: {}, readTargets: () => new Map() }) as CheckResult;

  git('init', '--quiet', '--initial-branch=main');
  write({
    '.claude/skills/marvel-alpha/SKILL.md': '# marvel-alpha\n',
    'apps/site/src/a.ts': '',
    'apps/site/src/b.ts': '',
    [DOC]: '# Guide\n\nRead `apps/site/src/a.ts`.\n',
    [OTHER_DOC]: '# Other\n\nRead `apps/site/src/b.ts`.\n',
  });
  commit('base');
  git('checkout', '--quiet', '-b', 'feature');
  return { root, git, write, commit, refs, remove: (file: string) => rmSync(join(root, file)) };
}

describe('a base git would read as an option', () => {
  it('is refused', () => {
    const { refs } = repo();

    expect(() => refs('--base', '--output=x')).toThrow('is not a git ref or range');
  });
});

describe('check refs against a change', () => {
  it('fails a reference the change writes into an instruction file, with its file and line', () => {
    const { write, refs } = repo();
    write({ [DOC]: '# Guide\n\nRead `apps/site/src/a.ts`.\nThen `apps/site/src/gone.ts`.\n' });

    const result = refs('--base', 'main');

    expect(result.ok).toBe(false);
    expect(result.output).toContain(`${DOC}:4: path "apps/site/src/gone.ts" does not exist`);
    expect(result.output).not.toContain(WARN_HEADING);
  });

  it('fails a reference in an untouched file when the change deletes what it names', () => {
    const { remove, commit, refs } = repo();
    remove('apps/site/src/b.ts');
    commit('delete b');

    const result = refs('--base', 'main');

    expect(result.ok).toBe(false);
    expect(result.output).toContain(`${OTHER_DOC}:3: path "apps/site/src/b.ts" does not exist`);
  });

  it('only warns about a reference in an untouched file whose target was already missing at the base', () => {
    const { git, write, remove, commit, refs } = repo();
    git('checkout', '--quiet', 'main');
    remove('apps/site/src/b.ts');
    commit('main deletes b');
    git('checkout', '--quiet', '-b', 'other-feature');
    write({ 'apps/site/src/c.ts': '' });

    const result = refs('--base', 'main');

    expect(result.ok).toBe(true);
    expect(result.output).toContain(WARN_HEADING);
    expect(result.output).toContain(`${OTHER_DOC}:3: path "apps/site/src/b.ts" does not exist`);
  });

  it('fails every problem when no change is named, as before', () => {
    const { git, remove, commit, root } = repo();
    git('checkout', '--quiet', 'main');
    remove('apps/site/src/b.ts');
    commit('main deletes b');

    expect(runCheck(['refs'], root)).toEqual(expect.objectContaining({ ok: false }));
  });

  it('in the commit hook fails what the commit stages, and leaves unstaged edits to their own commit', () => {
    const { git, write, refs } = repo();
    write({ [DOC]: '# Guide\n\nRead `apps/site/src/gone.ts`.\n' });
    expect(refs('--staged').ok).toBe(true);

    git('add', DOC);
    const staged = refs('--staged');

    expect(staged.ok).toBe(false);
    expect(staged.output).toContain(`${DOC}:3: path "apps/site/src/gone.ts" does not exist`);
  });

  it('in the commit hook fails a reference to a file the commit deletes', () => {
    const { git, refs } = repo();
    git('rm', '--quiet', 'apps/site/src/a.ts');

    const result = refs('--staged');

    expect(result.ok).toBe(false);
    expect(result.output).toContain(`${DOC}:3: path "apps/site/src/a.ts" does not exist`);
  });

  it('fails a skill folder the change adds without the prefix, and only warns about one already on the base', () => {
    const { git, write, commit, refs } = repo();
    git('checkout', '--quiet', 'main');
    write({ '.claude/skills/old/SKILL.md': '# old\n' });
    commit('main has an unprefixed skill');
    git('checkout', '--quiet', '-b', 'adds-skill');
    write({ '.claude/skills/fresh/SKILL.md': '# fresh\n' });

    const result = refs('--base', 'main');

    expect(result.ok).toBe(false);
    const [failures, warnings] = result.output.split(WARN_HEADING);
    expect(failures).toContain('skill "fresh" does not start with marvel-');
    expect(warnings).toContain('skill "old" does not start with marvel-');
  });

  it('on a pull request in GitHub Actions, measures the change from the merge commit’s base parent', () => {
    const { git, write, remove, commit, root } = repo();
    write({ 'apps/site/src/c.ts': '' });
    commit('feature adds c');
    git('checkout', '--quiet', 'main');
    remove('apps/site/src/b.ts');
    commit('main deletes b');
    git('merge', '--quiet', '--no-ff', '--no-edit', 'feature');
    const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' };

    const result = runCheck(['refs', '--base', 'auto'], root, { env }) as CheckResult;

    expect(result.ok).toBe(true);
    expect(result.output).toContain(WARN_HEADING);
  });

  it('on a push in GitHub Actions blames no change, so every problem only warns', () => {
    const { write, root } = repo();
    write({ [DOC]: '# Guide\n\nRead `apps/site/src/gone.ts`.\n' });
    const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push' };

    const result = runCheck(['refs', '--base', 'auto'], root, { env }) as CheckResult;

    expect(result.ok).toBe(true);
    expect(result.output).toContain('There is no change to blame here');
    expect(result.output).toContain(`${DOC}:3: path "apps/site/src/gone.ts" does not exist`);
  });

  it.each([[['refs', '--base']], [['refs', '--staged', 'x']], [['refs', '--base', 'main', '--staged']]])(
    'rejects the arguments %j',
    (args) => {
      expect(() => runCheck(args, tmpdir())).toThrow(`Unknown check: ${args.join(' ')}`);
    },
  );
});
