import { createHash } from 'crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { widenTo } from '../lib/mock-boundary.testing';
import { runEmit } from './command';
import { DETAIL_MAX_LENGTH, type StopProperties } from './contract';
import type { CommandRunner, GitReader } from './context';
import {
  emitCorrection,
  emitLessonInjections,
  recordLessonInjections,
  resolveSender,
  reviewDispositionUuid,
  SETTLE_TIMEOUT_MS,
  settleTelemetry,
  type EmitDeps,
  type LessonInjection,
} from './emit';
import { fakePostHog, type DeliveredEvent, type FakePostHog } from './fake-posthog.testing';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  return { ...actual, repoConfig: () => ({ ...actual.repoConfig(), bugfixAgentVariable: 'FIX_AGENT_DIR' }) };
});

function stopOf(payload: DeliveredEvent): StopProperties {
  if (payload.event !== 'marvel_stop') throw new Error(`not a stop: ${payload.event}`);
  return widenTo<StopProperties>()(payload.properties);
}

const FAKE_GITHUB_TOKEN = ['ghp', '_', 'a1B2c3D4'.repeat(5)].join('');
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const NOW = new Date('2026-12-08T10:00:00.000Z');

function fakeGit(
  config: { githubUser?: string; email?: string; commonDir?: string } = {},
): GitReader {
  return (args) => {
    const query = args.join(' ');
    if (query === 'config --get github.user') return config.githubUser ?? null;
    if (query === 'config --get user.email') return config.email ?? null;
    if (query === 'rev-parse --path-format=absolute --git-common-dir') {
      return config.commonDir ?? null;
    }
    if (query === 'rev-parse HEAD') return HEAD_SHA;
    return null;
  };
}

interface GhCall {
  command: string;
  args: string[];
  timeoutMs: number;
}

function fakeGh(answer: string | null): { run: CommandRunner; calls: GhCall[] } {
  const calls: GhCall[] = [];
  return {
    calls,
    run: (command, args, timeoutMs) => {
      calls.push({ command, args, timeoutMs });
      return answer;
    },
  };
}

function emailHashId(email: string): string {
  return `anon-${createHash('sha256').update(email).digest('hex').slice(0, 12)}`;
}

const STOP_ARGS = ['stop', '--rule', 'pre-push/typecheck', '--gate', 'push', '--resolution', 'refused'];

/**
 * Moves the fake clock until every client's queue has been sent. Clients outlive a test, so a send left waiting on a
 * fake timer would hold up every later test's settle. A fixed advance is not enough: each retry is scheduled only
 * after real asynchronous work (the gzip), which may land after a single advance has finished.
 */
async function drainUnderFakeTimers(): Promise<void> {
  for (;;) {
    const settled = settleTelemetry();
    await jest.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
    if (await settled) return;
  }
}

describe('runEmit', () => {
  let logDir: string;
  let logPath: string;
  let posthog: FakePostHog;
  let sent: DeliveredEvent[];

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'marvel-emit-'));
    logPath = join(logDir, 'marvel', 'emit.log');
    posthog = fakePostHog();
    sent = posthog.delivered;
  });

  afterEach(() => {
    jest.useRealTimers();
    rmSync(logDir, { recursive: true, force: true });
  });

  function deps(overrides: Partial<EmitDeps> = {}): EmitDeps {
    const { transport, project } = posthog;
    return { transport, project, env: {}, git: fakeGit(), logPath, now: () => NOW, ...overrides };
  }

  async function emit(args: string[], emitDeps: EmitDeps = deps()): Promise<void> {
    runEmit(args, emitDeps);
    await settleTelemetry();
  }

  function logLines(): string[] {
    return existsSync(logPath) ? readFileSync(logPath, 'utf8').trimEnd().split('\n') : [];
  }

  it('sends nothing, looks nothing up and still settles when the repository names no telemetry project', async () => {
    const git = jest.fn(fakeGit());
    const run = jest.fn();
    const off = deps({ project: null, git, run });

    await emit(STOP_ARGS, off);
    emitCorrection({ text: 'use the service instead' }, off);
    recordLessonInjections([{ lessonId: 'aaaaaaaa', pack: 'testing', trigger: 'path' }], off);

    await expect(settleTelemetry()).resolves.toBe(true);
    expect(resolveSender(off)).toBeUndefined();
    expect(posthog.requests()).toBe(0);
    expect(git).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(logLines()).toEqual([]);
  });

  it('sends to the project it is given, with its key', async () => {
    const calls: { url: string; body: string }[] = [];
    const transport: EmitDeps['transport'] = async (url, options) => {
      const bytes = Buffer.from(await new Response(options.body).arrayBuffer());
      calls.push({ url, body: (bytes[0] === 0x1f ? gunzipSync(bytes) : bytes).toString('utf8') });
      return { status: 200, text: () => Promise.resolve(''), json: () => Promise.resolve({}) };
    };

    await emit(STOP_ARGS, deps({ transport, project: { key: 'phc_other', host: 'https://events.example' } }));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/^https:\/\/events\.example\//);
    expect(calls[0].body).toContain('"phc_other"');
  });

  it('sends to the new project once the settings name another one', async () => {
    const urls: string[] = [];
    const transport: EmitDeps['transport'] = (url) => {
      urls.push(new URL(url).host);
      return Promise.resolve({ status: 200, text: () => Promise.resolve(''), json: () => Promise.resolve({}) });
    };

    await emit(STOP_ARGS, deps({ transport, project: { key: 'phc_one', host: 'https://one.example' } }));
    await emit(STOP_ARGS, deps({ transport, project: { key: 'phc_two', host: 'https://two.example' } }));

    expect(urls).toEqual(['one.example', 'two.example']);
  });

  it('posts the full stop event in the capture payload shape', async () => {
    await emit(
      [...STOP_ARGS, '--detail', 'web, api', '--commit', 'fedcba9876543210fedc'],
      deps({ env: { CLAUDECODE: '1' }, git: fakeGit({ githubUser: 'octo-cat' }) }),
    );

    expect(sent).toEqual([
      {
        event: 'marvel_stop',
        distinct_id: 'octo-cat',
        timestamp: '2026-12-08T10:00:00.000Z',
        properties: {
          rule: 'pre-push/typecheck',
          gate: 'push',
          resolution: 'refused',
          detail: 'web, api',
          author: 'octo-cat',
          author_known: true,
          agent: 'claude-code',
          repo_commit: 'fedcba987654',
          schema_version: 1,
          $geoip_disable: true,
        },
      },
    ]);
    expect(logLines()).toEqual([
      '2026-12-08T10:00:00.000Z marvel_stop rule=pre-push/typecheck sent',
    ]);
  });

  it('defaults the commit to the checked-out one', async () => {
    await emit(STOP_ARGS, deps());

    expect(sent[0].properties).toEqual({
      rule: 'pre-push/typecheck',
      gate: 'push',
      resolution: 'refused',
      author_known: false,
      agent: 'none',
      repo_commit: '0123456789ab',
      schema_version: 1,
      $geoip_disable: true,
    });
    expect(sent[0].distinct_id).toBe('unknown-developer');
  });

  it('replaces a token in the detail and records how many were replaced', async () => {
    await emit([...STOP_ARGS, '--detail', `push failed with ${FAKE_GITHUB_TOKEN} in the URL`], deps());

    expect(stopOf(sent[0]).detail).toBe('push failed with [REDACTED_GH_TOKEN] in the URL');
    expect(stopOf(sent[0]).scrub_replacements).toBe(1);
    expect(JSON.stringify(sent)).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it('scrubs before it cuts, so a token that straddles the limit leaves no fragment', async () => {
    const lead = 'x'.repeat(DETAIL_MAX_LENGTH - 10);

    await emit([...STOP_ARGS, '--detail', `${lead} ${FAKE_GITHUB_TOKEN} ${'y'.repeat(600)}`], deps());

    const detail = stopOf(sent[0]).detail ?? '';
    expect(detail).toHaveLength(DETAIL_MAX_LENGTH);
    expect(detail).toBe(`${lead} [REDACTED`);
    expect(stopOf(sent[0]).scrub_replacements).toBe(1);
  });

  describe('who the event is from', () => {
    const EVERY_SOURCE = {
      githubUser: 'from-config',
      email: '12345+from-noreply@users.noreply.github.com',
    };
    let commonDir: string;
    let cachePath: string;

    beforeEach(() => {
      commonDir = join(logDir, 'common');
      cachePath = join(commonDir, 'marvel', 'github-login');
    });

    function writeCache(login: string): void {
      mkdirSync(join(commonDir, 'marvel'), { recursive: true });
      writeFileSync(cachePath, `${login}\n`);
    }

    function setAgeInHours(path: string, hours: number): void {
      const modified = new Date(Date.now() - hours * 60 * 60 * 1000);
      utimesSync(path, modified, modified);
    }

    function expectNamed(login: string): void {
      expect(sent).toHaveLength(1);
      expect(sent[0].distinct_id).toBe(login);
      expect(sent[0].properties.author).toBe(login);
      expect(sent[0].properties.author_known).toBe(true);
      expect(JSON.stringify(sent)).not.toContain('@');
    }

    function expectUnnamed(distinctId: string): void {
      expect(sent).toHaveLength(1);
      expect(sent[0].distinct_id).toBe(distinctId);
      expect(sent[0].properties).not.toHaveProperty('author');
      expect(sent[0].properties.author_known).toBe(false);
      expect(JSON.stringify(sent)).not.toContain('@');
    }

    it('uses the CI actor first in GitHub Actions, without asking gh', async () => {
      writeCache('from-cache');
      const gh = fakeGh('from-gh');

      await emit(
        STOP_ARGS,
        deps({
          env: { GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'ci-actor' },
          git: fakeGit({ ...EVERY_SOURCE, commonDir }),
          run: gh.run,
        }),
      );

      expectNamed('ci-actor');
      expect(gh.calls).toEqual([]);
    });

    it('prefers MARVEL_AUTHOR to the CI actor in GitHub Actions', async () => {
      await emit(
        STOP_ARGS,
        deps({ env: { GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'ci-actor', MARVEL_AUTHOR: 'pr-author' } }),
      );

      expectNamed('pr-author');
    });

    it('falls back to the CI actor when MARVEL_AUTHOR is not a login', async () => {
      await emit(
        STOP_ARGS,
        deps({ env: { GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'ci-actor', MARVEL_AUTHOR: 'not a login' } }),
      );

      expectNamed('ci-actor');
    });

    it("names a bot that opened the pull request, not the person whose push ran its CI", async () => {
      await emit(
        STOP_ARGS,
        deps({ env: { GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'ci-actor', MARVEL_AUTHOR: 'deps-bot[bot]' } }),
      );

      expectNamed('deps-bot[bot]');
    });

    it('ignores MARVEL_AUTHOR outside GitHub Actions', async () => {
      await emit(STOP_ARGS, deps({ env: { MARVEL_AUTHOR: 'pr-author' } }));

      expectUnnamed('unknown-developer');
    });

    it('ignores GITHUB_ACTOR outside GitHub Actions', async () => {
      await emit(STOP_ARGS, deps({ env: { GITHUB_ACTOR: 'ci-actor' } }));

      expectUnnamed('unknown-developer');
    });

    it('never asks gh in GitHub Actions, even when the actor is not a login', async () => {
      const gh = fakeGh('from-gh');

      await emit(
        STOP_ARGS,
        deps({ env: { GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'not a login' }, run: gh.run }),
      );

      expectUnnamed('unknown-developer');
      expect(gh.calls).toEqual([]);
    });

    it('uses github.user before a cached login, the email and gh', async () => {
      writeCache('from-cache');
      const gh = fakeGh('from-gh');

      await emit(STOP_ARGS, deps({ git: fakeGit({ ...EVERY_SOURCE, commonDir }), run: gh.run }));

      expectNamed('from-config');
      expect(gh.calls).toEqual([]);
    });

    it('uses the cached login when github.user is unset, before the email and gh', async () => {
      writeCache('from-cache');
      setAgeInHours(cachePath, 30 * 24 - 1);
      const gh = fakeGh('from-gh');

      await emit(
        STOP_ARGS,
        deps({ git: fakeGit({ email: EVERY_SOURCE.email, commonDir }), run: gh.run }),
      );

      expectNamed('from-cache');
      expect(gh.calls).toEqual([]);
    });

    it('resolves again and rewrites a cached login older than 30 days', async () => {
      writeCache('from-cache');
      setAgeInHours(cachePath, 30 * 24 + 1);
      const gh = fakeGh('from-gh');

      await emit(
        STOP_ARGS,
        deps({ git: fakeGit({ email: 'dev@example.com', commonDir }), run: gh.run }),
      );

      expectNamed('from-gh');
      expect(readFileSync(cachePath, 'utf8')).toBe('from-gh\n');
      expect(Date.now() - statSync(cachePath).mtimeMs).toBeLessThan(60_000);
    });

    it.each([
      ['12345+From-Noreply@users.noreply.github.com'],
      ['from-noreply@users.noreply.github.com'],
    ])('uses the noreply address %s when github.user is unset, before gh', async (email) => {
      const gh = fakeGh('from-gh');

      await emit(STOP_ARGS, deps({ git: fakeGit({ email, commonDir }), run: gh.run }));

      expectNamed('from-noreply');
      expect(gh.calls).toEqual([]);
    });

    it('asks gh last, within two seconds, and caches the login it returns', async () => {
      const gh = fakeGh('from-gh');
      const git = fakeGit({ email: 'dev@example.com', commonDir });

      await emit(STOP_ARGS, deps({ git, run: gh.run }));

      expectNamed('from-gh');
      expect(gh.calls).toEqual([
        { command: 'gh', args: ['api', 'user', '--jq', '.login'], timeoutMs: 2000 },
      ]);
      expect(readFileSync(cachePath, 'utf8')).toBe('from-gh\n');

      sent.length = 0;
      await emit(STOP_ARGS, deps({ git, run: gh.run }));

      expectNamed('from-gh');
      expect(gh.calls).toHaveLength(1);
    });

    it.each([
      ['fails, times out or is missing', null],
      ['answers with something that is not a login', '{"message":"Bad credentials"}'],
    ])(
      'falls back to the email hash, caches no login and marks the miss when gh %s',
      async (_case, answer) => {
        const gh = fakeGh(answer);

        await emit(
          STOP_ARGS,
          deps({ git: fakeGit({ email: 'dev@example.com', commonDir }), run: gh.run }),
        );

        expectUnnamed(emailHashId('dev@example.com'));
        expect(gh.calls).toHaveLength(1);
        expect(existsSync(cachePath)).toBe(false);
        expect(existsSync(`${cachePath}.none`)).toBe(true);
        expect(logLines()).toEqual([
          '2026-12-08T10:00:00.000Z marvel_stop rule=pre-push/typecheck sent',
        ]);
      },
    );

    it('does not ask gh again within 24 hours of a miss', async () => {
      const gh = fakeGh(null);
      const git = fakeGit({ email: 'dev@example.com', commonDir });
      await emit(STOP_ARGS, deps({ git, run: gh.run }));
      setAgeInHours(`${cachePath}.none`, 23);
      const working = fakeGh('from-gh');
      sent.length = 0;

      await emit(STOP_ARGS, deps({ git, run: working.run }));

      expectUnnamed(emailHashId('dev@example.com'));
      expect(working.calls).toEqual([]);
    });

    it('asks gh again once a miss is 24 hours old, and a success removes the marker', async () => {
      const gh = fakeGh(null);
      const git = fakeGit({ email: 'dev@example.com', commonDir });
      await emit(STOP_ARGS, deps({ git, run: gh.run }));
      setAgeInHours(`${cachePath}.none`, 25);
      const working = fakeGh('from-gh');
      sent.length = 0;

      await emit(STOP_ARGS, deps({ git, run: working.run }));

      expectNamed('from-gh');
      expect(working.calls).toHaveLength(1);
      expect(existsSync(`${cachePath}.none`)).toBe(false);
      expect(readFileSync(cachePath, 'utf8')).toBe('from-gh\n');
    });

    it('gives one person one id and two people two ids, whatever the case or spacing', async () => {
      for (const email of ['dev@example.com', '  Dev@Example.COM ', 'other@example.com']) {
        await emit(STOP_ARGS, deps({ git: fakeGit({ email }) }));
      }

      const ids = sent.map((payload) => payload.distinct_id);
      expect(ids[0]).toBe(emailHashId('dev@example.com'));
      expect(ids[0]).toMatch(/^anon-[0-9a-f]{12}$/);
      expect(ids[1]).toBe(ids[0]);
      expect(ids[2]).toBe(emailHashId('other@example.com'));
      expect(ids[2]).not.toBe(ids[0]);
      expect(JSON.stringify(sent)).not.toContain('@');
      expect(JSON.stringify(sent).toLowerCase()).not.toContain('example.com');
    });

    it('ignores a github.user value that is an email address', async () => {
      await emit(STOP_ARGS, deps({ git: fakeGit({ githubUser: 'dev@example.com' }) }));

      expectUnnamed('unknown-developer');
    });

    it('asks gh nothing under a test runner unless a runner is injected', async () => {
      await emit(
        STOP_ARGS,
        deps({
          env: { JEST_WORKER_ID: '1' },
          git: fakeGit({ email: 'dev@example.com', commonDir }),
        }),
      );

      expectUnnamed(emailHashId('dev@example.com'));
      expect(existsSync(cachePath)).toBe(false);
    });
  });

  it.each([
    [{ FIX_AGENT_DIR: '/fix/agent', CLAUDECODE: '1' }, 'bugfix-agent'],
    [{ CODEX_THREAD_ID: 'thread-1' }, 'codex'],
    [{ MARVEL_MCP_CLIENT: 'codex' }, 'codex'],
  ])('reports the agent for %p as %s', async (env, agent) => {
    await emit(STOP_ARGS, deps({ env }));

    expect(sent[0].properties.agent).toBe(agent);
  });

  it('logs a failed batch, without its contents, when PostHog refuses it', async () => {
    posthog = fakePostHog(400);

    await expect(emit(STOP_ARGS, deps({ transport: posthog.transport }))).resolves.toBeUndefined();

    expect(logLines()).toEqual([expect.stringMatching(/^2026-12-08T10:00:00\.000Z batch failed .*400/)]);
  });

  it('stops waiting for a PostHog that does not answer, after a bounded time', async () => {
    jest.useFakeTimers();
    const slow = fakePostHog();
    const transport: typeof slow.transport = (url, options) =>
      new Promise((resolve) => setTimeout(() => resolve(slow.transport(url, options)), 9000));
    let settled = false;
    const pending = emit(STOP_ARGS, deps({ transport })).then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(3000);
    await pending;
    expect(settled).toBe(true);

    await drainUnderFakeTimers();
  });

  it('reports a settled queue once PostHog accepts every event', async () => {
    // The clock never moves, so the settle bound cannot win however long the flush takes on a loaded machine.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    runEmit(STOP_ARGS, deps());

    await expect(settleTelemetry()).resolves.toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('reports an unsettled queue when PostHog refuses the batch', async () => {
    posthog = fakePostHog(400);
    runEmit(STOP_ARGS, deps({ transport: posthog.transport }));

    await expect(settleTelemetry()).resolves.toBe(false);
  });

  it('reports an unsettled queue when PostHog does not answer before the wait ends', async () => {
    jest.useFakeTimers();
    const slow = fakePostHog();
    const transport: typeof slow.transport = (url, options) =>
      new Promise((resolve) => setTimeout(() => resolve(slow.transport(url, options)), 9000));
    runEmit(STOP_ARGS, deps({ transport }));

    const settled = settleTelemetry();
    await jest.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);

    await expect(settled).resolves.toBe(false);
    expect(logLines()).toEqual([
      '2026-12-08T10:00:00.000Z settle timed out after 3000 ms with events still queued',
    ]);
    await drainUnderFakeTimers();
  });

  it('sends the events of one burst in one request', async () => {
    runEmit(STOP_ARGS, deps());
    runEmit(STOP_ARGS, deps());
    runEmit(STOP_ARGS, deps());
    await settleTelemetry();

    expect(sent).toHaveLength(3);
    expect(posthog.requests()).toBe(1);
  });

  it('drops an event that breaks the contract, logging why, without sending', async () => {
    await emit(['stop', '--rule', 'pre-push/typecheck', '--gate', 'merge'], deps());

    expect(sent).toEqual([]);
    expect(logLines()).toEqual([
      '2026-12-08T10:00:00.000Z event dropped invalid: gate must be one of push, ci; resolution must be one of refused, skipped, reported',
    ]);
  });

  it.each(['0', 'off'])('sends nothing and logs nothing when MARVEL_TELEMETRY is %s', async (value) => {
    await emit(STOP_ARGS, deps({ env: { MARVEL_TELEMETRY: value } }));

    expect(sent).toEqual([]);
    expect(logLines()).toEqual([]);
  });

  it('sends nothing under a test runner when no transport is injected', async () => {
    const realFetch = globalThis.fetch;
    const fetchCalls: unknown[] = [];
    globalThis.fetch = ((...args: unknown[]) => {
      fetchCalls.push(args);
      return Promise.reject(new Error('a test reached the network'));
    });
    try {
      await emit(STOP_ARGS, deps({ transport: undefined, env: { JEST_WORKER_ID: '1' } }));
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(fetchCalls).toEqual([]);
    expect(logLines()).toEqual([]);
  });

  it('starts the log again once it has passed its size limit', async () => {
    await emit(STOP_ARGS, deps());
    writeFileSync(logPath, 'x'.repeat(256 * 1024 + 1));

    await emit(STOP_ARGS, deps());

    expect(logLines()).toEqual([
      '2026-12-08T10:00:00.000Z marvel_stop rule=pre-push/typecheck sent',
    ]);
  });

  describe('lesson injections', () => {
    const injections: LessonInjection[] = [
      { lessonId: '0a1b2c3d', pack: 'claude-code', trigger: 'command' },
      { lessonId: 'deadbeef', pack: 'testing', trigger: 'failure' },
    ];

    it('posts one event per lesson with its id, pack and trigger kind, and nothing else', async () => {
      emitLessonInjections(
        injections,
        deps({ env: { CLAUDECODE: '1' }, git: fakeGit({ githubUser: 'octo-cat' }) }),
      );
      await settleTelemetry();

      expect(sent).toEqual(
        injections.map(({ lessonId, pack, trigger }) => ({
          event: 'marvel_lesson_injected',
          distinct_id: 'octo-cat',
          timestamp: '2026-12-08T10:00:00.000Z',
          properties: {
            lesson_id: lessonId,
            pack,
            trigger,
            author: 'octo-cat',
            author_known: true,
            agent: 'claude-code',
            repo_commit: HEAD_SHA.slice(0, 12),
            schema_version: 1,
            $geoip_disable: true,
          },
        })),
      );
      expect(logLines()).toEqual([
        '2026-12-08T10:00:00.000Z marvel_lesson_injected lesson=0a1b2c3d trigger=command sent',
        '2026-12-08T10:00:00.000Z marvel_lesson_injected lesson=deadbeef trigger=failure sent',
      ]);
    });

    it.each(['0', 'off'])('sends nothing when MARVEL_TELEMETRY is %s', async (setting) => {
      emitLessonInjections(injections, deps({ env: { MARVEL_TELEMETRY: setting } }));
      recordLessonInjections(injections, deps({ env: { MARVEL_TELEMETRY: setting } }));
      await settleTelemetry();

      expect(sent).toEqual([]);
    });

    it('drops an injection whose lesson id is not an id, so no title can ride in its place', async () => {
      emitLessonInjections(
        [{ lessonId: 'Name every loop variable', pack: 'claude-code', trigger: 'command' }],
        deps(),
      );

      expect(sent).toEqual([]);
      expect(logLines()).toEqual([
        '2026-12-08T10:00:00.000Z event dropped invalid: lesson_id must be a lesson id',
      ]);
    });

    it('records after the caller has moved on, and settles once every record is sent', async () => {
      recordLessonInjections(injections, deps());

      expect(sent).toEqual([]);
      await settleTelemetry();
      expect(sent.map((payload) => payload.event)).toEqual([
        'marvel_lesson_injected',
        'marvel_lesson_injected',
      ]);
    });
  });

  describe('a pack change', () => {
    const PACK_CHANGE_ARGS = ['pack-change', '--source', 'reflect', '--kind', 'pack', '--name', 'testing'];

    it('posts which pack was changed and by which skill, and nothing else', async () => {
      await emit(
        PACK_CHANGE_ARGS,
        deps({ env: { CLAUDECODE: '1' }, git: fakeGit({ githubUser: 'octo-cat' }) }),
      );

      expect(sent).toEqual([
        {
          event: 'marvel_pack_changed',
          distinct_id: 'octo-cat',
          timestamp: '2026-12-08T10:00:00.000Z',
          properties: {
            source: 'reflect',
            target_kind: 'pack',
            target: 'testing',
            author: 'octo-cat',
            author_known: true,
            agent: 'claude-code',
            repo_commit: HEAD_SHA.slice(0, 12),
            schema_version: 1,
            $geoip_disable: true,
          },
        },
      ]);
      expect(logLines()).toEqual([
        '2026-12-08T10:00:00.000Z marvel_pack_changed source=reflect pack=testing sent',
      ]);
    });

    it('sends the stop rule the change answers, when it names one', async () => {
      await emit([...PACK_CHANGE_ARGS, '--rule', 'pre-push/typecheck'], deps());

      expect(sent.map(({ properties }) => properties.rule)).toEqual(['pre-push/typecheck']);
      expect(logLines()).toEqual([
        '2026-12-08T10:00:00.000Z marvel_pack_changed source=reflect pack=testing rule=pre-push/typecheck sent',
      ]);
    });

    it('drops a change whose rule is not a rule id, logging why, without sending', async () => {
      await emit([...PACK_CHANGE_ARGS, '--rule', 'fix the typecheck stop'], deps());

      expect(sent).toEqual([]);
      expect(logLines()).toEqual(['2026-12-08T10:00:00.000Z event dropped invalid: rule must be a machine id']);
    });

    it('drops a change that names no pack or skill, logging why, without sending', async () => {
      await emit(['pack-change', '--source', 'teach', '--kind', 'skill'], deps());

      expect(sent).toEqual([]);
      expect(logLines()).toEqual([
        '2026-12-08T10:00:00.000Z event dropped invalid: target must be a pack or skill name',
      ]);
    });

    it('sends nothing when MARVEL_TELEMETRY is 0', async () => {
      await emit(PACK_CHANGE_ARGS, deps({ env: { MARVEL_TELEMETRY: '0' } }));

      expect(sent).toEqual([]);
    });
  });
});

describe('reviewDispositionUuid', () => {
  it('is a version 5, RFC 4122 variant uuid', () => {
    expect(reviewDispositionUuid('acme/widgets', 101)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('gives the same reply in a repository named with different letter case the same uuid', () => {
    expect(reviewDispositionUuid('Acme/Widgets', 101)).toBe(reviewDispositionUuid('acme/widgets', 101));
  });

  it('gives the same reply id in another repository a different uuid', () => {
    expect(reviewDispositionUuid('acme/gadgets', 101)).not.toBe(reviewDispositionUuid('acme/widgets', 101));
  });
});
