import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectActiveGoal, deriveTranscriptPath } from './active-goal';

function writeTranscript(tmp: string, entries: unknown[]): string {
  const f = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return f;
}

describe('detectActiveGoal', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-active-goal-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('returns undefined for a missing transcript', () => {
    expect(detectActiveGoal(path.join(tmp, 'absent.jsonl'))).toBeUndefined();
  });

  it('returns undefined when transcript has no goal markers', () => {
    const f = writeTranscript(tmp, [
      { type: 'user', message: 'hi' },
      { type: 'assistant', message: 'hello' },
    ]);
    expect(detectActiveGoal(f)).toBeUndefined();
  });

  it('returns true when last goal marker is goal_set', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set', payload: 'tests pass' },
    ]);
    expect(detectActiveGoal(f)).toBe(true);
  });

  it('returns false when last goal marker is goal_met (active → met)', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_met' },
    ]);
    expect(detectActiveGoal(f)).toBe(false);
  });

  it('returns false when last goal marker is goal_cleared', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_cleared' },
    ]);
    expect(detectActiveGoal(f)).toBe(false);
  });

  it('returns false when last goal marker is goal_clear (alias)', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_clear' },
    ]);
    expect(detectActiveGoal(f)).toBe(false);
  });

  it('ignores goal_status — pure read, never flips state', () => {
    // After a met goal, the user querying with /goal status should not
    // re-activate: that would inflate goal_active in telemetry.
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_met' },
      { type: 'system', subtype: 'goal_status' },
    ]);
    expect(detectActiveGoal(f)).toBe(false);
  });

  it('returns true after re-running /goal mid-session (new goal_set wins)', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_met' },
      { type: 'system', subtype: 'goal_set' },
    ]);
    expect(detectActiveGoal(f)).toBe(true);
  });

  it('skips malformed JSONL lines and keeps scanning', () => {
    const f = path.join(tmp, 'mixed.jsonl');
    fs.writeFileSync(
      f,
      ['not-json', JSON.stringify({ type: 'system', subtype: 'goal_set' }), '{partial'].join('\n'),
    );
    expect(detectActiveGoal(f)).toBe(true);
  });

  it('ignores entries whose type is not "system"', () => {
    const f = writeTranscript(tmp, [
      { type: 'user', subtype: 'goal_set' },
      { type: 'assistant', subtype: 'goal_set' },
    ]);
    expect(detectActiveGoal(f)).toBeUndefined();
  });

  it('returns undefined for unknown goal_* subtype (fallthrough)', () => {
    const f = writeTranscript(tmp, [
      { type: 'system', subtype: 'goal_set' },
      { type: 'system', subtype: 'goal_unknown_future_marker' },
    ]);
    expect(detectActiveGoal(f)).toBeUndefined();
  });

  it('returns undefined when path is undefined', () => {
    expect(detectActiveGoal(undefined)).toBeUndefined();
  });
});

describe('deriveTranscriptPath', () => {
  it('returns undefined without sessionId', () => {
    expect(deriveTranscriptPath(undefined, '/anything')).toBeUndefined();
  });

  it('returns undefined when neither primary path nor fallback dir exists', () => {
    expect(deriveTranscriptPath('nonexistent-session-id', '/zzz/nope')).toBeUndefined();
  });
});
