import { spawn, type ChildProcess } from 'child_process';
import { logWarn } from './logger';

export type ExecFileTextError = Error & { stdout?: string; stderr?: string; code?: number | null; killed?: boolean };

export interface ExecFileTextOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stops the command after this many milliseconds. */
  timeout?: number;
  /** The most bytes of stdout and stderr together kept before the command is stopped. */
  maxBuffer?: number;
  /** Stops the command when it aborts. */
  signal?: AbortSignal;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;
/** How long a stopped command has to exit on SIGTERM before its process group gets SIGKILL. */
const KILL_GRACE_MS = 1000;

/**
 * Runs a command without blocking the event loop and resolves with its stdout. Rejects on a non-zero exit, a spawn
 * failure, the timeout, the signal or too much output, with the captured stdout and stderr on the error.
 *
 * The hooks daemon serves every session in a worktree from one event loop, so a hook must never wait on a child with
 * `execFileSync`.
 *
 * The command leads its own process group. Stopping it kills the whole group and settles only once its output pipes
 * close. execFile cannot do this: it does not pass `detached` to spawn, and its timeout and `signal` kill only the
 * direct child, so a formatter under `pnpm exec` could still rewrite the file after the caller had moved on.
 */
export function execFileText(file: string, args: string[], options: ExecFileTextOptions = {}): Promise<string> {
  const { cwd, env, timeout, maxBuffer = DEFAULT_MAX_BUFFER, signal } = options;
  const stopSignals = [
    ...(signal ? [signal] : []),
    ...(timeout !== undefined && timeout > 0 ? [AbortSignal.timeout(timeout)] : []),
  ];
  const stop = stopSignals.length > 0 ? AbortSignal.any(stopSignals) : undefined;

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: (Error & { killed?: boolean }) | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    let settled = false;

    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString('utf-8');
    const settle = (error: Error | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKill);
      stop?.removeEventListener('abort', onStop);
      if (error) reject(Object.assign(error, { stdout: text(stdout), stderr: text(stderr) }) as ExecFileTextError);
      else resolve(text(stdout));
    };
    const halt = (reason: Error) => {
      if (failure) return;
      failure = Object.assign(reason, { killed: true });
      killGroup(child, 'SIGTERM');
      forceKill = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    function onStop(): void {
      halt(
        signal?.aborted
          ? new Error(`${file} stopped: its caller's signal aborted`)
          : new Error(`${file} timed out after ${timeout} ms`),
      );
    }
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBuffer) halt(new Error(`${file} wrote more than ${maxBuffer} bytes`));
      else chunks.push(chunk);
    };

    child.stdout?.on('data', collect(stdout));
    child.stderr?.on('data', collect(stderr));
    child.once('error', (error) => {
      // A command that never started has no pipes to wait for.
      if (child.pid === undefined) settle(error);
      else failure ??= error;
    });
    child.once('close', (code: number | null, killSignal: NodeJS.Signals | null) => {
      if (failure) return settle(failure);
      if (code === 0) return settle(undefined);
      const reason = killSignal ? `killed by ${killSignal}` : `exited with ${code}`;
      return settle(
        Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}: ${reason}\n${text(stderr)}`), { code }),
      );
    });

    if (stop?.aborted) onStop();
    else stop?.addEventListener('abort', onStop, { once: true });
  });
}

function killGroup(child: ChildProcess, killSignal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, killSignal);
  } catch (error) {
    // ESRCH: every process in the group has already exited.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    logWarn(`could not ${killSignal} the process group of ${child.spawnfile}; stopping the command alone`, {
      hookType: 'exec-file-text',
    });
    child.kill(killSignal);
  }
}
