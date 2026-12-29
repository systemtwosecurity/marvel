import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileText } from './exec-file-text';

describe('execFileText', () => {
  it('resolves with what the command printed', async () => {
    await expect(execFileText('sh', ['-c', 'echo out'])).resolves.toBe('out\n');
  });

  it('rejects a failing command with its stdout and stderr on the error', async () => {
    const failure = execFileText('sh', ['-c', 'echo out; echo err >&2; exit 1']);

    await expect(failure).rejects.toMatchObject({ stdout: 'out\n', stderr: 'err\n', code: 1 });
  });

  it('closes stdin, so a command that reads it finishes instead of waiting', async () => {
    await expect(execFileText('cat', [], { timeout: 5000 })).resolves.toBe('');
  });

  it('stops a command that writes more than its buffer allows', async () => {
    await expect(execFileText('yes', [], { maxBuffer: 1024 })).rejects.toThrow(/wrote more than 1024 bytes/);
  });
});

/** Whether a process still runs. A zombie has exited and only waits for its parent to collect it. */
function running(pid: number): boolean {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

/** A killed process leaves the process table a moment after its signal: waits for that, for at most two seconds. */
async function stillRunningAfterKill(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!running(pid)) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

describe('execFileText stopping a command', () => {
  let dir: string;
  let pidFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-file-text-'));
    pidFile = path.join(dir, 'grandchild.pid');
  });

  afterEach(() => {
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch {
        // Already gone, which is what the tests want.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The grandchild holds none of the command's pipes, so the command's own exit does not wait for it.
  const shellWithGrandchild = (pre = ''): string[] => [
    '-c',
    `${pre} sleep 30 >/dev/null 2>&1 & echo $! > '${pidFile}'; wait`,
  ];

  async function grandchildAfter(run: Promise<string>): Promise<number> {
    await expect(run).rejects.toThrow(/stopped|timed out/);
    return Number(fs.readFileSync(pidFile, 'utf8'));
  }

  async function grandchildStarted(): Promise<void> {
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8').trim() === '') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('kills the processes the command started when its signal aborts', async () => {
    const controller = new AbortController();
    const run = execFileText('sh', shellWithGrandchild(), { signal: controller.signal });
    await grandchildStarted();
    controller.abort();

    const grandchild = await grandchildAfter(run);

    expect(await stillRunningAfterKill(grandchild)).toBe(false);
  });

  it('kills the processes the command started when its timeout passes', async () => {
    const run = execFileText('sh', shellWithGrandchild(), { timeout: 300, signal: new AbortController().signal });

    await expect(run).rejects.toThrow(/timed out after 300 ms/);
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));

    expect(await stillRunningAfterKill(grandchild)).toBe(false);
  });

  it('kills a command that ignores SIGTERM', async () => {
    const run = execFileText('sh', shellWithGrandchild('trap "" TERM;'), { timeout: 300 });

    const grandchild = await grandchildAfter(run);

    expect(await stillRunningAfterKill(grandchild)).toBe(false);
  });
});
