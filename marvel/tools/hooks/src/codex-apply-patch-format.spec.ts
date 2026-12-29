import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  spawn: jest.fn(),
}));

jest.mock('./repo/config', () => {
  const actual = jest.requireActual<typeof import('./repo/config')>('./repo/config');
  const { EDIT_CHECKS } = jest.requireActual<typeof import('./hooks/edit-checks.testing')>('./hooks/edit-checks.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, editChecks: EDIT_CHECKS }) };
});

import { spawn } from 'child_process';
import { widenTo } from './lib/mock-boundary.testing';
import { runFormatLintForApplyPatch } from './codex-adapter';
import { formatLintBudget } from './hooks/post-tool-use';

const realChildProcess = jest.requireActual<typeof import('child_process')>('child_process');
const mockSpawn = widenTo<jest.Mock>()(spawn);

describe('format-lint for a Codex apply_patch of several files', () => {
  const originalEnv = { ...process.env };
  let projectDir: string;
  let binDir: string;

  beforeEach(() => {
    mockSpawn.mockReset();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-patch-project-'));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-patch-bin-'));
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_COMMENT_HYGIENE = '0';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it('shares one budget across the files: once it runs out, the later files are not run', async () => {
    // The stub runs for a minute, and the test's timeout is under the 15 s per-command timeout, so the run ends in
    // time only if the shared budget kills the first command and the later files start none.
    const stub = path.join(binDir, 'pnpm');
    fs.writeFileSync(
      stub,
      ['#!/bin/sh', 'i=0', 'while [ "$i" -lt 6000 ]; do i=$((i + 1)); sleep 0.01; done', ''].join('\n'),
      { mode: 0o755 },
    );
    mockSpawn.mockImplementation(((file: string, ...rest: unknown[]) =>
      (realChildProcess.spawn as (...args: unknown[]) => unknown)(
        file === 'pnpm' ? stub : file,
        ...rest,
      )) as never);
    const files = ['first.ts', 'second.ts', 'third.ts'].map((name) => path.join(projectDir, name));
    for (const file of files) fs.writeFileSync(file, 'const value={one:1}\n');
    const command = ['*** Begin Patch', ...files.flatMap((file) => [`*** Update File: ${file}`, '@@', '+x']), '*** End Patch'].join(
      '\n',
    );

    const output = await runFormatLintForApplyPatch(
      { session_id: 'test-session', tool_name: 'apply_patch', tool_input: { command } },
      formatLintBudget(300),
    );

    expect(mockSpawn.mock.calls.filter(([file]) => file === 'pnpm')).toHaveLength(1);
    const context = (output.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? '';
    expect(context).toContain('Format: stopped when the 300 ms format-lint budget ran out');
    expect(context.match(/Format: not run, the 300 ms format-lint budget ran out/g)).toHaveLength(2);
  }, 10_000);
});
