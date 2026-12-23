import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decideReap, EMPTY_IDLE_SHUTDOWN_MS, sessionOwnerFrom, type ReapState } from './daemon-reaper';

const NOW = 1_000_000_000;

function spawnOwner(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(child));
    child.once('error', reject);
  });
}

function exitOf(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
}

describe('decideReap', () => {
  let projectDir: string;
  const owners: ChildProcess[] = [];

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-reaper-'));
  });

  afterEach(async () => {
    for (const owner of owners.splice(0)) {
      owner.kill('SIGKILL');
      await exitOf(owner);
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function state(over: Partial<ReapState> = {}): ReapState {
    return {
      projectDir,
      sessionOwners: new Map(),
      activeSessionCount: 1,
      lastRequestAt: NOW,
      now: NOW,
      ...over,
    };
  }

  it('keeps a session whose Claude Code process is alive', async () => {
    const owner = await spawnOwner();
    owners.push(owner);

    expect(decideReap(state({ sessionOwners: new Map([['live', owner.pid!]]) }))).toEqual({ kind: 'none' });
  });

  // Signalling pid 1 as a non-root user is the EPERM case; root may signal it.
  (process.getuid?.() === 0 ? describe.skip : describe)('as a non-root user', () => {
    it("keeps a session whose owner exists but can't be signalled", () => {
      expect(decideReap(state({ sessionOwners: new Map([['other-user', 1]]) }))).toEqual({ kind: 'none' });
    });
  });

  it('releases only the sessions whose Claude Code process exited', async () => {
    const live = await spawnOwner();
    const dead = await spawnOwner();
    owners.push(live);
    dead.kill('SIGKILL');
    await exitOf(dead);

    const decision = decideReap(
      state({
        sessionOwners: new Map([
          ['live', live.pid!],
          ['dead', dead.pid!],
        ]),
        activeSessionCount: 2,
      }),
    );

    expect(decision).toEqual({ kind: 'release', sessionIds: ['dead'] });
  });

  it('shuts down once the project directory is removed, even with live sessions', async () => {
    const owner = await spawnOwner();
    owners.push(owner);
    fs.rmSync(projectDir, { recursive: true, force: true });

    expect(decideReap(state({ sessionOwners: new Map([['live', owner.pid!]]) }))).toEqual({
      kind: 'shutdown',
      reason: 'project-dir-removed',
    });
  });

  it('shuts down an empty daemon after the idle window, not before', () => {
    const empty = { activeSessionCount: 0, lastRequestAt: NOW - EMPTY_IDLE_SHUTDOWN_MS };

    expect(decideReap(state({ ...empty, now: NOW - 1 }))).toEqual({ kind: 'none' });
    expect(decideReap(state(empty))).toEqual({ kind: 'shutdown', reason: 'idle' });
  });

  it('shuts down for a removed project dir before releasing dead sessions', async () => {
    const dead = await spawnOwner();
    dead.kill('SIGKILL');
    await exitOf(dead);
    fs.rmSync(projectDir, { recursive: true, force: true });

    expect(decideReap(state({ sessionOwners: new Map([['dead', dead.pid!]]) }))).toEqual({
      kind: 'shutdown',
      reason: 'project-dir-removed',
    });
  });

  it('releases dead sessions before idling out, so their session-end still runs', async () => {
    const dead = await spawnOwner();
    dead.kill('SIGKILL');
    await exitOf(dead);

    expect(
      decideReap(
        state({
          sessionOwners: new Map([['dead', dead.pid!]]),
          activeSessionCount: 0,
          lastRequestAt: NOW - EMPTY_IDLE_SHUTDOWN_MS,
        }),
      ),
    ).toEqual({ kind: 'release', sessionIds: ['dead'] });
  });

  it('never idles out a daemon that still has registered sessions', () => {
    expect(
      decideReap(state({ activeSessionCount: 1, lastRequestAt: NOW - 10 * EMPTY_IDLE_SHUTDOWN_MS })),
    ).toEqual({ kind: 'none' });
  });
});

describe('sessionOwnerFrom', () => {
  const startup = { session_id: 's1', source: 'startup' };

  it('registers the owner of a startup session-start', () => {
    expect(sessionOwnerFrom('session-start', 4242, startup)).toEqual({ sessionId: 's1', pid: 4242 });
  });

  it.each([
    ['another hook', 'pre-tool-use', 4242, startup],
    ['a missing session id', 'session-start', 4242, { source: 'startup' }],
    ['an empty session id', 'session-start', 4242, { session_id: '', source: 'startup' }],
    ['pid 1', 'session-start', 1, startup],
    ['pid 0', 'session-start', 0, startup],
    ['a negative pid', 'session-start', -5, startup],
    ['a fractional pid', 'session-start', 1.5, startup],
    ['a string pid', 'session-start', '4242', startup],
    ['no pid', 'session-start', undefined, startup],
  ])('registers nothing for %s', (_, hook, ownerPid, input) => {
    expect(sessionOwnerFrom(hook, ownerPid, input)).toBeUndefined();
  });
});
