/**
 * Lesson use: which MARVEL lessons each review injected, and how often a finding cited one.
 */

import { buildRetroCorpus, type RawFinding } from "./retro-collector";
import { buildLessonIndex, buildLessonTitleList, citedLesson, extractInjectedLessonIds } from "./retro-lesson-use";

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

const SESSION_STICKY = [
  "---",
  "<details>",
  "<summary>Session details</summary>",
  "</details>",
  "",
  "<!-- review-bot-session -->",
  "<!-- example-session-id: abc123 -->",
].join("\n");

const lesson = (title: string) => JSON.stringify({ title, actionable: "do it" });
const index = buildLessonIndex([
  {
    pack: "pack-a",
    jsonl: [lesson("Never call formatPrice() twice on one value"), lesson("Invoice numbers are never reused")].join("\n"),
  },
  { pack: "pack-b", jsonl: `${lesson("Give every chart a title and a unit")}\n` },
]);

describe("buildLessonTitleList", () => {
  it("lists every live lesson under its pack with the id a review injects it by", () => {
    expect(buildLessonTitleList(index)).toBe(
      [
        "# Live MARVEL lessons — 3 titles in 2 packs",
        "",
        "`<pack>#<row>` is the 1-based row in `marvel/packs/<pack>/lessons.jsonl`.",
        "",
        "## pack-a",
        "- pack-a#1 — Never call formatPrice() twice on one value",
        "- pack-a#2 — Invoice numbers are never reused",
        "",
        "## pack-b",
        "- pack-b#1 — Give every chart a title and a unit",
        "",
      ].join("\n"),
    );
  });

  it("orders packs by name whatever order they were read in", () => {
    const unordered = buildLessonIndex([
      { pack: "testing", jsonl: lesson("Mock only the boundary") },
      { pack: "api", jsonl: lesson("Validate at the edge") },
    ]);
    const headings = buildLessonTitleList(unordered)
      .split("\n")
      .filter((line) => line.startsWith("## "));
    expect(headings).toEqual(["## api", "## testing"]);
  });

  it("keeps a title with a line break on its own row", () => {
    const multiline = buildLessonIndex([{ pack: "testing", jsonl: JSON.stringify({ title: "Mock only\n  the boundary" }) }]);
    expect(buildLessonTitleList(multiline)).toContain("- testing#1 — Mock only the boundary\n");
  });
});

describe("extractInjectedLessonIds", () => {
  it("reads the ids the review workflow wrote into its session comment", () => {
    const body = `${SESSION_STICKY}\n<!-- review-bot-lessons: pack-a#1,pack-b#12 -->\n`;
    expect(extractInjectedLessonIds(body)).toEqual(["pack-a#1", "pack-b#12"]);
  });

  it("returns nothing for a comment that is not the session comment", () => {
    expect(extractInjectedLessonIds("I saw <!-- review-bot-lessons: pack-a#1 --> in the sticky")).toEqual([]);
  });

  it("drops anything that is not a pack#row id", () => {
    const body = `${SESSION_STICKY}\n<!-- review-bot-lessons: pack-a#1,../etc#2,pack-a#x, -->\n`;
    expect(extractInjectedLessonIds(body)).toEqual(["pack-a#1"]);
  });
});

describe("buildLessonIndex", () => {
  it("numbers lessons by their row in the pack file, from 1", () => {
    expect(index.get("pack-a#2")).toEqual({ pack: "pack-a", title: "Invoice numbers are never reused" });
    expect(index.get("pack-b#1")?.title).toBe("Give every chart a title and a unit");
    expect(index.has("pack-a#3")).toBe(false);
  });
});

describe("citedLesson", () => {
  it("names the lesson when the citation carries its title", () => {
    const body = "**[STANDARDS]** — x\n**Lesson**: [pack-a] Never call `formatPrice()` twice on one value\n**Severity**: MEDIUM";
    expect(citedLesson(body, index)).toEqual({ pack: "pack-a", id: "pack-a#1" });
  });

  it("falls back to the pack when the citation paraphrases the lesson", () => {
    const body = "**[STANDARDS]** — x\n**Lesson**: pack-b — label the axes before you publish a figure.";
    expect(citedLesson(body, index)).toEqual({ pack: "pack-b" });
  });

  it("reports no citation for a finding without a Lesson line or with one naming no pack", () => {
    expect(citedLesson("**[BUG]** — x\n**Severity**: MEDIUM", index)).toBeNull();
    expect(citedLesson("**[BUG]** — x\n**Lesson**: none", index)).toBeNull();
  });
});

describe("buildRetroCorpus lesson use", () => {
  const window = { start: "2026-11-02", end: "2026-11-09" };
  const cite = (pr: number, lessonLine: string, reply: string | null): RawFinding => ({
    pr,
    prTitle: `PR ${pr}`,
    author: "github-actions[bot]",
    body: `**[STANDARDS]** — drift\n**Lesson**: ${lessonLine}\n**Severity**: MEDIUM`,
    path: "a.ts",
    line: 1,
    inline: true,
    reply: reply === null ? null : { author: "a", body: reply },
  });

  it("counts, per lesson, the PRs it was injected on and what happened to the findings that cited it", () => {
    const injections = new Map<number, string[]>([
      [1, ["pack-a#1", "pack-a#2"]],
      [2, ["pack-a#1"]],
      [3, ["pack-a#1"]],
    ]);
    const corpus = buildRetroCorpus(
      [
        cite(1, "[pack-a] Never call formatPrice() twice on one value", "Fixed in abc."),
        cite(2, "[pack-a] Never call formatPrice() twice on one value", "Not changing this."),
        cite(3, "[pack-a] — format the price once", null),
      ],
      window,
      [],
      { injections, index },
    );
    expect(corpus).toContain("## Lesson use");
    expect(corpus).toContain("Lessons injected into a review this week: 2, on 3 PRs.");
    expect(corpus).toContain("| [pack-a] Never call formatPrice() twice on one value | 3 | 2 | 1 | 1 |");
    expect(corpus).toContain("| [pack-a] (lesson not named) | - | 1 | 0 | 0 |");
    expect(corpus).not.toContain("| [pack-a] Invoice numbers");
  });

  // A title that quotes a TypeScript union carries a pipe, which would split the row.
  it("keeps a lesson whose title holds a pipe in one table cell", () => {
    const piped = buildLessonIndex([
      { pack: "lang-typescript", jsonl: JSON.stringify({ title: "Narrow `string | null` before use" }) },
    ]);
    const corpus = buildRetroCorpus(
      [cite(1, "[lang-typescript] Narrow `string | null` before use", "Fixed in abc.")],
      window,
      [],
      { injections: new Map([[1, ["lang-typescript#1"]]]), index: piped },
    );
    expect(corpus).toContain("| [lang-typescript] Narrow `string \\| null` before use | 1 | 1 | 1 | 0 |");
  });

  it("lists a lesson injected on 20 or more PRs that no finding cited", () => {
    const injections = new Map<number, string[]>(
      Array.from({ length: 20 }, (_, i): [number, string[]] => [100 + i, ["pack-a#2", ...(i < 19 ? ["pack-a#1"] : [])]]),
    );
    const corpus = buildRetroCorpus([cite(100, "[pack-b] label the axes", "Fixed in abc.")], window, [], {
      injections,
      index,
    });
    expect(corpus).toContain("- [pack-a] Invoice numbers are never reused (pack-a#2): 20 PRs");
    expect(corpus).not.toContain("(pack-a#1): 19 PRs");
  });

  it("does not list a widely injected lesson as uncited once a finding names it", () => {
    const injections = new Map<number, string[]>(
      Array.from({ length: 25 }, (_, i): [number, string[]] => [200 + i, ["pack-a#1"]]),
    );
    const corpus = buildRetroCorpus(
      [cite(200, "[pack-a] Never call formatPrice() twice on one value", "Fixed in abc.")],
      window,
      [],
      { injections, index },
    );
    expect(corpus).toContain("| [pack-a] Never call formatPrice() twice on one value | 25 | 1 | 1 | 0 |");
    expect(corpus).not.toContain("with no finding naming the lesson");
  });

  it("omits the section when no review recorded its lessons", () => {
    const corpus = buildRetroCorpus([cite(1, "[pack-a] x", "Fixed in abc.")], window, [], {
      injections: new Map(),
      index,
    });
    expect(corpus).not.toContain("## Lesson use");
  });
});
