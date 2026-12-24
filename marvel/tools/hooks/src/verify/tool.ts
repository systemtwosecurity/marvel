import { execFileSync, spawn } from 'child_process';
import { gitEnv } from '../lib/git-diff';

export interface ToolResult {
  exitCode: number;
  stdout: string;
  /** stdout and stderr in the order they arrived. */
  output: string;
}

export interface ToolOptions {
  /** Kill the process and everything it started after this long; the result then exits 124. */
  timeoutMs?: number;
}

/**
 * Starts one process: a check, or a command that only helps plan the checks. Every command verify
 * runs goes through this one function.
 */
export type RunTool = (argv: string[], cwd: string, options?: ToolOptions) => Promise<ToolResult>;

export const TIMED_OUT = 124;
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const ANSI_STYLE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

export class VerifyError extends Error {
  constructor(
    message: string,
    readonly showUsage = false,
  ) {
    super(message);
  }
}

export const shellJoin = (argv: string[]): string =>
  argv.map((arg) => (SHELL_SAFE.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(' ');

export const TAIL_HEADING = `output tail (last ${TAIL_LINES} lines at most):`;

export function tail(output: string): string {
  const lines = output.replace(ANSI_STYLE, '').trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
  return lines.length > TAIL_CHARS ? lines.slice(-TAIL_CHARS) : lines;
}

export const spawnTool: RunTool = (argv, cwd, options = {}) =>
  new Promise((resolve) => {
    const { timeoutMs } = options;
    // A process group of its own, so a timeout also ends what the command started (uv's python).
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: timeoutMs !== undefined,
    });
    let stdout = '';
    let output = '';
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            try {
              process.kill(-(child.pid ?? 0), 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      output += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, output: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ exitCode: TIMED_OUT, stdout, output: `${output}\ntimed out after ${timeoutMs} ms` });
        return;
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        output: signal ? `${output}\nended by signal ${signal}` : output,
      });
    });
  });

// A git hook exports GIT_DIR and GIT_INDEX_FILE, which git obeys over `cwd`.
export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv()): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

export function parseJson<T>(result: ToolResult, command: string[]): T {
  if (result.exitCode !== 0) {
    throw new VerifyError(`${shellJoin(command)} exited ${result.exitCode}\n${tail(result.output)}`);
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new VerifyError(`${shellJoin(command)} did not print JSON\n${tail(result.output)}`);
  }
}
