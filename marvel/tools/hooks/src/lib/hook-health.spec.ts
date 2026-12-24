import * as fs from 'fs';
import * as crypto from 'crypto';
import { spawnSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { readHookHealth, recordHookFailure } from './hook-health';
import { logError } from './logger';
import { handleFormatLint, handlePostToolUse } from '../hooks/post-tool-use';

describe('hook health', () => {
  let runDir: string;
  const originalRunDir = process.env.MARVEL_RUN_DIR;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-hook-health-'));
    process.env.MARVEL_RUN_DIR = runDir;
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'health-run', sessionId: 'health-session' }),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock('fs');
    jest.resetModules();
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('records outer post-tool and format-lint failures against the owning session', async () => {
    const postInput = {
      session_id: 'health-session',
      tool_name: 'Read',
      tool_input: {},
    } as Record<string, unknown>;
    Object.defineProperty(postInput, 'tool_response', {
      get: () => {
        throw new Error('post response exploded');
      },
    });

    let toolInputReads = 0;
    const formatInput = {
      session_id: 'health-session',
      tool_name: 'Edit',
    } as Record<string, unknown>;
    Object.defineProperty(formatInput, 'tool_input', {
      get: () => {
        toolInputReads++;
        if (toolInputReads === 1) return {};
        throw new Error('format input exploded');
      },
    });

    expect(handlePostToolUse(postInput as never)).toEqual({});
    expect(await handleFormatLint(formatInput as never)).toEqual({});

    const health = readHookHealth(runDir);
    expect(health).toMatchObject({ uniqueFailures: 2, occurrences: 2 });
    expect(fs.readFileSync(path.join(runDir, 'hook-health.jsonl'), 'utf8')).toContain(
      'format-lint handler failed',
    );
  });

  it('records and notifies only once per failure fingerprint', () => {
    const first = recordHookFailure({
      runDir,
      hookType: 'pre-tool-use',
      phase: 'pack injection',
      error: new Error('token=secret failed'),
    });
    const second = recordHookFailure({
      runDir,
      hookType: 'pre-tool-use',
      phase: 'pack injection',
      error: new Error('token=secret failed'),
    });

    expect(first.notifyModel).toContain('pack injection');
    expect(second.notifyModel).toBeUndefined();
    expect(readHookHealth(runDir)).toMatchObject({ uniqueFailures: 1, occurrences: 1 });
    const persisted = fs.readFileSync(path.join(runDir, 'hook-health.jsonl'), 'utf8');
    expect(persisted).not.toContain('secret');
    expect(persisted.trim().split('\n')).toHaveLength(1);
  });

  it('keeps a durable pending diagnostic when the event append fails', async () => {
    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    let failNextAppend = true;
    jest.doMock('fs', () => ({
      ...actualFs,
      appendFileSync: (...args: Parameters<typeof actualFs.appendFileSync>) => {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error('append failed');
        }
        return actualFs.appendFileSync(...args);
      },
    }));
    let recordWithAppendFailure: typeof recordHookFailure;
    await jest.isolateModulesAsync(async () => {
      recordWithAppendFailure = (await import('./hook-health')).recordHookFailure;
    });
    const input = {
      runDir,
      hookType: 'daemon',
      phase: 'handler',
      error: new Error('retryable failure'),
    };

    expect(recordWithAppendFailure!(input).notifyModel).toContain('failed open');
    expect(recordWithAppendFailure!(input).notifyModel).toBeUndefined();
    expect(recordWithAppendFailure!(input).notifyModel).toBeUndefined();
    expect(readHookHealth(runDir)).toMatchObject({
      uniqueFailures: 1,
      occurrences: 1,
      latest: { message: 'retryable failure' },
    });
  });

  it('redacts bearer credentials from both the phase and error message', () => {
    const result = recordHookFailure({
      runDir,
      hookType: 'cli',
      phase: 'CLI error: Authorization: Bearer phase-secret',
      error: new Error('Authorization: Bearer message-secret'),
    });

    const persisted = fs.readFileSync(path.join(runDir, 'hook-health.jsonl'), 'utf8');
    expect(persisted).not.toContain('phase-secret');
    expect(persisted).not.toContain('message-secret');
    expect(result.notifyModel).not.toContain('phase-secret');
  });

  it('redacts equals-form bearer credentials before persistence and display', () => {
    const result = recordHookFailure({
      runDir,
      hookType: 'cli',
      phase: 'CLI error: Authorization=Bearer phase-secret',
      error: new Error('Authorization=Bearer message-secret'),
    });

    const persisted = fs.readFileSync(path.join(runDir, 'hook-health.jsonl'), 'utf8');
    const health = readHookHealth(runDir);
    expect(persisted).not.toContain('phase-secret');
    expect(persisted).not.toContain('message-secret');
    expect(health.latest?.phase).not.toContain('phase-secret');
    expect(health.latest?.message).not.toContain('message-secret');
    expect(result.notifyModel).not.toContain('phase-secret');
  });

  it('redacts the complete authorization field regardless of scheme', () => {
    const result = recordHookFailure({
      runDir,
      hookType: 'cli',
      phase: 'CLI error: Authorization: Basic phase-secret',
      error: new Error('Authorization=Basic message-secret'),
    });

    const persisted = fs.readFileSync(path.join(runDir, 'hook-health.jsonl'), 'utf8');
    const health = readHookHealth(runDir);
    expect(persisted).not.toContain('phase-secret');
    expect(persisted).not.toContain('message-secret');
    expect(health.latest?.phase).not.toContain('phase-secret');
    expect(health.latest?.message).not.toContain('message-secret');
    expect(result.notifyModel).not.toContain('phase-secret');
  });

  it('uses a bounded recent tail when aggregating diagnostics', () => {
    for (let index = 0; index < 600; index++) {
      recordHookFailure({
        runDir,
        hookType: 'daemon',
        phase: `phase-${index}`,
        error: new Error(`failure-${index}`),
      });
    }

    const health = readHookHealth(runDir, 4096);
    expect(health.occurrences).toBeLessThan(600);
    expect(health.latest?.message).toContain('failure-599');
  });

  it('bounds pending directory work when crashed temporary files accumulate', async () => {
    const pendingDir = path.join(runDir, '.hook-health', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
    for (let index = 0; index < 100; index++) {
      fs.writeFileSync(path.join(pendingDir, `.stranded-${index}`), 'temporary');
    }

    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    let directoryReads = 0;
    jest.doMock('fs', () => ({
      ...actualFs,
      opendirSync: (...args: Parameters<typeof actualFs.opendirSync>) => {
        const directory = actualFs.opendirSync(...args);
        const readSync = directory.readSync.bind(directory);
        directory.readSync = () => {
          directoryReads++;
          return readSync();
        };
        return directory;
      },
    }));
    let readWithBoundedPendingWork: typeof readHookHealth;
    await jest.isolateModulesAsync(async () => {
      readWithBoundedPendingWork = (await import('./hook-health')).readHookHealth;
    });

    expect(readWithBoundedPendingWork!(runDir, 256)).toMatchObject({ occurrences: 0 });
    expect(directoryReads).toBeLessThanOrEqual(2);
  });

  it('reads through one descriptor without restating the path after open', async () => {
    recordHookFailure({
      runDir,
      hookType: 'daemon',
      phase: 'handler',
      error: new Error('descriptor-safe failure'),
    });
    const eventPath = path.join(runDir, 'hook-health.jsonl');
    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    let openedThroughMock = false;
    jest.doMock('fs', () => ({
      ...actualFs,
      openSync: (...args: Parameters<typeof actualFs.openSync>) => {
        openedThroughMock = true;
        return actualFs.openSync(...args);
      },
      statSync: (target: fs.PathLike) => {
        if (target === eventPath) throw new Error('pathname changed after existence check');
        return actualFs.statSync(target);
      },
    }));
    let readWithPathRace: typeof readHookHealth;
    await jest.isolateModulesAsync(async () => {
      readWithPathRace = (await import('./hook-health')).readHookHealth;
    });

    expect(readWithPathRace!(runDir)).toMatchObject({
      uniqueFailures: 1,
      occurrences: 1,
      latest: { message: 'descriptor-safe failure' },
    });
    expect(openedThroughMock).toBe(true);
  });

  it('does not notify when another process has already claimed the marker', () => {
    const message = 'same failure';
    const fingerprint = crypto
      .createHash('sha256')
      .update(`daemon\nhandler\n${message}`)
      .digest('hex');
    const markerDir = path.join(runDir, '.hook-health');
    const child = spawnSync(process.execPath, [
      '-e',
      `require('fs').mkdirSync(${JSON.stringify(markerDir)}, { recursive: true }); require('fs').writeFileSync(${JSON.stringify(path.join(markerDir, fingerprint))}, '')`,
    ]);
    expect(child.status).toBe(0);

    expect(
      recordHookFailure({ runDir, hookType: 'daemon', phase: 'handler', error: new Error(message) }).notifyModel,
    ).toBeUndefined();
  });

  it('does not append when another process owns the pending fingerprint', () => {
    const message = 'concurrent failure';
    const fingerprint = crypto
      .createHash('sha256')
      .update(`daemon\nhandler\n${message}`)
      .digest('hex');
    const pendingDir = path.join(runDir, '.hook-health', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(path.join(pendingDir, fingerprint), 'in flight');

    const result = recordHookFailure({
      runDir,
      hookType: 'daemon',
      phase: 'handler',
      error: new Error(message),
    });

    expect(result.notifyModel).toBeUndefined();
    expect(fs.existsSync(path.join(runDir, 'hook-health.jsonl'))).toBe(false);
  });

  it('rechecks the permanent marker after acquiring a pending claim', async () => {
    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    jest.doMock('fs', () => ({
      ...actualFs,
      linkSync: (existingPath: fs.PathLike, newPath: fs.PathLike) => {
        actualFs.linkSync(existingPath, newPath);
        const destination = String(newPath);
        if (path.basename(path.dirname(destination)) === 'pending') {
          actualFs.writeFileSync(
            path.join(path.dirname(path.dirname(destination)), path.basename(destination)),
            '',
          );
        }
      },
    }));
    let recordDuringPromotionRace: typeof recordHookFailure;
    await jest.isolateModulesAsync(async () => {
      recordDuringPromotionRace = (await import('./hook-health')).recordHookFailure;
    });

    const result = recordDuringPromotionRace!({
      runDir,
      hookType: 'daemon',
      phase: 'handler',
      error: new Error('promotion race'),
    });

    expect(result.notifyModel).toBeUndefined();
    expect(fs.existsSync(path.join(runDir, 'hook-health.jsonl'))).toBe(false);
    expect(fs.readdirSync(path.join(runDir, '.hook-health', 'pending'))).toEqual([]);
  });

  it('surfaces a warning when durable diagnostics cannot be written', () => {
    const missingRunDir = path.join(runDir, 'missing');
    const result = recordHookFailure({
      runDir: missingRunDir,
      hookType: 'pre-tool-use',
      phase: 'pack injection Authorization: Bearer phase-secret',
      error: new Error('failed'),
    });

    expect(result.notifyModel).toContain('failed open');
    expect(result.notifyModel).toContain('/marvel-status');
    expect(result.notifyModel).not.toContain('phase-secret');
  });

  it('records a contextual hook failure against its session-owned run', () => {
    const marvelRoot = path.join(runDir, 'marvel');
    const sessionRun = path.join(marvelRoot, 'runs', 'session-run');
    const newerRun = path.join(marvelRoot, 'runs', 'newer-run');
    fs.mkdirSync(path.join(marvelRoot, 'packs'), { recursive: true });
    fs.mkdirSync(sessionRun, { recursive: true });
    fs.mkdirSync(newerRun, { recursive: true });
    fs.writeFileSync(
      path.join(sessionRun, 'run.json'),
      JSON.stringify({ runId: 'session-run', sessionId: 'session-a' }),
    );
    fs.writeFileSync(
      path.join(newerRun, 'run.json'),
      JSON.stringify({ runId: 'newer-run', sessionId: 'session-b' }),
    );
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(sessionRun, 'run.json'), now - 10, now - 10);
    fs.utimesSync(path.join(newerRun, 'run.json'), now, now);

    const previousMarvelRoot = process.env.MARVEL_ROOT;
    const previousRunDir = process.env.MARVEL_RUN_DIR;
    process.env.MARVEL_ROOT = marvelRoot;
    delete process.env.MARVEL_RUN_DIR;
    try {
      logError('pack injection failed', new Error('failure'), {
        hookType: 'pre-tool-use',
        sessionId: 'session-a',
      });

      expect(readHookHealth(sessionRun)).toMatchObject({ occurrences: 1 });
      expect(readHookHealth(newerRun)).toMatchObject({ occurrences: 0 });
    } finally {
      if (previousMarvelRoot === undefined) delete process.env.MARVEL_ROOT;
      else process.env.MARVEL_ROOT = previousMarvelRoot;
      if (previousRunDir === undefined) delete process.env.MARVEL_RUN_DIR;
      else process.env.MARVEL_RUN_DIR = previousRunDir;
    }
  });
});
