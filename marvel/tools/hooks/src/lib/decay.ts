/**
 * Lesson decay model.
 *
 * Older lessons may encode rules that have since changed. We don't auto-delete
 * them — instead, we exponentially down-weight them at injection time so
 * fresher lessons crowd them out, and exclude them entirely after a hard
 * expiry. Re-validation (via /marvel-validate) bumps the lesson's age clock.
 *
 * Default half-life: 90 days. After 90 days a lesson's relevance is halved;
 * after 180 days, quartered; etc.
 *
 * Pack-level relevance scoring is unchanged. Decay applies per-lesson when
 * lessons are sorted/sliced for injection.
 */

import type { Lesson } from "../guardrails/lesson";

export const DEFAULT_HALF_LIFE_DAYS = 90;
const MS_PER_DAY = 86_400_000;

export interface DecayInfo {
  multiplier: number;
  ageDays: number;
  halfLifeDays: number;
  validatedAt: string | null;
  excluded: boolean;
  reason?: "expired" | "no-anchor";
}

/**
 * Pure decay multiplier given a `now` (defaults to Date.now()).
 * Returns multiplier ∈ (0, 1] and the diagnostic info used by /marvel-why.
 */
export function decayInfo(lesson: Lesson, now: number = Date.now()): DecayInfo {
  const halfLifeDays = lesson.decay_half_life_days ?? DEFAULT_HALF_LIFE_DAYS;

  // Hard expiry takes precedence.
  if (lesson.valid_until) {
    const expiry = Date.parse(lesson.valid_until);
    if (Number.isFinite(expiry) && expiry < now) {
      return {
        multiplier: 0,
        ageDays: (now - expiry) / MS_PER_DAY,
        halfLifeDays,
        validatedAt: lesson.last_validated_at ?? lesson.timestamp ?? null,
        excluded: true,
        reason: "expired",
      };
    }
  }

  const anchor = lesson.last_validated_at ?? lesson.timestamp;
  const anchorMs = anchor ? Date.parse(anchor) : NaN;

  if (!Number.isFinite(anchorMs)) {
    // Without a valid anchor we can't compute decay; behave neutrally rather
    // than punishing the lesson.
    return {
      multiplier: 1,
      ageDays: 0,
      halfLifeDays,
      validatedAt: anchor ?? null,
      excluded: false,
      reason: "no-anchor",
    };
  }

  const ageDays = Math.max(0, (now - anchorMs) / MS_PER_DAY);
  const multiplier = Math.pow(0.5, ageDays / halfLifeDays);
  return {
    multiplier,
    ageDays,
    halfLifeDays,
    validatedAt: anchor,
    excluded: false,
  };
}

/**
 * Convenience: just the multiplier.
 */
export function decayMultiplier(lesson: Lesson, now: number = Date.now()): number {
  return decayInfo(lesson, now).multiplier;
}

/**
 * Filter + sort lessons by decayed score relative to a per-lesson base score
 * (typically 1 for "recent" lessons, but callers may pass in an external
 * priority such as inverse position in lessons.jsonl).
 *
 * Returns lessons in descending decayed-score order, with fully-expired
 * lessons removed.
 */
export function decaySortLessons(
  lessons: Lesson[],
  now: number = Date.now(),
  baseScore: (lesson: Lesson) => number = () => 1
): Lesson[] {
  return lessons
    .map((lesson) => ({ lesson, decayed: baseScore(lesson) * decayMultiplier(lesson, now) }))
    .filter(({ decayed }) => decayed > 0)
    .sort((a, b) => b.decayed - a.decayed)
    .map(({ lesson }) => lesson);
}
