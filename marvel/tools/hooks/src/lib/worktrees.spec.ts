/**
 * Cross-worktree correction discovery.
 *
 * The collector is the read side of `/marvel-reflect --all-worktrees`: it must
 * apply the same pending-correction filter as findDomainCandidates, honor the
 * age window, and dedupe repeated content across worktrees — otherwise the
 * promotion report double-counts the same correction captured in two places.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  parseWorktreePorcelain,
  collectCrossWorktreeCorrections,
  filterAlreadyPromoted,
} from './worktrees';
import type { Guidance } from '../types/implicit-marvel';
import { widenTo } from './mock-boundary.testing';

describe('parseWorktreePorcelain', () => {
  it('extracts every worktree path, including nested names and strays outside the base dir', () => {
    const fixture = [
      'worktree /home/dev/acme/shop/worktrees/main',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /home/dev/acme/shop/worktrees/bugfix/foo',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/bugfix/foo',
      '',
      'worktree /home/dev/elsewhere/standalone',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      '',
    ].join('\n');

    expect(parseWorktreePorcelain(fixture)).toEqual([
      '/home/dev/acme/shop/worktrees/main',
      '/home/dev/acme/shop/worktrees/bugfix/foo',
      '/home/dev/elsewhere/standalone',
    ]);
  });

  it('returns empty for empty or non-porcelain input', () => {
    expect(parseWorktreePorcelain('')).toEqual([]);
    expect(parseWorktreePorcelain('branch refs/heads/main\nHEAD abc\n')).toEqual([]);
  });
});

describe('collectCrossWorktreeCorrections', () => {
  const now = new Date('2026-07-28T12:00:00Z');
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

  const row = (over: Partial<Guidance> & Pick<Guidance, 'content'>): Guidance =>
    ({
      id: `G-${over.content.slice(0, 8)}`,
      timestamp: daysAgo(1),
      runId: 'r1',
      type: 'correction',
      confidence: 0.8,
      context: {},
      reflectionStatus: 'pending',
      category: 'platform',
      ...over,
    });

  let rootA: string;
  let rootB: string;

  const writeRun = async (root: string, runName: string, rows: Guidance[], withRunJson = true) => {
    const runDir = path.join(root, 'marvel', 'runs', runName);
    await fs.mkdir(runDir, { recursive: true });
    if (withRunJson) {
      await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify({ runId: runName }));
    }
    await fs.writeFile(
      path.join(runDir, 'guidance.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  };

  beforeEach(async () => {
    rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-wt-a-'));
    rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-wt-b-'));
  });

  afterEach(async () => {
    await fs.rm(rootA, { recursive: true, force: true });
    await fs.rm(rootB, { recursive: true, force: true });
  });

  it('filters to pending corrections in the window and dedupes across worktrees', async () => {
    await writeRun(rootA, 'run--20260727-000000-a', [
      row({ content: "don't reword the button labels, the copy is final" }),
      // One row per filter half, so an ||→&& mutation on the type/status
      // filter fails a test instead of passing vacuously.
      row({ content: 'a pending non-correction', type: 'direction' }),
      row({ content: 'an already-declined correction', reflectionStatus: 'rejected' }),
      row({ content: 'an ancient correction', timestamp: daysAgo(40) }),
      // Unparseable timestamp → NaN age → excluded by the !(age <= max) form.
      row({ content: 'a timeless correction', timestamp: 'not-a-date' }),
      // Shape-invalid row from a foreign store must be skipped, not thrown on.
      widenTo<Guidance>()({ id: 'G-no-content', timestamp: now.toISOString(), runId: 'r', type: 'correction', reflectionStatus: 'pending' }),
    ]);
    // rootB repeats rootA's correction (case differs) — dedupe keeps the first.
    await writeRun(rootB, 'other--20260727-000000-b', [
      row({ content: "DON'T reword the button labels, the copy is final" }),
    ]);

    const results = collectCrossWorktreeCorrections([rootA, rootB], { now });

    expect(results).toHaveLength(1);
    expect(results[0].worktree).toBe(rootA);
    expect(results[0].guidance.map((g) => g.content)).toEqual([
      "don't reword the button labels, the copy is final",
    ]);
  });

  it('collects run dirs without run.json but skips meta dirs', async () => {
    // No run.json gate: findDomainCandidates reads every real run dir, and a
    // guidance.jsonl orphaned by a missing run.json still holds real
    // corrections. Meta dirs (dot/underscore) stay excluded.
    await writeRun(rootA, 'no-runjson--20260727-000000-c', [row({ content: 'orphaned row' })], false);
    await writeRun(rootA, '_aggregate', [row({ content: 'meta-dir row' })]);
    await writeRun(rootA, '.cache', [row({ content: 'dot-dir row' })]);

    const results = collectCrossWorktreeCorrections([rootA], { now });
    expect(results).toHaveLength(1);
    expect(results[0].guidance.map((g) => g.content)).toEqual(['orphaned row']);
  });

  it('reads guidance-archive.jsonl alongside run dirs and dedupes the overlap', async () => {
    // The archive is the only survivor when a session's Stop hook never fired
    // or marvel/runs was pruned — findDomainCandidates reads it, so the
    // cross-worktree collector must too.
    await writeRun(rootA, 'run--20260727-000000-e', [row({ content: 'run-store correction' })]);
    await fs.writeFile(
      path.join(rootA, 'marvel', 'guidance-archive.jsonl'),
      [
        JSON.stringify(row({ content: 'run-store correction' })), // overlap — deduped
        JSON.stringify(row({ content: 'archive-only correction' })),
      ].join('\n') + '\n',
    );

    const results = collectCrossWorktreeCorrections([rootA], { now });
    expect(results).toHaveLength(1);
    expect(results[0].guidance.map((g) => g.content)).toEqual([
      'run-store correction',
      'archive-only correction',
    ]);
  });

  it('filters harness-generated rows (isSystemGeneratedPrompt)', async () => {
    await writeRun(rootA, 'run--20260727-000000-f', [
      row({ content: '<task-notification>\n<task-id>task-1</task-id> finished' }),
      row({ content: 'a genuine correction' }),
    ]);

    const results = collectCrossWorktreeCorrections([rootA], { now });
    expect(results).toHaveLength(1);
    expect(results[0].guidance.map((g) => g.content)).toEqual(['a genuine correction']);
  });

  it('honors a custom maxAgeDays window', async () => {
    await writeRun(rootA, 'run--20260720-000000-d', [
      row({ content: 'eight days old', timestamp: daysAgo(8) }),
    ]);

    expect(collectCrossWorktreeCorrections([rootA], { now, maxAgeDays: 7 })).toEqual([]);
    expect(
      collectCrossWorktreeCorrections([rootA], { now, maxAgeDays: 10 })[0].guidance,
    ).toHaveLength(1);
  });

  it('ignores roots that are not MARVEL worktrees', async () => {
    expect(collectCrossWorktreeCorrections(['/nonexistent/path', rootB], { now })).toEqual([]);
  });
});

describe('filterAlreadyPromoted', () => {
  const entry = (worktree: string, contents: string[]) => ({
    worktree,
    guidance: contents.map(
      (content): Guidance =>
        ({
          id: 'G',
          timestamp: '2026-07-28T00:00:00Z',
          runId: 'r',
          type: 'correction',
          content,
          confidence: 0.8,
          context: {},
          reflectionStatus: 'pending',
        }),
    ),
  });

  it('drops rows already quoted in a corpus lesson, case-insensitively', () => {
    const lessonTexts = [
      'Keep approved copy as written — provenance: "don\'t reword the button labels, the copy is final, we\'re only fixing the layout"',
    ];
    const out = filterAlreadyPromoted(
      [entry('/wt/a', ["DON'T reword the button labels, the copy is final, we're only fixing the layout", 'a novel correction'])],
      lessonTexts,
    );
    expect(out).toHaveLength(1);
    expect(out[0].guidance.map((g) => g.content)).toEqual(['a novel correction']);
  });

  it('keeps rows the corpus does not contain and drops empty result groups', () => {
    const out = filterAlreadyPromoted(
      [entry('/wt/a', ['already promoted']), entry('/wt/b', ['still new'])],
      ['lesson body: already promoted'],
    );
    expect(out).toHaveLength(1);
    expect(out[0].worktree).toBe('/wt/b');
  });
});
