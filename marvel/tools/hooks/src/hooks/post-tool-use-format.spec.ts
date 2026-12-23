import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  spawn: jest.fn(),
}));

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { EDIT_CHECKS } = jest.requireActual<typeof import('./edit-checks.testing')>('./edit-checks.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, editChecks: EDIT_CHECKS }) };
});

import { spawn } from 'child_process';
import { widenTo } from '../lib/mock-boundary.testing';
import { EDIT_CHECKS } from './edit-checks.testing';
import { formatLintBudget, handleFormatLint } from './post-tool-use';
import { editJoinKey } from '../lib/injection-log';
import { fakeChild } from '../lib/fake-child.testing';

const realChildProcess = jest.requireActual<typeof import('child_process')>('child_process');
const realExecFileSync = realChildProcess.execFileSync;

// spawn's overloads give jest.mocked no single signature to implement, so the double is typed by hand.
const mockSpawn = widenTo<jest.Mock>()(spawn);

/**
 * git runs for real, so the repository-root and comment-hygiene lookups see the test's repo. Every other command
 * (format, lint, typecheck) answers with `tool`: success with no output unless it throws.
 */
function fakeTools(tool: (file: string, args: string[]) => string = () => '') {
  mockSpawn.mockImplementation((file: string, args: string[], options: object) => {
    if (file === 'git') return realChildProcess.spawn(file, args, options);
    try {
      return fakeChild({ stdout: tool(file, args) });
    } catch (thrown) {
      // A failing command's output reaches the hook as its stdout, or its message as stderr when it printed nothing.
      const { message, stdout } = thrown as Error & { stdout?: string };
      return stdout === undefined ? fakeChild({ stderr: message, code: 1 }) : fakeChild({ stdout, code: 1 });
    }
  });
}

const LINT_ARGS = EDIT_CHECKS['.ts'].lint!.split(' ').slice(1);
const TYPECHECK_SCRIPT = EDIT_CHECKS['.py'].typecheckRequires!;

/** The format, lint and typecheck commands the hook started. */
const toolCalls = () => mockSpawn.mock.calls.filter(([file]) => file !== 'git');

describe('handleFormatLint repository containment', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalFlag = process.env.MARVEL_COMMENT_HYGIENE;
  let projectDir: string;
  let externalDir: string;

  beforeEach(() => {
    mockSpawn.mockClear();
    fakeTools();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-project-'));
    externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-external-'));
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    // This suite asserts exact format/lint call counts; the hygiene git-diff
    // calls are orthogonal noise here, so keep the feature off.
    process.env.MARVEL_COMMENT_HYGIENE = '0';
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalFlag === undefined) delete process.env.MARVEL_COMMENT_HYGIENE;
    else process.env.MARVEL_COMMENT_HYGIENE = originalFlag;
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });

  it('does not format or lint an edited file outside the project root', async () => {
    const externalFile = path.join(externalDir, 'brief.ts');
    fs.writeFileSync(externalFile, 'const value={one:1}\n');

    expect(
      await handleFormatLint({
        session_id: 'test-session',
        tool_name: 'Edit',
        tool_input: { file_path: externalFile },
      } as never),
    ).toEqual({});
    expect(toolCalls()).toEqual([]);
  });

  it('still formats and lints an edited file inside the project root', async () => {
    const projectFile = path.join(projectDir, 'source.ts');
    fs.writeFileSync(projectFile, 'const value={one:1}\n');

    await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: projectFile },
    } as never);

    expect(toolCalls()).toHaveLength(2);
    expect(mockSpawn).toHaveBeenCalledWith(
      'pnpm',
      ['exec', 'oxfmt', '--no-error-on-unmatched-pattern', projectFile],
      expect.objectContaining({ cwd: projectDir }),
    );
  });

  it('lints from the repository root when the session sits in a subdirectory', async () => {
    realExecFileSync('git', ['init', '-q'], { cwd: projectDir });
    const serviceDir = path.join(projectDir, 'services', 'api');
    fs.mkdirSync(serviceDir, { recursive: true });
    process.env.CLAUDE_PROJECT_DIR = serviceDir;
    const serviceFile = path.join(serviceDir, 'source.ts');
    fs.writeFileSync(serviceFile, 'const value={one:1}\n');

    await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: serviceFile },
    } as never);

    expect(mockSpawn).toHaveBeenCalledWith(
      'pnpm',
      [...LINT_ARGS, serviceFile],
      expect.objectContaining({ cwd: fs.realpathSync(projectDir) }),
    );
  });

  it('reports a pyrefly error in an edited Python file, checked from the repository root', async () => {
    realExecFileSync('git', ['init', '-q'], { cwd: projectDir });
    const serviceDir = path.join(projectDir, 'services', 'api');
    fs.mkdirSync(serviceDir, { recursive: true });
    process.env.CLAUDE_PROJECT_DIR = serviceDir;
    const script = path.join(projectDir, TYPECHECK_SCRIPT);
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '');
    const serviceFile = path.join(serviceDir, 'source.py');
    fs.writeFileSync(serviceFile, 'x: int = "a"\n');
    const pyreflyError =
      "ERROR source.py:1:10-13: `Literal['a']` is not assignable to `int` [bad-assignment]";
    fakeTools((_file, args) => {
      if (args.includes(TYPECHECK_SCRIPT)) {
        throw Object.assign(new Error('exit 1'), { stdout: pyreflyError });
      }
      return '';
    });

    const output = await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: serviceFile },
    } as never);

    expect(mockSpawn).toHaveBeenCalledWith(
      'uv',
      expect.arrayContaining([TYPECHECK_SCRIPT, fs.realpathSync(serviceFile)]),
      expect.objectContaining({ cwd: fs.realpathSync(projectDir) }),
    );
    expect(output).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining(pyreflyError) },
    });
  });

  it('skips the typecheck in a checkout that lacks the file it requires', async () => {
    realExecFileSync('git', ['init', '-q'], { cwd: projectDir });
    const file = path.join(projectDir, 'source.py');
    fs.writeFileSync(file, 'x = 1\n');

    const input = { session_id: 'test-session', tool_name: 'Edit', tool_input: { file_path: file } };
    await handleFormatLint(input as never);

    const commands = mockSpawn.mock.calls.map((call) => JSON.stringify(call));
    expect(commands.some((command) => command.includes('ruff'))).toBe(true);
    expect(commands.filter((command) => command.includes(TYPECHECK_SCRIPT))).toEqual([]);
  });
});

describe('handleFormatLint in design mode', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalFlag = process.env.MARVEL_COMMENT_HYGIENE;
  let mainDir: string;
  let worktree: string;

  beforeEach(() => {
    mockSpawn.mockClear();
    fakeTools();
    mainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-main-'));
    worktree = path.join(mainDir, '.claude', 'worktrees', 'w');
    fs.mkdirSync(path.join(mainDir, '.git'));
    fs.mkdirSync(path.join(worktree, 'apps', 'site'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: elsewhere\n');
    // A desktop-app worktree session: hooks see the main checkout as CLAUDE_PROJECT_DIR.
    process.env.CLAUDE_PROJECT_DIR = mainDir;
    process.env.MARVEL_COMMENT_HYGIENE = '0';
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalFlag === undefined) delete process.env.MARVEL_COMMENT_HYGIENE;
    else process.env.MARVEL_COMMENT_HYGIENE = originalFlag;
    fs.rmSync(mainDir, { recursive: true, force: true });
  });

  async function editInWorktree() {
    const file = path.join(worktree, 'apps', 'site', 'page.tsx');
    fs.writeFileSync(file, 'export const x={a:1}\n');
    await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
  }

  it('skips format and lint for an edit in a worktree that has the design-mode marker', async () => {
    fs.mkdirSync(path.join(worktree, '.claude'));
    fs.writeFileSync(path.join(worktree, '.claude', 'design-mode'), '');
    await editInWorktree();
    expect(toolCalls()).toEqual([]);
  });

  it('still formats and lints that worktree once design mode is off', async () => {
    await editInWorktree();
    expect(toolCalls()).toHaveLength(2);
  });

  it('skips format and lint for an edit in a main checkout that has the marker', async () => {
    fs.mkdirSync(path.join(mainDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(mainDir, '.claude', 'design-mode'), '');
    const file = path.join(mainDir, 'page.tsx');
    fs.writeFileSync(file, 'export const x={a:1}\n');
    await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
    expect(toolCalls()).toEqual([]);
  });
});

describe('handleFormatLint edit-outcome telemetry', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  let projectDir: string;
  let runDir: string;

  beforeEach(() => {
    mockSpawn.mockClear();
    fakeTools();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-project-'));
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-run-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test-session' }),
    );
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_RUN_DIR = runDir;
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  const edit = async (name: string) => {
    const file = path.join(projectDir, name);
    fs.writeFileSync(file, 'const value={one:1}\n');
    await handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
  };

  const key = (name: string) => editJoinKey(path.join(projectDir, name));

  const outcomes = () =>
    fs
      .readFileSync(path.join(runDir, 'edit-outcomes.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it('records the join key and a clean verdict for an edit that formatted and linted', async () => {
    await edit('source.ts');

    expect(outcomes()).toEqual([
      expect.objectContaining({ file: key('source.ts'), formatOk: true, lintOk: true }),
    ]);
  });

  it('records which of the two checks failed, not just that something did', async () => {
    // Only the linter throws; the formatter still succeeded. Collapsing both into a
    // single boolean would lose the distinction the adherence join reads.
    fakeTools((_file, args) => {
      if (LINT_ARGS.every((arg) => args.includes(arg))) {
        throw new Error('lint error');
      }
      return '';
    });

    await edit('source.ts');

    expect(outcomes()).toEqual([
      expect.objectContaining({ file: key('source.ts'), formatOk: true, lintOk: false }),
    ]);
  });

  it('records the un-injected edits too — they are the baseline injected packs are compared against', async () => {
    await edit('one.ts');
    await edit('two.ts');

    expect(outcomes().map((o) => o.file)).toEqual([key('one.ts'), key('two.ts')]);
  });

  it('writes nothing for a file type with no format or lint handler', async () => {
    await edit('notes.xyz');

    expect(fs.existsSync(path.join(runDir, 'edit-outcomes.jsonl'))).toBe(false);
  });
});

describe('handleFormatLint file-length guidance', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  let projectDir: string;
  let runDir: string;

  beforeEach(() => {
    mockSpawn.mockClear();
    fakeTools();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-project-'));
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-run-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test-session' }),
    );
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_RUN_DIR = runDir;
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  async function edit(name: string, lineCount: number, sessionId = 'test-session') {
    const file = path.join(projectDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Array.from({ length: lineCount }, () => '// line').join('\n'));
    return handleFormatLint({
      session_id: sessionId,
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
  }

  it('warns once per file in a MARVEL run after a TypeScript file exceeds 500 lines', async () => {
    const first = await edit('source.ts', 501);
    const repeated = await edit('source.ts', 501);
    const other = await edit('other.ts', 501);

    expect(first).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: expect.stringMatching(
          /source\.ts.*501 lines.*soft ceiling.*\/marvel-codebase-design.*deep module.*consolidat.*DRY/is,
        ),
      },
    });
    expect(repeated).toEqual({});
    expect(other).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining('other.ts'),
      },
    });
  });

  it('warns after a React component exceeds 500 lines', async () => {
    expect(await edit('component.tsx', 501)).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringMatching(/component\.tsx.*501 lines.*500-line/s),
      },
    });
  });

  it('warns after a Python file exceeds 750 lines', async () => {
    expect(await edit('source.py', 751)).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringMatching(/751 lines.*750-line/s),
      },
    });
  });

  it('warns again for the same file in a different MARVEL run', async () => {
    expect(await edit('source.ts', 501)).not.toEqual({});
    fs.rmSync(runDir, { recursive: true, force: true });
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-run-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'next', sessionId: 'next-session' }),
    );
    process.env.MARVEL_RUN_DIR = runDir;

    expect(await edit('source.ts', 501, 'next-session')).not.toEqual({});
  });

  it('warns once when the same physical file is edited through a symlink', async () => {
    expect(await edit('source.ts', 501)).not.toEqual({});
    const alias = path.join(projectDir, 'alias.ts');
    fs.symlinkSync(path.join(projectDir, 'source.ts'), alias);

    expect(
      await handleFormatLint({
        session_id: 'test-session',
        tool_name: 'Edit',
        tool_input: { file_path: alias },
      } as never),
    ).toEqual({});
  });

  it('does not warn at the soft ceiling', async () => {
    expect(await edit('source.ts', 500)).toEqual({});
    expect(await edit('source.ts', 501)).not.toEqual({});
  });

  it('does not warn for a file extension without a soft ceiling', async () => {
    expect(await edit('notes.md', 501)).toEqual({});
  });

  it('does not warn when there is no MARVEL run directory', async () => {
    delete process.env.MARVEL_RUN_DIR;

    expect(await edit('source.ts', 501, 'missing-session')).toEqual({});
  });

  it('does not count the conventional trailing newline as an extra source line', async () => {
    const file = path.join(projectDir, 'source.ts');
    fs.writeFileSync(file, `${Array.from({ length: 500 }, () => '// line').join('\n')}\n`);

    expect(
      await handleFormatLint({
        session_id: 'test-session',
        tool_name: 'Edit',
        tool_input: { file_path: file },
      } as never),
    ).toEqual({});
  });
});

describe('handleFormatLint comment-hygiene', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalFlag = process.env.MARVEL_COMMENT_HYGIENE;
  let projectDir: string;

  // .go files have no formatter handler, so the only child_process calls this
  // path makes are the hook's own `git diff`/`git ls-files`, which fakeTools runs
  // for real against a real repo: the added-line detection is exercised end to
  // end rather than stubbed.
  function git(args: string[]): void {
    realExecFileSync('git', args, { cwd: projectDir, stdio: 'ignore' });
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-hygiene-'));
    fakeTools();
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    delete process.env.MARVEL_COMMENT_HYGIENE;
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalFlag === undefined) delete process.env.MARVEL_COMMENT_HYGIENE;
    else process.env.MARVEL_COMMENT_HYGIENE = originalFlag;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  async function run(input: Record<string, unknown>): Promise<string> {
    const out = await handleFormatLint({ session_id: 'test-session', ...input } as never);
    const specific = out.hookSpecificOutput as { additionalContext?: string } | undefined;
    return specific?.additionalContext ?? '';
  }

  it('flags an added Claudism on a new (untracked) file with HEAD present', async () => {
    // Commit an unrelated baseline so HEAD exists; slop.go is then untracked,
    // exercising the empty-diff -> ls-files -> everyLine branch end to end.
    fs.writeFileSync(path.join(projectDir, 'base.go'), 'package eval\n');
    git(['add', 'base.go']);
    git(['commit', '-qm', 'baseline']);
    const file = path.join(projectDir, 'slop.go');
    fs.writeFileSync(file, '// for now, hack this\npackage eval\n');
    const ctx = await run({ tool_name: 'Write', tool_input: { file_path: file, content: 'x' } });
    expect(ctx).toContain('Comment hygiene (advisory)');
    expect(ctx).toContain('for now');
  });

  it('flags only the Edit-added line, not pre-existing context', async () => {
    const file = path.join(projectDir, 'edit.go');
    fs.writeFileSync(file, 'package eval\nvar x = 1\n');
    git(['add', 'edit.go']);
    git(['commit', '-qm', 'baseline']);
    // The agent applies the edit before PostToolUse fires; write the post-edit image.
    fs.writeFileSync(file, 'package eval\n// for now, added\nvar x = 1\n');
    const ctx = await run({
      tool_name: 'Edit',
      tool_input: {
        file_path: file,
        old_string: 'package eval\nvar x = 1',
        new_string: 'package eval\n// for now, added\nvar x = 1',
      },
    });
    expect(ctx).toContain('for now');
    expect(ctx).toContain('edit.go:2');
  });

  it('stays silent on a committed line the edit did not touch', async () => {
    const file = path.join(projectDir, 'ctx.go');
    fs.writeFileSync(file, '// for now, committed slop\npackage eval\n');
    git(['add', 'ctx.go']);
    git(['commit', '-qm', 'baseline']);
    // A no-op re-write: nothing changed vs HEAD, so nothing is flagged.
    const ctx = await run({ tool_name: 'Write', tool_input: { file_path: file, content: 'x' } });
    expect(ctx).not.toContain('Comment hygiene');
  });

  it('stays silent when MARVEL_COMMENT_HYGIENE is off (kill switch)', async () => {
    process.env.MARVEL_COMMENT_HYGIENE = '0';
    const file = path.join(projectDir, 'slop.go');
    fs.writeFileSync(file, '// for now, hack this\npackage eval\n');
    const ctx = await run({ tool_name: 'Write', tool_input: { file_path: file, content: 'x' } });
    expect(ctx).not.toContain('Comment hygiene');
  });
});

describe('handleFormatLint in the shared daemon', () => {
  const originalEnv = { ...process.env };
  let projectDir: string;
  let binDir: string;

  beforeEach(() => {
    mockSpawn.mockClear();
    fakeTools();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-project-'));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-bin-'));
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_COMMENT_HYGIENE = '0';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  const editSource = () => {
    const file = path.join(projectDir, 'source.ts');
    fs.writeFileSync(file, 'const value={one:1}\n');
    return handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
  };

  it('lets other work run while the formatter and linter run', async () => {
    // The stub records that it started, then waits for a file only this test writes, and records that
    // it saw it. A blocking call would hold the test until the stub gave up, so `released` is never
    // written. Nothing here depends on how fast the machine is.
    const started = path.join(binDir, 'started');
    const release = path.join(binDir, 'release');
    const released = path.join(binDir, 'released');
    const stub = path.join(binDir, 'pnpm');
    fs.writeFileSync(
      stub,
      [
        '#!/bin/sh',
        `: > '${started}'`,
        'i=0',
        `while [ ! -f '${release}' ]; do`,
        '  i=$((i + 1)); [ "$i" -gt 2000 ] && exit 1',
        '  sleep 0.01',
        'done',
        `: > '${released}'`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    // A real child process, so execFileText runs as it does in the daemon; only `pnpm` is swapped for
    // the stub. Changing PATH would not reach it: Jest gives the test its own process.env.
    mockSpawn.mockImplementation(((file: string, ...rest: unknown[]) =>
      (realChildProcess.spawn as (...args: unknown[]) => unknown)(
        file === 'pnpm' ? stub : file,
        ...rest,
      )) as never);

    const edit = editSource();
    while (!fs.existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(release, '');
    await edit;

    expect(fs.existsSync(released)).toBe(true);
  }, 30_000);

  it('kills the running command when its budget runs out, and still answers with what it has', async () => {
    // The stub runs for a minute, and the test's timeout is under the 15 s per-command timeout, so only the
    // budget's kill can end the run in time.
    const pidFile = path.join(binDir, 'pid');
    const stub = path.join(binDir, 'pnpm');
    fs.writeFileSync(
      stub,
      ['#!/bin/sh', `echo $$ > '${pidFile}'`, 'i=0', 'while [ "$i" -lt 6000 ]; do i=$((i + 1)); sleep 0.01; done', ''].join(
        '\n',
      ),
      { mode: 0o755 },
    );
    mockSpawn.mockImplementation(((file: string, ...rest: unknown[]) =>
      (realChildProcess.spawn as (...args: unknown[]) => unknown)(
        file === 'pnpm' ? stub : file,
        ...rest,
      )) as never);
    const file = path.join(projectDir, 'source.ts');
    fs.writeFileSync(file, 'const value={one:1}\n');

    const output = await handleFormatLint(
      { session_id: 'test-session', tool_name: 'Edit', tool_input: { file_path: file } } as never,
      formatLintBudget(200),
    );

    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    expect(output).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringMatching(
          /Format: stopped when the 200 ms format-lint budget ran out[\s\S]*Lint: not run, the 200 ms format-lint budget ran out/,
        ),
      },
    });
    expect(mockSpawn.mock.calls.filter(([command]) => command === 'pnpm')).toHaveLength(1);
  }, 10_000);
});

describe('handleFormatLint runs one at a time', () => {
  const originalEnv = { ...process.env };
  let projectDir: string;
  let spans: { file: string; tool: string; start: number; end: number }[];

  beforeEach(() => {
    mockSpawn.mockClear();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-project-'));
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_COMMENT_HYGIENE = '0';
    spans = [];
    let clock = 0;
    mockSpawn.mockImplementation((file: string, args: string[], options: object) => {
      if (file === 'git') return realChildProcess.spawn(file, args, options);
      const span = {
        file: path.basename(args[args.length - 1]),
        tool: args[1],
        start: (clock += 1),
        end: 0,
      };
      spans.push(span);
      const child = fakeChild({ delayMs: 20 });
      child.once('close', () => {
        span.end = clock += 1;
      });
      return child;
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const editOf = (name: string) => {
    const file = path.join(projectDir, name);
    fs.writeFileSync(file, 'const value={one:1}\n');
    return handleFormatLint({
      session_id: 'test-session',
      tool_name: 'Edit',
      tool_input: { file_path: file },
    } as never);
  };

  it('starts a second run only after the first has finished', async () => {
    await Promise.all([editOf('same.ts'), editOf('same.ts')]);

    expect(spans).toHaveLength(4);
    const overlapping = spans.filter(
      (span, index) => index > 0 && span.start < spans[index - 1].end,
    );
    expect(overlapping).toEqual([]);
  });
});
