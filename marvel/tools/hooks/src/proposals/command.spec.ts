import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProposals, type ProposalsDeps } from './command';
import type { HttpFetch } from './posthog';

const NOW = new Date('2026-12-10T06:00:00Z');
const COLUMNS = [
  'event',
  'timestamp',
  'distinct_id',
  'rule',
  'gate',
  'agent',
  'resolution',
  'detail',
  'repo_commit',
  'source',
  'target_kind',
  'target',
];

function stopRow(person: string, rule = 'pre-push/typecheck', agent = 'claude-code'): unknown[] {
  return ['marvel_stop', '2026-12-08T10:00:00Z', person, rule, 'push', agent, 'refused', 'typecheck', 'abc1234', null, null, null];
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function respondWith(status: number, body: string, calls: Call[] = []): HttpFetch {
  return async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(body) };
  };
}

const failingFetch: HttpFetch = () => Promise.reject(new Error('getaddrinfo ENOTFOUND'));

function posthogBody(results: unknown[][], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ columns: COLUMNS, results, hasMore: false, ...extra });
}

const PROJECT = { key: 'phc_fake', host: 'https://in.invalid', queryHost: 'https://query.invalid', projectId: 42 };

function deps(fetch: HttpFetch): ProposalsDeps {
  return { project: PROJECT, env: { POSTHOG_MARVEL_API_KEY: 'phx_test' }, fetch, now: () => NOW };
}

describe('runProposals', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-proposals-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads the past week from the configured project, writes the grouped evidence and prints the summary', async () => {
    const calls: Call[] = [];
    const out = path.join(dir, 'evidence.json');
    const body = posthogBody([stopRow('alice'), stopRow('bob'), stopRow('alice', 'pre-push/lint')]);

    const summary = await runProposals(['--out', out], deps(respondWith(200, body, calls)));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://query.invalid/api/projects/42/query/');
    expect(calls[0].headers.Authorization).toBe('Bearer phx_test');
    const query = JSON.parse(calls[0].body).query;
    expect(query.kind).toBe('HogQLQuery');
    expect(query.query).toContain("toDateTime('2026-12-03 06:00:00', 'UTC')");
    expect(query.query).toContain("toDateTime('2026-12-10 06:00:00', 'UTC')");
    expect(query.query).toContain('LIMIT 10001');

    const evidence = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(evidence.window).toEqual({ from: '2026-12-03T06:00:00.000Z', to: '2026-12-10T06:00:00.000Z' });
    expect(evidence.proposals.map((group: { rule: string }) => group.rule)).toEqual(['pre-push/typecheck']);
    expect(evidence.proposals[0].stops[0]).toEqual({
      timestamp: '2026-12-08T10:00:00Z',
      person: 'alice',
      agent: 'claude-code',
      resolution: 'refused',
      detail: 'typecheck',
      commit: 'abc1234',
    });
    expect(summary).toContain('| `pre-push/typecheck` | push | 2 | 2 |');
  });

  it('prints the evidence itself when no output file is named', async () => {
    const printed = await runProposals([], deps(respondWith(200, posthogBody([]))));

    expect(JSON.parse(printed)).toMatchObject({ proposals: [], handled: [] });
  });

  it('reports an empty week as one with nothing to propose', async () => {
    const out = path.join(dir, 'evidence.json');

    const summary = await runProposals(['--out', out], deps(respondWith(200, posthogBody([stopRow('alice')]))));

    expect(JSON.parse(fs.readFileSync(out, 'utf8')).proposals).toEqual([]);
    expect(summary).toContain('No qualifying group this week');
  });

  it('leaves out a row missing a field the grouping needs, and counts it', async () => {
    const broken = stopRow('carol');
    broken[3] = null;

    const printed = await runProposals([], deps(respondWith(200, posthogBody([stopRow('alice'), broken]))));

    expect(JSON.parse(printed).skippedEvents).toBe(1);
  });

  it('keeps a valid pack change and leaves out one with an unknown source or no target', async () => {
    const pack = (source: string | null, target: string | null): unknown[] =>
      ['marvel_pack_changed', '2026-12-09T10:00:00Z', 'carol', 'pre-push/typecheck', null, 'claude-code', null, null, null, source, 'pack', target];

    const printed = await runProposals(
      [],
      deps(
        respondWith(
          200,
          posthogBody([
            stopRow('alice'),
            stopRow('bob'),
            pack('reflect', 'typecheck'),
            pack('forged', 'typecheck'),
            pack('teach', null),
          ]),
        ),
      ),
    );

    const evidence = JSON.parse(printed);
    expect(evidence.packChangesRead).toBe(1);
    expect(evidence.skippedEvents).toBe(2);
    expect(evidence.handled[0].handledBy).toEqual([
      { source: 'reflect', targetKind: 'pack', target: 'typecheck', timestamp: '2026-12-09T10:00:00Z', person: 'carol' },
    ]);
  });

  it('reads each value by its column name, whatever order PostHog returns the columns in', async () => {
    const order = [...COLUMNS].reverse();
    const reorder = (row: unknown[]) => order.map((column) => row[COLUMNS.indexOf(column)]);
    const body = JSON.stringify({
      columns: order,
      results: [reorder(stopRow('alice')), reorder(stopRow('bob'))],
      hasMore: false,
    });

    const evidence = JSON.parse(await runProposals([], deps(respondWith(200, body))));

    expect(evidence.proposals).toHaveLength(1);
    expect(evidence.proposals[0]).toMatchObject({ rule: 'pre-push/typecheck', gate: 'push', people: ['alice', 'bob'] });
    expect(evidence.proposals[0].stops[0]).toMatchObject({ detail: 'typecheck', commit: 'abc1234' });
  });

  it.each([
    ['a non-2xx answer', respondWith(503, 'upstream unavailable'), 'PostHog answered 503'],
    ['a body that is not JSON', respondWith(200, '<html>'), 'not JSON'],
    ['a body without results', respondWith(200, JSON.stringify({ columns: COLUMNS })), 'no results'],
    ['a body missing a column', respondWith(200, JSON.stringify({ columns: ['event'], results: [] })), 'missing column'],
    ['more rows than one read returns', respondWith(200, posthogBody([], { hasMore: true })), 'more rows'],
    [
      'more than 10,000 rows',
      respondWith(200, posthogBody(Array.from({ length: 10_001 }, () => stopRow('alice')))),
      'more rows',
    ],
    ['a network error', failingFetch, 'ENOTFOUND'],
  ])('fails on %s instead of reporting an empty week', async (_label, fetch, message) => {
    const out = path.join(dir, 'evidence.json');

    await expect(runProposals(['--out', out], deps(fetch))).rejects.toThrow(message);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('fails without an API key, before any request', async () => {
    const calls: Call[] = [];

    await expect(
      runProposals([], { project: PROJECT, env: {}, fetch: respondWith(200, posthogBody([]), calls), now: () => NOW }),
    ).rejects.toThrow('POSTHOG_MARVEL_API_KEY');
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['telemetry off', null],
    ['no project to query', { key: 'phc_fake', host: 'https://in.invalid' }],
  ])('fails with %s, naming the settings, before any request', async (_label, project) => {
    const calls: Call[] = [];

    await expect(
      runProposals([], { ...deps(respondWith(200, posthogBody([]), calls)), project }),
    ).rejects.toThrow('telemetry.queryHost and telemetry.projectId');
    expect(calls).toHaveLength(0);
  });

  it('accepts exactly 10,000 rows, the most one read returns', async () => {
    const rows = Array.from({ length: 10_000 }, () => stopRow('alice'));

    const evidence = JSON.parse(await runProposals([], deps(respondWith(200, posthogBody(rows)))));

    expect(evidence.stopsRead).toBe(10_000);
  });

  it('rejects --out without a file path, before any request', async () => {
    const calls: Call[] = [];

    await expect(runProposals(['--out'], deps(respondWith(200, posthogBody([]), calls)))).rejects.toThrow(
      '--out needs a file path',
    );
    expect(calls).toHaveLength(0);
  });

  it('rejects an unknown argument', async () => {
    await expect(runProposals(['--days', '30'], deps(respondWith(200, posthogBody([]))))).rejects.toThrow(
      'Unknown argument: --days',
    );
  });
});
