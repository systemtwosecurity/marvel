import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { widenTo } from '../lib/mock-boundary.testing';
import type { Lesson } from '../guardrails/lesson';
import {
  calculatePackRelevance,
  clearPackCache,
  selectRelevantPacks,
  type LoadedPack,
} from '../guardrails/pack-loader';
import { INJECTION_LIMITS, LESSON_FIELD_LIMITS, SESSION_CONTEXT_LIMITS } from '../types/implicit-marvel';
import { runCheck } from './command';
import { LESSONS_BASELINE, lessonDelivery, mayBeSelected } from './lessons';

const lesson = (title: string, fields: Partial<Lesson> = {}): Lesson =>
  widenTo<Lesson>()({
    timestamp: '2026-07-01T00:00:00Z',
    run_id: 'r',
    category: 'x',
    title,
    description: '',
    actionable: `apply ${title}`,
    context: { confidence_after: 0.8 },
    ...fields,
  });

const pack = (name: string, lessons: Lesson[], metadata: Record<string, unknown> = {}): LoadedPack =>
  widenTo<LoadedPack>()({
    name,
    metadata: { name, inject_policy: 'relevance', ...metadata },
    guardrails: { sensitivePaths: [] },
    lessons,
  });

const scopedTo = (...paths: string[]): Partial<Lesson> => ({ applies_to: { paths } });

async function delivery(packs: LoadedPack[], files: string[]): Promise<Record<string, string>> {
  const deliveries = await lessonDelivery(packs, files);
  return Object.fromEntries(
    deliveries.map(({ lesson: { title }, paths, why }) => [title, paths.join('+') || `none: ${why}`]),
  );
}

describe('lessonDelivery', () => {
  // Each winner scores for its own path scope and for a lesson claim, and there are as many as
  // the cut allows, so any other pack loses it.
  const winners = (): LoadedPack[] =>
    Array.from({ length: INJECTION_LIMITS.MAX_PACKS }, (_, i) =>
      pack(`winner-${i}`, [lesson(`winner ${i}`, scopedTo('src/'))], {
        applies_to: { paths: ['src/'] },
      }),
    );

  it('finds a lesson deliverable on an edit when its scope matches a file its pack is selected for', async () => {
    const packs = [pack('p', [lesson('scoped', scopedTo('src/api/**'))])];

    expect(await delivery(packs, ['README.md', 'src/api/routes.ts'])).toEqual({ scoped: 'edit' });
  });

  it('reports a lesson whose scope matches no file', async () => {
    const packs = [pack('p', [lesson('dead scope', scopedTo('src/renamed-away/**'))])];

    expect(await delivery(packs, ['src/api/routes.ts'])).toEqual({
      'dead scope':
        'none: its scope matches no file in the repository; only a user prompt that matches it can surface it',
    });
  });

  it('reports a lesson whose pack loses the pack cut on every file the lesson applies to', async () => {
    // The loser's lesson applies to the file by its type alone, so nothing names the file.
    const loser = pack('loser', [lesson('outscored', { applies_to: { extensions: ['.ts'] } })]);

    const result = await delivery([...winners(), loser], ['src/a.ts']);

    expect(result.outscored).toBe(
      'none: no edit selects its pack for a file it applies to; only a user prompt that matches it can surface it',
    );
    expect(result['winner 0']).toBe('edit');
  });

  it('delivers a lesson whose paths name the file even when its pack loses the pack cut', async () => {
    const loser = pack('loser', [
      lesson('names the file', scopedTo('src/a.ts')),
      lesson('same pack, by type only', { applies_to: { extensions: ['.ts'] } }),
    ]);

    const result = await delivery([...winners(), loser], ['src/a.ts']);

    expect(result['names the file']).toBe('edit');
    expect(result['same pack, by type only']).toMatch(/^none: no edit selects its pack/);
  });

  it('delivers more lessons that name one file than one edit admits, since they take turns', async () => {
    const named = Array.from({ length: INJECTION_LIMITS.MAX_PATH_NAMED_LESSONS + 2 }, (_, i) =>
      lesson(`named ${i}`, scopedTo('src/a.ts')),
    );

    const result = await delivery([...winners(), pack('loser', named)], ['src/a.ts']);

    expect(named.map(({ title }) => result[title])).toEqual(named.map(() => 'edit'));
  });

  it('counts a command, content or failure trigger as a path of its own', async () => {
    const trigger = { patterns: ['x'], examples: { match: [], near_miss: [] } };
    const unreachable = scopedTo('src/renamed-away/**');
    const packs = [
      pack('p', [
        lesson('on a command', { ...unreachable, applies_on_command: trigger }),
        lesson('on content', { ...unreachable, applies_on_content: { ...trigger, extensions: ['.ts'] } }),
        lesson('on a failure', { ...unreachable, applies_on_failure: trigger }),
        lesson('on content of no file', {
          ...unreachable,
          applies_on_content: { ...trigger, extensions: ['.rs'] },
        }),
      ]),
    ];

    const result = await delivery(packs, ['src/a.ts']);

    expect(result).toMatchObject({
      'on a command': 'command',
      'on content': 'content',
      'on a failure': 'failure',
    });
    expect(result['on content of no file']).toMatch(/^none: its scope matches no file/);
  });

  it('does not count the command, content or failure trigger of an expired lesson', async () => {
    const trigger = { patterns: ['x'], examples: { match: [], near_miss: [] } };
    const expired = { ...scopedTo('src/renamed-away/**'), valid_until: '2020-01-01T00:00:00Z' };
    const packs = [
      pack('p', [
        lesson('expired, on a command', { ...expired, applies_on_command: trigger }),
        lesson('expired, on content', { ...expired, applies_on_content: trigger }),
        lesson('expired, on a failure', { ...expired, applies_on_failure: trigger }),
      ]),
    ];

    const result = await delivery(packs, ['src/a.ts']);

    for (const reason of Object.values(result)) expect(reason).toMatch(/^none: /);
    expect(Object.keys(result)).toHaveLength(3);
  });

  it('counts a universal lesson as delivered at session start, and never on an edit', async () => {
    const packs = [pack('p', [lesson('always', { scope: 'universal', ...scopedTo('src/') })])];

    expect(await delivery(packs, ['src/a.ts'])).toEqual({ always: 'session' });
  });

  it('counts a universal lesson however long its rule is, since only its line is listed', async () => {
    const packs = [
      pack('p', [
        lesson('long rule', {
          scope: 'universal',
          actionable: 'x'.repeat(SESSION_CONTEXT_LIMITS.MAX_CHARS),
        }),
      ]),
    ];

    expect(await delivery(packs, ['src/a.ts'])).toEqual({ 'long rule': 'session' });
  });

  it('reports the universal lessons whose line the session context has no room for', async () => {
    const applies_when = `About to ${'x'.repeat(LESSON_FIELD_LIMITS.APPLIES_WHEN - 'About to '.length)}`;
    const more = Math.ceil(SESSION_CONTEXT_LIMITS.MAX_CHARS / applies_when.length);
    const packs = [
      pack(
        'p',
        Array.from({ length: more }, (_, i) =>
          lesson(`rule ${String(i).padStart(3, '0')}`, { scope: 'universal', applies_when }),
        ),
      ),
    ];

    const result = await delivery(packs, ['src/a.ts']);

    expect(result['rule 000']).toBe('session');
    expect(result[`rule ${String(more - 1).padStart(3, '0')}`]).toBe(
      'none: universal, and the session context has no room left for it',
    );
  });

  it('reports the lessons a session-only pack holds beyond what session start shows', async () => {
    const shown = INJECTION_LIMITS.MAX_LESSONS_PER_PACK;
    const lessons = Array.from({ length: shown + 2 }, (_, i) =>
      // Confidence falls with the index, so the last two are the ones left out.
      lesson(`rule ${i}`, { context: { confidence_after: 0.9 - i / 100 }, ...scopedTo('src/') }),
    );

    const result = await delivery([pack('discipline', lessons, { inject_policy: 'session' })], ['src/a.ts']);

    expect(Object.values(result).filter((paths) => paths === 'session')).toHaveLength(shown);
    expect(result[`rule ${shown + 1}`]).toBe(
      `none: its pack is stated at session start only, which shows at most ${shown} of its lessons`,
    );
  });

  it('counts a lesson a starting subagent is shown, even one no edit can reach', async () => {
    // `testing` is a pack `review-testing` is given at start.
    const packs = [pack('testing', [lesson('retry with backoff', scopedTo('src/renamed-away/**'))])];

    expect(await delivery(packs, ['src/a.ts'])).toEqual({ 'retry with backoff': 'subagent' });
  });
});

describe('mayBeSelected', () => {
  it('holds for a pack selectRelevantPacks takes without a score', () => {
    // The real packs never show this: every pack they force in also scores.
    const file = 'src/thing.e2e-spec.ts';
    const forced = [
      pack('testing', [lesson('assert through the interface')], {
        applies_to: { extensions: ['.e2e-spec.ts'] },
      }),
      pack('house-rules', [lesson('always said')], { inject_policy: 'always' }),
    ];

    expect(forced.map((p) => calculatePackRelevance(file, p).score)).toEqual([0, 0]);
    expect(selectRelevantPacks(file, forced)).toEqual(forced);
    expect(forced.map((p) => mayBeSelected(p, file))).toEqual([true, true]);
  });
});

describe('check lessons', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    clearPackCache();
  });

  const row = (title: string, fields: Record<string, unknown>): string =>
    JSON.stringify({ timestamp: '2026-07-01T00:00:00Z', title, actionable: `apply ${title}`, ...fields });

  function checkout(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'check-lessons-'));
    roots.push(root);
    const all: Record<string, string> = {
      'src/api/routes.ts': '',
      'marvel/packs/solo/pack.json': JSON.stringify({ name: 'solo', version: '1.0.0', owner: 'test' }),
      ...files,
    };
    for (const [file, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    clearPackCache();
    return root;
  }

  const LESSONS = 'marvel/packs/solo/lessons.jsonl';
  const live = row('Live scope', { applies_to: { paths: ['src/api/**'] } });
  const dead = row('Dead scope', { applies_to: { paths: ['src/renamed-away/**'] } });
  const DEAD_WHY =
    'its scope matches no file in the repository; only a user prompt that matches it can surface it';

  it('passes, with the counts by path, when every lesson is delivered', async () => {
    const root = checkout({ [LESSONS]: `${live}\n` });

    expect(await runCheck(['lessons'], root)).toEqual({
      output:
        '1 lessons: 0 at session start, 1 on an edit, 0 at subagent start, 0 on a command, 0 on an edit\'s content, 0 on a failure, 0 by no path (0 in the baseline, 0 new).\n',
      ok: true,
    });
  });

  it('fails on an undelivered lesson, naming its file, line, title and reason', async () => {
    // The blank line shows the number is the line in the file, not the count of lessons.
    const root = checkout({ [LESSONS]: `${live}\n\n${dead}\n` });

    const { output, ok } = await runCheck(['lessons'], root);

    expect(ok).toBe(false);
    expect(output).toBe(
      `${LESSONS}:3: "Dead scope" is not delivered by any path (${DEAD_WHY})\n\n` +
        '1 lesson(s) reach no agent. Scope each to the files it governs with applies_to, give it a command, content or failure trigger, or give a universal one its situation trigger (applies_when).\n\n' +
        '2 lessons: 0 at session start, 1 on an edit, 0 at subagent start, 0 on a command, 0 on an edit\'s content, 0 on a failure, 1 by no path (0 in the baseline, 1 new).\n',
    );
  });

  it('passes on an undelivered lesson the baseline lists, and fails once that lesson is delivered', async () => {
    const baseline = JSON.stringify([{ pack: 'solo', title: 'Dead scope', why: DEAD_WHY }]);
    const known = checkout({ [LESSONS]: `${live}\n${dead}\n`, [LESSONS_BASELINE]: baseline });

    expect(await runCheck(['lessons'], known)).toEqual({
      output:
        '2 lessons: 0 at session start, 1 on an edit, 0 at subagent start, 0 on a command, 0 on an edit\'s content, 0 on a failure, 1 by no path (1 in the baseline, 0 new).\n',
      ok: true,
    });

    const fixed = checkout({
      [LESSONS]: `${live}\n${dead}\n`,
      [LESSONS_BASELINE]: baseline,
      'src/renamed-away/back.ts': '',
    });
    const { output, ok } = await runCheck(['lessons'], fixed);

    expect(ok).toBe(false);
    expect(output).toContain(`${LESSONS_BASELINE}: "Dead scope" (solo) is delivered now, or is gone\n`);
  });

  it('prunes the baseline when asked to update it, and never adds an entry', async () => {
    const unlisted = row('Unlisted dead scope', { applies_to: { paths: ['src/also-gone/**'] } });
    const recorded = { pack: 'solo', title: 'Dead scope', why: 'retired service; kept for history' };
    const root = checkout({
      [LESSONS]: `${live}\n${dead}\n${unlisted}\n`,
      [LESSONS_BASELINE]: JSON.stringify([
        { pack: 'solo', title: 'Live scope', why: 'was undelivered once' },
        recorded,
      ]),
    });

    const { output, ok } = await runCheck(['lessons', '--update-baseline'], root);

    expect(JSON.parse(readFileSync(join(root, LESSONS_BASELINE), 'utf8'))).toEqual([recorded]);
    expect(ok).toBe(false);
    expect(output).toContain(`${LESSONS}:3: "Unlisted dead scope" is not delivered by any path`);
    expect(output).not.toContain('out of date');
  });

  it('rejects an argument it does not know', () => {
    expect(() => runCheck(['lessons', '--fix'], tmpdir())).toThrow('Unknown check: lessons --fix');
  });
});
