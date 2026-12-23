import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  _setEvalSessionFactory,
  EVAL_SESSION_CLOSE_WAIT_MS,
  shutdownEvalSession,
  warmupEvalSession,
} from './agent-evaluator';
import type { IEvalSession } from './eval-pipe-client';

jest.mock('../repo/engine-dir', () => ({ engineMarvelDir: () => process.env.MARVEL_ROOT ?? null }));

function fakeSession(whenClosed: () => Promise<void>): IEvalSession {
  let alive = false;
  return {
    start: async () => {
      alive = true;
      return 0;
    },
    evaluate: () => Promise.reject(new Error('not used')),
    close: () => {
      alive = false;
    },
    whenClosed,
    get isAlive() {
      return alive;
    },
    port: 0,
    totalCostUsd: 0,
    sessionId: '',
  };
}

describe('shutdownEvalSession', () => {
  let marvelRoot: string;
  let previousRoot: string | undefined;
  let previousFactory: ReturnType<typeof _setEvalSessionFactory>;

  beforeEach(() => {
    marvelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-shutdown-'));
    fs.mkdirSync(path.join(marvelRoot, 'packs'));
    fs.mkdirSync(path.join(marvelRoot, 'security'));
    fs.writeFileSync(
      path.join(marvelRoot, 'security', 'config.json'),
      JSON.stringify({ agent_evaluator: { enabled: true } }),
    );
    previousRoot = process.env.MARVEL_ROOT;
    process.env.MARVEL_ROOT = marvelRoot;
  });

  afterEach(() => {
    _setEvalSessionFactory(previousFactory);
    if (previousRoot === undefined) delete process.env.MARVEL_ROOT;
    else process.env.MARVEL_ROOT = previousRoot;
    fs.rmSync(marvelRoot, { recursive: true, force: true });
  });

  it('waits for the closed session to wind down', async () => {
    const closed = Promise.withResolvers<void>();
    previousFactory = _setEvalSessionFactory(() => fakeSession(() => closed.promise));
    warmupEvalSession();

    let finished = false;
    const shutdown = shutdownEvalSession().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(false);

    closed.resolve();
    await shutdown;
    expect(finished).toBe(true);
  });

  it('stops waiting at the close bound', async () => {
    previousFactory = _setEvalSessionFactory(() =>
      fakeSession(() => Promise.withResolvers<void>().promise),
    );
    warmupEvalSession();

    const startedAt = Date.now();
    await shutdownEvalSession();
    expect(Date.now() - startedAt).toBeLessThan(EVAL_SESSION_CLOSE_WAIT_MS + 300);
  });
});
