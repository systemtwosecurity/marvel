/**
 * Category-vocabulary coherence tests.
 *
 * The relevance scorer routes the strongest in-session signal (a user
 * correction) to a pack by resolving a detector category to a pack directory.
 * If a detector key or an `extensionPacks` value names a pack that does not
 * exist,
 * that signal is silently dead. These tests fail on such drift so the two
 * vocabularies cannot diverge again unnoticed.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot } from '../guardrails/pack-loader';
import { repoConfig } from '../repo/config';
import {
  resolveCategoryToPack,
  CORRECTION_PATTERNS,
  CONVERSATIONAL_CORRECTION_PATTERNS,
  MAX_CONVERSATIONAL_CORRECTION_CHARS,
} from './implicit-marvel';

const { categoryKeywords, categoryAlias, categoriesWithoutPack, extensionPacks } = repoConfig().packs;

function realPackDirs(): Set<string> {
  const packsDir = path.join(findProjectRoot(), 'marvel', 'packs');
  return new Set(
    fs
      .readdirSync(packsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
      .map((e) => e.name),
  );
}

describe('category vocabulary coherence', () => {
  const packs = realPackDirs();
  const allowedNonPack = new Set(categoriesWithoutPack);

  it('every categoryKeywords key resolves to a real pack dir or an allowlisted gap', () => {
    const unresolved = Object.keys(categoryKeywords).filter((key) => {
      const resolved = resolveCategoryToPack(key);
      return !packs.has(resolved) && !allowedNonPack.has(key);
    });
    expect(unresolved).toEqual([]);
  });

  it('every extensionPacks value names a real pack dir or an allowlisted gap', () => {
    const unresolved = Object.values(extensionPacks)
      .flat()
      .filter((name) => !packs.has(name) && !allowedNonPack.has(name));
    expect([...new Set(unresolved)]).toEqual([]);
  });

  it('every categoryAlias target is a real pack dir', () => {
    const badTargets = Object.values(categoryAlias).filter((target) => !packs.has(target));
    expect(badTargets).toEqual([]);
  });
});

describe('CORRECTION_PATTERNS — broadened capture', () => {
  const isCorrection = (s: string): boolean => CORRECTION_PATTERNS.some((p) => p.test(s));

  it('captures mid-sentence corrections the start-anchored patterns missed', () => {
    expect(isCorrection('you used tabs but we use spaces')).toBe(true);
    expect(isCorrection('this belongs in the model not the view')).toBe(true);
    expect(isCorrection('use === not == for the id check')).toBe(true);
  });

  it('no longer over-fires on a neutral "should be" statement', () => {
    expect(isCorrection('this should be straightforward to add')).toBe(false);
    expect(isCorrection('the cache should be warm by then')).toBe(false);
  });

  it('still captures contrastive / past-regret "should" forms', () => {
    expect(isCorrection("it should've been awaited")).toBe(true);
    expect(isCorrection('the guard should be in the service not the controller')).toBe(true);
    expect(isCorrection("that shouldn't be in the gateway")).toBe(true);
  });

  it('still captures the original start-anchored corrections', () => {
    expect(isCorrection('No, use the service instead')).toBe(true);
    expect(isCorrection("don't put auth in the gateway")).toBe(true);
    expect(isCorrection('this is the wrong pattern')).toBe(true);
    // A neutral sentence with no corrective phrase stays uncaptured.
    expect(isCorrection('the approach looks reasonable here')).toBe(false);
  });

  it('captures conversational corrections', () => {
    expect(isCorrection('there is no config file for that, it is just a constant')).toBe(true);
    expect(isCorrection('I think the export will just skip empty rows')).toBe(true);
    expect(isCorrection('I used tabs in the old files though, so leave those, but indent new ones with spaces')).toBe(true);
  });

  it('does not backtrack across an unbounded correction clause', () => {
    expect(isCorrection(`I used ${'though '.repeat(600)}but changed my mind`)).toBe(false);
  });

  it.each([
    ['belongs-in contrast', (clause: string) => `this belongs in ${clause} not the view`],
    ['should-be contrast', (clause: string) => `this should be ${clause} not the controller`],
    ['there-is-no contrast', (clause: string) => `there is no ${clause} it is just a constant`],
    ['I-think contrast', (clause: string) => `I think that ${clause} will just skip empty rows`],
  ])('bounds the %s clause', (_, correction) => {
    expect(isCorrection(correction('x'.repeat(510)))).toBe(true);
    expect(isCorrection(correction('x'.repeat(511)))).toBe(false);
  });

  it('does not turn ordinary first-person planning into a correction', () => {
    expect(isCorrection('I think the implementation will need three files')).toBe(false);
    expect(isCorrection('I made a fixture for the integration test')).toBe(false);
  });
});

describe('categoryKeywords — single ownership', () => {
  it('assigns every keyword to exactly one category', () => {
    // detectCategory is score-max over raw hit counts; a keyword listed under
    // two categories hands routing to whichever list co-matches more terms.
    // One owner per keyword keeps routing stable.
    const seen = new Map<string, string>();
    for (const [category, keywords] of Object.entries(categoryKeywords)) {
      for (const kw of keywords) {
        const owner = seen.get(kw);
        expect(owner ? `'${kw}' owned by both ${owner} and ${category}` : '').toBe('');
        seen.set(kw, category);
      }
    }
  });
});

describe('CORRECTION_PATTERNS — risk-posture / scope-bound corrections', () => {
  // Replicates the hook's two-tier match: length-agnostic patterns always
  // apply; ordinary-word conversational patterns only under the length gate.
  const isCorrection = (s: string): boolean =>
    CORRECTION_PATTERNS.some((p) => p.test(s)) ||
    (s.length <= MAX_CONVERSATIONAL_CORRECTION_CHARS &&
      CONVERSATIONAL_CORRECTION_PATTERNS.some((p) => p.test(s)));

  const RISK_BOUND = "three retries will do for the kitchen timer, don't be paranoid about a fourth";
  // Long, mid-sentence, and with no correction word at its start.
  const SCOPE_COMPLAINT =
    'The release notes read well, but the last two drafts are scope creeping: one adds a glossary and the other adds a page about fonts. Cut both back to the list of changes, leave the order as it is, and send me the shorter version once the links have been checked.';

  it('captures a risk bound and a scope complaint said mid-sentence', () => {
    expect(isCorrection(RISK_BOUND)).toBe(true);
    expect(isCorrection(SCOPE_COMPLAINT)).toBe(true);
  });

  it('handles reported speech at depth and first-person hedges', () => {
    // Reported speech with an intervening "that" is still a fact relay.
    expect(isCorrection('The docs say that we don\'t need to run migrations manually')).toBe(false);
    expect(isCorrection('The reviewer claims that we don\'t need the retry wrapper')).toBe(false);
    // First-person hedges ARE the user setting a bound; they predate the guard.
    expect(isCorrection("I'd say we don't need the retry machinery here")).toBe(true);
    expect(isCorrection('I would say we don\'t need a feature flag for this')).toBe(true);
  });


  it('captures mid-sentence risk-posture phrasings', () => {
    expect(isCorrection("the timer page works, and you are being paranoid about leap seconds")).toBe(true);
    expect(isCorrection('keep the footer text small')).toBe(true);
    expect(isCorrection("a database for four recipes, that's overkill")).toBe(true);
    expect(isCorrection('the retry machinery is out of scope for this PR')).toBe(true);
  });

  it('does not fire on neutral uses of the same vocabulary', () => {
    expect(isCorrection('I think the paranoid check in validateInput is correct')).toBe(false);
    expect(isCorrection('the scope of this PR is the auth module')).toBe(false);
    expect(isCorrection('narrow the search to services/')).toBe(false);
  });
});
