import { parseMetricArgs, runMetric } from './command';
import {
  SourceBudgetExhausted,
  type CiRun,
  type FixRoundReport,
  type FixRoundSource,
  type PullDetail,
} from './fix-rounds';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

const FINAL_HEAD = 'b'.repeat(40);

const oneFixedPull: FixRoundSource = {
  repository: () => 'acme/widgets',
  mergedPulls: (day) =>
    day === '2026-12-02' ? [{ number: 41, mergedAt: '2026-12-02T15:00:00Z' }] : [],
  pullDetails: () => [
    {
      number: 41,
      createdAt: '2026-12-02T09:00:00Z',
      mergedAt: '2026-12-02T15:00:00Z',
      headRefName: 'feature/41',
      headRefOid: FINAL_HEAD,
      author: { login: 'dev', isBot: false },
      commits: [{ oid: FINAL_HEAD, committedDate: '2026-12-02T12:00:00Z' }],
      reviews: [],
      comments: [],
    },
  ],
  ciRuns: () => [
    {
      headBranch: 'feature/41',
      headSha: 'a'.repeat(40),
      conclusion: 'FAILURE',
      createdAt: '2026-12-02T10:00:00Z',
      checkSuiteId: 'suite-1',
    },
    {
      headBranch: 'feature/41',
      headSha: FINAL_HEAD,
      conclusion: 'FAILURE',
      createdAt: '2026-12-02T12:00:00Z',
      checkSuiteId: 'suite-2',
    },
  ],
  checkRuns: () => ({
    'suite-1': [
      { name: 'CI', conclusion: 'FAILURE' },
      { name: 'unit tests', conclusion: 'FAILURE' },
    ],
    'suite-2': [{ name: 'CI', conclusion: 'FAILURE' }],
  }),
  commentRevisions: () => ({}),
  incompleteReads: () => [],
};

describe('parseMetricArgs', () => {
  it('reads the window, limit and output format', () => {
    expect(
      parseMetricArgs(['--from', '2026-12-01', '--to', '2026-12-07', '--limit', '400', '--json']),
    ).toEqual({ from: '2026-12-01', to: '2026-12-07', limit: 400, json: true });
  });

  it.each([
    ['a missing end date', ['--from', '2026-12-01'], 'YYYY-MM-DD'],
    ['a date that does not exist', ['--from', '2026-02-30', '--to', '2026-03-01'], 'YYYY-MM-DD'],
    ['a window that ends before it starts', ['--from', '2026-12-07', '--to', '2026-12-01'], 'must not be after'],
    ['a zero limit', ['--from', '2026-12-01', '--to', '2026-12-07', '--limit', '0'], 'positive whole number'],
    ['an unknown flag', ['--from', '2026-12-01', '--to', '2026-12-07', '--since', 'x'], 'Unknown argument: --since'],
  ])('rejects %s', (_label, args, message) => {
    expect(() => parseMetricArgs(args)).toThrow(message);
  });

  it('accepts a window of 92 days', () => {
    expect(parseMetricArgs(['--from', '2026-09-01', '--to', '2026-12-01'])).toMatchObject({
      from: '2026-09-01',
      to: '2026-12-01',
    });
  });

  it('rejects a window of 93 days, naming the limit and the window', () => {
    expect(() => parseMetricArgs(['--from', '2026-09-01', '--to', '2026-12-02'])).toThrow(
      'The window 2026-09-01 to 2026-12-02 is 93 days; the longest allowed is 92 days',
    );
  });
});

describe('runMetric', () => {
  const args = ['--from', '2026-12-02', '--to', '2026-12-02'];

  it('emits the report as JSON with --json', () => {
    const report = JSON.parse(runMetric([...args, '--json'], oneFixedPull)) as FixRoundReport;

    expect(report.all.ciFix).toEqual({ count: 1, share: 1 });
    expect(report.all.mergedWithCiFailedOnFinal).toEqual([41]);
    expect(report.ciFixByJob).toEqual([{ job: 'unit tests', pulls: 1 }]);
    expect(report.approximations.length).toBeGreaterThan(0);
  });

  it('prints the same figures, the merged-anyway pull request and the approximations as text', () => {
    const report = JSON.parse(runMetric([...args, '--json'], oneFixedPull)) as FixRoundReport;

    const text = runMetric(args, oneFixedPull);

    expect(text).toMatch(/ci_fix\s+1\s+\(100\.0%\)/);
    expect(text).toMatch(/neither\s+0\s+\(0\.0%\)/);
    expect(text).toMatch(/final commit: 1\s+#41/);
    expect(text).toMatch(/\s1\s+unit tests/);
    for (const approximation of report.approximations) expect(text).toContain(approximation);
  });

  it('labels the result partial when GitHub gave the source fewer results than exist', () => {
    const cappedDay = 'CI runs for 2026-12-02: GitHub listed 1000 of 2500, so ci_fix may be undercounted';
    const capped: FixRoundSource = { ...oneFixedPull, incompleteReads: () => [cappedDay] };

    expect(runMetric(args, capped)).toContain(`PARTIAL RESULT: ${cappedDay}`);
    expect((JSON.parse(runMetric([...args, '--json'], capped)) as FixRoundReport).partial).toEqual([
      cappedDay,
    ]);
    expect(runMetric(args, oneFixedPull)).not.toContain('PARTIAL RESULT');
  });
});

describe('runMetric: the description check', () => {
  const args = ['--from', '2026-12-02', '--to', '2026-12-02'];
  const [recordedPull] = oneFixedPull.pullDetails([41]);
  const secondPull: PullDetail = { ...recordedPull, number: 42, headRefName: 'feature/42' };
  const descriptionRun = (headBranch: string, createdAt: string, conclusion: string): CiRun => ({
    headBranch,
    headSha: FINAL_HEAD,
    conclusion,
    createdAt,
    checkSuiteId: `description-${headBranch}-${createdAt}`,
  });
  const withDescriptionRuns = (runs: CiRun[]): FixRoundSource => ({
    ...oneFixedPull,
    mergedPulls: (day) =>
      day === '2026-12-02'
        ? [
            { number: 41, mergedAt: recordedPull.mergedAt },
            { number: 42, mergedAt: secondPull.mergedAt },
          ]
        : [],
    pullDetails: () => [recordedPull, secondPull],
    descriptionCheck: { name: 'Description check', runs: (day) => runs.filter((run) => run.createdAt.startsWith(day)) },
  });
  const figures = (source: FixRoundSource): FixRoundReport['descriptionCheck'] =>
    (JSON.parse(runMetric([...args, '--json'], source)) as FixRoundReport).descriptionCheck;

  it('counts a merged pull request once when the check failed on it and later passed', () => {
    const source = withDescriptionRuns([
      descriptionRun('feature/41', '2026-12-02T09:30:00Z', 'FAILURE'),
      descriptionRun('feature/41', '2026-12-02T09:40:00Z', 'FAILURE'),
      descriptionRun('feature/41', '2026-12-02T10:00:00Z', 'SUCCESS'),
      descriptionRun('feature/42', '2026-12-02T10:00:00Z', 'SUCCESS'),
    ]);

    expect(figures(source)).toEqual({
      check: 'Description check',
      n: 2,
      failed: { count: 1, share: 0.5 },
      failedPulls: [41],
    });
    expect(runMetric(args, source)).toContain(
      `"Description check" failed at least once: 1 of 2 pull requests (50.0%)  #41`,
    );
  });

  it.each([
    ['a cancelled run', descriptionRun('feature/42', '2026-12-02T10:00:00Z', 'CANCELLED')],
    ['a failure on another branch', descriptionRun('feature/99', '2026-12-02T10:00:00Z', 'FAILURE')],
    ['a failure before the pull request opened', descriptionRun('feature/42', '2026-12-02T08:59:59Z', 'FAILURE')],
    ['a failure after it merged', descriptionRun('feature/42', '2026-12-02T15:00:01Z', 'FAILURE')],
  ])('does not count %s', (_label, run) => {
    expect(figures(withDescriptionRuns([run]))).toMatchObject({ failed: { count: 0, share: 0 }, failedPulls: [] });
  });

  it('leaves the figure out when the source cannot list the description check', () => {
    expect(figures(oneFixedPull)).toBeUndefined();
    expect(runMetric(args, oneFixedPull)).not.toContain('Description check');
  });

  it('labels the result partial when the description check runs could not all be read', () => {
    const source: FixRoundSource = {
      ...withDescriptionRuns([]),
      descriptionCheck: {
        name: 'Description check',
        runs: () => {
          throw new SourceBudgetExhausted('GitHub REST rate limit is down to 50 requests');
        },
      },
    };

    expect(runMetric(args, source)).toContain(
      'PARTIAL RESULT: Description check runs stopped early, so its failure count is too low: GitHub REST rate limit is down to 50 requests',
    );
    expect(figures(source)).toMatchObject({ n: 2, failed: { count: 0 } });
  });
});

describe('runMetric: review convergence', () => {
  const args = ['--from', '2026-12-02', '--to', '2026-12-02'];
  const [recordedPull] = oneFixedPull.pullDetails([41]);
  const oid = (pull: number, round: number): string => `${pull}${round}`.padEnd(40, '0');
  const pullWithRounds = (number: number, rounds: number): PullDetail => ({
    ...recordedPull,
    number,
    headRefName: `feature/${number}`,
    headRefOid: oid(number, rounds),
    commits: Array.from({ length: rounds }, (_, index) => ({
      oid: oid(number, index + 1),
      committedDate: `2026-12-02T1${index}:00:00Z`,
    })),
  });
  // 51 passes its first review; 52 is blocked four times and passes the fifth;
  // 53 is blocked twice and merges blocked; 54 has no verdict check at all.
  const blockingByOid: Record<string, number> = {
    [oid(51, 1)]: 0,
    [oid(52, 1)]: 2,
    [oid(52, 2)]: 1,
    [oid(52, 3)]: 1,
    [oid(52, 4)]: 1,
    [oid(52, 5)]: 0,
    [oid(53, 1)]: 1,
    [oid(53, 2)]: 3,
  };
  const pulls = [pullWithRounds(51, 1), pullWithRounds(52, 5), pullWithRounds(53, 2), pullWithRounds(54, 1)];
  const source: FixRoundSource = {
    ...oneFixedPull,
    mergedPulls: (day) =>
      day === '2026-12-02' ? pulls.map((pull) => ({ number: pull.number, mergedAt: pull.mergedAt })) : [],
    pullDetails: () => pulls,
    ciRuns: () => [],
    checkRuns: () => ({}),
    verdictChecks: (oids) =>
      Object.fromEntries(
        oids.flatMap((commit) =>
          blockingByOid[commit] === undefined ? [] : [[commit, { blocking: blockingByOid[commit] }]],
        ),
      ),
  };

  it('reports first-round passes, five-or-more-round pulls, never-passed pulls and the mean rounds to pass', () => {
    const report = JSON.parse(runMetric([...args, '--json'], source)) as FixRoundReport;

    expect(report.convergence).toEqual({
      reviewed: 3,
      unreviewed: 1,
      passedFirstRound: { count: 1, share: 1 / 3 },
      fiveOrMoreRounds: { count: 1, share: 1 / 3 },
      neverPassed: { count: 1, share: 1 / 3 },
      meanRoundsToPass: 3,
    });
  });

  it('prints the figures with the definition of a review round', () => {
    const text = runMetric(args, source);

    expect(text).toContain('Review convergence: N=3 merged pull requests with a review verdict check (1 without one left out)');
    expect(text).toMatch(/passed in round 1\s+1\s+\(33\.3%\)/);
    expect(text).toMatch(/needed 5\+ rounds\s+1\s+\(33\.3%\)/);
    expect(text).toMatch(/never passed\s+1\s+\(33\.3%\)/);
    expect(text).toContain('mean rounds to pass: 3.00 over the 2 that passed');
    expect(text).toContain(
      'A review round is one review-bot verdict check on a commit of the pull request; it passed in the first round whose verdict had no blocking finding.',
    );
  });

  it('counts a pull request blocked in five rounds that never passed under 5+, and leaves it out of the mean', () => {
    const neverPassedPull = pullWithRounds(55, 5);
    const blockedFiveTimes = Object.fromEntries(
      neverPassedPull.commits.map(({ oid: commit }) => [commit, { blocking: 1 }]),
    );
    const withFiveBlocked: FixRoundSource = {
      ...source,
      mergedPulls: (day) =>
        day === '2026-12-02'
          ? [...pulls, neverPassedPull].map((pull) => ({ number: pull.number, mergedAt: pull.mergedAt }))
          : [],
      pullDetails: () => [...pulls, neverPassedPull],
      verdictChecks: (oids) => ({
        ...source.verdictChecks?.(oids),
        ...Object.fromEntries(oids.flatMap((commit) => (blockedFiveTimes[commit] ? [[commit, blockedFiveTimes[commit]]] : []))),
      }),
    };

    const report = JSON.parse(runMetric([...args, '--json'], withFiveBlocked)) as FixRoundReport;

    expect(report.convergence).toMatchObject({
      reviewed: 4,
      fiveOrMoreRounds: { count: 2, share: 0.5 },
      neverPassed: { count: 2, share: 0.5 },
      meanRoundsToPass: 3,
    });
  });

  it('leaves the figures out while no pull request has a verdict check', () => {
    expect((JSON.parse(runMetric([...args, '--json'], oneFixedPull)) as FixRoundReport).convergence).toBeUndefined();
    expect(runMetric(args, oneFixedPull)).not.toContain('Review convergence');
  });
});
