import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearPackCache, loadAllPacks, selectSessionLessons } from '../guardrails/pack-loader';
import { lessonId } from '../lib/lesson-key';
import { LessonUsageError, runLesson } from './lesson';

describe('cli lesson <id>', () => {
  it('prints the rule of every lesson the session context lists, from the id listed for it', async () => {
    const { packs } = await loadAllPacks();
    const listed = selectSessionLessons(packs).universal;

    expect(listed.length).toBeGreaterThan(0);
    for (const { pack, lesson } of listed) {
      const { output, ok } = await runLesson([lessonId(pack, lesson.title)]);

      expect(ok).toBe(true);
      expect(output.startsWith(`${lesson.title}\n(${pack}, id `)).toBe(true);
      expect(output).toContain(`\n\n${lesson.actionable}\n`);
      // One lesson, not several: a second would repeat the header line.
      expect(output.split('\n(').length).toBe(2);
    }
  });

  describe('the Why: line', () => {
    const originalMarvelRoot = process.env.MARVEL_ROOT;
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'cli-lesson-'));
      const packDir = join(root, 'marvel', 'packs', 'demo');
      mkdirSync(packDir, { recursive: true });
      writeFileSync(
        join(packDir, 'pack.json'),
        JSON.stringify({ name: 'demo', version: '1.0.0', owner: 'test' }),
      );
      const row = (title: string, description?: string): string =>
        JSON.stringify({
          timestamp: '2026-07-01T00:00:00Z',
          title,
          actionable: `apply ${title}`,
          applies_to: { extensions: ['.ts'] },
          ...(description === undefined ? {} : { description }),
        });
      writeFileSync(
        join(packDir, 'lessons.jsonl'),
        [
          row('With a reason', 'Two incidents\nshowed it.'),
          row('Without a reason'),
          row('With a blank reason', '   '),
        ].join('\n'),
      );
      process.env.MARVEL_ROOT = join(root, 'marvel');
      clearPackCache();
    });

    afterEach(() => {
      if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
      else delete process.env.MARVEL_ROOT;
      clearPackCache();
      rmSync(root, { recursive: true, force: true });
    });

    it('follows the rule with the reason on one line when the lesson has a description', async () => {
      const id = lessonId('demo', 'With a reason');

      expect(await runLesson([id])).toEqual({
        output: `With a reason\n(demo, id ${id})\n\napply With a reason\n\nWhy: Two incidents showed it.\n`,
        ok: true,
      });
    });

    it.each(['Without a reason', 'With a blank reason'])(
      'is left out for the lesson "%s"',
      async (title) => {
        const id = lessonId('demo', title);

        expect(await runLesson([id])).toEqual({
          output: `${title}\n(demo, id ${id})\n\napply ${title}\n`,
          ok: true,
        });
      },
    );
  });

  it('fails on an id no lesson has', async () => {
    const { output, ok } = await runLesson([lessonId('no-such-pack', 'no such lesson')]);

    expect(ok).toBe(false);
    expect(output).toContain('No lesson has the id');
  });

  it.each([[[]], [['a', 'b']], [['  ']]])('rejects the arguments %j', async (args) => {
    await expect(runLesson(args)).rejects.toThrow(LessonUsageError);
  });
});
