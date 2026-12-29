/**
 * llm-race-gate unit tests.
 *
 * The test seam in permission-request.spec.ts replaces the whole evaluator, so
 * it covers neither the parser nor the budget enforcement.
 *
 * Strategy:
 *   - parseClaudePResponse is exported and tested directly across the
 *     full input matrix (bare JSON, code-fenced, prose, multi-decision,
 *     missing wrapper, invalid enum, malformed wrapper).
 *   - Budget test mocks `node:child_process.spawn` so we can synthesize a
 *     subprocess that stays alive longer than the budget; the wrapper
 *     should kill it and return null within the budget window.
 */

import { EventEmitter } from 'events';
import { spawn } from 'node:child_process';
import {
  evaluateBashCommandClaudeP,
  parseClaudePResponse,
} from './llm-race-gate';
import { widenTo } from './mock-boundary.testing';

jest.mock('node:child_process');
const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;

/**
 * Minimal `ChildProcess`-shaped stub: stdout/stderr emitters, kill mock,
 * close-on-demand. Enough for the small surface llm-race-gate uses.
 */
function makeFakeProc() {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: jest.Mock;
  };
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = jest.fn();
  return proc;
}

describe('parseClaudePResponse', () => {
  it('parses a bare wrapper with one-line JSON result', () => {
    const stdout = JSON.stringify({
      result: '{"decision":"allow","reason":"safe read-only"}',
    });
    expect(parseClaudePResponse(stdout)).toEqual({
      decision: 'allow',
      reason: 'safe read-only',
    });
  });

  it('parses each valid decision enum (allow/deny/ask)', () => {
    for (const decision of ['allow', 'deny', 'ask'] as const) {
      const stdout = JSON.stringify({
        result: `{"decision":"${decision}","reason":"x"}`,
      });
      const out = parseClaudePResponse(stdout);
      expect(out?.decision).toBe(decision);
    }
  });

  it("falls back to empty reason when wrapper omits 'reason'", () => {
    const stdout = JSON.stringify({ result: '{"decision":"allow"}' });
    expect(parseClaudePResponse(stdout)).toEqual({
      decision: 'allow',
      reason: '',
    });
  });

  it('extracts the decision JSON when wrapped in code fences', () => {
    const result =
      '```json\n{"decision":"allow","reason":"fenced response"}\n```';
    const stdout = JSON.stringify({ result });
    expect(parseClaudePResponse(stdout)).toEqual({
      decision: 'allow',
      reason: 'fenced response',
    });
  });

  it('extracts the decision JSON when prefixed with prose', () => {
    const result =
      'Here is my decision after thinking carefully:\n{"decision":"deny","reason":"destructive"}';
    const stdout = JSON.stringify({ result });
    expect(parseClaudePResponse(stdout)).toEqual({
      decision: 'deny',
      reason: 'destructive',
    });
  });

  it('rejects ambiguous output with multiple "decision":  fragments', () => {
    const result =
      'I considered {"decision":"deny"} but went with {"decision":"allow","reason":"on reflection, safe"}';
    const stdout = JSON.stringify({ result });
    expect(parseClaudePResponse(stdout)).toBeNull();
  });

  it('returns null when the wrapper has no result string', () => {
    const stdout = JSON.stringify({ otherKey: 'x' });
    expect(parseClaudePResponse(stdout)).toBeNull();
  });

  it('returns null when the result has no decision JSON at all', () => {
    const stdout = JSON.stringify({ result: 'No JSON here, just prose.' });
    expect(parseClaudePResponse(stdout)).toBeNull();
  });

  it('returns null when decision is not in {allow,deny,ask}', () => {
    const stdout = JSON.stringify({
      result: '{"decision":"approve","reason":"x"}',
    });
    expect(parseClaudePResponse(stdout)).toBeNull();
  });

  it('returns null when wrapper is not valid JSON', () => {
    expect(parseClaudePResponse('this is not json')).toBeNull();
  });

  it('returns null when the inner decision-block is malformed JSON', () => {
    // The outer wrapper parses; the regex matches a `{…"decision"…}` block;
    // but the inner JSON.parse throws because the keys are unquoted.
    const stdout = JSON.stringify({
      result: '{decision:"allow",reason:"unquoted keys"}',
    });
    expect(parseClaudePResponse(stdout)).toBeNull();
  });

  it('handles empty stdout gracefully', () => {
    expect(parseClaudePResponse('')).toBeNull();
  });
});

describe('evaluateBashCommandClaudeP — subprocess spawning + budget enforcement', () => {
  beforeEach(() => {
    mockedSpawn.mockReset();
  });

  it('returns null when spawn throws synchronously', async () => {
    mockedSpawn.mockImplementation(() => {
      throw new Error('ENOENT: claude not on PATH');
    });
    const result = await evaluateBashCommandClaudeP('grep foo .', undefined, 1000);
    expect(result).toBeNull();
  });

  it('gives the evaluator the command as it is, dollar signs included', async () => {
    mockedSpawn.mockImplementation(() => {
      throw new Error('stop here');
    });
    const command = "kill $$ $& $' $`";

    await evaluateBashCommandClaudeP(command, undefined, 1000);

    expect(JSON.stringify(mockedSpawn.mock.calls[0])).toContain(JSON.stringify(command).slice(1, -1));
  });

  it('returns null and kills the process when subprocess exceeds budget', async () => {
    const fake = makeFakeProc();
    mockedSpawn.mockReturnValue(widenTo<ReturnType<typeof spawn>>()(fake));

    const startedAt = Date.now();
    const promise = evaluateBashCommandClaudeP('long-running-cmd', undefined, 80);

    // Don't emit close — let the budget timer fire.
    const result = await promise;
    const elapsedMs = Date.now() - startedAt;

    expect(result).toBeNull();
    // Budget was 80ms; we should have been killed within ~250ms grace window.
    expect(elapsedMs).toBeLessThan(500);
    // Must have attempted SIGTERM (the wrapper escalates to SIGKILL after
    // 250ms grace, but just-SIGTERM is sufficient signal here).
    expect(fake.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('returns parsed result when subprocess closes 0 with valid JSON within budget', async () => {
    const fake = makeFakeProc();
    mockedSpawn.mockReturnValue(widenTo<ReturnType<typeof spawn>>()(fake));

    const promise = evaluateBashCommandClaudeP('safe-cmd', undefined, 1000);

    // Simulate the subprocess writing a valid response then closing 0.
    setImmediate(() => {
      fake.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({ result: '{"decision":"allow","reason":"ok"}' }),
        ),
      );
      fake.emit('close', 0);
    });

    const result = await promise;
    expect(result).toEqual({ decision: 'allow', reason: 'ok' });
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('returns null when subprocess exits non-zero', async () => {
    const fake = makeFakeProc();
    mockedSpawn.mockReturnValue(widenTo<ReturnType<typeof spawn>>()(fake));

    const promise = evaluateBashCommandClaudeP('failing-cmd', undefined, 1000);
    setImmediate(() => {
      fake.stderr.emit('data', Buffer.from('claude: auth error'));
      fake.emit('close', 1);
    });

    expect(await promise).toBeNull();
  });

  it("returns null when subprocess closes 0 but stdout isn't parsable", async () => {
    const fake = makeFakeProc();
    mockedSpawn.mockReturnValue(widenTo<ReturnType<typeof spawn>>()(fake));

    const promise = evaluateBashCommandClaudeP('weird-cmd', undefined, 1000);
    setImmediate(() => {
      fake.stdout.emit('data', Buffer.from('not json at all'));
      fake.emit('close', 0);
    });

    expect(await promise).toBeNull();
  });

  it("returns null when the 'error' event fires (e.g. EACCES)", async () => {
    const fake = makeFakeProc();
    mockedSpawn.mockReturnValue(widenTo<ReturnType<typeof spawn>>()(fake));

    const promise = evaluateBashCommandClaudeP('cmd', undefined, 1000);
    setImmediate(() => {
      fake.emit('error', new Error('spawn EACCES'));
    });

    expect(await promise).toBeNull();
  });
});
