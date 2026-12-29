import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

export interface FakeRun {
  stdout?: string;
  stderr?: string;
  code?: number;
  /** How long the command runs before it exits. */
  delayMs?: number;
}

/**
 * Stands in for a process `spawn` started: it writes `stdout` and `stderr`, then closes with `code`, on a later tick as
 * a real child does. It has no pid, so nothing can signal it.
 */
export function fakeChild({ stdout = '', stderr = '', code = 0, delayMs = 0 }: FakeRun = {}): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => false,
  });
  setTimeout(() => {
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    child.emit('exit', code, null);
    // 'close' follows the end of both streams, as it does for a real child.
    setImmediate(() => child.emit('close', code, null));
  }, delayMs);
  return child as unknown as ChildProcess;
}
