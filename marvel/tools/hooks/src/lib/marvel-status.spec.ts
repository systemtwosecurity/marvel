/**
 * Tests for the LIVE /marvel-status renderer (compileMarvelStatus), which the
 * CLI `query status` path actually runs. Assert user-facing output such as the
 * Tool Batches metric on this renderer, not on generateStatus.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compileMarvelHealth, compileMarvelStatus, getConfiguredHooks } from './marvel-status';
import {
  EXPECTED_HOOK_EVENTS,
  INTENTIONALLY_UNSUBSCRIBED_EVENTS,
} from '../schema/settings-types';
import { gateFileProblems } from './external-rules';
import { appendToolBatch } from './tool-batch-log';
import { writeHookSettings } from './hook-settings.testing';
import { recordHookFailure } from './hook-health';
import { getSessionIdHint, setSessionIdHint } from './paths';

jest.mock('./external-rules', () => ({
  ...jest.requireActual<typeof import('./external-rules')>('./external-rules'),
  gateFileProblems: jest.fn((): string[] => []),
}));

function contextOf(out: { hookSpecificOutput?: unknown }): string {
  return (out.hookSpecificOutput as { additionalContext?: string })?.additionalContext ?? '';
}

describe('compileMarvelStatus — Tool Batches (live renderer)', () => {
  let runDir: string;
  let projectDir: string;
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  const originalClaudeCode = process.env.CLAUDECODE;
  const originalDaemonId = process.env.MARVEL_DAEMON_ID;
  const originalClaudeSessionId = process.env.CLAUDE_SESSION_ID;
  const originalCodexThreadId = process.env.CODEX_THREAD_ID;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-status-'));
    process.env.MARVEL_RUN_DIR = runDir;
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-status-project-'));
    writeHookSettings(projectDir);
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CODEX_THREAD_ID;
    setSessionIdHint(undefined);
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({
        runId: 'test--20260630-000000-abcdef',
        startedAt: '2026-06-30T00:00:00.000Z',
        toolCallCount: 5,
        correctionCount: 0,
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    if (originalProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    if (originalClaudeCode) process.env.CLAUDECODE = originalClaudeCode;
    else delete process.env.CLAUDECODE;
    if (originalDaemonId) process.env.MARVEL_DAEMON_ID = originalDaemonId;
    else delete process.env.MARVEL_DAEMON_ID;
    if (originalClaudeSessionId) process.env.CLAUDE_SESSION_ID = originalClaudeSessionId;
    else delete process.env.CLAUDE_SESSION_ID;
    if (originalCodexThreadId) process.env.CODEX_THREAD_ID = originalCodexThreadId;
    else delete process.env.CODEX_THREAD_ID;
    setSessionIdHint(undefined);
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('renders the Tool batches line when batches are recorded', () => {
    appendToolBatch(runDir, {
      timestamp: '2026-06-30T00:00:00.000Z',
      count: 2,
      tools: ['Edit', 'Read'],
      edited: true,
    });
    appendToolBatch(runDir, {
      timestamp: '2026-06-30T00:00:01.000Z',
      count: 1,
      tools: ['Grep'],
      edited: false,
    });

    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('Tool batches: 2 (1 with edits, 3 tool calls)');
  });

  it('omits the Tool batches line when no batches are recorded', () => {
    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('Tool calls:');
    expect(text).not.toContain('Tool batches:');
  });

  it('reports explicit healthy hook state when no failures were recorded', () => {
    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('Hook health: OK');
    expect(text).toMatch(/Daemon: .*daemon: project-/);
  });

  it('reports a deny list the gate cannot read, in the status and in the health result', () => {
    const problem = '/work/marvel/security/denylist.json is missing';
    jest.mocked(gateFileProblems).mockReturnValue([problem]);
    try {
      expect(contextOf(compileMarvelStatus({ hookType: 'test' }))).toContain(`Settings: ${problem}`);
      const health = compileMarvelHealth();
      expect(health.ok).toBe(false);
      expect(health.issues).toContain(problem);
    } finally {
      jest.mocked(gateFileProblems).mockReturnValue([]);
    }
  });

  it('reports the active goal from the run transcript', () => {
    const transcriptPath = path.join(runDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'system', subtype: 'goal_set' })}\n`,
    );
    const state = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ ...state, transcriptPath }));

    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('/goal: active');
  });

  it('reports unknown when the transcript has no reliable goal state marker', () => {
    const transcriptPath = path.join(runDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'user', message: '/goal tests pass' })}\n`);
    const state = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ ...state, transcriptPath }));

    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('/goal: unknown');
  });

  it('returns a machine-readable failing health result when a hook failed', () => {
    recordHookFailure({
      runDir,
      hookType: 'post-tool-use',
      phase: 'formatter',
      error: new Error('formatter failed'),
    });

    expect(compileMarvelHealth()).toMatchObject({
      ok: false,
      runId: 'test--20260630-000000-abcdef',
      daemon: expect.stringContaining('daemon: project-'),
      hookFailures: 1,
    });
  });

  it('fails health when a Claude session has lost its required daemon', () => {
    process.env.CLAUDECODE = '1';
    process.env.MARVEL_DAEMON_ID = `missing-test-${process.pid}`;

    expect(compileMarvelHealth()).toMatchObject({
      ok: false,
      runtime: 'claude',
      daemonRequired: true,
      daemon: expect.stringContaining('not running'),
      issues: expect.arrayContaining(['Required Claude daemon is not running']),
    });
  });

  it('uses the Codex thread ID as the session ownership hint', () => {
    process.env.CODEX_THREAD_ID = 'codex-thread';

    expect(getSessionIdHint()).toBe('codex-thread');
  });

  it('renders bounded durable hook-health diagnostics', () => {
    recordHookFailure({
      runDir,
      hookType: 'daemon',
      phase: 'handler timeout',
      error: new Error('network token=secret'),
    });

    const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
    expect(text).toContain('Hook health: 1 unique / 1 occurrences');
    expect(text).toContain('Hook diagnostics:');
    expect(text).not.toContain('secret');
  });

  it('renders status and hook health from the session-owned run', () => {
    const marvelRoot = path.join(runDir, 'marvel');
    const sessionRun = path.join(marvelRoot, 'runs', 'session-run');
    const newerRun = path.join(marvelRoot, 'runs', 'newer-run');
    fs.mkdirSync(path.join(marvelRoot, 'packs'), { recursive: true });
    fs.mkdirSync(sessionRun, { recursive: true });
    fs.mkdirSync(newerRun, { recursive: true });
    fs.writeFileSync(
      path.join(sessionRun, 'run.json'),
      JSON.stringify({
        runId: 'session-run',
        sessionId: 'session-a',
        startedAt: '2026-06-30T00:00:00.000Z',
      }),
    );
    fs.writeFileSync(
      path.join(newerRun, 'run.json'),
      JSON.stringify({
        runId: 'newer-run',
        sessionId: 'session-b',
        startedAt: '2026-06-30T00:00:00.000Z',
      }),
    );
    fs.writeFileSync(path.join(newerRun, 'outcome.json'), '{}');
    fs.writeFileSync(path.join(newerRun, 'policy.jsonl'), '{}\n');
    recordHookFailure({
      runDir: sessionRun,
      hookType: 'daemon',
      phase: 'session-owned failure',
      error: new Error('owned failure'),
    });
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(sessionRun, 'run.json'), now - 10, now - 10);
    fs.utimesSync(path.join(newerRun, 'run.json'), now, now);

    const originalMarvelRoot = process.env.MARVEL_ROOT;
    const originalSessionId = process.env.CLAUDE_SESSION_ID;
    process.env.MARVEL_ROOT = marvelRoot;
    process.env.CLAUDE_SESSION_ID = 'session-a';
    delete process.env.MARVEL_RUN_DIR;
    try {
      const text = contextOf(compileMarvelStatus({ hookType: 'test' }));
      expect(text).toContain('Run ID: session-run');
      expect(text).toContain('Hook health: 1 unique / 1 occurrences');
      expect(text).toContain('Other runs started during this run: 1');
      expect(text).toContain('newer-run');
      expect(text).toContain('artifacts: outcome.json, policy.jsonl');
      expect(text).not.toContain('Run ID: newer-run');
    } finally {
      if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
      else delete process.env.MARVEL_ROOT;
      if (originalSessionId) process.env.CLAUDE_SESSION_ID = originalSessionId;
      else delete process.env.CLAUDE_SESSION_ID;
    }
  });
});

describe('getConfiguredHooks — numerator/denominator share one domain', () => {
  // `missing` is computed against EXPECTED_HOOK_EVENTS, so `configured` must be
  // filtered to the same set. An unfiltered Object.keys() would let an
  // intentionally-unsubscribed event or a typo'd key inflate the count, so the
  // status could show more hooks than expected, or a full count next to a
  // missing hook.
  let projectDir: string;
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-hooks-domain-'));
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    process.env.CLAUDE_PROJECT_DIR = projectDir;
  });

  afterEach(() => {
    if (originalProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function writeHooks(events: string[]): void {
    const hooks = Object.fromEntries(events.map((e) => [e, []]));
    fs.writeFileSync(path.join(projectDir, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  }

  it('excludes an intentionally-unsubscribed event from the numerator', () => {
    // MessageDisplay is a VALID SDK event we deliberately do not count.
    writeHooks(['PreToolUse', 'MessageDisplay']);
    const { configured } = getConfiguredHooks();
    expect(configured).toContain('PreToolUse');
    expect(configured).not.toContain('MessageDisplay');
  });

  it('never counts more than the expected denominator', () => {
    writeHooks([...EXPECTED_HOOK_EVENTS, 'MessageDisplay', 'Setup']);
    const { configured } = getConfiguredHooks();
    expect(configured.length).toBeLessThanOrEqual(EXPECTED_HOOK_EVENTS.length);
  });

  it('a typo’d key cannot mask a genuinely missing hook', () => {
    writeHooks(['PreToolUseX']);
    const { configured, missing } = getConfiguredHooks();
    expect(configured).not.toContain('PreToolUseX');
    expect(missing).toContain('PreToolUse');
  });
});

describe('INTENTIONALLY_UNSUBSCRIBED_EVENTS membership is pinned', () => {
  // settings-types.ts warns that adding a routed+subscribed event here shrinks
  // the watch set SILENTLY — /marvel-status would print a full count while no
  // longer checking a live hook. The other specs derive their fixtures from
  // EXPECTED_HOOK_EVENTS, which is itself computed from this constant, so they
  // cannot catch it. This list must stay HARDCODED for that reason.
  it('contains exactly the seven deliberate opt-outs', () => {
    expect([...INTENTIONALLY_UNSUBSCRIBED_EVENTS].sort()).toEqual([
      'DirectoryAdded',
      'Interrupt',
      'MessageDisplay',
      'PostModelSwitch',
      'PreModelSwitch',
      'PreSkillShellCommand',
      'Setup',
    ]);
  });

  it('never lists an event that marvel-hook.sh actually routes', () => {
    // WorktreeCreate/WorktreeRemove are routed and subscribed; adding either
    // here is the exact silent-shrinkage mistake the comment warns about.
    expect(INTENTIONALLY_UNSUBSCRIBED_EVENTS).not.toContain('WorktreeCreate');
    expect(INTENTIONALLY_UNSUBSCRIBED_EVENTS).not.toContain('WorktreeRemove');
  });
});
