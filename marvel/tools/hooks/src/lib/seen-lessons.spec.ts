/**
 * Seen-Lessons Tests
 *
 * Persistence + dedup index correctness.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildSeenIndex,
  lessonKey,
  loadSeenLessons,
  markInjection,
  seenKeys,
} from './seen-lessons';

describe('seen-lessons', () => {
  let runDir: string;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-seen-lessons-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  describe('lessonKey', () => {
    it('produces stable hashes for the same inputs', () => {
      const a = lessonKey({ timestamp: '2026-04-29T00:00:00Z', title: 'Foo' });
      const b = lessonKey({ timestamp: '2026-04-29T00:00:00Z', title: 'Foo' });
      expect(a).toBe(b);
    });

    it('produces different hashes for different titles', () => {
      const a = lessonKey({ timestamp: '2026-04-29T00:00:00Z', title: 'Foo' });
      const b = lessonKey({ timestamp: '2026-04-29T00:00:00Z', title: 'Bar' });
      expect(a).not.toBe(b);
    });

    it('produces different hashes for different timestamps with same title', () => {
      const a = lessonKey({ timestamp: '2026-01-01T00:00:00Z', title: 'Foo' });
      const b = lessonKey({ timestamp: '2026-12-31T00:00:00Z', title: 'Foo' });
      expect(a).not.toBe(b);
    });

    it('survives missing optional fields', () => {
      expect(() => lessonKey({})).not.toThrow();
      expect(lessonKey({})).toEqual(lessonKey({}));
    });
  });

  describe('loadSeenLessons / markInjection', () => {
    it('returns empty state when file missing', () => {
      const state = loadSeenLessons(runDir);
      expect(state.byPack).toEqual({});
      expect(state.injectionSeq).toBe(0);
    });

    it('persists keys and reloads them', () => {
      markInjection(runDir, { 'pack-a': ['k1', 'k2'] });
      const state = loadSeenLessons(runDir);
      expect(seenKeys(state.byPack['pack-a'])).toEqual(['k1', 'k2']);
    });

    it('merges keys across multiple injections (additive)', () => {
      markInjection(runDir, { 'pack-a': ['k1'] });
      markInjection(runDir, { 'pack-a': ['k2'] });
      const state = loadSeenLessons(runDir);
      expect(seenKeys(state.byPack['pack-a'])).toEqual(['k1', 'k2']);
    });

    it('dedupes identical keys', () => {
      markInjection(runDir, { 'pack-a': ['k1', 'k1', 'k1'] });
      expect(seenKeys(loadSeenLessons(runDir).byPack['pack-a'])).toEqual(['k1']);
    });

    it('preserves firstSeenAt across merges', () => {
      const first = markInjection(runDir, { 'pack-a': ['k1'] });
      const firstSeen = first.byPack['pack-a'].firstSeenAt;
      const second = markInjection(runDir, { 'pack-a': ['k2'] });
      expect(second.byPack['pack-a'].firstSeenAt).toBe(firstSeen);
      expect(second.byPack['pack-a'].lastSeenAt).not.toBe(new Date(0).toISOString());
    });

    it('stamps every lesson with the ordinal of the injection that showed it', () => {
      markInjection(runDir, { 'pack-a': ['k1'] });
      markInjection(runDir, { 'pack-a': ['k2'] });
      const { byPack } = loadSeenLessons(runDir);
      expect(byPack['pack-a'].seenAtSeq).toEqual({ k1: 1, k2: 2 });
    });

    it('re-showing a lesson restamps it to the current ordinal', () => {
      markInjection(runDir, { 'pack-a': ['k1'] });
      markInjection(runDir, {});
      markInjection(runDir, { 'pack-a': ['k1'] });
      expect(loadSeenLessons(runDir).byPack['pack-a'].seenAtSeq['k1']).toBe(3);
    });

    it('advances the ordinal on a silent injection so cooldowns still elapse', () => {
      markInjection(runDir, { 'pack-a': ['k1'] });
      markInjection(runDir, {});
      markInjection(runDir, {});
      expect(loadSeenLessons(runDir).injectionSeq).toBe(3);
    });

    it('records every pack of one injection under the same ordinal', () => {
      markInjection(runDir, { 'pack-a': ['k1'], 'pack-b': ['k2'] });
      const { byPack } = loadSeenLessons(runDir);
      expect(byPack['pack-a'].seenAtSeq['k1']).toBe(1);
      expect(byPack['pack-b'].seenAtSeq['k2']).toBe(1);
    });

    it('seats pre-ordinal runs at 0 so they come off cooldown immediately', () => {
      fs.writeFileSync(
        path.join(runDir, 'seen-lessons.json'),
        JSON.stringify({
          byPack: { 'pack-a': { keys: ['k1'], firstSeenAt: 'x', lastSeenAt: 'y' } },
          updatedAt: 'z',
        }),
      );
      const state = loadSeenLessons(runDir);
      expect(state.byPack['pack-a'].seenAtSeq).toEqual({ k1: 0 });
      expect(state.injectionSeq).toBe(0);
    });

    it('returns fail-soft state on malformed JSON', () => {
      fs.writeFileSync(path.join(runDir, 'seen-lessons.json'), '{not json');
      const state = loadSeenLessons(runDir);
      expect(state.byPack).toEqual({});
    });
  });

  describe('buildSeenIndex', () => {
    it('returns an empty Map for an empty state', () => {
      const index = buildSeenIndex({ byPack: {}, injectionSeq: 0, updatedAt: '' });
      expect(index.size).toBe(0);
    });

    it('produces a Map keyed by pack carrying each lesson last-shown ordinal', () => {
      const k = lessonKey({ timestamp: '2026-01-01T00:00:00Z', title: 'A' });
      const index = buildSeenIndex({
        byPack: {
          'pack-a': { seenAtSeq: { [k]: 7 }, firstSeenAt: '', lastSeenAt: '' },
          'pack-b': { seenAtSeq: {}, firstSeenAt: '', lastSeenAt: '' },
        },
        injectionSeq: 7,
        updatedAt: '',
      });
      expect(index.get('pack-a')?.get(k)).toBe(7);
      expect(index.get('pack-a')?.size).toBe(1);
      expect(index.get('pack-b')?.size).toBe(0);
      expect(index.get('missing-pack')).toBeUndefined();
    });
  });
});
