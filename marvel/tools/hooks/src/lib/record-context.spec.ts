import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handlePostToolUse } from '../hooks/post-tool-use';
import { runWithRequestHints } from './paths';
import { hintsFromHookInput, recordContext, recordHookRequest } from './record-context';

// Every subagent shares its parent's session id and daemon. These records are how a run is split back into who did
// what, and in which worktree.
describe('run record context', () => {
  jest.setTimeout(30_000);

  const SESSION = 'parent-session';
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  let root: string;
  let main: string;
  let worktree: string;
  let runDir: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

  const subagentInput = (cwd: string) => ({
    session_id: SESSION,
    cwd,
    agent_id: 'a1b2c3',
    agent_type: 'autonomous-builder',
    tool_name: 'Bash',
    tool_use_id: 'toolu_123',
    permission_mode: 'acceptEdits',
  });

  const lines = (file: string) =>
    fs
      .readFileSync(path.join(runDir, file), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-context-'));
    main = path.join(root, 'main');
    worktree = path.join(root, 'builder');
    execFileSync('git', ['init', '-q', '-b', 'main', main]);
    git(main, 'config', 'user.email', 'test@example.com');
    git(main, 'config', 'user.name', 'Test');
    git(main, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-qm', 'a');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/builder', worktree);
  });

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-context-run-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: SESSION }),
    );
    process.env.MARVEL_RUN_DIR = runDir;
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
    if (originalRunDir === undefined) delete process.env.MARVEL_RUN_DIR;
    else process.env.MARVEL_RUN_DIR = originalRunDir;
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('names the subagent and the worktree, branch and commit it is working in', () => {
    const hints = hintsFromHookInput('post-tool-use', 'req_1', subagentInput(worktree), 'daemon');

    expect(runWithRequestHints(hints, recordContext)).toEqual({
      agent_id: 'a1b2c3',
      agent_type: 'autonomous-builder',
      hook: 'post-tool-use',
      request_id: 'req_1',
      tool_use_id: 'toolu_123',
      permission_mode: 'acceptEdits',
      via: 'daemon',
      cwd: worktree,
      worktree: fs.realpathSync(worktree),
      branch: 'feat/builder',
      head: git(worktree, 'rev-parse', 'HEAD').slice(0, 12),
    });
  });

  it('leaves the agent fields off a record from the main session', () => {
    const hints = hintsFromHookInput('stop', 'req_2', { session_id: SESSION, cwd: main }, 'cli');

    const context = runWithRequestHints(hints, recordContext);

    expect(context).not.toHaveProperty('agent_id');
    expect(context).toMatchObject({ hook: 'stop', via: 'cli', branch: 'main' });
  });

  it("writes one line per handled request into the session's run folder", () => {
    const hints = hintsFromHookInput('pre-tool-use', 'req_3', subagentInput(worktree), 'daemon');

    runWithRequestHints(hints, () => recordHookRequest({ durationMs: 42, outcome: 'timeout' }));

    expect(lines('hook-requests.jsonl')).toEqual([
      expect.objectContaining({
        hook: 'pre-tool-use',
        agent_id: 'a1b2c3',
        tool: 'Bash',
        branch: 'feat/builder',
        duration_ms: 42,
        outcome: 'timeout',
      }),
    ]);
  });

  it("attributes a subagent's tool call in the run's tool log", () => {
    const input = {
      ...subagentInput(worktree),
      tool_input: { command: 'ls' },
      tool_response: 'ok',
    };
    const hints = hintsFromHookInput('post-tool-use', 'req_4', input, 'daemon');

    runWithRequestHints(hints, () => handlePostToolUse(input as never));

    expect(lines('tool_calls.jsonl')).toEqual([
      expect.objectContaining({
        tool: 'Bash',
        agent_id: 'a1b2c3',
        agent_type: 'autonomous-builder',
        branch: 'feat/builder',
      }),
    ]);
  });
});
