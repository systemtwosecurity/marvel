/**
 * Tests for prompt-time lesson injection.
 *
 * Run against the REAL pack corpus, like `subagent-injection.spec.ts`: the
 * behaviours worth pinning here — a rule reaching the prompt that describes it,
 * silence when no rule applies — are claims about retrieval over a corpus of
 * competing lessons, and a two-lesson fixture can express neither.
 * `MARVEL_RUN_DIR` is pinned to a temp dir so the seen-index and durable log
 * never touch a real run.
 *
 * Assertions are deliberately about SHAPE and INVARIANTS (a cap holds, a policy
 * is honoured, a lesson does not repeat) rather than about which lesson wins.
 * Ranking quality is measured against the corpus in
 * `eval/cases/prompt-injection.case.ts`, where a corpus edit that moves a rank
 * is a finding rather than a broken unit test.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildPromptInjection, renderLessonBlock } from './prompt-injection';
import { rankLessons } from './lesson-ranking';
import { loadAllPacks } from '../guardrails/pack-loader';
import { buildHookContext } from './logger';
import { injectionLogPath } from './injection-log';
import { loadSeenLessons } from './seen-lessons';
import { PROMPT_INJECTION_LIMITS } from '../types/implicit-marvel';

// Spy-shaped partial mock: every test but the fail-open one runs the REAL
// ranker against the real corpus, which is the whole point of this file.
//
// The ranker is mocked at `./lesson-ranking`, not `../mcp/lesson-search`. The
// pure scorer lives in `lib/` precisely so this file does not have to reach up
// into `mcp/`: a `lib/`↔`mcp/` cycle breaks `jest.mock` factories here.
//
// `MAX_CHARS` is still exercised at `renderLessonBlock`'s own interface rather
// than through a mocked corpus: a pure renderer is the honest place to pin a
// rendering ceiling, and it needs no module machinery at all.
jest.mock('./lesson-ranking', () => {
  const actual = jest.requireActual<Record<string, unknown>>('./lesson-ranking');
  return { ...actual, rankLessons: jest.fn(actual.rankLessons as (...a: unknown[]) => unknown) };
});

const context = buildHookContext('user-prompt-submit', {
  hook_event_name: 'UserPromptSubmit',
});

/** A prompt whose subject the corpus demonstrably has rules about. */
const COVERED_PROMPT =
  'plan the tests for the export button — mock the network at the boundary and assert the exact value through the public interface';

describe('buildPromptInjection', () => {
  let tempRunDir: string;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  const originalRunId = process.env.MARVEL_RUN_ID;

  beforeEach(async () => {
    tempRunDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-prompt-inject-'));
    await fs.writeFile(
      path.join(tempRunDir, 'run.json'),
      JSON.stringify({
        runId: 'test-run',
        startedAt: new Date().toISOString(),
        correctionCount: 0,
        toolCallCount: 0,
        recentActivity: [],
        packInjectionCounts: {},
      }),
    );
    process.env.MARVEL_RUN_DIR = tempRunDir;
    delete process.env.MARVEL_RUN_ID;
  });

  afterEach(async () => {
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    if (originalRunId) process.env.MARVEL_RUN_ID = originalRunId;
    else delete process.env.MARVEL_RUN_ID;
    await fs.rm(tempRunDir, { recursive: true, force: true });
  });

  it('injects lessons for a prompt the corpus has rules about', async () => {
    const result = await buildPromptInjection(COVERED_PROMPT, undefined, context);

    expect(result).not.toBeNull();
    expect(result!.lessons.length).toBeGreaterThan(0);
    expect(result!.block).toContain('MARVEL Context');
    // Every rendered lesson is attributed to a pack the caller can drill into.
    expect(result!.packs.length).toBeGreaterThan(0);
    for (const lesson of result!.lessons) {
      expect(result!.packs).toContain(lesson.pack);
    }
  });

  it('stays silent on a prompt with no domain vocabulary', async () => {
    // Not nonsense — a real thing a user types that names no subject. Silence
    // here is the behaviour that keeps the block worth reading when it appears.
    const result = await buildPromptInjection(
      'can you take another look and tell me what you think',
      undefined,
      context,
    );
    expect(result).toBeNull();
  });

  it('stays silent when a prompt reduces to a single subject word', async () => {
    // `rankLessons` admits a one-token QUERY on one shared token, which is
    // correct for a deliberate search. A prompt landing there has had its
    // subject words stripped as filler, so what remains is arbitrary: this one
    // reduces to `boundary`, which matches unrelated rules without the guard.
    const result = await buildPromptInjection(
      'thanks, that boundary is okay with me now',
      undefined,
      context,
    );
    expect(result).toBeNull();
  });

  it('never exceeds the configured lesson cap', async () => {
    const result = await buildPromptInjection(COVERED_PROMPT, undefined, context);
    expect(result!.lessons.length).toBeLessThanOrEqual(PROMPT_INJECTION_LIMITS.MAX_LESSONS);
  });

  it('does not repeat a lesson already shown earlier in the run', async () => {
    const first = await buildPromptInjection(COVERED_PROMPT, undefined, context);
    const second = await buildPromptInjection(COVERED_PROMPT, undefined, context);

    const firstTitles = new Set(first!.lessons.map((l) => l.title));
    const secondTitles = second?.lessons.map((l) => l.title) ?? [];
    for (const title of secondTitles) {
      expect(firstTitles.has(title)).toBe(false);
    }
  });

  it('records what it showed to the run seen-index, so per-edit injection suppresses it', async () => {
    const result = await buildPromptInjection(COVERED_PROMPT, undefined, context);

    const seen = loadSeenLessons(tempRunDir);
    // The shared ordinal advanced — this is what keeps the per-edit reminder
    // cooldown moving during stretches with no edits.
    expect(seen.injectionSeq).toBeGreaterThan(0);
    const seenCount = Object.values(seen.byPack).reduce(
      (n, entry) => n + Object.keys(entry.seenAtSeq).length,
      0,
    );
    expect(seenCount).toBe(result!.lessons.length);
  });

  it('writes one durable ledger record per injection', async () => {
    await buildPromptInjection(COVERED_PROMPT, undefined, context);

    const raw = await fs.readFile(injectionLogPath(tempRunDir), 'utf8');
    const rows = raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { file: string; lessons: unknown[] });
    expect(rows).toHaveLength(1);
    // Keyed by ordinal, never by prompt text — the log is durable and the
    // prompt is the user's words.
    expect(rows[0].file).toMatch(/^prompt:\d+$/);
    expect(rows[0].lessons.length).toBeGreaterThan(0);
  });

  it('never injects a session-policy pack, which already rides the session prefix', async () => {
    // marvel-discipline is the corpus's session-policy pack.
    const query = 'marvel lesson pack injection discipline for this agent workflow';

    // Positive control FIRST. Without it this assertion passes in three worlds —
    // the filter working, `result` being null, and the pack simply not ranking —
    // and only the first is the one under test. Running the same query through
    // the ranker over UNFILTERED packs establishes that the pack is retrievable,
    // so its absence below is attributable to the filter and nothing else.
    const { packs } = await loadAllPacks();
    const unfiltered = rankLessons(packs, { query, limit: 25 });
    expect(unfiltered.hits.some((h) => h.pack === 'marvel-discipline')).toBe(true);

    const result = await buildPromptInjection(query, undefined, context);
    expect(result).not.toBeNull();
    expect(result!.packs).not.toContain('marvel-discipline');
  });

  it('never injects a universal-scope lesson, which already rides the session prefix', async () => {
    // `inject_policy` is a PACK property; `scope: universal` is a LESSON one,
    // and the session prefix draws universal lessons from ordinary
    // relevance-policy packs too. Filtering only on policy leaves that door open.
    const { packs } = await loadAllPacks();
    const universalTitles = new Set(
      packs.flatMap((p) => p.lessons.filter((l) => l.scope === 'universal').map((l) => l.title)),
    );
    expect(universalTitles.size).toBeGreaterThan(0); // fixture guard

    const result = await buildPromptInjection(COVERED_PROMPT, undefined, context);
    for (const shown of result?.lessons ?? []) {
      expect(universalTitles.has(shown.title)).toBe(false);
    }
  });

  describe('renderLessonBlock char ceiling', () => {
    const lesson = (title: string, actionable: string) =>
      ({ title, actionable, timestamp: '2026-01-01T00:00:00.000Z' }) as never;

    it('renders nothing rather than emitting one oversized lesson', () => {
      // The one place this renderer deliberately differs from the per-edit one,
      // which always emits its first lesson whatever the cost. Silence is
      // recoverable here — the model can still search — so the ceiling wins.
      const oversized = 'x'.repeat(PROMPT_INJECTION_LIMITS.MAX_CHARS + 1);
      const { block, rendered } = renderLessonBlock([
        { pack: 'fixture', lesson: lesson('Huge rule', oversized) },
      ]);

      expect(rendered).toHaveLength(0);
      expect(block).toBe('');
    });

    it('stops at the ceiling mid-list instead of rendering every selected lesson', () => {
      const half = 'y'.repeat(Math.floor(PROMPT_INJECTION_LIMITS.MAX_CHARS * 0.6));
      const { block, rendered } = renderLessonBlock([
        { pack: 'fixture', lesson: lesson('First rule', half) },
        { pack: 'fixture', lesson: lesson('Second rule', half) },
        { pack: 'fixture', lesson: lesson('Third rule', half) },
      ]);

      expect(rendered).toHaveLength(1);
      expect(block).toContain('First rule');
      expect(block).not.toContain('Second rule');
    });
  });

  it('fails open, returning null rather than throwing, when retrieval blows up', async () => {
    // Driven through the ranker rather than through a bad MARVEL_ROOT: the pack
    // loader falls back to the real corpus when the env var is nonsense, so that
    // route never reaches the catch and would have asserted nothing. A prompt
    // must never be blocked by MARVEL, so the contract is worth a real test.
    (rankLessons as jest.Mock).mockImplementationOnce(() => {
      throw new Error('ranker exploded');
    });

    await expect(buildPromptInjection(COVERED_PROMPT, undefined, context)).resolves.toBeNull();
  });
});
