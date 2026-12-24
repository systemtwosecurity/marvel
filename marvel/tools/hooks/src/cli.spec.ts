import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The engine's own directory: node finds tsx from here in a workspace and in a standalone install.
const projectRoot = path.resolve(__dirname, '..');
const cliPath = path.join(__dirname, 'cli.ts');
const readStdinPath = path.join(__dirname, 'lib', 'read-stdin.ts');
const registryPath = path.join(__dirname, 'hooks', 'registry.ts');

const CHILD_TIMEOUT_MS = 20_000;
const READY_MARKER = 'ready\n';

type ChildRun = { status: number | null; stdout: string; timedOut: boolean };

/**
 * Runs `node --import tsx <args>` with stdin left open for the child's whole
 * life, the way an agent's shell call holds it. Node runs directly rather than
 * through `pnpm exec`, so the spawn timeout signals the process that would
 * hang, not a wrapper. When `chunks` is given, the child must write
 * READY_MARKER to stderr once it is reading; each chunk is written that many
 * ms after the marker, so the writes arrive as separate reads.
 */
function runWithOpenStdin(args: string[], chunks: { afterReadyMs: number; text: string }[] = []) {
  return new Promise<ChildRun>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
      cwd: projectRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: CHILD_TIMEOUT_MS,
    });
    const writeTimers: NodeJS.Timeout[] = [];
    let stdout = '';
    let stderr = '';
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const wasReady = stderr.includes(READY_MARKER);
      stderr += chunk.toString();
      if (wasReady || !stderr.includes(READY_MARKER)) return;
      for (const { afterReadyMs, text } of chunks) {
        writeTimers.push(setTimeout(() => child.stdin.write(text), afterReadyMs));
      }
    });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      writeTimers.forEach(clearTimeout);
      resolve({ status, stdout, timedOut: signal !== null });
    });
  });
}

describe('CLI with stdin held open', () => {
  jest.setTimeout(CHILD_TIMEOUT_MS + 10_000);

  it('review-context exits once its output is written', async () => {
    const result = await runWithOpenStdin([cliPath, 'review-context', '--range', 'HEAD..HEAD']);

    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('## No Changes Detected');
  });

  it('query status exits once its output is written', async () => {
    const result = await runWithOpenStdin([cliPath, 'query', 'status']);

    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('MARVEL Session Status');
  });

  it('hook input split across separate reads reaches readStdin whole, and the process exits', async () => {
    const harness = [
      `const pending = require(${JSON.stringify(readStdinPath)}).readStdin(process.stdin);`,
      `process.stderr.write(${JSON.stringify(READY_MARKER)});`,
      'pending.then((s) => process.stdout.write(s));',
    ].join('\n');

    const result = await runWithOpenStdin(
      ['--eval', harness],
      [
        { afterReadyMs: 0, text: '{"hook_event_name":' },
        { afterReadyMs: 10, text: '"PreToolUse",' },
        { afterReadyMs: 20, text: '"tool_name":"Edit"}' },
      ],
    );

    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
    });
  });
});

/** Runs the CLI with `stdinText` as its whole stdin, which is then closed. */
function runWithInput(hook: string, stdinText: string, nodeArgs: string[] = [], cliArgs: string[] = []) {
  return new Promise<{ status: number | null; stdout: string; log: string }>((resolve, reject) => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-spec-'));
    const logPath = path.join(logDir, 'hooks.log');
    const child = spawn(process.execPath, ['--import', 'tsx', ...nodeArgs, cliPath, hook, ...cliArgs], {
      cwd: projectRoot,
      env: { ...process.env, MARVEL_LOG_PATH: logPath, MARVEL_RUN_DIR: logDir },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: CHILD_TIMEOUT_MS,
    });
    let stdout = '';
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (status) => {
      try {
        const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        resolve({ status, stdout, log });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        fs.rmSync(logDir, { recursive: true, force: true });
      }
    });
    child.stdin.end(stdinText);
  });
}

describe('Standalone CLI input', () => {
  jest.setTimeout(CHILD_TIMEOUT_MS + 10_000);

  it('ignores non-JSON stdin in standalone commands', async () => {
    const result = await runWithInput('review-context', 'plain text', [], ['--range', 'HEAD..HEAD']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('## No Changes Detected');
  });

  it('reads stdin for the pre-compact lifecycle hook', async () => {
    const result = await runWithInput('pre-compact', 'plain text');

    expect(result.status).toBe(0);
    expect(result.log).toContain('Hook input is not valid JSON');
  });
});

describe('CLI handler failures', () => {
  jest.setTimeout(CHILD_TIMEOUT_MS + 10_000);

  it.each([
    ['pre-tool-use', 1],
    ['post-tool-use', 0],
  ])('reports a thrown %s handler with exit %i', async (hook, expectedStatus) => {
    const preload = [
      'import { createRequire } from "node:module";',
      `const { HOOK_HANDLERS } = createRequire(${JSON.stringify(cliPath)})(${JSON.stringify(registryPath)});`,
      `HOOK_HANDLERS[${JSON.stringify(hook)}] = () => { throw new Error("fixture handler failure"); };`,
    ].join('\n');
    const result = await runWithInput(hook, '{}', [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
    ]);

    expect(result.status).toBe(expectedStatus);
    expect(JSON.parse(result.stdout)).toEqual({});
  });
});

describe('CLI hook with an empty or cut-off payload', () => {
  jest.setTimeout(CHILD_TIMEOUT_MS + 10_000);

  const ASK = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: expect.stringContaining('user confirmation required'),
    },
  };
  const CUT_OFF = '{"tool_name":"Bash","tool_input":{"comm';

  it.each([
    ['empty stdin', ''],
    ['cut-off JSON', CUT_OFF],
    ['an empty object', '{}'],
    ['a JSON null', 'null'],
  ])('pre-tool-use asks on %s', async (_label, stdinText) => {
    const result = await runWithInput('pre-tool-use', stdinText);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(ASK);
  });

  it.each([
    ['empty stdin', ''],
    ['cut-off JSON', CUT_OFF],
    ['an empty object', '{}'],
    ['a JSON null', 'null'],
  ])('permission-request leaves the decision to the user on %s', async (_label, stdinText) => {
    const result = await runWithInput('permission-request', stdinText);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
  });

  it('pre-tool-use still decides on a valid payload', async () => {
    const result = await runWithInput(
      'pre-tool-use',
      JSON.stringify({
        session_id: 'cli-spec',
        cwd: projectRoot,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_use_id: 'cli-spec-1',
      }),
    );

    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('allow');
  });
});
