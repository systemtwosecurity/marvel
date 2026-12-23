import type { GitReader } from '../events/context';
import { emitReviewDispositions, settleTelemetry, type EmitDeps, type ReviewDispositionInput } from '../events/emit';
import { fakePostHog, type FakePostHog } from '../events/fake-posthog.testing';
import { DISPOSITIONS_USAGE, dispositionsCommand, parseDispositionsArgs, runDispositions } from './command';

const REPO = 'acme/widgets';
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const NOW = new Date('2026-12-10T12:00:00.000Z');

interface ThreadComment {
  id: number;
  in_reply_to_id: number | null;
  created_at: string;
  user: { login: string };
  body: string;
  path: string | null;
  line: number | null;
  url: string | null;
}

const comment = (over: Partial<ThreadComment> & Pick<ThreadComment, 'id'>): ThreadComment => ({
  in_reply_to_id: null,
  created_at: '2026-12-03T09:00:00Z',
  user: { login: 'github-actions[bot]' },
  body: '**[BUG]** — boom\n**Severity**: MEDIUM',
  path: 'src/a.ts',
  line: 3,
  url: `https://github.com/${REPO}/pull/7#discussion_r${over.id}`,
  ...over,
});

const THREAD: ThreadComment[] = [
  comment({ id: 100, body: '**[BUG]** — boom\n**Severity**: HIGH' }),
  comment({
    id: 101,
    in_reply_to_id: 100,
    created_at: '2026-12-03T10:00:00Z',
    user: { login: 'alice' },
    body: '<!-- review-disposition: refuted reason=unreachable -->\nℹ️ **False Positive**\n\nGuarded upstream.',
  }),
  comment({ id: 200, user: { login: 'claude[bot]' }, body: '**[STANDARDS]** — drift\n**Severity**: LOW' }),
  comment({
    id: 201,
    in_reply_to_id: 200,
    created_at: '2026-12-03T11:00:00Z',
    user: { login: 'bob' },
    body: 'Fixed in abc1234.',
  }),
  comment({ id: 300 }),
];

/** Answers the `gh` calls the collector makes, the way `gh` and its `--jq` filter would. */
function fakeGh(thread: ThreadComment[] = THREAD): { gh: (args: string[]) => string; searchedDays: string[] } {
  const searchedDays: string[] = [];
  const gh = (args: string[]): string => {
    if (args[0] === 'repo' && args[1] === 'view') return `${REPO}\n`;
    if (args[0] === 'pr' && args[1] === 'list') {
      const day = args[args.indexOf('--search') + 1].replace('merged:', '');
      searchedDays.push(day);
      return JSON.stringify(day === '2026-12-03' ? [{ number: 7, title: 'Widgets', headRefName: 'feature/7', body: '' }] : []);
    }
    if (args[0] === 'api' && args[2] === `repos/${REPO}/pulls/7/comments`) {
      return thread.map((entry) => JSON.stringify(entry)).join('\n');
    }
    if (args[0] === 'api' && args[2] === `repos/${REPO}/issues/7/comments`) return '';
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  return { gh, searchedDays };
}

const fakeGit: GitReader = (args) => (args.join(' ') === 'rev-parse HEAD' ? HEAD_SHA : null);

const WINDOW = ['--from', '2026-12-01', '--to', '2026-12-07', '--repo', REPO];

describe('parseDispositionsArgs', () => {
  it('defaults to the seven days before now', () => {
    expect(parseDispositionsArgs([], NOW)).toEqual({ from: '2026-12-03', to: '2026-12-10', emit: false });
  });

  it.each([
    ['only one end of the window', ['--from', '2026-12-01'], '--from and --to'],
    ['a date that does not exist', ['--from', '2026-02-30', '--to', '2026-03-01'], 'YYYY-MM-DD'],
    ['a repository without an owner', ['--repo', 'widgets'], 'owner/name'],
    ['an unknown flag', ['--since', '7'], 'Unknown argument: --since'],
    ['a --from after --to', ['--from', '2026-12-08', '--to', '2026-12-07'], '--from must not be after --to'],
    [
      'a window longer than 92 days',
      ['--from', '2026-01-01', '--to', '2026-04-03'],
      'The window is 93 days; the longest allowed is 92 days',
    ],
  ])('rejects %s', (_label, args, message) => {
    expect(() => parseDispositionsArgs(args, NOW)).toThrow(message);
  });

  it('accepts a window of exactly 92 days', () => {
    expect(parseDispositionsArgs(['--from', '2026-01-01', '--to', '2026-04-02'], NOW)).toEqual({
      from: '2026-01-01',
      to: '2026-04-02',
      emit: false,
    });
  });
});

describe('runDispositions', () => {
  let posthog: FakePostHog;

  beforeEach(() => {
    posthog = fakePostHog();
  });

  const emitDeps = (): EmitDeps => ({ transport: posthog.transport, project: posthog.project, env: {}, git: fakeGit, logPath: null });

  it('prints the disposition section for the replied findings on PRs merged in the window', () => {
    const { output } = runDispositions(WINDOW, { gh: fakeGh().gh, emit: emitDeps(), now: () => NOW, env: {} });

    expect(output).toContain('# Review dispositions: acme/widgets, PRs merged 2026-12-01 to 2026-12-07');
    expect(output).toContain('| Inline findings | 3 |');
    expect(output).toContain('| Replied | 2 |');
    expect(output).toContain('| high | 1 | 0% | 100% | 0% | 0% | 0% | 0% |');
    expect(output).toContain('| claude[bot] | 1 | 100% | 0% | 0% | 0% | 0% | 0% |');
    expect(output).toContain(
      '- PR #7 high github-actions[bot] finding, refuted by alice: https://github.com/acme/widgets/pull/7#discussion_r101',
    );
  });

  it('reads the repository from gh and the window from the clock when neither is given', () => {
    const { gh, searchedDays } = fakeGh();
    const { output } = runDispositions([], { gh, emit: emitDeps(), now: () => NOW, env: {} });

    expect(searchedDays.toSorted()).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
    ]);
    expect(output).toContain('acme/widgets, PRs merged 2026-12-03 to 2026-12-10');
  });

  it('sends nothing without --emit', async () => {
    runDispositions(WINDOW, { gh: fakeGh().gh, emit: emitDeps(), now: () => NOW, env: {} });
    await settleTelemetry();

    expect(posthog.requests()).toBe(0);
  });

  it('with --emit sends one event per reply, dated when the reply was written and named for its replier', async () => {
    const { output } = runDispositions([...WINDOW, '--emit'], { gh: fakeGh().gh, emit: emitDeps(), now: () => NOW, env: {} });
    await settleTelemetry();

    expect(output).toContain('Queued 2 marvel_review_disposition events.');
    expect(posthog.delivered).toEqual([
      {
        event: 'marvel_review_disposition',
        distinct_id: 'alice',
        timestamp: '2026-12-03T10:00:00.000Z',
        properties: {
          repo: REPO,
          pr: 7,
          finding_comment_id: 100,
          reply_comment_id: 101,
          bot: 'github-actions[bot]',
          severity: 'high',
          disposition: 'refuted',
          reason: 'unreachable',
          replier: 'alice',
          from_marker: true,
          author_known: false,
          agent: 'none',
          repo_commit: HEAD_SHA.slice(0, 12),
          schema_version: 1,
          $geoip_disable: true,
        },
      },
      {
        event: 'marvel_review_disposition',
        distinct_id: 'bob',
        timestamp: '2026-12-03T11:00:00.000Z',
        properties: expect.objectContaining({
          finding_comment_id: 200,
          reply_comment_id: 201,
          bot: 'claude[bot]',
          severity: 'low',
          disposition: 'fixed',
          replier: 'bob',
          from_marker: false,
        }) as unknown,
      },
    ]);
  });

  it('gives each reply its own event uuid, and the same one on a re-run, so PostHog keeps one copy', async () => {
    runDispositions([...WINDOW, '--emit'], { gh: fakeGh().gh, emit: emitDeps(), now: () => NOW, env: {} });
    await settleTelemetry();
    const edited = THREAD.map((entry) => (entry.id === 201 ? { ...entry, body: 'Not changing this.' } : entry));
    runDispositions([...WINDOW, '--emit'], { gh: fakeGh(edited).gh, emit: emitDeps(), now: () => NOW, env: {} });
    await settleTelemetry();

    const [first, second, rerunFirst, rerunSecond] = posthog.uuids;
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(first).not.toBe(second);
    expect([rerunFirst, rerunSecond]).toEqual([first, second]);
  });

  it('still prints the report when an endpoint read fails, and names the endpoint it skipped', () => {
    const { gh } = fakeGh();
    const failingIssues = (args: string[]): string => {
      if (args[2] === `repos/${REPO}/issues/7/comments`) throw new Error('net/http: TLS handshake timeout');
      return gh(args);
    };
    const warnings: string[] = [];

    const result = runDispositions(WINDOW, {
      gh: failingIssues,
      emit: emitDeps(),
      now: () => NOW,
      env: {},
      warn: (message) => warnings.push(message),
    });

    expect(result.skippedEndpoints).toEqual(['issues/7/comments']);
    expect(result.output).toContain('| Replied | 2 |');
    expect(result.output).toContain('PARTIAL RESULT: could not read issues/7/comments');
    expect(warnings).toEqual(['Skipping issues/7/comments: net/http: TLS handshake timeout']);
  });

  it('reports no skipped endpoints when every read succeeded', () => {
    const result = runDispositions(WINDOW, { gh: fakeGh().gh, emit: emitDeps(), now: () => NOW, env: {} });

    expect(result.skippedEndpoints).toEqual([]);
    expect(result.output).not.toContain('PARTIAL RESULT');
  });

  it('queues no event for a reply without a creation time', async () => {
    const undated = THREAD.filter((entry) => entry.id !== 201).map((entry) =>
      entry.id === 101 ? { ...entry, created_at: '' } : entry,
    );

    const { output } = runDispositions([...WINDOW, '--emit'], {
      gh: fakeGh(undated).gh,
      emit: emitDeps(),
      now: () => NOW,
      env: {},
    });
    await settleTelemetry();

    expect(output).toContain('Queued 0 marvel_review_disposition events.');
    expect(posthog.requests()).toBe(0);
  });

  it('counts only the events it queued when telemetry is turned off', async () => {
    const { output } = runDispositions([...WINDOW, '--emit'], {
      gh: fakeGh().gh,
      emit: { ...emitDeps(), env: { MARVEL_TELEMETRY: 'off' } },
      now: () => NOW,
      env: {},
    });
    await settleTelemetry();

    expect(output).toContain('Queued 0 marvel_review_disposition events.');
    expect(posthog.requests()).toBe(0);
  });

  it.each([
    ['GITHUB_REPOSITORY', { GITHUB_REPOSITORY: 'not a repo' }, fakeGh().gh],
    ['gh repo view', {}, (args: string[]) => (args[0] === 'repo' ? 'widgets\n' : fakeGh().gh(args))],
  ])('refuses a repository from %s that is not owner/name', (_source, env, gh) => {
    expect(() => runDispositions([], { gh, emit: emitDeps(), now: () => NOW, env })).toThrow('owner/name');
  });
});

describe('emitReviewDispositions', () => {
  it('queues only the inputs the contract accepts, and counts those', async () => {
    const posthog = fakePostHog();
    const valid: ReviewDispositionInput = {
      repo: REPO,
      pr: 7,
      findingCommentId: 100,
      replyCommentId: 101,
      bot: 'claude[bot]',
      severity: 'high',
      disposition: 'refuted',
      replier: 'alice',
      fromMarker: true,
      repliedAt: '2026-12-03T10:00:00Z',
    };
    const invalid: ReviewDispositionInput = { ...valid, replyCommentId: 102, repo: 'not a repo' };

    const queued = emitReviewDispositions([valid, invalid], {
      transport: posthog.transport,
      project: posthog.project,
      env: {},
      git: fakeGit,
      logPath: null,
    });
    await settleTelemetry();

    expect(queued).toBe(1);
    expect(posthog.delivered.map((event) => event.properties.reply_comment_id)).toEqual([101]);
  });
});

describe('dispositionsCommand', () => {
  const emitArgs = [...WINDOW, '--emit'];
  const depsWith = (posthog: FakePostHog) => ({
    gh: fakeGh().gh,
    emit: { transport: posthog.transport, project: posthog.project, env: {}, git: fakeGit, logPath: null },
    now: () => NOW,
    env: {},
  });

  it('exits 0 once PostHog has accepted every event', async () => {
    const posthog = fakePostHog();

    const run = await dispositionsCommand(emitArgs, depsWith(posthog));

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('Queued 2 marvel_review_disposition events.');
    expect(posthog.delivered).toHaveLength(2);
  });

  it('prints the report but exits 1 when the events did not reach PostHog', async () => {
    const run = await dispositionsCommand(emitArgs, depsWith(fakePostHog(400)));

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('Queued 2 marvel_review_disposition events.');
    expect(run.stderr).toContain('did not all reach PostHog');
  });

  it('exits 1 with the usage on a bad argument', async () => {
    const run = await dispositionsCommand(['--since', '7'], depsWith(fakePostHog()));

    expect(run).toEqual({ stdout: '', stderr: `Unknown argument: --since\n${DISPOSITIONS_USAGE}\n`, exitCode: 1 });
  });
});
