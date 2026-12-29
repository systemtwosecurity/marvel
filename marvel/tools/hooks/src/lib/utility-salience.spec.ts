/**
 * Tests for salience-aware ranking.
 *
 * Covers the pure salience multiplier, the ledger-backed lookup (mature-gate +
 * kill-switch), and the end-to-end effect: a proven-heeded lesson outranks an
 * equal-confidence un-heeded peer in sortLessonsByRelevance.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  utilitySalience,
  getUtilitySalienceLookup,
  clearUtilityIndexCache,
  utilityDownWeight,
  getDemotionConfig,
  SALIENCE_DEFAULTS,
  type LessonUtilityRow,
} from './utility-ledger';
import { sortLessonsByRelevance } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import { widenTo } from './mock-boundary.testing';

function row(over: Partial<LessonUtilityRow>): LessonUtilityRow {
  return {
    pack: 'p',
    title: 't',
    inject_count: 0,
    correction_count: 0,
    correction_rate: 0,
    outcome_runs: 0,
    bad_run_rate: 0,
    age_days: 0,
    decay_multiplier: 1,
    last_seen: '2026-06-30T00:00:00.000Z',
    ...over,
  };
}

describe('utilitySalience', () => {
  it('is identity below the injection floor (untrustworthy)', () => {
    expect(utilitySalience(row({ inject_count: SALIENCE_DEFAULTS.minInjects - 1, correction_rate: 0 }))).toBe(1);
  });

  it('boosts a high-volume, never-corrected lesson up to 1 + maxBoost', () => {
    const s = utilitySalience(row({ inject_count: SALIENCE_DEFAULTS.refInjects, correction_rate: 0 }));
    expect(s).toBeCloseTo(1 + SALIENCE_DEFAULTS.maxBoost, 5);
  });

  it('gives no boost to an always-corrected lesson (heeded = 0)', () => {
    expect(utilitySalience(row({ inject_count: SALIENCE_DEFAULTS.refInjects, correction_rate: 1 }))).toBe(1);
  });

  it('stops boosting at the noise level where demotion is already biting', () => {
    // Salience and demotion act on the same conf tier, so they must read one
    // noise signal and hand off cleanly. Past `maxNoise` salience is identity and
    // demotion alone decides; if the boost window ever extended past the point
    // demotion starts, a lesson would be lifted and pushed down at once and land
    // wherever the constants happened to cancel.
    // Literal, not `maxNoise + ε` — a rate expressed in terms of the constant
    // moves with it, so widening the boost window would silently stay green.
    const noisy = row({ inject_count: SALIENCE_DEFAULTS.refInjects, correction_rate: 0.25 });
    expect(utilitySalience(noisy)).toBe(1);
    expect(utilityDownWeight(noisy, getDemotionConfig())).toBeLessThan(1);
  });

  it('ignores bad_run_rate — a run-level label must not reverse a clean lesson boost', () => {
    const blameless = row({ inject_count: SALIENCE_DEFAULTS.refInjects, correction_rate: 0, bad_run_rate: 1 });
    expect(utilitySalience(blameless)).toBeCloseTo(1 + SALIENCE_DEFAULTS.maxBoost, 5);
  });

  it('scales with cleanliness and volume (monotonic, low-noise only)', () => {
    const low = utilitySalience(row({ inject_count: SALIENCE_DEFAULTS.minInjects, correction_rate: 0.1 }));
    const high = utilitySalience(row({ inject_count: SALIENCE_DEFAULTS.refInjects, correction_rate: 0 }));
    expect(high).toBeGreaterThan(low);
    expect(low).toBeGreaterThan(1);
  });
});

describe('getUtilitySalienceLookup', () => {
  let marvelRoot: string;
  const originalFlag = process.env.MARVEL_UTILITY_SALIENCE;

  beforeEach(() => {
    clearUtilityIndexCache();
    marvelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-sal-'));
    const agg = path.join(marvelRoot, 'runs', '_aggregate');
    fs.mkdirSync(agg, { recursive: true });
    // ≥ AUTO_ENABLE_MIN_MATURE_ROWS (5) mature rows so the lookup activates.
    const rows = [
      row({ pack: 'p', title: 'heeded', inject_count: 20, correction_rate: 0 }),
      row({ pack: 'p', title: 'corrected', inject_count: 20, correction_rate: 1 }),
      row({ pack: 'p', title: 'filler1', inject_count: 10, correction_rate: 0.3 }),
      row({ pack: 'p', title: 'filler2', inject_count: 10, correction_rate: 0.3 }),
      row({ pack: 'p', title: 'filler3', inject_count: 10, correction_rate: 0.3 }),
    ];
    fs.writeFileSync(path.join(agg, 'lesson-utility.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  });

  afterEach(() => {
    clearUtilityIndexCache();
    if (originalFlag === undefined) delete process.env.MARVEL_UTILITY_SALIENCE;
    else process.env.MARVEL_UTILITY_SALIENCE = originalFlag;
    fs.rmSync(marvelRoot, { recursive: true, force: true });
  });

  it('returns a lookup that up-weights heeded over corrected lessons', () => {
    const lookup = getUtilitySalienceLookup(marvelRoot);
    expect(lookup).toBeDefined();
    expect(lookup!('p', 'heeded')).toBeGreaterThan(1);
    expect(lookup!('p', 'corrected')).toBe(1);
    expect(lookup!('p', 'unknown-title')).toBe(1); // not in ledger → identity
  });

  it('is undefined when the kill-switch is set', () => {
    process.env.MARVEL_UTILITY_SALIENCE = '0';
    expect(getUtilitySalienceLookup(marvelRoot)).toBeUndefined();
  });

  it('is undefined when no rows are mature', () => {
    clearUtilityIndexCache();
    fs.writeFileSync(
      path.join(marvelRoot, 'runs', '_aggregate', 'lesson-utility.jsonl'),
      JSON.stringify(row({ pack: 'p', title: 'sparse', inject_count: 1, correction_rate: 0 })) + '\n',
    );
    expect(getUtilitySalienceLookup(marvelRoot)).toBeUndefined();
  });
});

describe('sortLessonsByRelevance with salience', () => {
  function lesson(title: string): Lesson {
    return widenTo<Lesson>()({
      timestamp: '2026-06-30T00:00:00.000Z',
      run_id: 'r',
      category: 'p',
      title,
      description: `${title} description`,
      actionable: `${title} actionable`,
      context: { confidence_after: 0.5 },
    });
  }

  it('ranks a heeded lesson above an equal-confidence un-heeded peer', () => {
    const lessons = [lesson('unheeded'), lesson('heeded')];
    const salienceLookup = (_pack: string, title: string) => (title === 'heeded' ? 1.4 : 1);

    const sorted = sortLessonsByRelevance(lessons, [], 'p', undefined, undefined, salienceLookup);
    expect(sorted[0].title).toBe('heeded');
  });

  it('leaves ordering unchanged when no salience lookup is provided', () => {
    // Equal confidence + equal timestamp → stable; salience is the only
    // differentiator, so without it the two stay in input order.
    const lessons = [lesson('a'), lesson('b')];
    const sorted = sortLessonsByRelevance(lessons, [], 'p');
    expect(sorted.map((l) => l.title)).toEqual(['a', 'b']);
  });
});
