import { runMetric } from './command';
import {
  collectFixRounds,
  KNOWN_APPROXIMATIONS,
  parseVerdictSummary,
  type FixRoundReport,
  type FixRoundSource,
  type PullDetail,
  type VerdictCheck,
} from './fix-rounds';
import { createGhSource, type GhExec } from './github';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

const FIRST = 'a'.repeat(40);
const SECOND = 'b'.repeat(40);
const SUMMARY_MARKER = '<!-- review-bot-summary -->';
const ARGS = ['--from', '2026-12-02', '--to', '2026-12-02'];

const verdictJson = (sha: string, blocking: number): string =>
  `${blocking} blocking\n\n\`\`\`json\n${JSON.stringify({
    review_verdict: 1,
    sha,
    blocking,
    high: blocking,
    medium: 0,
    unknown: 0,
    coverage_complete: true,
    summary_url: null,
  })}\n\`\`\``;

function pull(number: number, comments: PullDetail['comments'] = []): PullDetail {
  return {
    number,
    createdAt: '2026-12-02T09:00:00Z',
    mergedAt: '2026-12-02T15:00:00Z',
    headRefName: `feature/${number}`,
    headRefOid: SECOND,
    author: { login: 'dev', isBot: false },
    commits: [
      { oid: FIRST, committedDate: '2026-12-02T10:00:00Z' },
      { oid: SECOND, committedDate: '2026-12-02T12:00:00Z' },
    ],
    reviews: [],
    comments,
  };
}

/** A summary comment whose only revision blocked before the second head. */
const blockingComment = (id: string): PullDetail['comments'][number] => ({
  id,
  authorLogin: 'github-actions[bot]',
  createdAt: '2026-12-02T10:30:00Z',
  body: `${SUMMARY_MARKER}\n**Outcome**: 1 to fix (1 HIGH, 0 MEDIUM)\n`,
});

function source(
  pulls: PullDetail[],
  checksByPull: Record<number, Record<string, VerdictCheck>> = {},
): FixRoundSource {
  return {
    repository: () => 'acme/widgets',
    mergedPulls: () => pulls.map(({ number, mergedAt }) => ({ number, mergedAt })),
    pullDetails: (numbers) => pulls.filter((detail) => numbers.includes(detail.number)),
    ciRuns: () => [],
    checkRuns: () => ({}),
    commentRevisions: () => ({}),
    // Every pull request shares the two commit oids, so each fixture's checks are keyed per pull request.
    verdictChecks: () => Object.assign({}, ...Object.values(checksByPull)) as Record<string, VerdictCheck>,
    incompleteReads: () => [],
  };
}

function report(src: FixRoundSource, extra: string[] = []): FixRoundReport {
  return JSON.parse(runMetric([...ARGS, '--json', ...extra], src)) as FixRoundReport;
}

describe('bot verdict source', () => {
  it('counts a blocking check on a replaced head as review_fix_bot and labels the source check', () => {
    const result = report(source([pull(1)], { 1: { [FIRST]: { blocking: 2 }, [SECOND]: { blocking: 0 } } }));

    expect(result.all.reviewFixBot).toEqual({ count: 1, share: 1 });
    expect(result.all.mergedWithVerdictBlocking).toEqual([]);
    expect(result.verdictSources).toEqual({ check: 1, comment: 0, byPull: [{ number: 1, source: 'check' }] });
  });

  it('reports a blocking check on the final head as merged blocking, not as a fix round', () => {
    const result = report(source([pull(1)], { 1: { [SECOND]: { blocking: 1 } } }));

    expect(result.all.reviewFixBot.count).toBe(0);
    expect(result.all.mergedWithVerdictBlocking).toEqual([1]);
  });

  it('still counts a blocking summary revision when the only checked head is clean', () => {
    const result = report(source([pull(1, [blockingComment('IC_1')])], { 1: { [FIRST]: { blocking: 0 } } }));

    expect(result.all.reviewFixBot.count).toBe(1);
    expect(result.verdictSources?.check).toBe(1);
  });

  it('falls back to the summary comment when no commit has a verdict check', () => {
    const result = report(source([pull(1, [blockingComment('IC_1')])]));

    expect(result.all.reviewFixBot).toEqual({ count: 1, share: 1 });
    expect(result.verdictSources).toBeUndefined();
  });

  it('prints the source totals in the text output once a check is present', () => {
    const text = runMetric(ARGS, source([pull(1), pull(2)], { 1: { [FIRST]: { blocking: 1 } } }));

    expect(text).toContain('Bot verdict read from: verdict check 2, summary comment 0');
  });

  it('labels each pull request by its own source when only some have checks', () => {
    const withCheck = { ...pull(1), commits: [{ oid: 'c'.repeat(40), committedDate: '2026-12-02T10:00:00Z' }], headRefOid: 'c'.repeat(40) };
    const result = report(source([withCheck, pull(2)], { 1: { ['c'.repeat(40)]: { blocking: 0 } } }));

    expect(result.verdictSources?.byPull).toEqual([
      { number: 1, source: 'check' },
      { number: 2, source: 'comment' },
    ]);
    expect(runMetric(ARGS, source([withCheck, pull(2)], { 1: { ['c'.repeat(40)]: { blocking: 0 } } }))).toContain(
      'Bot verdict read from: verdict check 1, summary comment 1',
    );
  });

  it('reports a pull request whose check and comment disagree under --compare-verdict-sources', () => {
    const src = source([pull(1, [blockingComment('IC_1')])], { 1: { [FIRST]: { blocking: 0 } } });

    const result = report(src, ['--compare-verdict-sources']);

    expect(result.verdictComparison).toEqual({
      compared: 1,
      disagreements: [
        {
          number: 1,
          check: { reviewFixBot: false, mergedWithVerdictBlocking: false },
          comment: { reviewFixBot: true, mergedWithVerdictBlocking: true },
        },
      ],
    });
    expect(runMetric([...ARGS, '--compare-verdict-sources'], src)).toContain(
      'Verdict check vs summary comment: 1 pull requests have both; 1 disagree\n  #1  check: review_fix_bot=false',
    );
  });

  it('compares nothing for a pull request that has a comment but no check', () => {
    const result = report(source([pull(1, [blockingComment('IC_1')])]), ['--compare-verdict-sources']);

    expect(result.verdictComparison).toEqual({ compared: 0, disagreements: [] });
  });

  it('prints byte-identical output to a source without verdict checks when none exist', () => {
    const pulls = [pull(1, [blockingComment('IC_1')]), pull(2)];
    const withoutMethod: FixRoundSource = { ...source(pulls) };
    delete withoutMethod.verdictChecks;
    const withEmptyChecks = source(pulls);

    expect(runMetric(ARGS, withEmptyChecks)).toBe(runMetric(ARGS, withoutMethod));
    expect(runMetric([...ARGS, '--json'], withEmptyChecks)).toBe(runMetric([...ARGS, '--json'], withoutMethod));
  });

  it('adds no key and no line to the report when no pull request has a verdict check', () => {
    const src = source([pull(1, [blockingComment('IC_1')]), pull(2)]);

    // The report's keys as they were before verdict checks existed, in print order.
    expect(Object.keys(report(src))).toEqual([
      'repository',
      'window',
      'limit',
      'truncated',
      'mergedRange',
      'all',
      'excludingBots',
      'botAuthored',
      'ciFixByJob',
      'partial',
      'approximations',
    ]);
    const lastApproximation = KNOWN_APPROXIMATIONS.at(-1) ?? '';
    expect(runMetric(ARGS, src).endsWith(`  - ${lastApproximation}\n`)).toBe(true);
  });

  it('asks for every head commit of every pull request once', () => {
    const asked: string[][] = [];
    const src = { ...source([pull(1), pull(2)]), verdictChecks: (oids: string[]) => (asked.push(oids), {}) };

    collectFixRounds({ from: '2026-12-02', to: '2026-12-02' }, src);

    expect(asked.flat().toSorted()).toEqual([FIRST, SECOND]);
  });
});

describe('parseVerdictSummary', () => {
  it('reads the blocking count from the JSON block', () => {
    expect(parseVerdictSummary(verdictJson(FIRST, 3))).toEqual({ blocking: 3 });
  });

  it.each([
    ['prose with no block', '1 blocking finding (0 HIGH, 1 MEDIUM)'],
    ['a block without the format key', '```json\n{"blocking":1}\n```'],
    ['a negative count', '```json\n{"review_verdict":1,"blocking":-1}\n```'],
    ['malformed JSON', '```json\n{"review_verdict":1,\n```'],
  ])('ignores %s', (_label, summary) => {
    expect(parseVerdictSummary(summary)).toBeNull();
  });
});

describe('createGhSource verdictChecks', () => {
  function scriptedGh(respond: () => unknown): { exec: GhExec; bodies: { query: string; variables: Record<string, unknown> }[] } {
    const bodies: { query: string; variables: Record<string, unknown> }[] = [];
    const exec: GhExec = (args, stdin) => {
      if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'acme/widgets' });
      if (stdin) bodies.push(JSON.parse(stdin) as (typeof bodies)[number]);
      return JSON.stringify(respond());
    };
    return { exec, bodies };
  }

  it("takes each commit's newest parseable verdict check from the github-actions app", () => {
    const { exec, bodies } = scriptedGh(() => ({
      data: {
        repository: {
          c0: {
            oid: FIRST,
            checkSuites: {
              nodes: [
                { app: { slug: 'impostor' }, checkRuns: { nodes: [{ completedAt: '2026-12-02T13:00:00Z', summary: verdictJson(FIRST, 9) }] } },
                {
                  app: { slug: 'github-actions' },
                  checkRuns: {
                    nodes: [
                      { completedAt: '2026-12-02T10:00:00Z', summary: verdictJson(FIRST, 2) },
                      { completedAt: '2026-12-02T11:00:00Z', summary: verdictJson(FIRST, 0) },
                    ],
                  },
                },
              ],
            },
          },
          c1: { oid: SECOND, checkSuites: { nodes: [] } },
        },
        rateLimit: { remaining: 4000 },
      },
    }));

    const checks = createGhSource(exec, 0).verdictChecks?.([FIRST, SECOND, 'not-a-sha']);

    expect(checks).toEqual({ [FIRST]: { blocking: 0 } });
    expect(bodies[0]?.variables).toEqual({ owner: 'acme', name: 'widgets', check: 'Review verdict' });
    expect(bodies[0]?.query).toContain(`c0:object(oid:"${FIRST}")`);
    expect(bodies[0]?.query).not.toContain('not-a-sha');
  });
});
