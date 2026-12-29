/**
 * EvalPipeClient unit tests.
 *
 * Verifies the NDJSON framing contract between the daemon and a long-lived
 * `claude -p --input-format stream-json` subprocess WITHOUT actually
 * spawning the CLI. The spawn function is replaced via `_setSpawnImpl`
 * with a fake that exposes stdout/stderr emitters and a writable stdin
 * stream we can inspect.
 *
 * What the suite covers:
 *   - One user-message line is written per evaluate() (canonical
 *     {type:"user",message:{role,content}} envelope).
 *   - structured_output in the result envelope is preferred over text.
 *   - Falls back to parsing JSON from `result` text when structured_output
 *     missing (the common case until --json-schema is wired through).
 *   - `is_error: true` rejects the in-flight evaluation.
 *   - Buffer accumulates partial chunks and dispatches once a `\n` arrives.
 *   - close() kills the child and rejects pending evaluations.
 *   - Multi-turn: a second evaluate() after a result reuses the same
 *     subprocess (no respawn), which is what keeps the prompt cache warm.
 */

import { EventEmitter } from 'events';
import { Writable } from 'stream';
import { EvalPipeClient, _setSpawnImpl, type SpawnFn } from './eval-pipe-client';
import type { AgentSecurityDecision } from './evaluation-schemas';
import { widenTo } from './mock-boundary.testing';

interface FakeProc extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: Writable & { writes: string[] };
  kill: jest.Mock;
}

function makeFakeProc(): FakeProc {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const writes: string[] = [];
  const stdin = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      cb();
    },
  }) as Writable & { writes: string[] };
  stdin.writes = writes;

  const proc = new EventEmitter() as FakeProc;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.stdin = stdin;
  proc.kill = jest.fn();
  return proc;
}

function makeClient() {
  return new EvalPipeClient({
    model: 'haiku',
    systemPrompt: 'TEST SYSTEM PROMPT',
    idleTimeoutMs: 60_000,
  });
}

const FULL_DECISION: AgentSecurityDecision = {
  decision: 'allow',
  reasoning: 'safe read-only',
  confidence: 0.95,
  investigated: [],
};

describe('EvalPipeClient', () => {
  let originalSpawn: SpawnFn;
  let fake: FakeProc;

  beforeEach(() => {
    fake = makeFakeProc();
    const stub: SpawnFn = () => widenTo<ReturnType<SpawnFn>>()(fake);
    originalSpawn = _setSpawnImpl(stub);
  });

  afterEach(() => {
    _setSpawnImpl(originalSpawn);
  });

  it('writes exactly one canonical user-message envelope per evaluate()', async () => {
    const client = makeClient();
    await client.start();

    const promise = client.evaluate('eval me', {}, 1000);

    // Drain the microtask queue so the stream-json line is enqueued.
    await Promise.resolve();
    await Promise.resolve();

    expect(fake.stdin.writes).toHaveLength(1);
    const written = fake.stdin.writes[0];
    expect(written.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(written.trim()) as Record<string, unknown>;
    expect(parsed).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'eval me' }],
      },
    });

    // Resolve the in-flight eval so the test doesn't leak a pending promise.
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          structured_output: FULL_DECISION,
          total_cost_usd: 0.001,
          num_turns: 1,
        }) + '\n',
      ),
    );
    await promise;
  });

  it('prefers structured_output over result text', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          structured_output: FULL_DECISION,
          // result text contains a contradictory shape — must be ignored.
          result: '{"decision":"deny","reason":"never"}',
          total_cost_usd: 0,
          num_turns: 1,
        }) + '\n',
      ),
    );
    const r = await promise;
    expect(r.decision.decision).toBe('allow');
    expect(r.decision.reasoning).toBe('safe read-only');
  });

  it('falls back to parsing JSON from result text when structured_output is missing', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          result: '{"decision":"deny","reason":"dangerous"}',
          total_cost_usd: 0,
          num_turns: 1,
        }) + '\n',
      ),
    );
    const r = await promise;
    expect(r.decision.decision).toBe('deny');
    expect(r.decision.reasoning).toBe('dangerous');
    // Default confidence when omitted: 1, so the agent-evaluator's
    // low-confidence-deny→ask asymmetry doesn't wrongly downgrade it.
    expect(r.decision.confidence).toBe(1);
  });

  it('rejects when result envelope has is_error: true', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          is_error: true,
          subtype: 'error_max_turns',
          result: 'max turns exceeded',
        }) + '\n',
      ),
    );
    await expect(promise).rejects.toThrow(/CLI returned error result/);
  });

  it('buffers partial chunks until a newline arrives', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();

    const result = JSON.stringify({
      type: 'result',
      structured_output: FULL_DECISION,
    });
    // Split mid-message; only the second chunk includes the terminating
    // newline. The handler must NOT dispatch on the first chunk.
    fake.stdout.emit('data', Buffer.from(result.slice(0, 30)));
    // Promise should not have resolved yet.
    let resolvedEarly = false;
    const observed = promise.then(
      () => (resolvedEarly = true),
      () => (resolvedEarly = true),
    );
    await Promise.resolve();
    expect(resolvedEarly).toBe(false);

    fake.stdout.emit('data', Buffer.from(result.slice(30) + '\n'));
    await promise;
    await observed;
  });

  it('close() kills the child and rejects in-flight evaluation', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();
    client.close();
    await expect(promise).rejects.toThrow(/Session closing/);
    expect(fake.kill).toHaveBeenCalledWith('SIGTERM');
    expect(client.isAlive).toBe(false);
  });

  it('reuses the same subprocess across multiple evaluate() calls', async () => {
    const client = makeClient();
    await client.start();

    // First eval
    const p1 = client.evaluate('first', {}, 1000);
    await Promise.resolve();
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          structured_output: FULL_DECISION,
          total_cost_usd: 0.001,
          num_turns: 1,
        }) + '\n',
      ),
    );
    await p1;

    // Second eval — same fake proc, second write line.
    const p2 = client.evaluate('second', {}, 1000);
    await Promise.resolve();
    expect(fake.stdin.writes).toHaveLength(2);
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'result',
          structured_output: { ...FULL_DECISION, decision: 'deny' },
          // Cumulative numbers from the CLI; the client subtracts the prev
          // values so each result reports per-call deltas.
          total_cost_usd: 0.003,
          num_turns: 2,
        }) + '\n',
      ),
    );
    const r2 = await p2;
    expect(r2.decision.decision).toBe('deny');
    expect(r2.costUsd).toBeCloseTo(0.002); // 0.003 cumulative - 0.001 prev
    expect(r2.numTurns).toBe(1); // 2 cumulative - 1 prev
    // Critically: the kill mock has NOT been called between turns.
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('captures session_id from the system/init envelope', async () => {
    const client = makeClient();
    await client.start();
    fake.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: 'abc-123',
        }) + '\n',
      ),
    );
    expect(client.sessionId).toBe('abc-123');
  });

  it('rejects in-flight evaluations when the subprocess exits', async () => {
    const client = makeClient();
    await client.start();
    const promise = client.evaluate('c', {}, 1000);
    await Promise.resolve();
    (fake as EventEmitter).emit('exit', 1, null);
    await expect(promise).rejects.toThrow(/CLI exited/);
    expect(client.isAlive).toBe(false);
  });

  it('kills the session on timeout so a late result cannot answer the next evaluate()', async () => {
    const client = makeClient();
    await client.start();
    const first = client.evaluate('command A', {}, 5);
    await expect(first).rejects.toThrow(/Evaluation timeout after 5ms/);

    expect(client.isAlive).toBe(false);
    expect(fake.kill).toHaveBeenCalledWith('SIGTERM');
    await expect(client.evaluate('command B', {}, 1000)).rejects.toThrow(/Pipe session not alive/);
  });
});
