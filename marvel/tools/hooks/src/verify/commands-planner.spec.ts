import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { VerifyCommand } from '../repo/config';
import { receiptPath, runVerify } from './command';
import { commandsPlanner } from './commands-planner';
import { runReceiptCheck } from './receipt';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A hook exports GIT_DIR and friends; with them set, git in the fixture would act on this checkout.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
const put = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

/** A repo whose one commit on top of origin/main edits a.ts and deletes old.ts. */
function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'commands-planner-')));
  roots.push(root);
  git(root, 'init', '--quiet', '--initial-branch=main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  for (const file of ['apps/site/a.ts', 'apps/site/old.ts', 'services/api/main.py']) put(root, file, 'base\n');
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '--no-verify', '-m', 'base');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  put(root, 'apps/site/a.ts', 'changed\n');
  rmSync(join(root, 'apps/site/old.ts'));
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '--no-verify', '-m', 'change');
  return root;
}

const COMMANDS: VerifyCommand[] = [
  { name: 'test', command: ['make', 'test'] },
  { name: 'lint', command: ['eslint', '--quiet'], files: ['**/*.ts'], appendFiles: true },
  { name: 'pytest', command: ['pytest'], files: ['**/*.py'] },
];

async function verify(root: string, commands: VerifyCommand[], args: string[] = [], failing?: string) {
  const ran: string[] = [];
  let out = '';
  let err = '';
  const options = {
    cwd: root,
    planner: commandsPlanner(() => commands),
    runTool: async (argv: string[]) => {
      ran.push(argv.join(' '));
      return { exitCode: argv.join(' ') === failing ? 1 : 0, stdout: '', output: 'ran\n' };
    },
    write: (text: string) => (out += text),
    writeError: (text: string) => (err += text),
  };
  const code = await runVerify(args, options);
  const receiptFile = receiptPath(root, git(root, 'rev-parse', 'HEAD^{tree}'));
  const receipt = existsSync(receiptFile) ? JSON.parse(readFileSync(receiptFile, 'utf8')) : undefined;
  const check = async (): Promise<string> => {
    out = '';
    await runReceiptCheck([git(root, 'rev-parse', 'HEAD')], options);
    return out;
  };
  return { code, out, err, ran, receipt, check };
}

describe('verify with the commands in repo.json', () => {
  it('runs each command that covers the change, appending only the matching files still on disk', async () => {
    const { code, ran, receipt } = await verify(repo(), COMMANDS);

    expect(ran).toEqual(['make test', 'eslint --quiet apps/site/a.ts']);
    expect(code).toBe(0);
    expect(receipt).toMatchObject({ projects: ['lint', 'test'], skipped: [] });
  });

  it('runs a command named by the caller even when the change does not reach it', async () => {
    const { ran, receipt } = await verify(repo(), COMMANDS, ['pytest']);

    expect(ran).toContain('pytest');
    expect(receipt.projects).toEqual(['lint', 'pytest', 'test']);
  });

  it('skips a command whose every matching file was deleted, and still covers it in the receipt', async () => {
    const commands = [{ name: 'lint', command: ['eslint'], files: ['**/old.ts'], appendFiles: true }];

    const { code, ran, out, check } = await verify(repo(), commands);

    expect(ran).toEqual([]);
    expect(code).toBe(0);
    expect(out).toContain('skipped lint: the change leaves none of its files on disk');
    expect(await check()).toContain('receipt: verified');
  });

  it.each([
    ['**/*.js', 'package.json'],
    ['**/*.ts', 'site/a.tsx'],
    ['src/**', 'apps/x/src/a.ts'],
    ['*.ts', 'site/a.ts'],
  ])('does not hand a tool a file its glob does not name whole: %s, %s', async (glob, file) => {
    const root = repo();
    put(root, file, 'new\n');

    const { ran } = await verify(root, [{ name: 'lint', command: ['lint'], files: [glob], appendFiles: true }]);

    expect(ran.join(' ').split(' ')).not.toContain(file);
  });

  it('covers a file one of the braces of a glob names, in a dot directory too', async () => {
    const root = repo();
    put(root, '.site/b.tsx', 'new\n');

    const { ran } = await verify(root, [{ name: 'lint', command: ['lint'], files: ['**/*.{ts,tsx}'], appendFiles: true }]);

    expect(ran).toEqual(['lint .site/b.tsx apps/site/a.ts']);
  });

  it('refuses a named check that has nothing to run on, and writes no receipt', async () => {
    const commands: VerifyCommand[] = [{ name: 'lint', command: ['eslint'], files: ['**/*.vue'], appendFiles: true }];

    const { code, err, ran, receipt } = await verify(repo(), commands, ['lint']);

    expect({ code, ran, receipt }).toEqual({ code: 1, ran: [], receipt: undefined });
    expect(err).toContain('NOT VERIFIED; lint has nothing to run on');
  });

  it('gives a tool a file named like an option as a path', async () => {
    const root = repo();
    put(root, '--config=x.ts', 'new\n');

    const { ran } = await verify(root, COMMANDS.slice(1, 2));

    expect(ran).toEqual(['eslint --quiet ./--config=x.ts apps/site/a.ts']);
  });

  it('refuses to verify, and to call a receipt complete, when a configured check could not be read', async () => {
    const root = repo();
    await verify(root, COMMANDS);
    let out = '';
    const options = {
      cwd: root,
      planner: commandsPlanner(() => COMMANDS, () => 'verify.commands[1] is not valid; leaving it out'),
      runTool: () => Promise.reject(new Error('ran a check')),
      write: (text: string) => (out += text),
      writeError: (text: string) => (out += text),
    };

    expect(await runVerify([], options)).toBe(1);
    expect(out).toContain('NOT VERIFIED; the configured checks cannot all be read: verify.commands[1] is not valid');
    await runReceiptCheck([git(root, 'rev-parse', 'HEAD')], options);
    expect(out).toContain('receipt: unchecked');
  });

  it('exits 1 and writes no receipt when a command fails', async () => {
    const { code, receipt, check } = await verify(repo(), COMMANDS, [], 'make test');

    expect(code).toBe(1);
    expect(receipt).toBeUndefined();
    expect(await check()).toContain('receipt: missing');
  });

  it('reports a receipt that lacks a command added since', async () => {
    const root = repo();
    await verify(root, COMMANDS.slice(0, 1));
    let out = '';

    await runReceiptCheck([git(root, 'rev-parse', 'HEAD')], {
      cwd: root,
      planner: commandsPlanner(() => COMMANDS),
      write: (text) => (out += text),
    });

    expect(out).toContain('receipt: incomplete: not verified: lint');
  });

  it('says how to configure checks when there are none, exits 1 and writes no receipt', async () => {
    const { code, err, ran, receipt } = await verify(repo(), []);

    expect(code).toBe(1);
    expect(err).toContain('no checks are configured. Add them to verify.commands in marvel/repo.json');
    expect(ran).toEqual([]);
    expect(receipt).toBeUndefined();
  });

  it('refuses a name that is not a configured command', async () => {
    const { code, err, ran } = await verify(repo(), COMMANDS, ['deploy']);

    expect(code).toBe(1);
    expect(err).toContain('deploy is not one of the checks: test, lint, pytest');
    expect(ran).toEqual([]);
  });
});
