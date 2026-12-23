/**
 * `cli lesson <id>`: one lesson's text by its identifier, for an agent that has
 * the session context's list of universal lessons but not the
 * `marvel_search_lessons` tool. Same lookup as that tool's `id` argument.
 */
import { sanitizeLessonText } from '../guardrails/lesson';
import { loadAllPacks } from '../guardrails/pack-loader';
import { lessonId } from '../lib/lesson-key';
import { findLessonsById } from '../lib/lesson-ranking';
import { LESSON_FIELD_LIMITS } from '../types/implicit-marvel';

export const LESSON_USAGE = 'Usage: cli.cjs lesson <id>';

export class LessonUsageError extends Error {}

export async function runLesson(args: string[]): Promise<{ output: string; ok: boolean }> {
  const [id] = args;
  if (args.length !== 1 || !id.trim()) throw new LessonUsageError('lesson needs one id');

  const { packs } = await loadAllPacks();
  const found = findLessonsById(packs, id);
  if (found.length === 0) {
    return {
      output: `No lesson has the id "${sanitizeLessonText(id, LESSON_FIELD_LIMITS.METADATA)}". An id changes when its lesson is retitled.\n`,
      ok: false,
    };
  }
  const output = found
    .map(({ pack, lesson }) =>
      [
        `${lesson.title}`,
        `(${pack}, id ${lessonId(pack, lesson.title)})`,
        '',
        lesson.actionable,
        ...(lesson.description?.trim()
          ? ['', `Why: ${sanitizeLessonText(lesson.description, LESSON_FIELD_LIMITS.DESCRIPTION)}`]
          : []),
        '',
      ].join('\n'),
    )
    .join('\n');
  return { output, ok: true };
}
