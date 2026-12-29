/**
 * Per-edit adherence join.
 *
 * Driven through the real log writers and a real run tree — the whole point of these tests is
 * that what `post-tool-use` appends can actually be joined back to what `pre-tool-use` appended.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ADHERENCE_JOIN_WINDOW_MS, buildAdherenceReport, renderAdherence } from './adherence';
import { appendEditOutcome, appendInjection, editJoinKey } from './injection-log';

const T0 = Date.parse('2026-07-27T12:00:00.000Z');
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

describe('buildAdherenceReport', () => {
  let marvelRoot: string;
  let runDir: string;

  beforeEach(() => {
    marvelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-adherence-'));
    runDir = path.join(marvelRoot, 'runs', 'run-1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ runId: 'run-1' }));
  });

  afterEach(() => {
    fs.rmSync(marvelRoot, { recursive: true, force: true });
  });

  const inject = (offsetMs: number, file: string, packs: string[]) =>
    appendInjection(runDir, {
      timestamp: at(offsetMs),
      file: editJoinKey(file),
      packs,
      lessons: packs.map((pack) => ({ pack, title: `${pack} lesson` })),
    });

  const edit = (offsetMs: number, file: string, ok: boolean) =>
    appendEditOutcome(runDir, {
      timestamp: at(offsetMs),
      file: editJoinKey(file),
      formatOk: true,
      lintOk: ok,
    });

  const report = (minEdits = 1) => buildAdherenceReport({ marvelRoot, minEdits });

  it('scores a pack on the edits it was injected for, and the rest as baseline', () => {
    inject(0, 'a.ts', ['testing']);
    edit(1_000, 'a.ts', true);
    inject(10_000, 'b.ts', ['testing']);
    edit(11_000, 'b.ts', false);
    edit(20_000, 'c.ts', true); // no injection — baseline
    edit(30_000, 'd.ts', true);

    const r = report();

    expect(r.rows).toEqual([{ pack: 'testing', edits: 2, clean: 1, cleanRate: 0.5 }]);
    expect(r.baselineEdits).toBe(2);
    expect(r.baselineCleanRate).toBe(1);
  });

  it('credits every pack that contributed to the same injection', () => {
    inject(0, 'a.ts', ['testing', 'code-quality']);
    edit(1_000, 'a.ts', true);

    expect(
      report()
        .rows.map((row) => row.pack)
        .sort(),
    ).toEqual(['code-quality', 'testing']);
  });

  it('scores a reminder-only injection against its pack, not the baseline', () => {
    // A re-injection reminder carries titles the model has already seen, so it
    // has no `lessons` entries — but the pack was still on screen for that edit.
    // Scoring it as baseline puts a real injection in the control arm.
    appendInjection(runDir, {
      timestamp: at(0),
      file: editJoinKey('a.ts'),
      packs: ['testing'],
      lessons: [],
    });
    edit(1_000, 'a.ts', false);

    const r = report();
    expect(r.rows).toEqual([{ pack: 'testing', edits: 1, clean: 0, cleanRate: 0 }]);
    expect(r.baselineEdits).toBe(0);
  });

  it('gives an edit the LATEST preceding injection, leaving the older one for the next edit', () => {
    // Two sends land before the first edit. The edit is scored against the send
    // that was most recently on screen, not the oldest unclaimed one — and the
    // older send is still claimable by the next edit inside the window, so
    // neither send is silently dropped from the injected arm.
    inject(0, 'a.ts', ['code-quality']);
    inject(10_000, 'a.ts', ['testing']);
    edit(11_000, 'a.ts', false);
    edit(20_000, 'a.ts', true);

    const rows = [...report().rows].sort((a, b) => a.pack.localeCompare(b.pack));
    expect(rows).toEqual([
      { pack: 'code-quality', edits: 1, clean: 1, cleanRate: 1 },
      { pack: 'testing', edits: 1, clean: 0, cleanRate: 0 },
    ]);
  });

  it('keeps same-named files in different directories from claiming each other', () => {
    // Names such as index.ts recur across a monorepo's directories, so a
    // basename join would hand the site injection to the unrelated api edit and
    // charge site-react with a dirty edit it was never shown for.
    inject(0, 'apps/site/src/index.ts', ['site-react']);
    edit(1_000, 'packages/api/src/index.ts', false);

    const r = report();
    expect(r.rows).toEqual([]);
    expect(r.baselineEdits).toBe(1);
  });

  it('counts a multi-lesson pack once per edit, not once per lesson', () => {
    appendInjection(runDir, {
      timestamp: at(0),
      file: editJoinKey('a.ts'),
      packs: ['testing'],
      lessons: [
        { pack: 'testing', title: 'one' },
        { pack: 'testing', title: 'two' },
      ],
    });
    edit(1_000, 'a.ts', true);

    expect(report().rows[0].edits).toBe(1);
  });

  it('does not let one injection claim credit for a later edit of the same file', () => {
    // pre-tool-use suppresses re-injection for a recently-shown file, so the second edit
    // genuinely arrives with nothing shown for it. It belongs to the baseline.
    inject(0, 'a.ts', ['testing']);
    edit(1_000, 'a.ts', true);
    edit(2_000, 'a.ts', false);

    const r = report();
    expect(r.rows).toEqual([{ pack: 'testing', edits: 1, clean: 1, cleanRate: 1 }]);
    expect(r.baselineEdits).toBe(1);
    expect(r.baselineCleanRate).toBe(0);
  });

  it('drops an injection too old to have plausibly caused the edit', () => {
    inject(0, 'a.ts', ['testing']);
    edit(ADHERENCE_JOIN_WINDOW_MS + 1_000, 'a.ts', true);

    const r = report();
    expect(r.rows).toEqual([]);
    expect(r.baselineEdits).toBe(1);
  });

  it('never attributes an edit to an injection for a different file', () => {
    inject(0, 'other.ts', ['testing']);
    edit(1_000, 'a.ts', false);

    expect(report().rows).toEqual([]);
    expect(report().baselineEdits).toBe(1);
  });

  it('ignores edits where neither formatter nor linter ran', () => {
    inject(0, 'a.md', ['testing']);
    appendEditOutcome(runDir, { timestamp: at(1_000), file: editJoinKey('a.md') });

    const r = report();
    expect(r.rows).toEqual([]);
    expect(r.baselineEdits).toBe(0);
  });

  it('treats a format failure as unclean even when lint passed', () => {
    inject(0, 'a.ts', ['testing']);
    appendEditOutcome(runDir, {
      timestamp: at(1_000),
      file: editJoinKey('a.ts'),
      formatOk: false,
      lintOk: true,
    });

    expect(report().rows[0].cleanRate).toBe(0);
  });

  it('withholds packs with too few joined edits to mean anything', () => {
    inject(0, 'a.ts', ['testing']);
    edit(1_000, 'a.ts', true);

    expect(buildAdherenceReport({ marvelRoot, minEdits: 5 }).rows).toEqual([]);
  });

  it('returns an empty report rather than throwing when no runs exist', () => {
    fs.rmSync(path.join(marvelRoot, 'runs'), { recursive: true, force: true });

    expect(buildAdherenceReport({ marvelRoot })).toEqual({
      rows: [],
      baselineEdits: 0,
      baselineCleanRate: 0,
    });
  });

  it('aggregates across runs and skips non-run directories', () => {
    inject(0, 'a.ts', ['testing']);
    edit(1_000, 'a.ts', true);
    const other = path.join(marvelRoot, 'runs', 'run-2');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'run.json'), JSON.stringify({ runId: 'run-2' }));
    appendInjection(other, {
      timestamp: at(0),
      file: editJoinKey('z.ts'),
      packs: ['testing'],
      lessons: [{ pack: 'testing', title: 't' }],
    });
    appendEditOutcome(other, { timestamp: at(1_000), file: editJoinKey('z.ts'), lintOk: false });
    // _aggregate holds the ledger, not a run; a stray log there must not be counted.
    const agg = path.join(marvelRoot, 'runs', '_aggregate');
    fs.mkdirSync(agg, { recursive: true });
    fs.writeFileSync(path.join(agg, 'run.json'), JSON.stringify({ runId: '_aggregate' }));
    appendEditOutcome(agg, { timestamp: at(1_000), file: editJoinKey('q.ts'), lintOk: true });

    const r = report();
    expect(r.rows).toEqual([{ pack: 'testing', edits: 2, clean: 1, cleanRate: 0.5 }]);
    expect(r.baselineEdits).toBe(0);
  });

  it('renders the baseline denominator alongside every pack rate', () => {
    inject(0, 'a.ts', ['testing']);
    edit(1_000, 'a.ts', true);
    edit(2_000, 'b.ts', false);

    const out = renderAdherence(report());
    expect(out).toContain('| testing | 1 | 1 | 100% | +100% |');
    expect(out).toContain('0% clean of 1');
  });
});
