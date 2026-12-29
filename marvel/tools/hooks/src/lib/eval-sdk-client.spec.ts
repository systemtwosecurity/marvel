import type {
  Options as SdkOptions,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { EvalSdkClient, _setQueryImpl, type QueryFn } from './eval-sdk-client';
import { widenTo } from './mock-boundary.testing';

function makeClient() {
  return new EvalSdkClient({
    model: 'haiku',
    systemPrompt: 'TEST SYSTEM PROMPT',
    idleTimeoutMs: 60_000,
  });
}

describe('EvalSdkClient', () => {
  let originalQuery: QueryFn | null;
  let capturedOptions: SdkOptions | undefined;

  beforeEach(() => {
    capturedOptions = undefined;
    const silentQuery: QueryFn = (params) => {
      capturedOptions = params.options;
      const signal = params.options?.abortController?.signal;
      async function* untilAborted(): AsyncGenerator<SDKMessage, void> {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
        yield* [];
      }
      return widenTo<ReturnType<QueryFn>>()(untilAborted());
    };
    originalQuery = _setQueryImpl(silentQuery);
  });

  afterEach(() => {
    _setQueryImpl(originalQuery);
  });

  it('closes the session on timeout so a late result cannot answer the next evaluate()', async () => {
    const client = makeClient();
    await client.start();
    const first = client.evaluate('command A', {}, 5);
    await expect(first).rejects.toThrow(/Evaluation timeout after 5ms/);

    expect(client.isAlive).toBe(false);
    expect(capturedOptions?.abortController?.signal.aborted).toBe(true);
    await expect(client.evaluate('command B', {}, 1000)).rejects.toThrow(/SDK session not alive/);
  });

  it('settles whenClosed only after the consumer loop has wound down', async () => {
    let wound = false;
    _setQueryImpl((params) => {
      const signal = params.options?.abortController?.signal;
      async function* windsDownAfterAbort(): AsyncGenerator<SDKMessage, void> {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 20));
        wound = true;
        yield* [];
      }
      return widenTo<ReturnType<QueryFn>>()(windsDownAfterAbort());
    });
    const client = makeClient();
    await client.start();

    client.close();
    expect(wound).toBe(false);
    await client.whenClosed();
    expect(wound).toBe(true);
  });

  it('hands a pushed prompt to a waiting read and ends a waiting read on close', async () => {
    let prompt: AsyncIterable<SDKUserMessage> | undefined;
    _setQueryImpl((params) => {
      if (typeof params.prompt !== 'string') prompt = params.prompt;
      const signal = params.options?.abortController?.signal;
      async function* untilAborted(): AsyncGenerator<SDKMessage, void> {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
        yield* [];
      }
      return widenTo<ReturnType<QueryFn>>()(untilAborted());
    });
    const client = makeClient();
    await client.start();
    const reader = prompt![Symbol.asyncIterator]();

    const waitingForPrompt = reader.next();
    const evaluation = client.evaluate('command A', {}, 60_000);
    await expect(waitingForPrompt).resolves.toMatchObject({
      done: false,
      value: { type: 'user', message: { content: [{ type: 'text', text: 'command A' }] } },
    });

    const waitingForEnd = reader.next();
    client.close();
    await expect(waitingForEnd).resolves.toEqual({ value: undefined, done: true });
    await expect(evaluation).rejects.toThrow(/Session closing/);
  });

  it('marks the session dead and still settles whenClosed when the consumer loop fails', async () => {
    _setQueryImpl(() => {
      async function* fails(): AsyncGenerator<SDKMessage, void> {
        yield* [];
        throw new Error('stream broke');
      }
      return widenTo<ReturnType<QueryFn>>()(fails());
    });
    const client = makeClient();
    await client.start();

    await expect(client.whenClosed()).resolves.toBeUndefined();
    expect(client.isAlive).toBe(false);
  });
});
