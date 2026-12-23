/** What the engine does with settings other than this checkout's own, the public defaults first of all. */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handlePreToolUse } from '../hooks/pre-tool-use';
import { getSystemPromptForKind, getUserRubricForKind } from '../lib/agent-evaluator';
import { measureBranchSize } from '../lib/branch-size';
import { projectFlowBlockReason } from '../lib/project-flow-gate';
import { selectReviewers, type RosterEntry } from '../lib/review-roster';
import { detectVerification } from '../lib/verification-outcome';
import { DEFAULT_REPO_CONFIG, repoConfig, type RepoConfig } from './config';

jest.mock('./config', () => {
  const actual = jest.requireActual<typeof import('./config')>('./config');
  return { ...actual, repoConfig: jest.fn() };
});

const use = (settings: Partial<RepoConfig> = {}): void => {
  jest.mocked(repoConfig).mockReturnValue({ ...DEFAULT_REPO_CONFIG, ...settings });
};

let dir: string;
beforeEach(() => {
  use();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-consumers-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function bashContext(command: string): Promise<string> {
  const output = await handlePreToolUse({
    session_id: 'config-consumers',
    transcript_path: '',
    cwd: dir,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'config-consumers',
  });
  return JSON.stringify(output);
}

describe('command warnings', () => {
  it('warns with the message of every pattern the trimmed command matches', async () => {
    use({
      commandWarnings: [
        { pattern: '^make\\b', message: 'Use the task runner' },
        { pattern: 'deploy$', message: 'Deploys run in CI' },
        { pattern: '^cmake\\b', message: 'Not this one' },
      ],
    });

    const context = await bashContext('  make deploy');

    expect(context).toContain('- Use the task runner\\n- Deploys run in CI');
    expect(context).not.toContain('Not this one');
  });

  it('warns about no package manager by default', async () => {
    expect(await bashContext('npm run dev')).not.toContain('MARVEL Warnings');
  });
});

describe('security evaluator prompts', () => {
  it('names no package-manager policy by default', () => {
    expect(getSystemPromptForKind('bash')).toContain('DROP DATABASE.\n- ask:');
    expect(getUserRubricForKind('bash')).not.toContain('in this repo');
  });
});

describe('verification commands', () => {
  it('recognises a configured command the built-in detection does not, by its trimmed text', () => {
    const configured = [{ kind: 'test' as const, pattern: '^make (unit|e2e)$' }];

    expect(detectVerification(' make unit ', configured)).toBe('test');
    expect(detectVerification('make clean', configured)).toBeNull();
    expect(detectVerification('tsc --noEmit', configured)).toBe('typecheck');
  });
});

describe('base branch', () => {
  // One stream rather than a git process per step, which a loaded machine runs past the test timeout.
  const HISTORY = [
    'commit refs/heads/main', 'committer t <t@example.com> 0 +0000', 'data 0', '',
    'commit refs/heads/develop', 'committer t <t@example.com> 0 +0000', 'data 0', 'from refs/heads/main',
    'M 100644 inline a.ts', 'data 4', 'one', '',
    'commit refs/heads/feature', 'committer t <t@example.com> 0 +0000', 'data 0', 'from refs/heads/develop',
    'M 100644 inline b.ts', 'data 8', 'one', 'two', '', '',
  ].join('\n');
  const checkOut = (branch: string): void => fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);

  it('measures a branch against the configured base, ahead of main', async () => {
    use({ baseBranch: 'develop' });
    execFileSync('git', ['init', '--quiet'], { cwd: dir });
    execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: HISTORY });

    checkOut('develop');
    expect(await measureBranchSize(dir)).toBeNull();

    checkOut('feature');
    expect(await measureBranchSize(dir)).toMatchObject({ base: 'develop', addedLines: 2 });
  });
});

describe('review roster', () => {
  const architecture: RosterEntry = { name: 'review-architecture', description: 'x', tier: 'conditional' };
  const picks = (...files: string[]): string[] =>
    selectReviewers(
      [architecture],
      files.map((filename) => ({ filename, status: 'modified' })),
    ).always.map(({ name }) => name);

  it('reads a change across two projects of the configured roots as structural', () => {
    use({ review: { ...DEFAULT_REPO_CONFIG.review, projectRoots: ['functions/*', 'plugins'] } });

    expect(picks('plugins/a/x.ts', 'plugins/b/x.ts')).toEqual(['review-architecture']);
    expect(picks('functions/eu/a/x.ts', 'functions/eu/b/x.ts')).toEqual(['review-architecture']);
    expect(picks('functions/eu/a/x.ts', 'functions/eu/a/y.ts')).toEqual([]);
    expect(picks('apps/a/x.ts', 'apps/b/x.ts')).toEqual([]);
  });

  it('reads a configured structural path as structural', () => {
    use({ review: { ...DEFAULT_REPO_CONFIG.review, structuralPaths: ['^contracts/'] } });

    expect(picks('contracts/a.ts')).toEqual(['review-architecture']);
    expect(picks('src/a.ts')).toEqual([]);
  });
});

describe('ticket ids', () => {
  const trackerTools = { server: 'tracker', project: 'save_project', ticket: 'save_issue', document: 'save_document' };

  it('holds nothing back without the names of the tracker tools', () => {
    use({ trackerTools: null });

    expect(projectFlowBlockReason(transcript(), 'marvel-plan')).toBeUndefined();
  });

  const call = (id: number, name: string, input: Record<string, unknown>) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${id}`, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${id}` }] } },
  ];

  /** A project whose design record is saved, then saved again with a ticket linked into it. */
  function transcript(): string {
    const file = path.join(dir, 'transcript.jsonl');
    const entries = [
      call(1, 'Skill', { skill: 'marvel-project' }),
      call(2, 'mcp__tracker__save_project', { name: 'x' }),
      call(3, 'mcp__tracker__save_document', { content: 'design' }),
      call(4, 'mcp__tracker__save_document', { content: 'design, built by ABC-12' }),
    ].flat();
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    return file;
  }

  it('counts a ticket id written into the design record as a published ticket', () => {
    use({ trackerTools, ticketIdPattern: '\\bABC-\\d+\\b' });

    expect(projectFlowBlockReason(transcript(), 'marvel-plan')).toBeUndefined();
  });

  it('looks for no ticket id in the record when no pattern is set', () => {
    use({ trackerTools });

    expect(projectFlowBlockReason(transcript(), 'marvel-plan')).toContain('no published tickets');
  });
});
