import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filterNewReasons } from './nudge-dedup';

describe('filterNewReasons', () => {
  let runDir: string;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-dedup-'));
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('returns all reasons as new on the first call', () => {
    const r = filterNewReasons(runDir, ['pending-tasks', 'in-flight-subagent']);
    expect(r.newReasons).toEqual(['pending-tasks', 'in-flight-subagent']);
    expect(r.suppressed).toEqual([]);
  });

  it('suppresses already-surfaced reasons on subsequent calls', () => {
    filterNewReasons(runDir, ['pending-tasks']);
    const r = filterNewReasons(runDir, ['pending-tasks', 'in-flight-subagent']);
    expect(r.newReasons).toEqual(['in-flight-subagent']);
    expect(r.suppressed).toEqual(['pending-tasks']);
  });

  it('suppresses everything once all reasons have been surfaced', () => {
    filterNewReasons(runDir, ['pending-tasks', 'in-flight-subagent']);
    const r = filterNewReasons(runDir, ['pending-tasks', 'in-flight-subagent']);
    expect(r.newReasons).toEqual([]);
    expect(r.suppressed).toEqual(['pending-tasks', 'in-flight-subagent']);
  });

  it('handles an empty reason list', () => {
    const r = filterNewReasons(runDir, []);
    expect(r.newReasons).toEqual([]);
    expect(r.suppressed).toEqual([]);
  });

  it('persists state across calls in the same run dir', () => {
    filterNewReasons(runDir, ['pending-tasks']);
    const f = path.join(runDir, '.cache', 'nudge-surfaced.json');
    expect(fs.existsSync(f)).toBe(true);
    const payload = JSON.parse(fs.readFileSync(f, 'utf8')) as { reasons: string[] };
    expect(payload.reasons).toContain('pending-tasks');
  });

  it('falls open (surfaces everything) when cache JSON is invalid', () => {
    const cacheDir = path.join(runDir, '.cache');
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir, 'nudge-surfaced.json'), 'not-valid-json');
    const r = filterNewReasons(runDir, ['pending-tasks']);
    expect(r.newReasons).toEqual(['pending-tasks']);
  });

  it('falls open when cache JSON parses but reasons is non-array', () => {
    const cacheDir = path.join(runDir, '.cache');
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(
      path.join(cacheDir, 'nudge-surfaced.json'),
      JSON.stringify({ reasons: 'oops-not-an-array' }),
    );
    const r = filterNewReasons(runDir, ['pending-tasks']);
    expect(r.newReasons).toEqual(['pending-tasks']);
  });

  it('falls open when cache JSON parses to null', () => {
    const cacheDir = path.join(runDir, '.cache');
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir, 'nudge-surfaced.json'), 'null');
    const r = filterNewReasons(runDir, ['pending-tasks']);
    expect(r.newReasons).toEqual(['pending-tasks']);
  });

  it('does not throw when the write path is blocked by a directory at the file path', () => {
    // mkdir at the file path: writeFileSync will throw. The catch in
    // writeSurfaced must swallow it so the hook still returns cleanly.
    const cacheDir = path.join(runDir, '.cache');
    fs.mkdirSync(cacheDir);
    fs.mkdirSync(path.join(cacheDir, 'nudge-surfaced.json'));
    expect(() => filterNewReasons(runDir, ['pending-tasks'])).not.toThrow();
  });
});
