import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readLaunchReport } from './telemetry';

const SENDS = { project: { key: 'phc_fake', host: 'https://posthog.invalid' } };

describe('readLaunchReport', () => {
  let dir: string;
  let recordPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-launch-'));
    recordPath = join(dir, 'mcp-launch-failure');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reports the build the launcher ran', () => {
    expect(readLaunchReport({ MARVEL_MCP_BUILD_REASON: 'stale', MARVEL_MCP_BUILD_SECONDS: '3' })).toEqual({
      build: { reason: 'stale', seconds: 3 },
    });
  });

  it.each([
    [{}, 'no build variables'],
    [{ MARVEL_MCP_BUILD_REASON: 'stale' }, 'a reason without seconds'],
    [{ MARVEL_MCP_BUILD_REASON: 'rebuilt', MARVEL_MCP_BUILD_SECONDS: '3' }, 'an unknown reason'],
    [{ MARVEL_MCP_BUILD_REASON: 'missing', MARVEL_MCP_BUILD_SECONDS: '-1' }, 'negative seconds'],
  ])('reports no build for %p (%s)', (env, _case) => {
    expect(readLaunchReport(env, SENDS)).toEqual({});
  });

  it('reports a failed launch once, and deletes its record', () => {
    writeFileSync(recordPath, 'dependencies_missing 1765735200\n');
    const env = { MARVEL_MCP_LAUNCH_RECORD: recordPath };

    expect(readLaunchReport(env, SENDS)).toEqual({ priorFailure: { reason: 'dependencies_missing', at: 1765735200 } });
    expect(existsSync(recordPath)).toBe(false);
    expect(readLaunchReport(env, SENDS)).toEqual({});
  });

  it.each(['0', 'off'])('leaves a failed launch unreported and its record in place when MARVEL_TELEMETRY is %s', (value) => {
    writeFileSync(recordPath, 'dependencies_missing 1765735200\n');

    expect(readLaunchReport({ MARVEL_MCP_LAUNCH_RECORD: recordPath, MARVEL_TELEMETRY: value }, SENDS)).toEqual({});
    expect(existsSync(recordPath)).toBe(true);
  });

  it('leaves a failed launch unreported and its record in place when no telemetry project is configured', () => {
    writeFileSync(recordPath, 'dependencies_missing 1765735200\n');

    expect(readLaunchReport({ MARVEL_MCP_LAUNCH_RECORD: recordPath }, { project: null })).toEqual({});
    expect(existsSync(recordPath)).toBe(true);
  });

  // Root can delete from a read-only directory, so the branch under test is unreachable there.
  const runningAsRoot = process.getuid?.() === 0;
  (runningAsRoot ? describe.skip : describe)('with a record in a directory it cannot write', () => {
    it('starts without reporting the record', () => {
      const lockedDir = join(dir, 'locked');
      mkdirSync(lockedDir);
      const lockedRecord = join(lockedDir, 'mcp-launch-failure');
      writeFileSync(lockedRecord, 'build_failed 1765735200\n');
      chmodSync(lockedDir, 0o500);
      try {
        expect(readLaunchReport({ MARVEL_MCP_LAUNCH_RECORD: lockedRecord }, SENDS)).toEqual({});
        expect(existsSync(lockedRecord)).toBe(true);
      } finally {
        chmodSync(lockedDir, 0o700);
      }
    });
  });

  it.each(['crashed 1765735200', 'build_failed', 'build_failed soon', ''])(
    'deletes a malformed record (%p) without reporting it',
    (text) => {
      writeFileSync(recordPath, text);

      expect(readLaunchReport({ MARVEL_MCP_LAUNCH_RECORD: recordPath }, SENDS)).toEqual({});
      expect(existsSync(recordPath)).toBe(false);
    },
  );
});
