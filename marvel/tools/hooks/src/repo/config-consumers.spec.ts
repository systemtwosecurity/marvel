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
import { AUTO_BASE, readChange } from '../check/change';
import { matchesDenylist } from '../lib/external-rules';
import { runVerify } from '../verify/command';
import { runReceiptCheck } from '../verify/receipt';
import { isReviewBot } from '../lib/retro-collector';
import { DEFAULT_REPO_CONFIG, repoConfig, type RepoConfig } from './config';
import { REVIEWED_REPO } from './review-bot.testing';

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

describe('the base branch of the gate and the checks', () => {
  it('is protected from a force push beside main and master', () => {
    use({ baseBranch: 'release/next' });
    const denied = (command: string) => matchesDenylist(command, { hookType: 'test' })?.id.startsWith('deny-force-push-main') ?? false;

    for (const command of ['git push --force origin release/next', 'git push origin release/next -f', 'git push origin +HEAD:release/next', 'git push -f origin main']) {
      expect(denied(command)).toBe(true);
    }
    expect(denied('git push --force origin release/next-menu')).toBe(false);
    expect(denied('git push --force origin releasexnext')).toBe(false);
  });

  it('is what verify, its receipt and check refs measure from', async () => {
    use({ baseBranch: 'develop' });
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: dir,
      input: [
        'commit refs/remotes/origin/develop', 'committer t <t@example.com> 0 +0000', 'data 0', 'M 100644 inline a.ts', 'data 1', 'a', '',
        'commit refs/heads/feature', 'committer t <t@example.com> 0 +0000', 'data 0', 'from refs/remotes/origin/develop', 'M 100644 inline b.ts', 'data 1', 'b', '', '',
      ].join('\n'),
    });
    git('symbolic-ref', 'HEAD', 'refs/heads/feature');
    git('reset', '--quiet', '--hard');
    const seen: string[][] = [];
    let out = '';
    const options = {
      cwd: dir,
      planner: {
        usage: '',
        plan: (_context: unknown, files: string[]) => {
          seen.push(files);
          return { tasks: [], projects: [], skipped: [], selection: {} };
        },
        coverage: (_context: unknown, files: string[]) => {
          seen.push(files);
          return [];
        },
      },
      write: (text: string) => (out += text),
    };

    expect(await runVerify([], options)).toBe(0);
    await runReceiptCheck([git('rev-parse', 'HEAD')], options);

    expect(out).toContain('receipt: verified');
    expect(seen).toEqual([['b.ts'], ['b.ts']]);
    expect([...(readChange(dir, { type: 'base', ref: AUTO_BASE }, {})?.changed ?? [])]).toEqual(['b.ts']);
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

  it('takes a project root written with a trailing slash', () => {
    use({ review: { ...DEFAULT_REPO_CONFIG.review, projectRoots: ['plugins/'] } });

    expect(picks('plugins/a/x.ts', 'plugins/b/x.ts')).toEqual(['review-architecture']);
  });

  it.each([
    ['gatePaths', 'review-gate-safety'],
    ['securityPaths', 'review-security'],
  ] as const)('makes the reviewer mandatory for a path in %s', (setting, name) => {
    use({ review: { ...DEFAULT_REPO_CONFIG.review, [setting]: ['^vault/'] } });
    const tierFor = (filename: string) =>
      selectReviewers([{ name, description: 'x', tier: 'conditional' }], [{ filename, status: 'modified' }]).always.length;

    expect(tierFor('vault/a.txt')).toBe(1);
    expect(tierFor('src/a.txt')).toBe(0);
  });

  it('reads a configured structural path as structural', () => {
    use({ review: { ...DEFAULT_REPO_CONFIG.review, structuralPaths: ['^contracts/'] } });

    expect(picks('contracts/a.ts')).toEqual(['review-architecture']);
    expect(picks('src/a.ts')).toEqual([]);
  });
});

describe("the review bot's account", () => {
  const finding = '**[BUG]** — x\n\n**Severity**: HIGH';

  it('is GitHub Actions, or the login the settings give', () => {
    use(REVIEWED_REPO);
    expect(['github-actions[bot]', 'acme-review[bot]'].map((login) => isReviewBot(login, finding))).toEqual([true, false]);

    use({ ...REVIEWED_REPO, reviewBot: REVIEWED_REPO.reviewBot && { ...REVIEWED_REPO.reviewBot, login: 'acme-review[bot]' } });
    expect(['github-actions[bot]', 'acme-review[bot]'].map((login) => isReviewBot(login, finding))).toEqual([false, true]);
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

  it('does not hold back a record saved again when no pattern could show the tickets in it', () => {
    use({ trackerTools });

    expect(projectFlowBlockReason(transcript(), 'marvel-plan')).toBeUndefined();
  });

  it.each(['Tracker', '^tracker$'])('recognises the tracker under the pattern %s', (server) => {
    use({ trackerTools: { ...trackerTools, server }, ticketIdPattern: '\\bXYZ-\\d+\\b' });

    expect(projectFlowBlockReason(transcript(), 'marvel-plan')).toContain('no published tickets');
  });
});
