import { PassThrough } from 'stream';
import { readStdin } from './read-stdin';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function expectDetachedAndPaused(stream: PassThrough) {
  expect(stream.listenerCount('data')).toBe(0);
  expect(stream.listenerCount('end')).toBe(0);
  expect(stream.isPaused()).toBe(true);
}

describe('readStdin', () => {
  it('returns every chunk that arrives before the stream ends, then releases the stream', async () => {
    // Fake timers: on a loaded CI runner two real 10ms sleeps can outlast the 100ms timeout.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const stream = new PassThrough();
      const pending = readStdin(stream);
      stream.write('{"session_id":');
      await jest.advanceTimersByTimeAsync(10);
      stream.write('"abc",');
      await jest.advanceTimersByTimeAsync(10);
      stream.end('"cwd":"/x"}');

      await expect(pending).resolves.toBe('{"session_id":"abc","cwd":"/x"}');
      expectDetachedAndPaused(stream);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops holding stdin once it resolves on the timeout', async () => {
    const stream = new PassThrough();
    stream.write('{"partial":');

    await expect(readStdin(stream)).resolves.toBe('{"partial":');
    expectDetachedAndPaused(stream);
  });

  it('returns what arrived before a stream error, and swallows a later error', async () => {
    // Fake timers keep the timeout from resolving first, so only the error can.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const stream = new PassThrough();
      const pending = readStdin(stream);
      stream.write('{"partial":');
      await new Promise(setImmediate);
      stream.emit('error', new Error('EIO'));

      await expect(pending).resolves.toBe('{"partial":');
      expect(() => stream.emit('error', new Error('EIO after resolve'))).not.toThrow();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels its timeout when the stream ends first', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const stream = new PassThrough();
      const pending = readStdin(stream);
      stream.end('{}');

      await expect(pending).resolves.toBe('{}');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves stdin readable for a later reader such as setup-token', async () => {
    const stream = new PassThrough();
    await readStdin(stream);

    const later = new Promise<string>((resolve) =>
      stream.once('data', (c: Buffer) => resolve(c.toString())),
    );
    stream.resume();
    stream.write('token');

    await expect(later).resolves.toBe('token');
  });

  it('does not include input that arrives after the timeout', async () => {
    const stream = new PassThrough();
    const pending = readStdin(stream);
    await sleep(150);
    stream.write('{"late":true}');

    await expect(pending).resolves.toBe('');
  });
});
