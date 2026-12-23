import {
  classifyPull,
  collectFixRounds,
  figuresFor,
  SourceBudgetExhausted,
  topCiFixJobs,
  type CheckRun,
  type CiRun,
  type CommentRevision,
  type FixRoundSource,
  type PullClassification,
  type PullDetail,
  type PullEvidence,
} from './fix-rounds';
import { renderFixRoundReport } from './report';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

const FIRST_HEAD = 'a'.repeat(40);
const FINAL_HEAD = 'b'.repeat(40);
const SUMMARY = '<!-- review-bot-summary -->\n## Review\n';

function pull(overrides: Partial<PullDetail> = {}): PullDetail {
  return {
    number: 1,
    createdAt: '2026-12-02T09:00:00Z',
    mergedAt: '2026-12-02T15:00:00Z',
    headRefName: 'feature/one',
    headRefOid: FINAL_HEAD,
    author: { login: 'dev', isBot: false },
    commits: [{ oid: FINAL_HEAD, committedDate: '2026-12-02T12:00:00Z' }],
    reviews: [],
    comments: [],
    ...overrides,
  };
}

function run(
  headSha: string,
  createdAt: string,
  conclusion: string,
  jobs: CheckRun[] = [{ name: 'CI', conclusion }],
): PullEvidence['runs'][number] {
  return {
    headBranch: 'feature/one',
    headSha,
    conclusion,
    createdAt,
    checkSuiteId: `suite-${headSha.slice(0, 1)}-${createdAt}`,
    jobs,
  };
}

const firstHeadRun = (conclusion: string, jobs?: CheckRun[]): PullEvidence['runs'][number] =>
  run(FIRST_HEAD, '2026-12-02T10:00:00Z', conclusion, jobs);
const finalHeadRun = (conclusion: string): PullEvidence['runs'][number] =>
  run(FINAL_HEAD, '2026-12-02T12:00:00Z', conclusion);

const verdict = (blocking: number): string =>
  `${SUMMARY}**Outcome**: ${blocking} to fix (${blocking} HIGH, 0 MEDIUM)\n`;

describe('classifyPull: ci_fix', () => {
  it('counts a failed required check on a head that a later head replaced', () => {
    const result = classifyPull({
      pull: pull(),
      runs: [firstHeadRun('FAILURE'), finalHeadRun('SUCCESS')],
      summaryRevisions: [],
    });

    expect(result.ciFix).toBe(true);
    expect(result.mergedWithCiFailedOnFinal).toBe(false);
  });

  it('counts a timed-out required check the same way', () => {
    const result = classifyPull({
      pull: pull(),
      runs: [firstHeadRun('TIMED_OUT'), finalHeadRun('SUCCESS')],
      summaryRevisions: [],
    });

    expect(result.ciFix).toBe(true);
  });

  it('reports a failure on the final head as merged anyway, not as a fix round', () => {
    const result = classifyPull({
      pull: pull(),
      runs: [firstHeadRun('SUCCESS'), finalHeadRun('FAILURE')],
      summaryRevisions: [],
    });

    expect(result.ciFix).toBe(false);
    expect(result.mergedWithCiFailedOnFinal).toBe(true);
  });

  it.each(['CANCELLED', 'SKIPPED', 'NEUTRAL'])('does not count a %s run', (conclusion) => {
    const result = classifyPull({
      pull: pull(),
      runs: [firstHeadRun(conclusion), finalHeadRun('SUCCESS')],
      summaryRevisions: [],
    });

    expect(result.ciFix).toBe(false);
  });

  it('does not count a failed run whose required CI job did not fail', () => {
    const result = classifyPull({
      pull: pull(),
      runs: [
        firstHeadRun('FAILURE', [
          { name: 'CI', conclusion: 'CANCELLED' },
          { name: 'CI (unit)', conclusion: 'FAILURE' },
        ]),
        finalHeadRun('SUCCESS'),
      ],
      summaryRevisions: [],
    });

    expect(result.ciFix).toBe(false);
  });

  it('counts an amend plus force-push that leaves one commit in the final list', () => {
    const amended = pull({ commits: [{ oid: FINAL_HEAD, committedDate: '2026-12-02T12:00:00Z' }] });

    const result = classifyPull({
      pull: amended,
      runs: [firstHeadRun('FAILURE'), finalHeadRun('SUCCESS')],
      summaryRevisions: [],
    });

    expect(amended.commits).toHaveLength(1);
    expect(result.ciFix).toBe(true);
  });

  it('names the jobs that failed on the replaced head, without the aggregate or passing jobs', () => {
    const result = classifyPull({
      pull: pull(),
      runs: [
        firstHeadRun('FAILURE', [
          { name: 'CI', conclusion: 'FAILURE' },
          { name: 'CI (unit)', conclusion: 'FAILURE' },
          { name: 'CI (build)', conclusion: 'SUCCESS' },
          { name: 'CI (e2e 1/2)', conclusion: 'CANCELLED' },
        ]),
        finalHeadRun('SUCCESS'),
      ],
      summaryRevisions: [],
    });

    expect(result.ciFixFailingJobs).toEqual(['CI (unit)']);
  });
});

describe('classifyPull: review_fix_bot', () => {
  const runs = [firstHeadRun('SUCCESS'), finalHeadRun('SUCCESS')];

  it('counts a blocking verdict dated before the final head first ran CI', () => {
    const result = classifyPull({
      pull: pull(),
      runs,
      summaryRevisions: [
        { at: '2026-12-02T10:30:00Z', body: verdict(2) },
        { at: '2026-12-02T12:30:00Z', body: verdict(0) },
      ],
    });

    expect(result.reviewFixBot).toBe(true);
    expect(result.mergedWithVerdictBlocking).toBe(false);
  });

  it('does not count a verdict of zero blocking findings', () => {
    const result = classifyPull({
      pull: pull(),
      runs,
      summaryRevisions: [{ at: '2026-12-02T10:30:00Z', body: verdict(0) }],
    });

    expect(result.reviewFixBot).toBe(false);
    expect(result.mergedWithVerdictBlocking).toBe(false);
  });

  it('reports a blocking verdict with no later push as merged with the verdict blocking', () => {
    const result = classifyPull({
      pull: pull(),
      runs,
      summaryRevisions: [{ at: '2026-12-02T12:30:00Z', body: verdict(1) }],
    });

    expect(result.reviewFixBot).toBe(false);
    expect(result.mergedWithVerdictBlocking).toBe(true);
  });

  it('judges the last revision by time, whatever order the revisions arrive in', () => {
    const result = classifyPull({
      pull: pull(),
      runs,
      summaryRevisions: [
        { at: '2026-12-02T12:30:00Z', body: verdict(0) },
        { at: '2026-12-02T10:30:00Z', body: verdict(3) },
      ],
    });

    expect(result.mergedWithVerdictBlocking).toBe(false);
    expect(result.reviewFixBot).toBe(true);
  });
});

describe('classifyPull: review_fix_human', () => {
  const runs = [firstHeadRun('SUCCESS'), finalHeadRun('SUCCESS')];
  const review = (state: string, submittedAt: string, authorIsBot = false): PullDetail['reviews'] => [
    { state, submittedAt, authorIsBot },
  ];

  it('counts changes requested by a person before the final head', () => {
    const result = classifyPull({
      pull: pull({ reviews: review('CHANGES_REQUESTED', '2026-12-02T11:00:00Z') }),
      runs,
      summaryRevisions: [],
    });

    expect(result.reviewFixHuman).toBe(true);
  });

  it.each([
    ['a COMMENTED review', review('COMMENTED', '2026-12-02T11:00:00Z')],
    ['changes requested after the final head', review('CHANGES_REQUESTED', '2026-12-02T13:00:00Z')],
    ['changes requested by a bot', review('CHANGES_REQUESTED', '2026-12-02T11:00:00Z', true)],
  ])('does not count %s', (_label, reviews) => {
    const result = classifyPull({ pull: pull({ reviews }), runs, summaryRevisions: [] });

    expect(result.reviewFixHuman).toBe(false);
  });
});

function row(number: number, overrides: Partial<PullClassification> = {}): PullClassification {
  return {
    number,
    botAuthored: false,
    ciFix: false,
    reviewFixHuman: false,
    reviewFixBot: false,
    mergedWithCiFailedOnFinal: false,
    mergedWithVerdictBlocking: false,
    ciFixFailingJobs: [],
    ...overrides,
  };
}

describe('aggregation', () => {
  it('counts a pull request with two kinds of fix round once in either', () => {
    const figures = figuresFor([
      row(1, { ciFix: true, reviewFixBot: true }),
      row(2, { reviewFixHuman: true }),
      row(3, { mergedWithCiFailedOnFinal: true }),
      row(4, { mergedWithVerdictBlocking: true }),
    ]);

    expect(figures).toEqual({
      n: 4,
      ciFix: { count: 1, share: 0.25 },
      reviewFixHuman: { count: 1, share: 0.25 },
      reviewFixBot: { count: 1, share: 0.25 },
      either: { count: 2, share: 0.5 },
      neither: { count: 2, share: 0.5 },
      mergedWithCiFailedOnFinal: [3],
      mergedWithVerdictBlocking: [4],
    });
  });

  it('gives zero shares for an empty population', () => {
    expect(figuresFor([]).either).toEqual({ count: 0, share: 0 });
  });

  it('ranks failing jobs by the number of ci_fix pull requests and keeps the top 15', () => {
    const rows = [
      row(1, { ciFix: true, ciFixFailingJobs: ['CI (unit)', 'CI (build)'] }),
      row(2, { ciFix: true, ciFixFailingJobs: ['CI (unit)'] }),
      row(3, { ciFix: false, ciFixFailingJobs: ['CI (e2e 1/2)'] }),
      row(4, { ciFix: true, ciFixFailingJobs: Array.from({ length: 20 }, (_, job) => `job ${job}`) }),
    ];

    const top = topCiFixJobs(rows);

    expect(top.slice(0, 2)).toEqual([
      { job: 'CI (unit)', pulls: 2 },
      { job: 'CI (build)', pulls: 1 },
    ]);
    expect(top).toHaveLength(15);
    expect(top.map(({ job }) => job)).not.toContain('CI (e2e 1/2)');
  });
});

interface Recorded {
  pulls: PullDetail[];
  runs?: CiRun[];
  jobs?: Record<string, CheckRun[]>;
  revisions?: Record<string, CommentRevision[]>;
}

function recordedSource(recorded: Recorded): FixRoundSource & { daysListed: string[] } {
  const daysListed: string[] = [];
  return {
    daysListed,
    repository: () => 'acme/widgets',
    mergedPulls(day) {
      daysListed.push(day);
      return recorded.pulls
        .filter((detail) => detail.mergedAt.startsWith(day))
        .map(({ number, mergedAt }) => ({ number, mergedAt }));
    },
    pullDetails: (numbers) => recorded.pulls.filter((detail) => numbers.includes(detail.number)),
    ciRuns: (day) => (recorded.runs ?? []).filter((ciRun) => ciRun.createdAt.startsWith(day)),
    checkRuns: (ids) => Object.fromEntries(ids.map((id) => [id, recorded.jobs?.[id] ?? []])),
    commentRevisions: (ids) => Object.fromEntries(ids.map((id) => [id, recorded.revisions?.[id] ?? []])),
    incompleteReads: () => [],
  };
}

const mergedOn = (number: number, mergedAt: string, overrides: Partial<PullDetail> = {}): PullDetail =>
  pull({
    number,
    createdAt: mergedAt.replace(/T.*/, 'T00:10:00Z'),
    mergedAt,
    headRefName: `feature/${number}`,
    ...overrides,
  });

describe('collectFixRounds: window and limit', () => {
  const pulls = [
    mergedOn(1, '2026-12-01T08:00:00Z'),
    mergedOn(2, '2026-12-02T08:00:00Z'),
    mergedOn(3, '2026-12-03T08:00:00Z'),
    mergedOn(4, '2026-12-03T23:59:59Z'),
    mergedOn(5, '2026-12-04T00:00:00Z'),
  ];

  it('includes both end days of the window and nothing outside it', () => {
    const source = recordedSource({ pulls });

    const report = collectFixRounds({ from: '2026-12-02', to: '2026-12-03' }, source);

    expect(source.daysListed.toSorted()).toEqual(['2026-12-02', '2026-12-03']);
    expect(report.all.n).toBe(3);
    expect(report.mergedRange).toEqual({
      earliest: '2026-12-02T08:00:00Z',
      latest: '2026-12-03T23:59:59Z',
    });
    expect(report.truncated).toBe(false);
  });

  it('keeps the most recently merged pull requests under a limit and says it truncated', () => {
    const report = collectFixRounds(
      { from: '2026-12-01', to: '2026-12-04', limit: 2 },
      recordedSource({ pulls }),
    );

    expect(report.all.n).toBe(2);
    expect(report.mergedRange).toEqual({
      earliest: '2026-12-03T23:59:59Z',
      latest: '2026-12-04T00:00:00Z',
    });
    expect(report.truncated).toBe(true);
  });

  it('says the window holds more when the newest day alone fills the limit and older days go unlisted', () => {
    const source = recordedSource({ pulls });

    const report = collectFixRounds({ from: '2026-12-01', to: '2026-12-04', limit: 1 }, source);

    expect(source.daysListed).toEqual(['2026-12-04']);
    expect(report.all.n).toBe(1);
    expect(report.truncated).toBe(true);
    expect(renderFixRoundReport(report)).toContain(
      'Truncated: kept the 1 most recently merged; the window holds more.',
    );
  });

  it('does not report truncation when the newest day fills the limit and is the whole window', () => {
    const report = collectFixRounds(
      { from: '2026-12-04', to: '2026-12-04', limit: 1 },
      recordedSource({ pulls }),
    );

    expect(report.all.n).toBe(1);
    expect(report.truncated).toBe(false);
  });

  it('does not report truncation when the limit covers the window', () => {
    const report = collectFixRounds(
      { from: '2026-12-01', to: '2026-12-04', limit: 50 },
      recordedSource({ pulls }),
    );

    expect(report.all.n).toBe(5);
    expect(report.truncated).toBe(false);
  });
});

describe('collectFixRounds: evidence assembly', () => {
  const ciRun = (headBranch: string, headSha: string, createdAt: string, conclusion: string): CiRun => ({
    headBranch,
    headSha,
    conclusion,
    createdAt,
    checkSuiteId: `suite-${headBranch}-${createdAt}`,
  });
  const failedJobs = [
    { name: 'CI', conclusion: 'FAILURE' },
    { name: 'CI (unit)', conclusion: 'FAILURE' },
  ];

  it('matches CI runs by head branch inside the created-to-merged window only', () => {
    const fixed = mergedOn(1, '2026-12-02T15:00:00Z');
    const reusedBranch = mergedOn(2, '2026-12-02T16:00:00Z', { createdAt: '2026-12-02T14:00:00Z' });
    const beforeReusedBranchOpened = ciRun('feature/2', FIRST_HEAD, '2026-12-02T09:00:00Z', 'FAILURE');
    const failedThenReplaced = ciRun('feature/1', FIRST_HEAD, '2026-12-02T10:00:00Z', 'FAILURE');

    const report = collectFixRounds(
      { from: '2026-12-02', to: '2026-12-02' },
      recordedSource({
        pulls: [fixed, reusedBranch],
        runs: [
          failedThenReplaced,
          ciRun('feature/1', FINAL_HEAD, '2026-12-02T12:00:00Z', 'SUCCESS'),
          beforeReusedBranchOpened,
          ciRun('feature/2', FINAL_HEAD, '2026-12-02T14:30:00Z', 'SUCCESS'),
        ],
        jobs: {
          [failedThenReplaced.checkSuiteId]: failedJobs,
          [beforeReusedBranchOpened.checkSuiteId]: failedJobs,
        },
      }),
    );

    expect(report.all.ciFix.count).toBe(1);
    expect(report.ciFixByJob).toEqual([{ job: 'CI (unit)', pulls: 1 }]);
  });

  it('reads the review bot verdict from every revision of its summary comment', () => {
    const edited = mergedOn(1, '2026-12-02T15:00:00Z', {
      comments: [
        { id: 'c1', authorLogin: 'github-actions', createdAt: '2026-12-02T10:30:00Z', body: verdict(0) },
      ],
    });
    const personQuotingTheBot = mergedOn(2, '2026-12-02T15:00:00Z', {
      comments: [{ id: 'c2', authorLogin: 'dev', createdAt: '2026-12-02T10:30:00Z', body: verdict(4) }],
    });

    const report = collectFixRounds(
      { from: '2026-12-02', to: '2026-12-02' },
      recordedSource({
        pulls: [edited, personQuotingTheBot],
        runs: [
          ciRun('feature/1', FINAL_HEAD, '2026-12-02T12:00:00Z', 'SUCCESS'),
          ciRun('feature/2', FINAL_HEAD, '2026-12-02T12:00:00Z', 'SUCCESS'),
        ],
        revisions: {
          c1: [
            { editedAt: '2026-12-02T12:30:00Z', body: verdict(0) },
            { editedAt: '2026-12-02T10:30:00Z', body: verdict(2) },
            { editedAt: '2026-12-02T10:00:00Z', body: null },
          ],
        },
      }),
    );

    expect(report.all.reviewFixBot.count).toBe(1);
    expect(report.all.mergedWithVerdictBlocking).toEqual([]);
  });

  it('ignores a review bot comment that lacks the summary marker and never asks for its history', () => {
    const otherBotComment = mergedOn(1, '2026-12-02T15:00:00Z', {
      comments: [
        {
          id: 'c1',
          authorLogin: 'github-actions',
          createdAt: '2026-12-02T10:30:00Z',
          body: '**Outcome**: 3 to fix (3 HIGH, 0 MEDIUM)\n',
        },
      ],
    });
    const source = recordedSource({
      pulls: [otherBotComment],
      runs: [ciRun('feature/1', FINAL_HEAD, '2026-12-02T12:00:00Z', 'SUCCESS')],
    });
    const historyAsked: string[] = [];
    source.commentRevisions = (ids) => {
      historyAsked.push(...ids);
      return {};
    };

    const report = collectFixRounds({ from: '2026-12-02', to: '2026-12-02' }, source);

    expect(historyAsked).toEqual([]);
    expect(report.all.reviewFixBot.count).toBe(0);
    expect(report.all.mergedWithVerdictBlocking).toEqual([]);
  });

  it('falls back to the comment body when the comment was never edited', () => {
    const unedited = mergedOn(1, '2026-12-02T15:00:00Z', {
      comments: [
        { id: 'c1', authorLogin: 'github-actions', createdAt: '2026-12-02T12:30:00Z', body: verdict(1) },
      ],
    });

    const report = collectFixRounds(
      { from: '2026-12-02', to: '2026-12-02' },
      recordedSource({
        pulls: [unedited],
        runs: [ciRun('feature/1', FINAL_HEAD, '2026-12-02T12:00:00Z', 'SUCCESS')],
      }),
    );

    expect(report.all.mergedWithVerdictBlocking).toEqual([1]);
    expect(report.all.reviewFixBot.count).toBe(0);
  });

  it('reports every figure again without bot-authored pull requests', () => {
    const byBot = mergedOn(1, '2026-12-02T15:00:00Z', {
      author: { login: 'renovate', isBot: true },
      reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: '2026-12-02T11:00:00Z', authorIsBot: false }],
    });
    const byPerson = mergedOn(2, '2026-12-02T15:00:00Z');

    const report = collectFixRounds(
      { from: '2026-12-02', to: '2026-12-02' },
      recordedSource({ pulls: [byBot, byPerson] }),
    );

    expect(report.botAuthored).toBe(1);
    expect(report.all.reviewFixHuman).toEqual({ count: 1, share: 0.5 });
    expect(report.excludingBots.n).toBe(1);
    expect(report.excludingBots.reviewFixHuman).toEqual({ count: 0, share: 0 });
  });

  it('labels the result partial and keeps what it read when the source runs out of budget', () => {
    const many = Array.from({ length: 25 }, (_, index) => mergedOn(index + 1, '2026-12-02T15:00:00Z'));
    const source = recordedSource({ pulls: many });
    let batches = 0;
    const readDetails = source.pullDetails;
    source.pullDetails = (numbers) => {
      batches += 1;
      if (batches > 1) throw new SourceBudgetExhausted('rate limit is down to 12 points');
      return readDetails(numbers);
    };

    const report = collectFixRounds({ from: '2026-12-02', to: '2026-12-02' }, source);

    expect(report.all.n).toBe(20);
    expect(report.partial).toHaveLength(1);
    expect(report.partial[0]).toContain('rate limit is down to 12 points');
  });

  it('adds every read the source reports as incomplete to the partial notes, after its own', () => {
    const source = recordedSource({ pulls: [mergedOn(1, '2026-12-02T15:00:00Z')] });
    source.checkRuns = () => {
      throw new SourceBudgetExhausted('rate limit is down to 12 points');
    };
    source.ciRuns = () => [
      {
        headBranch: 'feature/1',
        headSha: FIRST_HEAD,
        conclusion: 'FAILURE',
        createdAt: '2026-12-02T10:00:00Z',
        checkSuiteId: 'suite-1',
      },
    ];
    source.incompleteReads = () => ['CI runs for 2026-12-02: GitHub listed 1000 of 2500'];

    const report = collectFixRounds({ from: '2026-12-02', to: '2026-12-02' }, source);

    expect(report.all.n).toBe(1);
    expect(report.partial).toEqual([
      'Job results stopped early, so ci_fix is undercounted: rate limit is down to 12 points',
      'CI runs for 2026-12-02: GitHub listed 1000 of 2500',
    ]);
  });

  it('lets any other source failure propagate instead of reporting a partial result', () => {
    const source = recordedSource({ pulls: [mergedOn(1, '2026-12-02T15:00:00Z')] });
    source.ciRuns = () => {
      throw new Error('gh: HTTP 502');
    };

    expect(() => collectFixRounds({ from: '2026-12-02', to: '2026-12-02' }, source)).toThrow(
      'gh: HTTP 502',
    );
  });
});
