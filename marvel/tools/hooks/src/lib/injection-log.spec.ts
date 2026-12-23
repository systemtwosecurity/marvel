/**
 * Durable injection log — the sink the lesson-utility ledger reads injections from.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appendInjection,
  editJoinKey,
  readInjections,
  injectionLogPath,
  type InjectionRecord,
} from './injection-log';

function tmpRun(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-inj-'));
}

const rec = (over: Partial<InjectionRecord> = {}): InjectionRecord => ({
  timestamp: '2026-06-30T12:00:00.000Z',
  file: editJoinKey('foo.ts'),
  packs: ['alpha'],
  lessons: [{ pack: 'alpha', title: 'L1' }],
  ...over,
});

describe('injection-log', () => {
  it('round-trips appended records in order', () => {
    const dir = tmpRun();
    appendInjection(dir, rec({ file: editJoinKey('a.ts') }));
    appendInjection(dir, rec({ file: editJoinKey('b.ts'), lessons: [{ pack: 'beta', title: 'L2' }] }));

    const out = readInjections(dir);
    expect(out).toHaveLength(2);
    expect(out.map((r) => r.file)).toEqual([editJoinKey('a.ts'), editJoinKey('b.ts')]);
    expect(out[1].lessons).toEqual([{ pack: 'beta', title: 'L2' }]);
  });

  it('survives an arbitrary number of appends (no eviction — the whole point)', () => {
    const dir = tmpRun();
    for (let i = 0; i < 100; i++) appendInjection(dir, rec({ file: editJoinKey(`f${i}.ts`) }));
    // `recentActivity` in run.json is a capped ring buffer; this log must keep all 100.
    expect(readInjections(dir)).toHaveLength(100);
  });

  it('returns [] when the log is absent', () => {
    expect(readInjections(tmpRun())).toEqual([]);
  });

  it('skips malformed lines without poisoning the corpus', () => {
    const dir = tmpRun();
    appendInjection(dir, rec({ file: editJoinKey('good.ts') }));
    fs.appendFileSync(injectionLogPath(dir), 'not-json\n');
    fs.appendFileSync(injectionLogPath(dir), JSON.stringify({ no: 'lessons' }) + '\n');
    appendInjection(dir, rec({ file: editJoinKey('good2.ts') }));

    const out = readInjections(dir);
    expect(out.map((r) => r.file)).toEqual([editJoinKey('good.ts'), editJoinKey('good2.ts')]);
  });

  it('append is fail-open on an unwritable path (never throws)', () => {
    // A directory that does not exist → appendFileSync would throw; must be swallowed.
    expect(() => appendInjection('/nonexistent-marvel-dir/nope', rec())).not.toThrow();
  });
});
