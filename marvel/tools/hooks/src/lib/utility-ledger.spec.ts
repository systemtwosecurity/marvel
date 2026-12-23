/**
 * Utility-ledger regression tests.
 *
 * The producer (trackInjection) and the consumer (summarizeRun) must agree on
 * `details.lessons`; a mismatch leaves the ledger empty without any error.
 * These tests pin that contract:
 *   1. a production-shape injection + correction yields a non-empty ledger, and
 *   2. a multi-pack injection pairs each title with its OWN pack (no cross-product).
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildUtilityRows,
  getDemotionConfig,
  noiseScore,
  utilityDownWeight,
  buildRetirementQueue,
  getUtilityDownWeightLookup,
  clearUtilityIndexCache,
  writeUtilityLedger,
  buildPackInfluenceRows,
  renderPackInfluence,
  buildHeededRows,
  renderHeeded,
  AUTO_ENABLE_MIN_MATURE_ROWS,
  type LessonUtilityRow,
  type PackInfluenceRow,
} from "./utility-ledger";
import type { RunOutcomeLabel } from "./verification-outcome";
import { appendInjection, editJoinKey } from "./injection-log";

const BASE = Date.parse("2026-06-26T12:00:00.000Z");

interface InjectionEvt {
  lessons: { pack: string; title: string }[];
  offsetMs?: number;
}

function makePack(marvelRoot: string, name: string, categories: string[], titles: string[]): void {
  const dir = path.join(marvelRoot, "packs", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "pack.json"),
    JSON.stringify({ name, version: "0.1.0", owner: "t", categories }),
  );
  fs.writeFileSync(
    path.join(dir, "lessons.jsonl"),
    titles
      .map((title) =>
        JSON.stringify({ timestamp: new Date(BASE).toISOString(), title, actionable: "do x" }),
      )
      .join("\n") + "\n",
  );
}

function makeRun(
  marvelRoot: string,
  runId: string,
  injections: InjectionEvt[],
  corrections: { category?: string; offsetMs: number }[],
  outcomeLabel?: RunOutcomeLabel,
): void {
  const runDir = path.join(marvelRoot, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  if (outcomeLabel) {
    fs.writeFileSync(
      path.join(runDir, "outcome.json"),
      JSON.stringify({
        label: outcomeLabel,
        verifications: 1,
        passed: outcomeLabel === "pass" ? 1 : 0,
        failed: outcomeLabel === "fail" ? 1 : 0,
        corrections: corrections.length,
        computedAt: new Date(BASE).toISOString(),
      }),
    );
  }
  const recentActivity = injections.map((inj) => ({
    timestamp: new Date(BASE + (inj.offsetMs ?? 0)).toISOString(),
    type: "injection",
    // The production shape produced by trackInjection.
    details: {
      packs: [...new Set(inj.lessons.map((l) => l.pack))],
      lessonCount: inj.lessons.length,
      lessons: inj.lessons,
    },
  }));
  fs.writeFileSync(
    path.join(runDir, "run.json"),
    JSON.stringify({
      runId,
      startedAt: new Date(BASE).toISOString(),
      activePacks: [],
      packVersions: {},
      toolCallCount: 0,
      correctionCount: corrections.length,
      pendingLessons: 0,
      recentActivity,
      packInjectionCounts: {},
    }),
  );
  // The durable injection log is the ledger's primary source (recentActivity
  // above is the legacy fallback). Write it the way trackInjection does in production.
  for (const inj of injections) {
    appendInjection(runDir, {
      timestamp: new Date(BASE + (inj.offsetMs ?? 0)).toISOString(),
      file: editJoinKey("f.ts"),
      packs: [...new Set(inj.lessons.map((l) => l.pack))],
      lessons: inj.lessons,
    });
  }
  const guidance = corrections
    .map((c) =>
      JSON.stringify({
        id: `g-${c.offsetMs}`,
        timestamp: new Date(BASE + c.offsetMs).toISOString(),
        runId,
        type: "correction",
        content: "no, do it the other way",
        category: c.category,
        confidence: 0.8,
        context: {},
        reflectionStatus: "pending",
      }),
    )
    .join("\n");
  fs.writeFileSync(path.join(runDir, "guidance.jsonl"), guidance ? guidance + "\n" : "");
}

describe("utility ledger", () => {
  let marvelRoot: string;

  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-util-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
  });

  it("populates from a production-shape injection + correction", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["Lesson A"]);
    makeRun(
      marvelRoot,
      "branch--20260626-120000-aaaa",
      [{ lessons: [{ pack: "alpha", title: "Lesson A" }], offsetMs: 0 }],
      [{ category: "testing", offsetMs: 60_000 }],
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pack: "alpha",
      title: "Lesson A",
      inject_count: 1,
      correction_count: 1,
      correction_rate: 1,
    });
  });

  it("drops rows for lessons the corpus no longer has, so they can't inflate maturity", () => {
    // A renamed or deleted lesson keeps accumulating injection history under
    // its old title. That row can never be looked up at injection time, but it
    // would still count toward the ledger-maturity threshold.
    makePack(marvelRoot, "alpha", ["testing"], ["Lesson A"]);
    makeRun(
      marvelRoot,
      "branch--20260626-120003-dddd",
      [
        {
          lessons: [
            { pack: "alpha", title: "Lesson A" },
            { pack: "alpha", title: "Lesson A, before it was renamed" },
          ],
          offsetMs: 0,
        },
      ],
      [],
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });

    expect(rows.map((r) => r.title)).toEqual(["Lesson A"]);
  });

  it("pairs each title with its OWN pack in a multi-pack injection (no cross-product)", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["Lesson A"]);
    makePack(marvelRoot, "beta", ["security"], ["Lesson B"]);
    makeRun(
      marvelRoot,
      "branch--20260626-120001-bbbb",
      [
        {
          lessons: [
            { pack: "alpha", title: "Lesson A" },
            { pack: "beta", title: "Lesson B" },
          ],
          offsetMs: 0,
        },
      ],
      [],
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });

    // Exactly the two real pairings — NOT the 4-row alpha×{A,B} / beta×{A,B}
    // cross-product.
    expect(rows).toHaveLength(2);
    const byPack = Object.fromEntries(rows.map((r) => [r.pack, r.title]));
    expect(byPack).toEqual({ alpha: "Lesson A", beta: "Lesson B" });
  });

  it("returns no rows when an injection event carries no paired lessons", () => {
    // Mirrors a legacy/empty event (details.lessons absent) — must not throw or
    // fabricate rows from details.packs alone.
    const runDir = path.join(marvelRoot, "runs", "branch--20260626-120002-cccc");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify({
        runId: "branch--20260626-120002-cccc",
        startedAt: new Date(BASE).toISOString(),
        activePacks: [],
        packVersions: {},
        toolCallCount: 0,
        correctionCount: 0,
        pendingLessons: 0,
        recentActivity: [
          {
            timestamp: new Date(BASE).toISOString(),
            type: "injection",
            details: { packs: ["alpha"], lessonCount: 3 },
          },
        ],
        packInjectionCounts: {},
      }),
    );

    expect(buildUtilityRows({ marvelRoot, now: BASE + 1000 })).toHaveLength(0);
  });

  it("MERGES the durable log with recentActivity (a fail-open durable miss is recovered)", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1"]);
    makePack(marvelRoot, "gamma", ["security"], ["L1"]);
    const runDir = path.join(marvelRoot, "runs", "b--20260626-120000-merge");
    fs.mkdirSync(runDir, { recursive: true });
    // recentActivity carries gamma; the durable log carries alpha (gamma's append "failed").
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify({
        runId: "b--20260626-120000-merge",
        startedAt: new Date(BASE).toISOString(),
        recentActivity: [
          {
            timestamp: new Date(BASE).toISOString(),
            type: "injection",
            details: { packs: ["gamma"], lessonCount: 1, lessons: [{ pack: "gamma", title: "L1" }] },
          },
        ],
        toolCallCount: 0,
        correctionCount: 0,
        packInjectionCounts: {},
      }),
    );
    appendInjection(runDir, { timestamp: new Date(BASE).toISOString(), file: editJoinKey("f.ts"), packs: ["alpha"], lessons: [{ pack: "alpha", title: "L1" }] });
    // Also append gamma to BOTH sources to prove dedup (counted once, not twice).
    appendInjection(runDir, { timestamp: new Date(BASE).toISOString(), file: editJoinKey("f.ts"), packs: ["gamma"], lessons: [{ pack: "gamma", title: "L1" }] });
    fs.writeFileSync(path.join(runDir, "guidance.jsonl"), "");

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 1000 });
    const byPack = Object.fromEntries(rows.map((r) => [r.pack, r.inject_count]));
    expect(byPack.alpha).toBe(1); // durable-only survived
    expect(byPack.gamma).toBe(1); // present in both, deduped to 1 (not 2)
  });
});

// --- utility-driven demotion -----------------------------------------------

function row(over: Partial<LessonUtilityRow> = {}): LessonUtilityRow {
  return {
    pack: "alpha",
    title: "Lesson A",
    inject_count: 10,
    correction_count: 0,
    correction_rate: 0,
    outcome_runs: 0,
    bad_run_rate: 0,
    age_days: 0,
    decay_multiplier: 1,
    last_seen: new Date(BASE).toISOString(),
    ...over,
  };
}

describe("getDemotionConfig", () => {
  const ORIG = process.env.MARVEL_UTILITY_DEMOTION;
  afterEach(() => {
    if (ORIG === undefined) delete process.env.MARVEL_UTILITY_DEMOTION;
    else process.env.MARVEL_UTILITY_DEMOTION = ORIG;
  });

  it("is disabled by default (flag unset, no maturity)", () => {
    delete process.env.MARVEL_UTILITY_DEMOTION;
    expect(getDemotionConfig().enabled).toBe(false);
  });

  it("the explicit flag turns it on regardless of maturity", () => {
    process.env.MARVEL_UTILITY_DEMOTION = "1";
    expect(getDemotionConfig({ matureRows: 0 }).enabled).toBe(true);
  });

  it("stays disabled at ledger maturity — only the explicit flag enables it", () => {
    // correction_rate attributes by co-occurrence, not content, so
    // maturity must not switch demotion on.
    delete process.env.MARVEL_UTILITY_DEMOTION;
    expect(getDemotionConfig({ matureRows: AUTO_ENABLE_MIN_MATURE_ROWS - 1 }).enabled).toBe(false);
    expect(getDemotionConfig({ matureRows: AUTO_ENABLE_MIN_MATURE_ROWS }).enabled).toBe(false);
    expect(getDemotionConfig({ matureRows: 999 }).enabled).toBe(false);
  });

  it("an explicit 0/false stays off regardless of maturity", () => {
    process.env.MARVEL_UTILITY_DEMOTION = "0";
    expect(getDemotionConfig({ matureRows: 999 }).enabled).toBe(false);
    process.env.MARVEL_UTILITY_DEMOTION = "false";
    expect(getDemotionConfig({ matureRows: 999 }).enabled).toBe(false);
  });
});

describe("utilityDownWeight", () => {
  const cfg = { enabled: true, minInjects: 5, penalty: 0.6, floor: 0.3, retireMinInjects: 8, retireNoise: 0.6 };

  it("scores noise from corrections attributed to the lesson", () => {
    expect(noiseScore(row({ correction_rate: 1 }))).toBeCloseTo(1);
    expect(noiseScore(row({ correction_rate: 0.5 }))).toBeCloseTo(0.5);
  });

  it("ignores bad_run_rate — a run-level label is not evidence about one lesson", () => {
    // Charged to every lesson injected anywhere in the run, so it demotes
    // lessons for corrections about something else. A lesson with a perfect
    // correction record must not be demoted by the company it kept.
    const blameless = row({ inject_count: 10, correction_rate: 0, bad_run_rate: 1 });
    expect(noiseScore(blameless)).toBe(0);
    expect(utilityDownWeight(blameless, cfg)).toBe(1);
  });

  it("returns 1 (no demotion) below the min-injects sample threshold", () => {
    expect(utilityDownWeight(row({ inject_count: 4, correction_rate: 1 }), cfg)).toBe(1);
  });

  it("down-weights a noisy, well-sampled lesson proportionally", () => {
    const clean = utilityDownWeight(row({ inject_count: 10, correction_rate: 0 }), cfg);
    const noisy = utilityDownWeight(row({ inject_count: 10, correction_rate: 0.5 }), cfg);
    const noisier = utilityDownWeight(row({ inject_count: 10, correction_rate: 1, bad_run_rate: 1 }), cfg);
    expect(clean).toBe(1);
    expect(noisy).toBeLessThan(1);
    expect(noisier).toBeLessThan(noisy); // more noise → more demotion
    expect(noisier).toBeCloseTo(1 - cfg.penalty); // noise=1 → 1 - penalty
  });

  it("never demotes below the floor (demote, never delete)", () => {
    const harsh = { ...cfg, penalty: 0.95 }; // would push below floor without clamp
    const worst = utilityDownWeight(row({ inject_count: 10, correction_rate: 1, bad_run_rate: 1 }), harsh);
    expect(worst).toBe(harsh.floor);
  });
});

describe("buildRetirementQueue", () => {
  const cfg = { enabled: false, minInjects: 5, penalty: 0.6, floor: 0.3, retireMinInjects: 8, retireNoise: 0.6 };

  it("flags only well-sampled, high-noise lessons, sorted by noise", () => {
    const rows = [
      row({ title: "noisy", inject_count: 10, correction_rate: 0.9 }),
      row({ title: "clean", inject_count: 10, correction_rate: 0.0 }),
      row({ title: "rare-but-noisy", inject_count: 3, correction_rate: 1.0 }), // too few injects
    ];
    const queue = buildRetirementQueue(rows, "2026-06-26T00:00:00Z", cfg);
    expect(queue.map((c) => c.title)).toEqual(["noisy"]);
  });
});

describe("bad_run_rate (run outcome integration)", () => {
  let marvelRoot: string;
  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-util-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
  });

  it("counts the fraction of injecting runs whose outcome was fail/mixed", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["Lesson A"]);
    const inj = [{ lessons: [{ pack: "alpha", title: "Lesson A" }] }];
    makeRun(marvelRoot, "branch--20260626-1-aa", inj, [], "fail");
    makeRun(marvelRoot, "branch--20260626-2-bb", inj, [], "pass");
    makeRun(marvelRoot, "branch--20260626-3-cc", inj, [], "pass");

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 1000 });
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome_runs).toBe(3);
    expect(rows[0].bad_run_rate).toBeCloseTo(1 / 3);
  });
});

describe("getUtilityDownWeightLookup", () => {
  let marvelRoot: string;
  const ORIG = process.env.MARVEL_UTILITY_DEMOTION;
  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-util-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
    clearUtilityIndexCache();
  });
  afterEach(() => {
    if (ORIG === undefined) delete process.env.MARVEL_UTILITY_DEMOTION;
    else process.env.MARVEL_UTILITY_DEMOTION = ORIG;
  });

  it("returns undefined when the flag is off", () => {
    delete process.env.MARVEL_UTILITY_DEMOTION;
    expect(getUtilityDownWeightLookup(marvelRoot)).toBeUndefined();
  });

  it("returns a working lookup from the written ledger when enabled", () => {
    // Different packs so the 'testing' correction is attributed only to Noisy
    // (correlate blames every lesson co-injected from the SAME pack, so Noisy
    // and Clean must live in different packs to differ on correction_rate).
    makePack(marvelRoot, "alpha", ["testing"], ["Noisy"]);
    makePack(marvelRoot, "beta", ["security"], ["Clean"]);
    for (let i = 0; i < 6; i++) {
      makeRun(
        marvelRoot,
        `branch--20260626-${i}-x`,
        [
          { lessons: [{ pack: "alpha", title: "Noisy" }], offsetMs: 0 },
          { lessons: [{ pack: "beta", title: "Clean" }], offsetMs: 0 },
        ],
        [{ category: "testing", offsetMs: 60_000 }],
      );
    }
    writeUtilityLedger({ marvelRoot, now: BASE + 120_000 });

    process.env.MARVEL_UTILITY_DEMOTION = "1";
    clearUtilityIndexCache();
    const lookup = getUtilityDownWeightLookup(marvelRoot);
    expect(lookup).toBeDefined();
    const noisy = lookup!("alpha", "Noisy");
    const clean = lookup!("beta", "Clean");
    const unknown = lookup!("alpha", "Does Not Exist");
    expect(noisy).toBeLessThan(clean);
    expect(clean).toBe(1); // no corrections, no bad runs → no demotion
    expect(unknown).toBe(1); // unknown lesson → identity
  });
});

jest.mock("../repo/config", () => {
  const actual = jest.requireActual<typeof import("../repo/config")>("../repo/config");
  const config = actual.DEFAULT_REPO_CONFIG;
  const packs = { ...config.packs, categoryAlias: { auth: "login-sessions" } };
  return { ...actual, repoConfig: () => ({ ...config, packs }) };
});

describe("correlate — aliased correction categories", () => {
  let marvelRoot: string;
  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-util-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
  });

  it("attributes a correction whose detector category RESOLVES to the injecting pack", () => {
    // login-sessions's pack.json categories do NOT contain the detector key 'auth';
    // resolveCategoryToPack('auth') === 'login-sessions', so the correction must
    // still count. Without the resolver, correction_count would stay 0 for this pack.
    makePack(marvelRoot, "login-sessions", ["authentication", "session"], ["Lesson A"]);
    makeRun(
      marvelRoot,
      "branch--20260626-aa-zz",
      [{ lessons: [{ pack: "login-sessions", title: "Lesson A" }], offsetMs: 0 }],
      [{ category: "auth", offsetMs: 60_000 }],
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pack: "login-sessions", correction_count: 1 });
    expect(rows[0].correction_rate).toBe(1);
  });

  it("still drops a correction whose category neither matches nor resolves to the pack", () => {
    makePack(marvelRoot, "login-sessions", ["authentication", "session"], ["Lesson A"]);
    makeRun(
      marvelRoot,
      "branch--20260626-bb-zz",
      [{ lessons: [{ pack: "login-sessions", title: "Lesson A" }], offsetMs: 0 }],
      [{ category: "testing", offsetMs: 60_000 }], // resolves to 'testing', not login-sessions
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });
    expect(rows[0].correction_count).toBe(0);
  });

  it("charges each injection at most one correction, so the rate stays a rate", () => {
    // Every correction here is in-window and category-matching for BOTH
    // injections. Counting the cross-product would give correction_count 4 over
    // inject_count 2 — a "rate" of 2.0 written verbatim into
    // lesson-utility.jsonl and the retirement queue for humans to read.
    makePack(marvelRoot, "testing", ["testing"], ["Lesson A"]);
    makeRun(
      marvelRoot,
      "branch--20260626-cc-zz",
      [
        { lessons: [{ pack: "testing", title: "Lesson A" }], offsetMs: 0 },
        { lessons: [{ pack: "testing", title: "Lesson A" }], offsetMs: 10_000 },
      ],
      [
        { category: "testing", offsetMs: 60_000 },
        { category: "testing", offsetMs: 70_000 },
      ],
    );

    const rows = buildUtilityRows({ marvelRoot, now: BASE + 120_000 });
    expect(rows[0]).toMatchObject({ inject_count: 2, correction_count: 2 });
    expect(rows[0].correction_rate).toBe(1);
  });
});

describe("buildPackInfluenceRows (pack-grain influence)", () => {
  let marvelRoot: string;

  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-infl-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
  });

  it("counts each run once per pack — no triple-count when many lessons fire", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1", "L2", "L3"]);
    // Run 1 injects ALL three alpha lessons in one event.
    makeRun(
      marvelRoot,
      "b--20260626-120000-aaaa",
      [
        {
          lessons: [
            { pack: "alpha", title: "L1" },
            { pack: "alpha", title: "L2" },
            { pack: "alpha", title: "L3" },
          ],
          offsetMs: 0,
        },
      ],
      [],
    );
    // Run 2 injects one alpha lesson.
    makeRun(
      marvelRoot,
      "b--20260626-130000-bbbb",
      [{ lessons: [{ pack: "alpha", title: "L1" }], offsetMs: 0 }],
      [],
    );

    const alpha = buildPackInfluenceRows({ marvelRoot }).find((r) => r.pack === "alpha");
    // 2 DISTINCT runs, not 4 lesson-injections.
    expect(alpha?.inject_runs).toBe(2);
  });

  it("bad_run_rate divides bad by GRADED runs; ungraded runs count toward inject_runs only", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1"]);
    const inj = [{ lessons: [{ pack: "alpha", title: "L1" }], offsetMs: 0 }];
    makeRun(marvelRoot, "b--20260626-120000-aaaa", inj, [], "fail");
    makeRun(marvelRoot, "b--20260626-130000-bbbb", inj, [], "pass");
    makeRun(marvelRoot, "b--20260626-140000-cccc", inj, []); // ungraded — no outcome.json

    const alpha = buildPackInfluenceRows({ marvelRoot }).find((r) => r.pack === "alpha");
    expect(alpha).toMatchObject({
      inject_runs: 3,
      outcome_runs: 2,
      bad_runs: 1,
      bad_run_rate: 0.5,
    });
  });

  it("attributes an in-window, category-matching correction at run grain", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1"]);
    makeRun(
      marvelRoot,
      "b--20260626-120000-aaaa",
      [{ lessons: [{ pack: "alpha", title: "L1" }], offsetMs: 0 }],
      [{ category: "testing", offsetMs: 60_000 }],
    );

    const alpha = buildPackInfluenceRows({ marvelRoot }).find((r) => r.pack === "alpha");
    expect(alpha).toMatchObject({ inject_runs: 1, correction_runs: 1, correction_run_rate: 1 });
  });

  it("does NOT attribute a correction whose category belongs to another pack", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1"]);
    makeRun(
      marvelRoot,
      "b--20260626-120000-aaaa",
      [{ lessons: [{ pack: "alpha", title: "L1" }], offsetMs: 0 }],
      [{ category: "security", offsetMs: 60_000 }], // not in alpha's categories
    );

    const alpha = buildPackInfluenceRows({ marvelRoot }).find((r) => r.pack === "alpha");
    expect(alpha).toMatchObject({ inject_runs: 1, correction_runs: 0, correction_run_rate: 0 });
  });

  it("sorts by volume (inject_runs desc), not by bad-run rate", () => {
    makePack(marvelRoot, "loud", ["testing"], ["L1"]);
    makePack(marvelRoot, "quiet", ["security"], ["L1"]);
    const injLoud = [{ lessons: [{ pack: "loud", title: "L1" }], offsetMs: 0 }];
    // loud: 3 runs all passing (low bad-rate, high volume)
    makeRun(marvelRoot, "b--20260626-120000-a1", injLoud, [], "pass");
    makeRun(marvelRoot, "b--20260626-130000-a2", injLoud, [], "pass");
    makeRun(marvelRoot, "b--20260626-140000-a3", injLoud, [], "pass");
    // quiet: 1 run failing (high bad-rate, low volume)
    makeRun(
      marvelRoot,
      "b--20260626-150000-q1",
      [{ lessons: [{ pack: "quiet", title: "L1" }], offsetMs: 0 }],
      [],
      "fail",
    );

    const rows = buildPackInfluenceRows({ marvelRoot });
    expect(rows.map((r) => r.pack)).toEqual(["loud", "quiet"]);
  });
});

describe("renderPackInfluence", () => {
  it("renders a placeholder when there is no data", () => {
    expect(renderPackInfluence([])).toContain("No pack-influence data yet");
  });

  it("shows every rate with its denominator and the correlation caveat", () => {
    const rows: PackInfluenceRow[] = [
      {
        pack: "busy",
        inject_runs: 5,
        outcome_runs: 4,
        bad_runs: 1,
        bad_run_rate: 0.25,
        correction_runs: 2,
        correction_run_rate: 0.4,
        last_seen: "2026-06-26T12:00:00.000Z",
      },
      {
        pack: "ungraded",
        inject_runs: 1,
        outcome_runs: 0,
        bad_runs: 0,
        bad_run_rate: 0,
        correction_runs: 0,
        correction_run_rate: 0,
        last_seen: "",
      },
    ];
    const out = renderPackInfluence(rows);

    expect(out).toMatch(/correlation, not causation/i);
    expect(out).toContain("25% (1/4)"); // bad-run rate carries its denominator
    expect(out).toContain("40% (2/5)"); // correction rate carries its denominator
    expect(out).toContain("— (0)"); // no graded runs → dash, not a fake 0%
    expect(out).toContain("2026-06-26"); // last_seen truncated to the date
    // Rendered in the given order (builder already sorted by volume).
    expect(out.indexOf("| busy |")).toBeLessThan(out.indexOf("| ungraded |"));
  });
});

describe("buildHeededRows (injected-vs-baseline counterfactual)", () => {
  let marvelRoot: string;
  beforeEach(() => {
    marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "marvel-heed-")), "marvel");
    fs.mkdirSync(path.join(marvelRoot, "runs"), { recursive: true });
  });

  it("computes a negative delta when injecting a pack coincides with fewer of its corrections", () => {
    makePack(marvelRoot, "alpha", ["testing"], ["L1"]);
    makePack(marvelRoot, "beta", ["security"], ["L1"]);
    const injAlpha = [{ lessons: [{ pack: "alpha", title: "L1" }], offsetMs: 0 }];
    const injBeta = [{ lessons: [{ pack: "beta", title: "L1" }], offsetMs: 0 }];
    // alpha injected x3, only one with a testing-correction → injRate 1/3.
    makeRun(marvelRoot, "b--20260630-120000-a1", injAlpha, [{ category: "testing", offsetMs: 60_000 }]);
    makeRun(marvelRoot, "b--20260630-130000-a2", injAlpha, []);
    makeRun(marvelRoot, "b--20260630-140000-a3", injAlpha, []);
    // baseline (alpha NOT injected) x2, one with a testing-correction → baseRate 1/2.
    makeRun(marvelRoot, "b--20260630-150000-b1", injBeta, [{ category: "testing", offsetMs: 60_000 }]);
    makeRun(marvelRoot, "b--20260630-160000-b2", injBeta, []);

    const alpha = buildHeededRows({ marvelRoot }).find((r) => r.pack === "alpha");
    expect(alpha?.injectedRuns).toBe(3);
    expect(alpha?.baselineRuns).toBe(2);
    expect(alpha?.injectedCorrectionRate).toBeCloseTo(1 / 3, 5);
    expect(alpha?.baselineCorrectionRate).toBeCloseTo(1 / 2, 5);
    expect(alpha?.delta).toBeLessThan(0); // injecting alpha → fewer alpha-corrections
  });

  it("excludes packs below the min injecting-run floor", () => {
    makePack(marvelRoot, "thin", ["testing"], ["L1"]);
    makeRun(marvelRoot, "b--20260630-120000-t1", [{ lessons: [{ pack: "thin", title: "L1" }], offsetMs: 0 }], []);
    expect(buildHeededRows({ marvelRoot }).find((r) => r.pack === "thin")).toBeUndefined();
  });

  it("render shows the delta with a sign + an empty placeholder", () => {
    expect(renderHeeded([])).toContain("No heeded-rate data");
    const out = renderHeeded([
      { pack: "alpha", injectedRuns: 3, injectedCorrectionRate: 0.33, baselineRuns: 2, baselineCorrectionRate: 0.5, delta: -0.17 },
    ]);
    expect(out).toMatch(/-17%/);
    expect(out).toMatch(/Negative delta/i);
  });
});
