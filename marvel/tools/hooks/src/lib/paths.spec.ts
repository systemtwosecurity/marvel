import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findRunDir } from './paths';
import { clearAllRunDirs } from './resolve-context';

describe('findRunDir picks the most recently started run', () => {
  let root: string;
  let runsDir: string;
  const originalMarvelRoot = process.env.MARVEL_ROOT;
  const originalRunDir = process.env.MARVEL_RUN_DIR;

  function writeRun(name: string, state: Record<string, unknown>, mtimeSeconds: number): string {
    const runDir = path.join(runsDir, name);
    fs.mkdirSync(runDir, { recursive: true });
    const runJson = path.join(runDir, 'run.json');
    fs.writeFileSync(runJson, JSON.stringify(state));
    fs.utimesSync(runJson, mtimeSeconds, mtimeSeconds);
    return runDir;
  }

  const now = Math.floor(Date.now() / 1000);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'find-run-dir-'));
    fs.mkdirSync(path.join(root, 'packs'), { recursive: true });
    runsDir = path.join(root, 'runs');
    fs.mkdirSync(runsDir);
    process.env.MARVEL_ROOT = root;
    delete process.env.MARVEL_RUN_DIR;
    clearAllRunDirs();
  });

  afterEach(() => {
    if (originalMarvelRoot === undefined) delete process.env.MARVEL_ROOT;
    else process.env.MARVEL_ROOT = originalMarvelRoot;
    if (originalRunDir === undefined) delete process.env.MARVEL_RUN_DIR;
    else process.env.MARVEL_RUN_DIR = originalRunDir;
    clearAllRunDirs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Session A starts, session B starts later, then A's SessionEnd hook writes
  // `endedAt` into A's run.json. A's file is now the most recently modified.
  it('returns the later-started run when an earlier run.json was rewritten after it', () => {
    writeRun(
      'run-a',
      { sessionId: 'a', startedAt: '2026-10-08T08:00:00.000Z', endedAt: '2026-10-08T09:30:00.000Z' },
      now,
    );
    const runB = writeRun('run-b', { sessionId: 'b', startedAt: '2026-10-08T09:00:00.000Z' }, now - 60);

    expect(findRunDir()).toBe(runB);
  });

  it('applies the same order among runs that belong to one session', () => {
    writeRun('run-first', { sessionId: 's1', startedAt: '2026-10-08T08:00:00.000Z' }, now);
    const second = writeRun(
      'run-second',
      { sessionId: 's1', startedAt: '2026-10-08T09:00:00.000Z' },
      now - 60,
    );
    writeRun('run-other', { sessionId: 's2', startedAt: '2026-10-08T10:00:00.000Z' }, now);

    expect(findRunDir('s1')).toBe(second);
  });

  it('ranks a run.json with no readable startedAt below one that has it', () => {
    writeRun('run-no-start', { sessionId: 'a' }, now);
    writeRun('run-bad-start', { sessionId: 'a', startedAt: 'not a date' }, now);
    const dated = writeRun(
      'run-dated',
      { sessionId: 'b', startedAt: '2026-10-08T09:00:00.000Z' },
      now - 60,
    );

    expect(findRunDir()).toBe(dated);
  });

  // Hooks rewrite run.json with a plain writeFileSync, so a reader can see the live run's file
  // empty or cut off part way through a write.
  it('keeps a run whose run.json is caught mid-write ahead of an earlier-started run', () => {
    writeRun(
      'run-earlier',
      { sessionId: 'a', startedAt: new Date((now - 3600) * 1000).toISOString() },
      now - 3600,
    );
    const live = path.join(runsDir, 'run-live');
    fs.mkdirSync(live);
    fs.writeFileSync(path.join(live, 'run.json'), '{"sessionId":"b","startedAt":"20');

    expect(findRunDir()).toBe(live);
  });

  it('still resolves a run whose run.json has no startedAt when it is the only one', () => {
    const only = writeRun('run-only', { sessionId: 's1' }, now);

    expect(findRunDir()).toBe(only);
    expect(findRunDir('s1')).toBe(only);
  });
});
