/**
 * Tests for the typed-op applier. Deterministic; writes to a
 * temp packs dir.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyReconcileOps, type ReconcileApplyItem } from './reconcile-apply';
import type { Lesson } from '../guardrails/lesson';
import { buildHookContext } from './logger';
import { widenTo } from './mock-boundary.testing';

const ctx = buildHookContext('promote', { hook_event_name: 'Stop' });
const NOW = '2026-07-01T00:00:00.000Z';

function lesson(title: string, over: Partial<Lesson> = {}): Lesson {
  return widenTo<Lesson>()({
    timestamp: '2026-06-01T00:00:00.000Z',
    run_id: 'orig-run',
    category: 'p',
    title,
    description: `${title} desc`,
    actionable: `${title} action`,
    ...over,
  });
}

describe('applyReconcileOps', () => {
  let marvelRoot: string;
  let packFile: string;

  function writeLessons(lessons: Lesson[]): void {
    fs.writeFileSync(packFile, lessons.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  function readLessons(): Lesson[] {
    const raw = fs.readFileSync(packFile, 'utf8').trim();
    return raw ? raw.split('\n').map((l) => JSON.parse(l)) : [];
  }
  function item(op: ReconcileApplyItem['verdict']['op'], cand: Lesson, target?: string): ReconcileApplyItem {
    return { pack: 'p', lesson: cand, verdict: { op, target, reasoning: 'x' } };
  }

  beforeEach(() => {
    marvelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-apply-'));
    const packDir = path.join(marvelRoot, 'packs', 'p');
    fs.mkdirSync(packDir, { recursive: true });
    packFile = path.join(packDir, 'lessons.jsonl');
    writeLessons([lesson('Existing one'), lesson('Existing two')]);
  });
  afterEach(() => fs.rmSync(marvelRoot, { recursive: true, force: true }));

  it('ADD appends the candidate', () => {
    const r = applyReconcileOps([item('ADD', lesson('Brand new'))], marvelRoot, ctx, NOW);
    expect(r.added).toBe(1);
    expect(readLessons().map((l) => l.title)).toEqual(['Existing one', 'Existing two', 'Brand new']);
  });

  it('UPDATE replaces the target in place, preserving provenance and bumping last_validated_at', () => {
    const cand = lesson('Existing one — refined', { actionable: 'better guidance' });
    const r = applyReconcileOps([item('UPDATE', cand, 'Existing one')], marvelRoot, ctx, NOW);
    expect(r.updated).toBe(1);
    const after = readLessons();
    expect(after.map((l) => l.title)).toEqual(['Existing one — refined', 'Existing two']);
    const updated = after[0];
    expect(updated.actionable).toBe('better guidance');
    expect(updated.timestamp).toBe('2026-06-01T00:00:00.000Z'); // provenance preserved
    expect(updated.run_id).toBe('orig-run');
    expect(updated.last_validated_at).toBe(NOW);
  });

  it('UPDATE carries the superseded row’s curated fields (scope/context) forward', () => {
    writeLessons([
      lesson('Scoped lesson', {
        scope: 'one-off',
        valid_until: '2026-12-31T00:00:00.000Z',
        context: { confidence_after: 0.9, files_affected: ['a.ts'] },
      }),
    ]);
    const cand = lesson('Scoped lesson', { actionable: 'refined guidance' });
    const r = applyReconcileOps([item('UPDATE', cand, 'Scoped lesson')], marvelRoot, ctx, NOW);
    expect(r.updated).toBe(1);
    const after = readLessons()[0] as Lesson & Record<string, unknown>;
    expect(after.actionable).toBe('refined guidance'); // candidate content wins
    expect(after.scope).toBe('one-off'); // curated fields preserved, not reset to defaults
    expect(after.valid_until).toBe('2026-12-31T00:00:00.000Z');
    expect(after.context).toEqual({ confidence_after: 0.9, files_affected: ['a.ts'] });
    expect((after as Lesson).last_validated_at).toBe(NOW);
  });

  it('UPDATE on a missing target fails safe (candidate retained, counted as fallback not a clean add)', () => {
    const r = applyReconcileOps([item('UPDATE', lesson('New thing'), 'Ghost lesson')], marvelRoot, ctx, NOW);
    expect(r).toMatchObject({ added: 0, updated: 0, fallback: 1 });
    expect(readLessons().map((l) => l.title)).toContain('New thing');
  });

  it('DELETE retires the contradicted target and retains the candidate (knowledge not lost)', () => {
    const r = applyReconcileOps([item('DELETE', lesson('Replacement guidance'), 'Existing two')], marvelRoot, ctx, NOW);
    expect(r.deleted).toBe(1);
    // 'Existing two' retired; the promoted candidate survives as a fresh row.
    expect(readLessons().map((l) => l.title)).toEqual(['Existing one', 'Replacement guidance']);
  });

  it('DELETE on a missing target still retains the candidate as a fail-safe (no corruption)', () => {
    const r = applyReconcileOps([item('DELETE', lesson('Salvaged'), 'Ghost')], marvelRoot, ctx, NOW);
    expect(r).toMatchObject({ deleted: 0, fallback: 1 });
    const titles = readLessons().map((l) => l.title);
    expect(titles).toContain('Salvaged');
    expect(titles).toHaveLength(3);
  });

  it('NOOP changes nothing', () => {
    const before = fs.readFileSync(packFile, 'utf8');
    const r = applyReconcileOps([item('NOOP', lesson('Existing one'), 'Existing one')], marvelRoot, ctx, NOW);
    expect(r.noop).toBe(1);
    expect(fs.readFileSync(packFile, 'utf8')).toBe(before);
  });

  it('applies multiple ops to one pack in order, rewriting the file once', () => {
    const r = applyReconcileOps(
      [
        item('DELETE', lesson('x'), 'Existing one'),
        item('UPDATE', lesson('Existing two — v2'), 'Existing two'),
        item('ADD', lesson('Fresh')),
      ],
      marvelRoot,
      ctx,
      NOW,
    );
    expect(r).toMatchObject({ added: 1, updated: 1, deleted: 1 });
    // DELETE retired 'Existing one' but retained its candidate 'x'.
    expect(readLessons().map((l) => l.title)).toEqual(['Existing two — v2', 'x', 'Fresh']);
  });

  it('skips a pack whose file has an unparseable line, leaving it byte-identical', () => {
    fs.writeFileSync(packFile, `${JSON.stringify(lesson('Valid'))}\n<<<<<<< HEAD\n`);
    const before = fs.readFileSync(packFile, 'utf8');
    const r = applyReconcileOps([item('ADD', lesson('Should not land'))], marvelRoot, ctx, NOW);
    expect(r).toMatchObject({ added: 0, skipped: 1 });
    expect(fs.readFileSync(packFile, 'utf8')).toBe(before); // unparseable content not dropped
  });

  it('counts ops as failed (not applied) when the pack dir is missing, and creates no orphan dir', () => {
    // `packs` is a regular file, so packs/<pack> can never exist — the applier must
    // NOT create an orphan dir the loader won't read; it surfaces the ops as failed.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-failwrite-'));
    fs.writeFileSync(path.join(root, 'packs'), 'not a dir');
    const r = applyReconcileOps([item('ADD', lesson('Nope'))], root, ctx, NOW);
    expect(r).toMatchObject({ added: 0, failed: 1 });
    expect(fs.existsSync(path.join(root, 'packs', 'p'))).toBe(false); // no orphan dir
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('empty input is a no-op', () => {
    expect(applyReconcileOps([], marvelRoot, ctx, NOW)).toEqual({
      added: 0,
      updated: 0,
      deleted: 0,
      noop: 0,
      fallback: 0,
      skipped: 0,
      failed: 0,
    });
  });
});
