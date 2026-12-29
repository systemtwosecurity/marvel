import { SourceBudgetExhausted } from './fix-rounds';
import { createGhSource, type GhExec } from './github';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

interface GhCall {
  args: string[];
  body?: { query: string; variables: Record<string, unknown> };
}

function scriptedGh(respond: (call: GhCall) => unknown): { exec: GhExec; calls: GhCall[] } {
  const calls: GhCall[] = [];
  const exec: GhExec = (args, stdin) => {
    const call: GhCall = {
      args,
      body: stdin ? (JSON.parse(stdin) as GhCall['body']) : undefined,
    };
    calls.push(call);
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'acme/widgets' });
    return JSON.stringify(respond(call));
  };
  return { exec, calls };
}

const searchPage = (numbers: number[], endCursor: string | null, remaining = 4000): unknown => ({
  data: {
    search: {
      pageInfo: { hasNextPage: endCursor !== null, endCursor },
      nodes: numbers.map((number) => ({ number, mergedAt: '2026-12-02T08:00:00Z' })),
    },
    rateLimit: { remaining },
  },
});

describe('createGhSource', () => {
  it('follows the search cursor until the last page and searches one UTC day of merges into main', () => {
    const { exec, calls } = scriptedGh(({ body }) =>
      body?.variables.after === 'cursor-1' ? searchPage([3], null) : searchPage([1, 2], 'cursor-1'),
    );

    const pulls = createGhSource(exec, 0).mergedPulls('2026-12-02');

    expect(pulls.map(({ number }) => number)).toEqual([1, 2, 3]);
    const searches = calls.filter(({ args }) => args[1] === 'graphql');
    expect(searches).toHaveLength(2);
    expect(searches[0]?.body?.variables.q).toBe(
      'repo:acme/widgets is:pr is:merged base:main merged:2026-12-02',
    );
  });

  it('stops before the next query once the GraphQL budget is nearly spent', () => {
    const { exec, calls } = scriptedGh(() => searchPage([1], null, 10));
    const source = createGhSource(exec, 0);
    source.mergedPulls('2026-12-02');
    const callsBefore = calls.length;

    expect(() => source.mergedPulls('2026-12-01')).toThrow(SourceBudgetExhausted);
    expect(calls).toHaveLength(callsBefore);
  });

  it('names the day when a search returns the 1,000 results GitHub stops at', () => {
    const pages = 1000 / 50;
    const { exec } = scriptedGh(({ body }) => {
      const page = Number(body?.variables.after ?? 0);
      const numbers = Array.from({ length: 50 }, (_, index) => page * 50 + index + 1);
      return searchPage(numbers, page + 1 < pages ? String(page + 1) : null);
    });
    const source = createGhSource(exec, 0);

    const pulls = source.mergedPulls('2026-12-02');

    expect(pulls).toHaveLength(1000);
    expect(source.incompleteReads()).toEqual([
      'Merged pull requests for 2026-12-02: the search returned 1000, the most GitHub gives for one query, so the population may be incomplete',
    ]);
  });

  it('reports nothing incomplete for a search that ends below 1,000 results', () => {
    const pages = 19;
    const { exec } = scriptedGh(({ body }) => {
      const page = Number(body?.variables.after ?? 0);
      const numbers = Array.from({ length: 50 }, (_, index) => page * 50 + index + 1);
      return searchPage(numbers, page + 1 < pages ? String(page + 1) : null);
    });
    const source = createGhSource(exec, 0);

    expect(source.mergedPulls('2026-12-02')).toHaveLength(950);
    expect(source.incompleteReads()).toEqual([]);
  });

  const rawRun = (index: number, conclusion: string | null): unknown => ({
    head_branch: `feature/${index}`,
    head_sha: String(index),
    conclusion,
    created_at: '2026-12-02T10:00:00Z',
    check_suite_node_id: `suite-${index}`,
  });

  /** The page after the last listed run is empty and reports a total of 0, as GitHub's does. */
  const runListing = (listable: number, totalCount: number) =>
    scriptedGh(({ args }) => {
      const path = args[1] ?? '';
      if (path === 'rate_limit') return { resources: { core: { remaining: 4000 } } };
      const start = (Number(/&page=(\d+)$/.exec(path)?.[1]) - 1) * 100;
      const length = Math.max(0, Math.min(100, listable - start));
      return {
        total_count: length === 0 ? 0 : totalCount,
        workflow_runs: Array.from({ length }, (_, index) => rawRun(start + index, 'success')),
      };
    });

  it('names the day when GitHub lists fewer CI runs than its total for that day', () => {
    const source = createGhSource(runListing(250, 2500).exec, 0);

    const runs = source.ciRuns('2026-12-02');

    expect(runs).toHaveLength(250);
    expect(source.incompleteReads()).toEqual([
      'CI runs for 2026-12-02: GitHub listed 250 of 2500, so ci_fix may be undercounted',
    ]);
  });

  it('names the day when the CI runs listed reach 1,000, even if the total agrees', () => {
    const { exec, calls } = runListing(1000, 1000);
    const source = createGhSource(exec, 0);

    expect(source.ciRuns('2026-12-03')).toHaveLength(1000);
    expect(calls.at(-1)?.args[1]).toMatch(/&page=11$/);
    expect(source.incompleteReads()).toEqual([
      'CI runs for 2026-12-03: GitHub listed 1000 of 1000, so ci_fix may be undercounted',
    ]);
  });

  it('reports nothing incomplete when every CI run of the day was listed', () => {
    const source = createGhSource(runListing(210, 210).exec, 0);

    expect(source.ciRuns('2026-12-04')).toHaveLength(210);
    expect(source.incompleteReads()).toEqual([]);
  });

  it('pages CI runs of the pull_request event and upper-cases their conclusions', () => {
    const { exec, calls } = scriptedGh(({ args }) => {
      const path = args[1] ?? '';
      if (path === 'rate_limit') return { resources: { core: { remaining: 4000 } } };
      return {
        total_count: 101,
        workflow_runs: path.endsWith('&page=1')
          ? Array.from({ length: 100 }, (_, index) => rawRun(index, 'timed_out'))
          : [rawRun(100, null)],
      };
    });

    const runs = createGhSource(exec, 0).ciRuns('2026-12-02');

    expect(runs).toHaveLength(101);
    expect(runs[0]).toEqual({
      headBranch: 'feature/0',
      headSha: '0',
      conclusion: 'TIMED_OUT',
      createdAt: '2026-12-02T10:00:00Z',
      checkSuiteId: 'suite-0',
    });
    expect(runs[100]?.conclusion).toBeNull();
    expect(calls.map(({ args }) => args[1])).toContain(
      'repos/acme/widgets/actions/workflows/ci.yml/runs?event=pull_request&created=2026-12-02&per_page=100&page=2',
    );
  });

  it('refuses to read CI runs when the REST budget is nearly spent', () => {
    const { exec } = scriptedGh(() => ({ resources: { core: { remaining: 50 } } }));

    expect(() => createGhSource(exec, 0).ciRuns('2026-12-02')).toThrow(SourceBudgetExhausted);
  });

  it('lists the description check runs from its own workflow and names a day GitHub cut short', () => {
    const { exec, calls } = runListing(250, 2500);
    const source = createGhSource(exec, 0);

    const runs = source.descriptionCheck?.runs('2026-12-02');

    expect(runs).toHaveLength(250);
    expect(runs?.[0]).toMatchObject({ headBranch: 'feature/0', conclusion: 'SUCCESS' });
    expect(calls.map(({ args }) => args[1])).toContain(
      'repos/acme/widgets/actions/workflows/description-check.yml/runs?event=pull_request&created=2026-12-02&per_page=100&page=1',
    );
    expect(source.incompleteReads()).toEqual([
      'Description check runs for 2026-12-02: GitHub listed 250 of 2500, so the description check failure count may be undercounted',
    ]);
  });

  it('classifies the author type and flattens a pull request', () => {
    const { exec } = scriptedGh(() => ({
      data: {
        repository: {
          p7: {
            number: 7,
            createdAt: '2026-12-02T09:00:00Z',
            mergedAt: '2026-12-02T15:00:00Z',
            headRefName: 'renovate/x',
            headRefOid: 'abc',
            author: { login: 'renovate', __typename: 'Bot' },
            commits: { nodes: [{ commit: { oid: 'abc', committedDate: '2026-12-02T09:00:00Z' } }] },
            reviews: {
              nodes: [
                { state: 'CHANGES_REQUESTED', submittedAt: '2026-12-02T10:00:00Z', author: { __typename: 'User' } },
              ],
            },
            comments: {
              nodes: [{ id: 'c1', createdAt: '2026-12-02T10:00:00Z', body: 'hi', author: null }],
            },
          },
          p8: null,
        },
        rateLimit: { remaining: 4000 },
      },
    }));

    const [detail, ...rest] = createGhSource(exec, 0).pullDetails([7, 8]);

    expect(rest).toEqual([]);
    expect(detail?.author).toEqual({ login: 'renovate', isBot: true });
    expect(detail?.reviews).toEqual([
      { state: 'CHANGES_REQUESTED', submittedAt: '2026-12-02T10:00:00Z', authorIsBot: false },
    ]);
    expect(detail?.comments[0]?.authorLogin).toBeNull();
  });

  it('reads the jobs of each check suite by node id and skips ids that are not check suites', () => {
    const { exec, calls } = scriptedGh(() => ({
      data: {
        nodes: [
          {
            id: 'CS_kwDOsuite1',
            checkRuns: {
              nodes: [
                { name: 'CI', conclusion: 'FAILURE' },
                { name: 'CI (build)', conclusion: 'TIMED_OUT' },
                { name: 'CI (unit)', conclusion: null },
              ],
            },
          },
          null,
          {},
        ],
        rateLimit: { remaining: 4000 },
      },
    }));

    const jobs = createGhSource(exec, 0).checkRuns(['CS_kwDOsuite1', 'CS_gone', 'PR_notASuite']);

    expect(jobs).toEqual({
      CS_kwDOsuite1: [
        { name: 'CI', conclusion: 'FAILURE' },
        { name: 'CI (build)', conclusion: 'TIMED_OUT' },
        { name: 'CI (unit)', conclusion: null },
      ],
    });
    expect(calls.at(-1)?.body?.variables).toEqual({
      ids: ['CS_kwDOsuite1', 'CS_gone', 'PR_notASuite'],
    });
  });

  it('asks GitHub nothing for an empty list of check suites or comments', () => {
    const { exec, calls } = scriptedGh(() => ({}));
    const source = createGhSource(exec, 0);

    expect(source.checkRuns([])).toEqual({});
    expect(source.commentRevisions([])).toEqual({});
    expect(calls).toEqual([]);
  });

  it("takes each revision's body from the edit's diff, which holds the whole body of that revision", () => {
    const summary = (blocking: number): string =>
      `<!-- review-bot-summary -->\n## Review\n\n**Outcome**: ${blocking} to fix (${blocking} HIGH, 0 MEDIUM)\n\n${'- finding detail\n'.repeat(90)}`;
    const { exec, calls } = scriptedGh(() => ({
      data: {
        nodes: [
          {
            id: 'IC_summary',
            userContentEdits: {
              nodes: [
                { editedAt: '2026-12-02T12:30:00Z', diff: summary(0) },
                { editedAt: '2026-12-02T11:40:00Z', diff: summary(1) },
                { editedAt: '2026-12-02T10:50:00Z', diff: summary(2) },
                { editedAt: '2026-12-02T10:00:00Z', diff: null },
              ],
            },
          },
          { id: 'IC_neverEdited', userContentEdits: { nodes: [] } },
          { id: 'IC_noHistory', userContentEdits: null },
          null,
        ],
        rateLimit: { remaining: 4000 },
      },
    }));

    const revisions = createGhSource(exec, 0).commentRevisions([
      'IC_summary',
      'IC_neverEdited',
      'IC_noHistory',
      'IC_deleted',
    ]);

    expect(revisions).toEqual({
      IC_summary: [
        { editedAt: '2026-12-02T12:30:00Z', body: summary(0) },
        { editedAt: '2026-12-02T11:40:00Z', body: summary(1) },
        { editedAt: '2026-12-02T10:50:00Z', body: summary(2) },
        { editedAt: '2026-12-02T10:00:00Z', body: null },
      ],
      IC_neverEdited: [],
      IC_noHistory: [],
    });
    expect(calls.at(-1)?.body?.query).toContain('userContentEdits(first:100){nodes{editedAt diff}}');
    expect(calls.at(-1)?.body?.variables).toEqual({
      ids: ['IC_summary', 'IC_neverEdited', 'IC_noHistory', 'IC_deleted'],
    });
  });

  it('retries a failed gh call', () => {
    let failures = 2;
    const { exec, calls } = scriptedGh(() => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('HTTP 504');
      }
      return searchPage([1], null);
    });

    const pulls = createGhSource(exec, 0).mergedPulls('2026-12-02');

    expect(pulls).toHaveLength(1);
    expect(calls.filter(({ args }) => args[1] === 'graphql')).toHaveLength(3);
  });
});
