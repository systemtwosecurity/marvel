/**
 * The MCP adapter, exercised through a real client over an in-memory transport.
 *
 * `lesson-search.spec.ts` covers ranking against fixture packs. What it cannot
 * reach is the transport mapping — and that mapping carries the one contract
 * this feature must not break: an unloadable corpus has to arrive as a tool
 * FAILURE, not as an ordinary empty result. `isError: false` there would let
 * "no lessons matched" read as "no rules apply", the worst outcome the tool can
 * produce.
 *
 * Driven through `Client` + `InMemoryTransport` rather than by calling the
 * handler directly: registration, the zod schema and the mapping are one
 * contract, and a test that reached past the server would still pass if the
 * tool were never registered.
 */

import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { lessonId } from '../lib/lesson-key';
import { setCwdHint } from '../lib/paths';
import { fakePostHog, type DeliveredEvent, type FakePostHog } from '../events/fake-posthog.testing';
import type { EmitDeps } from '../events/emit';
import type { GitReader } from '../events/context';
import { createMarvelMcpServer } from './server';
import { createMcpTelemetry, type McpTelemetry } from './telemetry';
import type { SearchResult } from './lesson-search';

const TOOL_NAME = 'marvel_search_lessons';

interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

const LESSON_SEARCH = {
  usage: 'you are planning a page: pass `surface_pattern` and `job`.',
  surfacePattern: { pattern: '^PAT-\\d{2,}$', description: 'The pattern' },
  job: { pattern: '^TASK-\\d{2,}$', description: 'The job' },
};

async function callTool(
  args: Record<string, unknown>,
  telemetry?: McpTelemetry,
): Promise<ToolCallResult> {
  const client = new Client({ name: 'spec', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    createMarvelMcpServer(telemetry, LESSON_SEARCH).connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return (await client.callTool({ name: TOOL_NAME, arguments: args })) as ToolCallResult;
  } finally {
    await client.close();
  }
}

const parse = (r: ToolCallResult): SearchResult => JSON.parse(r.content[0].text) as SearchResult;

describe('marvel MCP server', () => {
  afterEach(() => setCwdHint(undefined));

  async function definition(lessonSearch: typeof LESSON_SEARCH | null) {
    const client = new Client({ name: 'spec', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      createMarvelMcpServer(undefined, lessonSearch).connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const [tool] = (await client.listTools()).tools;
      return { description: tool.description ?? '', parameters: Object.keys(tool.inputSchema.properties ?? {}) };
    } finally {
      await client.close();
    }
  }

  it('offers the pattern and job filters, and says when to use them, only where the repository describes them', async () => {
    const plain = await definition(null);
    const filtered = await definition(LESSON_SEARCH);

    expect(plain.parameters).toEqual(['query', 'id', 'path', 'pack', 'detail', 'limit']);
    expect(plain.description).toContain('the file you last edited.\n\nPrefer several');
    expect(filtered.parameters).toEqual(['query', 'id', 'path', 'pack', 'surface_pattern', 'job', 'detail', 'limit']);
    expect(filtered.description).toContain(`the file you last edited;\n- ${LESSON_SEARCH.usage}\n\nPrefer several`);
  });

  it('registers exactly one tool, so the context cost stays one definition', async () => {
    const client = new Client({ name: 'spec', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      createMarvelMcpServer().connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([TOOL_NAME]);
    } finally {
      await client.close();
    }
  });

  it('reports an unloadable corpus as a tool error, not as an empty result', async () => {
    // A directory with no marvel/packs under it — the real failure the launcher
    // guards against by cd-ing to the repo root, reproduced through the real
    // loader rather than by stubbing it.
    setCwdHint(os.tmpdir());

    const result = await callTool({ query: 'retry backoff policy' });

    expect(result.isError).toBe(true);
    const payload = parse(result);
    expect(payload.corpusUnavailable).toBe(true);
    expect(payload.note).toContain('broken, not empty');
  });

  it('returns a genuine miss as a successful call, distinct from a broken corpus', async () => {
    const result = await callTool({ query: 'zzzznonexistenttopicqqq' });

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.corpusUnavailable).toBeUndefined();
    expect(payload.hits).toEqual([]);
    expect(payload.note).toContain('not that the topic is unconstrained');
  });

  // The `isError` mapping is three-branch, not two: `inconclusive` covers a
  // broken corpus, an unknown pack and a query with no searchable terms, and
  // only the first may fail the call — the other two are well-formed answers to
  // a malformed call, which the model should read and retry rather than see
  // fail. Pinning only the extremes left `isError: result.inconclusive === true`
  // green, and `isError` does not exist at the `rankLessons` layer, so this is
  // the only file that can constrain it.
  it.each([
    ['a query whose every token is dropped', { query: 'is this ok to do' }],
    ['an unknown pack filter', { query: 'pytest fixture scope', pack: 'testng' }],
  ])('returns %s as a successful call carrying inconclusive', async (_label, args) => {
    const result = await callTool(args);

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.inconclusive).toBe(true);
    expect(payload.corpusUnavailable).toBeUndefined();
  });

  it('serves the live corpus over the wire', async () => {
    const result = await callTool({ query: 'test assertion behavior', detail: 'full' });

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.hits.length).toBeGreaterThan(0);
    expect(payload.hits[0].actionable).toBeTruthy();
    expect(payload.hits[0].id).toContain('::');
  });

  it('fetches one lesson by id, with no query', async () => {
    const [found] = parse(await callTool({ query: 'test assertion behavior' })).hits;

    const result = await callTool({ id: lessonId(found.pack, found.title) });

    expect(result.isError).toBeFalsy();
    expect(parse(result).hits.map((hit) => hit.id)).toEqual([found.id]);
  });

  it('answers a call with neither a query nor an id as inconclusive', async () => {
    const result = await callTool({});

    expect(result.isError).toBeFalsy();
    expect(parse(result).inconclusive).toBe(true);
  });

  it('rejects an empty path rather than reporting appliesToPath on an unevaluated file', async () => {
    // Schema violations come back as an error RESULT, not a thrown rejection —
    // so the model reads the reason and can retry, which is the point of
    // rejecting `''` at the boundary instead of letting it reach the ranker.
    const result = await callTool({ query: 'test assertion behavior', path: '' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('path');
  });

  // Boundary hygiene on all three model-supplied strings. Deliberately not sold
  // as a bound on `matchGlob`'s cost — see the note on INPUT_LIMITS.
  it.each([
    ['query', { query: 'a'.repeat(5_000) }],
    ['path', { query: 'test assertion behavior', path: `${'a/'.repeat(5_000)}x.ts` }],
    ['pack', { query: 'test assertion behavior', pack: 'a'.repeat(5_000) }],
  ])('rejects an over-long %s at the schema', async (field, args) => {
    const result = await callTool(args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(field);
  });

  it('rejects an id over its limit at the schema, and looks up one at the limit', async () => {
    const atLimit = await callTool({ id: 'a'.repeat(300) });
    const overLimit = await callTool({ id: 'a'.repeat(301) });

    expect(atLimit.isError).toBeFalsy();
    expect(parse(atLimit).hits).toEqual([]);
    expect(overLimit.isError).toBe(true);
    expect(overLimit.content[0].text).toMatch(/\bid\b/);
    expect(overLimit.content[0].text).toContain('300');
  });
});

describe('marvel MCP server telemetry', () => {
  const FAKE_GITHUB_TOKEN = ['ghp', '_', 'a1B2c3D4'.repeat(5)].join('');
  const git: GitReader = (args) => {
    const query = args.join(' ');
    if (query === 'config --get github.user') return 'octo-cat';
    if (query === 'rev-parse HEAD') return '0123456789abcdef0123456789abcdef01234567';
    return null;
  };
  let posthog: FakePostHog;

  beforeEach(() => {
    posthog = fakePostHog();
  });
  afterEach(() => setCwdHint(undefined));

  function telemetryWith(overrides: Partial<EmitDeps> = {}): McpTelemetry {
    const { transport, project } = posthog;
    return createMcpTelemetry({}, { transport, project, env: {}, git, logPath: null, ...overrides });
  }

  const searches = (): DeliveredEvent[] => posthog.delivered.filter((e) => e.event === 'marvel_lesson_searched');

  it('records each search with its outcome, and the stop with the number of calls', async () => {
    const telemetry = telemetryWith();

    const found = parse(await callTool({ query: 'test assertion behavior' }, telemetry));
    await callTool({ id: 'ffffffff' }, telemetry);
    await callTool({ query: 'is this ok to do' }, telemetry);
    await callTool({ query: 'pytest fixture scope', pack: 'testng', path: 'src/a.spec.ts' }, telemetry);
    await telemetry.stopped('stdin_closed');

    const [hit, unknownId, noTerms, unknownPack] = searches().map((e) => e.properties);
    expect(found.hits.length).toBeGreaterThan(0);
    expect(hit).toMatchObject({
      mode: 'query',
      query: 'test assertion behavior',
      matched: found.matched,
      returned: found.returned,
      dropped: found.dropped,
      lesson_ids: found.hits.map((h) => lessonId(h.pack, h.title)),
      path_given: false,
      pack_given: false,
      author: 'octo-cat',
    });
    expect(hit).not.toHaveProperty('inconclusive_reason');
    expect(typeof hit.duration_ms).toBe('number');
    expect(unknownId).toMatchObject({ mode: 'id', inconclusive_reason: 'unknown_id', lesson_ids: [] });
    expect(unknownId).not.toHaveProperty('query');
    expect(noTerms).toMatchObject({ mode: 'query', inconclusive_reason: 'no_terms' });
    expect(unknownPack).toMatchObject({ inconclusive_reason: 'unknown_pack', pack_given: true, path_given: true });

    const stops = posthog.delivered.filter((e) => e.event === 'marvel_mcp_stopped');
    expect(stops.map((e) => e.properties)).toEqual([expect.objectContaining({ reason: 'stdin_closed', calls: 4 })]);
    const serverIds = new Set(posthog.delivered.map((e) => e.properties.server_id));
    expect(serverIds.size).toBe(1);
  });

  it.each([[{ surface_pattern: 'PAT-21' }], [{ job: 'TASK-31' }]])(
    'records a pattern or job filter with no query as surface mode, with no query (%p)',
    async (args) => {
      const telemetry = telemetryWith();

      await callTool(args, telemetry);
      await telemetry.stopped('stdin_closed');

      const [search] = searches();
      expect(search.properties).toMatchObject({ mode: 'surface' });
      expect(search.properties).not.toHaveProperty('query');
    },
  );

  it('records an unloadable corpus as corpus_unavailable', async () => {
    setCwdHint(os.tmpdir());
    const telemetry = telemetryWith();

    await callTool({ query: 'retry backoff policy' }, telemetry);
    await telemetry.stopped('sigint');

    expect(searches().map((e) => e.properties.inconclusive_reason)).toEqual(['corpus_unavailable']);
  });

  it('sends the query only after the secrets scrubber, and records the scrub', async () => {
    const telemetry = telemetryWith();

    await callTool({ query: `github token ${FAKE_GITHUB_TOKEN} rotation` }, telemetry);
    await telemetry.stopped('stdin_closed');

    const [search] = searches();
    expect(search.properties.query).not.toContain(FAKE_GITHUB_TOKEN);
    expect(search.properties.query).toContain('rotation');
    const scrubs = posthog.delivered.filter((e) => e.event === 'marvel_scrub');
    expect(scrubs.map((e) => e.properties)).toEqual([
      expect.objectContaining({ source: 'search', replacements: 1 }),
    ]);
  });

  it('sends nothing when MARVEL_TELEMETRY=0', async () => {
    const telemetry = telemetryWith({ env: { MARVEL_TELEMETRY: '0' } });

    telemetry.started(120);
    await callTool({ query: 'test assertion behavior' }, telemetry);
    await telemetry.stopped('stdin_closed');

    expect(posthog.requests()).toBe(0);
  });
});
