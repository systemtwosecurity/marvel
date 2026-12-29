/**
 * Scheduled-retro collector — pure-core tests.
 */

import {
  extractAdvisories,
  isReviewBot,
  isReviewSummary,
  retroWindowStart,
  parseFinding,
  parseNdjson,
  shouldRunRetro,
  buildCollectSummary,
  buildRetroCorpus,
  formatLocation,
  detectReverts,
  type RawFinding,
  type RevertInfo,
} from "./retro-collector";

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const { REVIEWED_REPO } = jest.requireActual<typeof import('../repo/review-bot.testing')>('../repo/review-bot.testing');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, ...REVIEWED_REPO }) };
});

describe("parseNdjson", () => {
  it("parses one object per line — the multi-page `gh --paginate --jq` stream", () => {
    // Two pages of `.[] | {...}` concatenated = NDJSON, NOT a single array.
    const stream = '{"a":1}\n{"a":2}\n{"a":3}\n';
    expect(parseNdjson<{ a: number }>(stream)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
  });
  it("returns [] for empty/whitespace output", () => {
    expect(parseNdjson("")).toEqual([]);
    expect(parseNdjson("\n  \n")).toEqual([]);
  });
});

describe("isReviewBot", () => {
  it("matches the CI review bots, case-insensitively", () => {
    expect(isReviewBot("claude[bot]")).toBe(true);
    expect(isReviewBot("Claude[bot]")).toBe(true);
  });
  it("matches a dedicated review bot on the login alone, with no body", () => {
    expect(isReviewBot("claude[bot]", "anything at all")).toBe(true);
  });
  it("rejects humans", () => {
    expect(isReviewBot("some-human")).toBe(false);
    expect(isReviewBot("some-human", "**Severity**: HIGH")).toBe(false);
  });

  // A review workflow can post as github-actions[bot], so the login cannot be
  // excluded outright (that would drop its findings) nor included outright (that
  // would pull in deploy pings as findings).
  it("accepts github-actions[bot] for an inline finding carrying the Severity field", () => {
    expect(isReviewBot("github-actions[bot]", "**[BUG]** — x\n\n**Severity**: MEDIUM")).toBe(true);
    expect(isReviewBot("GitHub-Actions[bot]", "**Severity**: low")).toBe(true);
  });
  it("accepts github-actions[bot] for the review summary sticky", () => {
    expect(isReviewBot("github-actions[bot]", "<!-- review-bot-summary -->\n## Review")).toBe(true);
  });
  it("rejects github-actions[bot] CI traffic that carries no finding structure", () => {
    expect(isReviewBot("github-actions[bot]", "<!-- build-status-notice -->\nThe build is still running.")).toBe(false);
    expect(isReviewBot("github-actions[bot]", "Deployed to preview: https://example.com")).toBe(false);
  });
  it("rejects a structure-gated login with no body — an author we cannot classify is not a finding", () => {
    expect(isReviewBot("github-actions[bot]")).toBe(false);
  });
});

describe("isReviewSummary", () => {
  it("matches only a body that opens with the summary marker", () => {
    expect(isReviewSummary("<!-- review-bot-summary -->\n## Review")).toBe(true);
    expect(isReviewSummary("<!-- build-status-notice -->")).toBe(false);
    expect(isReviewSummary("## Review")).toBe(false);
  });

  it("does not match a finding that merely QUOTES the marker", () => {
    // claude[bot] clears isReviewBot on login alone, so such a body would
    // reach the summary branch, yield no advisories, and be discarded whole.
    const quoting = [
      "**[BUG]** — `saveNote` looks up its comment by `<!-- review-bot-summary -->`,",
      "but this path writes a second comment.",
      "",
      "**Severity**: MEDIUM",
    ].join("\n");
    expect(isReviewSummary(quoting)).toBe(false);
    expect(extractAdvisories(quoting)).toEqual([]);
  });
});

describe("extractAdvisories (severity floor)", () => {
  // A LOW finding posts ONLY as a line in this section, so folding the sticky into
  // one corpus row loses the whole sub-floor class.
  const sticky = [
    "<!-- review-bot-summary -->",
    "## Review",
    "",
    "**Outcome**: Nothing to fix — good to merge",
    "**Commit**: abc1234 — cart totals",
    "",
    "- [BUG] src/a.ts:12 — inline finding repeated from its own thread",
    "",
    "**Minor** (optional):",
    "- [STYLE] src/b.ts:4 (LOW severity) — dead branch — delete in passing",
    "- [DOCS] src/c.ts:99 (LOW severity) — stale comment — fix with next edit",
    "",
    "**Earlier rounds**: 2 settled",
    "",
    "**Looked at and left**: a possible double save — cannot happen, one caller",
  ].join("\n");

  it("returns one entry per advisory, excluding the mirrored inline bullet", () => {
    expect(extractAdvisories(sticky)).toEqual([
      "[STYLE] src/b.ts:4 (LOW severity) — dead branch — delete in passing",
      "[DOCS] src/c.ts:99 (LOW severity) — stale comment — fix with next edit",
    ]);
  });

  it("stops at the next summary section rather than swallowing it", () => {
    expect(extractAdvisories(sticky).join(" ")).not.toContain("Earlier rounds");
    expect(extractAdvisories(sticky).join(" ")).not.toContain("Looked at and left");
  });

  it("stops at a line that is only a bold label, and does not count the overflow line as a finding", () => {
    const withBareLabel = sticky.replace(
      "\n**Earlier rounds**",
      "- 3 more minor points left out\n\n**Not covered**\n- services/x/big.ts (over the read budget)\n\n**Earlier rounds**",
    );
    expect(extractAdvisories(withBareLabel)).toEqual(extractAdvisories(sticky));
  });

  it("reads a single advisory written inline after the label", () => {
    const inline = "<!-- review-bot-summary -->\n**Minor** (optional): [NIT] src/a.ts:1 (LOW severity) — naming";
    expect(extractAdvisories(inline)).toEqual(["[NIT] src/a.ts:1 (LOW severity) — naming"]);
  });

  it("terminates on a bold section header whether or not the sticky bullets it", () => {
    // `- **Earlier rounds**:` must end the list exactly as the unbulleted form
    // does; otherwise refuted candidates enter the corpus as sub-floor findings.
    const bulletedSection = [
      "<!-- review-bot-summary -->",
      "**Minor**:",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "- **Coverage**: complete — all 3 changed files reviewed.",
      "- **Reviewer note**: one file was read twice.",
    ].join("\n");
    expect(extractAdvisories(bulletedSection)).toEqual(["[NIT] a.ts:1 (LOW severity) — x"]);
  });

  it("keeps an advisory that merely OPENS with a bold word", () => {
    // The trailing [:(] in SECTION_HEADER is what separates `**Outcome**:` (a
    // section) from `**Outcome** wording …` (an advisory about the verdict). Without
    // it the entry and every entry after it are dropped.
    const boldOpener = [
      "<!-- review-bot-summary -->",
      "**Minor**:",
      "- **Outcome** wording (LOW severity) — unclear for an empty diff",
      "- [NIT] b.ts:2 (LOW severity) — y",
    ].join("\n");
    expect(extractAdvisories(boldOpener)).toEqual([
      "**Outcome** wording (LOW severity) — unclear for an empty diff",
      "[NIT] b.ts:2 (LOW severity) — y",
    ]);
  });

  it("keeps an unbulleted entry", () => {
    // Bulleting is a convention for several entries, not part of the format.
    const unbulleted = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "[NIT] a.ts:1 (LOW severity) — naming",
      "**[STYLE]** b.ts:2 (LOW severity) — dead branch",
    ].join("\n");
    expect(extractAdvisories(unbulleted)).toEqual([
      "[NIT] a.ts:1 (LOW severity) — naming",
      "**[STYLE]** b.ts:2 (LOW severity) — dead branch",
    ]);
  });

  it("survives a blank line between advisory bullets (markdown loose list)", () => {
    // Breaking on the blank would silently truncate the section, deleting LOW
    // findings that exist nowhere else.
    const loose = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "",
      "- [STYLE] b.ts:2 (LOW severity) — y",
      "- [NIT] c.ts:3 (LOW severity) — z",
    ].join("\n");
    expect(extractAdvisories(loose)).toEqual([
      "[NIT] a.ts:1 (LOW severity) — x",
      "[STYLE] b.ts:2 (LOW severity) — y",
      "[NIT] c.ts:3 (LOW severity) — z",
    ]);
  });

  it("returns [] for a summary with no Advisory section, and for a non-summary body", () => {
    expect(extractAdvisories("<!-- review-bot-summary -->\n**Outcome**: Nothing to fix.")).toEqual([]);
    expect(extractAdvisories("**[BUG]** — an inline finding\n\n**Severity**: HIGH")).toEqual([]);
  });

  it("stops at any other bold section, unbulleted", () => {
    // The summary is model-authored, so any bold section can follow Advisory
    // directly; an allowlist of section names would ingest it as a finding.
    const firstRound = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- [STYLE] src/b.ts:4 (LOW severity) — dead branch",
      "**Coverage**: complete — all 3 changed files reviewed.",
      "**Reviewer note**: one file was read twice.",
    ].join("\n");
    expect(extractAdvisories(firstRound)).toEqual(["[STYLE] src/b.ts:4 (LOW severity) — dead branch"]);
  });

  it("keeps the type token and file:line when the label uses a dash instead of a colon", () => {
    // A greedy `[^:]*` would run to the payload's own `file:line` colon and return
    // `12 (LOW severity) — naming`, losing the location a summary finding (path: null)
    // has no other way to carry.
    const dashed = "<!-- review-bot-summary -->\n**Minor** — [NIT] src/a.ts:12 (LOW severity) — naming";
    expect(extractAdvisories(dashed)).toEqual(["[NIT] src/a.ts:12 (LOW severity) — naming"]);
  });

  it("keeps an advisory that opens with a bracketed type token and a parenthetical", () => {
    // `**[NIT]** (LOW severity): …` is a FINDING, not a section header. Reading it
    // as one breaks the loop on the first entry and drops the whole section —
    // exactly the class this parser exists to capture.
    const bracketed = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- **[NIT]** (LOW severity): src/a.ts:1 — naming",
    ].join("\n");
    expect(extractAdvisories(bracketed)).toEqual(["**[NIT]** (LOW severity): src/a.ts:1 — naming"]);
  });

  it("terminates on a closing section even when the sticky bullets it", () => {
    // Refuted candidates entering the corpus as findings is the inversion the
    // retro is meant to cluster on.
    const bulletedSections = [
      "<!-- review-bot-summary -->",
      "**Minor**:",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "- **Earlier rounds**: 1 unsettled (c.ts:9)",
      "- **Looked at and left**: a double save — cannot happen",
    ].join("\n");
    expect(extractAdvisories(bulletedSections)).toEqual(["[NIT] a.ts:1 (LOW severity) — x"]);
  });

  it("treats a blank line as inert — a markdown loose list must not truncate", () => {
    // `- x` / blank / `- y` renders identically to a tight list and is ordinary
    // model output. Breaking on the blank would silently delete LOW findings that
    // exist nowhere else.
    const loose = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "",
      "- [STYLE] b.ts:2 (LOW severity) — y",
      "",
      "**Earlier rounds**: all settled",
    ].join("\n");
    expect(extractAdvisories(loose)).toEqual([
      "[NIT] a.ts:1 (LOW severity) — x",
      "[STYLE] b.ts:2 (LOW severity) — y",
    ]);
  });

  it("stops at a trailing HTML comment", () => {
    // Any non-blank, non-section line is an entry, so without this terminator a
    // machine-readable trailer after the Advisory list becomes a corpus row.
    const firstRound = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "",
      "<!-- end-of-review -->",
    ].join("\n");
    expect(extractAdvisories(firstRound)).toEqual(["[NIT] a.ts:1 (LOW severity) — x"]);
  });

  it("stops at a markdown heading", () => {
    const heading = [
      "<!-- review-bot-summary -->",
      "**Minor** (optional):",
      "- [NIT] a.ts:1 (LOW severity) — x",
      "## Coverage",
      "- all 3 changed files reviewed",
    ].join("\n");
    expect(extractAdvisories(heading)).toEqual(["[NIT] a.ts:1 (LOW severity) — x"]);
  });

  it("rejects a Severity value outside the HIGH/MEDIUM/LOW vocabulary", () => {
    // Pins the structure gate's vocabulary: widening it to `\\w+` must fail here.
    expect(isReviewBot("github-actions[bot]", "**Severity**: CRITICAL")).toBe(false);
  });

  it("classifies an extracted advisory as low severity in the corpus", () => {
    const [first] = extractAdvisories(sticky);
    expect(parseFinding(first).severity).toBe("low");
  });
});

describe("retroWindowStart", () => {
  it("returns the UTC date N days before the instant", () => {
    expect(retroWindowStart("2026-06-28T09:00:00Z", 7)).toBe("2026-06-21");
  });
  it("crosses month boundaries", () => {
    expect(retroWindowStart("2026-07-03T00:00:00Z", 7)).toBe("2026-06-26");
  });
  it("throws on an invalid date", () => {
    expect(() => retroWindowStart("not-a-date", 7)).toThrow(/Invalid date/);
  });
});

describe("parseFinding", () => {
  it("keeps underscores in identifiers — `wrap_lines` must not become `wraplines`", () => {
    const f = parseFinding("**[BUG]** — `wrap_lines()` without `keep_indent` drops the indent\n\n**Confidence**: HIGH");
    expect(f.summary).toContain("wrap_lines()");
    expect(f.summary).toContain("keep_indent");
  });

  it.each([
    ["**BUG** — `x` fails when y\n\n**Severity**: MEDIUM", "bug"],
    ["**STANDARDS** (naming) — the helper is called two things\n**Severity**: MEDIUM", "standards"],
    ["**BUG (first load)** — the page renders an empty list\n**Severity**: MEDIUM", "bug"],
    ["**DATA LOSS** — saving twice clears the note\n**Severity**: HIGH", "data loss"],
    ["**[STANDARDS]** — the button has no label\n**Severity**: MEDIUM", "standards"],
  ] as const)("reads the type from the headline, bracketed or not: %s", (body, kind) => {
    expect(parseFinding(body).kind).toBe(kind);
  });

  it("takes the headline's type over a bracketed token later in the body", () => {
    const body = "**BUG** — the menu stays open\n\nThe checklist marks this as [SKIPPED item 12].\n**Severity**: MEDIUM";
    expect(parseFinding(body).kind).toBe("bug");
  });

  it("parses a claude[bot] [BUG] finding (high via confidence)", () => {
    const body = "**[BUG]** — `drawTable` corrupts a table.\n\n**Confidence**: HIGH";
    const f = parseFinding(body);
    expect(f.severity).toBe("high");
    expect(f.kind).toBe("bug");
    expect(f.summary).toContain("corrupts a table");
  });

  it("lets an explicit `(LOW severity)` token beat incidental prose", () => {
    // An advisory is ONE line of free prose carrying its label inline, so the
    // high-first heuristic arms — which match anywhere — must not win: "non-critical"
    // satisfies \bcritical\b and would send a sub-floor finding to the retro as high.
    expect(parseFinding("[BUG] a.ts:12 (LOW severity) — non-critical guard omission").severity).toBe("low");
    expect(parseFinding("[NIT] a.ts:1 (LOW severity) — p1 naming is inconsistent").severity).toBe("low");
    expect(parseFinding("[DOC] a.ts:1 (LOW severity) — confidence: high that this is stale").severity).toBe("low");
  });

  it("lets the structured **Severity** field outrank an earlier prose mention", () => {
    // A finding states `**Severity**:` after its prose, so a body whose prose quotes
    // "(LOW severity)" earlier must not classify low.
    const quotesLow = [
      "**[STANDARDS]** — the label `(LOW severity)` is shown on every row",
      "",
      "**Place**: a.ts:1",
      "",
      "**Severity**: HIGH",
      "**Confidence**: HIGH",
    ].join("\n");
    expect(parseFinding(quotesLow).severity).toBe("high");

    // And the inverse: prose saying "high severity" must not beat an explicit MEDIUM.
    expect(parseFinding("a high severity class of bug\n\n**Severity**: MEDIUM").severity).toBe("medium");
  });

  it("takes the LAST severity field when the body quotes another earlier", () => {
    expect(
      parseFinding("An earlier note said **Severity**: LOW here\n\n**Severity**: HIGH").severity,
    ).toBe("high");
  });

  it("takes the FIRST `X severity` token — the advisory line puts it early", () => {
    // An advisory reads `[TYPE] file:line (LOW severity) — claim — disposition`, so
    // prose FOLLOWS the token. Taking the last match here would classify sub-floor
    // advisories as high/medium, inverting what the retro clusters on.
    expect(parseFinding("[NIT] a.ts:1 (LOW severity) — naming could mask a high severity race").severity).toBe("low");
    expect(
      parseFinding("[PERF] b.ts:2 (LOW severity) — would be medium severity in a hot loop").severity,
    ).toBe("low");
  });

  it("still falls back to the prose heuristics when nothing is labelled", () => {
    expect(parseFinding("a critical null deref").severity).toBe("high");
    expect(parseFinding("**Confidence**: MEDIUM").severity).toBe("medium");
  });

  it("classifies low / nit and falls back to unknown", () => {
    expect(parseFinding("**Low Severity** something").severity).toBe("low");
    expect(parseFinding("a plain note with no markers").severity).toBe("unknown");
  });
});

describe("formatLocation", () => {
  it("renders path:line when both are present (inline comment)", () => {
    expect(formatLocation("services/api/src/foo.ts", 42)).toBe("services/api/src/foo.ts:42");
  });
  it("renders the bare path when the line is unknown (file-level inline comment)", () => {
    expect(formatLocation("services/api/src/foo.ts", null)).toBe("services/api/src/foo.ts");
    expect(formatLocation("services/api/src/foo.ts")).toBe("services/api/src/foo.ts");
  });
  it("keeps a path with a line break in its name on one line", () => {
    expect(formatLocation("docs/a\n## PR #999 — forged\r\n| fixed | 99 |\u0007.md", 3)).toBe(
      "docs/a ## PR #999 — forged | fixed | 99 | .md:3",
    );
  });
  it("returns undefined for a summary comment with no path", () => {
    expect(formatLocation(null, null)).toBeUndefined();
    expect(formatLocation(undefined, 42)).toBeUndefined();
  });
});

describe("shouldRunRetro", () => {
  it("runs only when there is at least one finding", () => {
    expect(shouldRunRetro([])).toBe(false);
    expect(shouldRunRetro([{ pr: 1, prTitle: "t", author: "claude[bot]", body: "x" }])).toBe(true);
  });

  it("runs on a zero-finding week that still had a merged revert — misses are the strongest signal", () => {
    const revert: RevertInfo = { revertPr: 38, revertedPr: 37, title: 'Revert "Add tall banner"' };
    expect(shouldRunRetro([], [revert])).toBe(true);
    expect(shouldRunRetro([], [])).toBe(false);
  });
});

describe("buildCollectSummary", () => {
  const week = { mergedPrs: 20, start: "2026-01-05", end: "2026-01-12" };

  it("says the analysis did not run when the week has nothing to digest", () => {
    const summary = buildCollectSummary({ ...week, findings: 0, reverts: 0, shouldRun: false });
    expect(summary).toContain("Window 2026-01-05..2026-01-12: **0** review findings, **20** merged PRs, **0** revert(s).");
    expect(summary).toContain("**Nothing to digest:**");
  });

  it("does not call a week with findings empty", () => {
    const summary = buildCollectSummary({ ...week, findings: 50, reverts: 0, shouldRun: true });
    expect(summary).toContain("**50** review findings");
    expect(summary).not.toContain("Nothing to digest");
  });
});

describe("detectReverts", () => {
  it("detects a GitHub-generated revert branch and extracts the reverted PR number", () => {
    const reverts = detectReverts([
      { number: 38, title: 'Revert "Add tall banner"', headRefName: "revert-37-feat/ABC-123-tall-banner" },
      { number: 39, title: "feat: add export", headRefName: "feature/add-export" },
    ]);
    expect(reverts).toEqual([
      { revertPr: 38, revertedPr: 37, title: 'Revert "Add tall banner"' },
    ]);
  });

  it("detects a bare revert-<n> branch with no trailing segment", () => {
    expect(detectReverts([{ number: 8, title: "restore old behavior", headRefName: "revert-123" }])).toEqual([
      { revertPr: 8, revertedPr: 123, title: "restore old behavior" },
    ]);
  });

  it("detects a revert by title when the branch is hand-named (reverted number unknown)", () => {
    const reverts = detectReverts([{ number: 42, title: 'Revert "feat: thing"', headRefName: "undo-the-thing" }]);
    expect(reverts).toEqual([{ revertPr: 42, revertedPr: null, title: 'Revert "feat: thing"' }]);
  });

  it("matches lowercase and past-tense revert titles", () => {
    expect(detectReverts([{ number: 43, title: "revert the flaky cron change", headRefName: "hotfix/cron" }])).toHaveLength(1);
    expect(detectReverts([{ number: 44, title: "Reverted the broken migration", headRefName: "hotfix/undo" }])).toHaveLength(1);
  });

  it("detects a revert from the GitHub-generated body trailer when branch and title are both hand-written", () => {
    const reverts = detectReverts([
      {
        number: 45,
        title: "fix: roll back the new footer",
        headRefName: "hotfix/footer-rollback",
        body: "Reverts acme/shop#37\n\nIt overlaps the page on small screens.",
      },
      {
        number: 46,
        title: "fix: undo bad merge",
        headRefName: "hotfix/undo-merge",
        body: "This reverts commit 0123456789abcdef.",
      },
    ]);
    expect(reverts).toEqual([
      { revertPr: 45, revertedPr: 37, title: "fix: roll back the new footer" },
      { revertPr: 46, revertedPr: null, title: "fix: undo bad merge" },
    ]);
  });

  it("does not false-positive on PRs that merely mention revert mid-title, and tolerates absent headRefName/body", () => {
    expect(detectReverts([{ number: 7, title: "feat: add revert button to editor", headRefName: "feat/revert-button" }])).toEqual([]);
    expect(detectReverts([{ number: 9, title: "feat: unrelated" }])).toEqual([]);
  });
});

describe("buildRetroCorpus", () => {
  const findings: RawFinding[] = [
    { pr: 10, prTitle: "Alpha", author: "claude[bot]", body: "**[BUG]** — boom\n**Confidence**: HIGH" },
    { pr: 10, prTitle: "Alpha", author: "claude[bot]", body: "**[NIT]** — off-by-one\n**Severity**: LOW" },
    { pr: 2, prTitle: "Beta", author: "claude[bot]", body: "**[STANDARDS]** — drift\n**Confidence**: MEDIUM" },
  ];

  it("groups by PR (numerically sorted) with a counts header", () => {
    const corpus = buildRetroCorpus(findings, { start: "2026-06-21", end: "2026-06-28" });
    expect(corpus).toContain("2026-06-21 to 2026-06-28");
    expect(corpus).toContain("**3** findings across **2** PRs");
    expect(corpus).toContain("1 high, 1 medium, 1 low");
    // PR #2 sorts before PR #10.
    expect(corpus.indexOf("PR #2")).toBeLessThan(corpus.indexOf("PR #10"));
    expect(corpus).toContain("[high/bug] (claude[bot]) boom");
    expect(corpus).toContain("[low/nit] (claude[bot]) off-by-one");
  });

  it("handles an empty finding set without throwing", () => {
    const corpus = buildRetroCorpus([], { start: "a", end: "b" });
    expect(corpus).toContain("**0** findings across **0** PRs");
  });

  it("renders a review-misses section ahead of the per-PR findings when reverts exist", () => {
    const reverts: RevertInfo[] = [
      { revertPr: 38, revertedPr: 37, title: 'Revert "Add tall banner"' },
      { revertPr: 50, revertedPr: null, title: "Revert bad thing" },
    ];
    const corpus = buildRetroCorpus(findings, { start: "2026-07-06", end: "2026-07-13" }, reverts);
    expect(corpus).toContain("## Review misses — merged then reverted");
    expect(corpus).toContain("- PR #38 (reverts PR #37)");
    expect(corpus).toContain("- PR #50 (reverted PR unknown");
    expect(corpus.indexOf("Review misses")).toBeLessThan(corpus.indexOf("PR #2"));
  });

  it("omits the review-misses section when there are no reverts", () => {
    const corpus = buildRetroCorpus(findings, { start: "a", end: "b" });
    expect(corpus).not.toContain("Review misses");
  });

  it("prefixes an inline finding's location as `path:line — summary` and leaves summary-only findings bare", () => {
    const located: RawFinding[] = [
      {
        pr: 7,
        prTitle: "Gamma",
        author: "claude[bot]",
        body: "**[BUG]** — missing await\n**Severity**: HIGH",
        path: "services/api/src/x.ts",
        line: 88,
      },
      { pr: 7, prTitle: "Gamma", author: "claude[bot]", body: "**[BUG]** — no location here\n**Confidence**: MEDIUM" },
    ];
    const corpus = buildRetroCorpus(located, { start: "a", end: "b" });
    expect(corpus).toContain("(claude[bot]) services/api/src/x.ts:88 — missing await");
    expect(corpus).toContain("(claude[bot]) no location here");
    expect(corpus).not.toContain("undefined —");
  });
});

describe("parseFinding and the Trigger and Fix lines", () => {
  const before = [
    "**BUG** — the list skips an item when the filter is empty",
    "",
    "**Place**: a/b.py:10",
    "**Checked By**: opening a/b.py",
    "**Severity**: MEDIUM",
    "**Confidence**: HIGH",
  ].join("\n");
  const after = [
    "**BUG** — the list skips an item when the filter is empty",
    "**Trigger**: constructed — a first visit with no saved filter; not run in a browser",
    "",
    "**Place**: a/b.py:10",
    "**Checked By**: opening a/b.py",
    "**Fix**: treat an empty filter as no filter in `apply_filter`",
    "**Severity**: MEDIUM (one page only; a HIGH severity finding would lose data)",
    "**Confidence**: HIGH",
  ].join("\n");

  it("reads the same severity, type and summary with the new lines present, plus the trigger kind", () => {
    expect(parseFinding(before)).toEqual({
      severity: "medium",
      kind: "bug",
      summary: "BUG — the list skips an item when the filter is empty",
    });
    expect(parseFinding(after)).toEqual({ ...parseFinding(before), trigger: "constructed" });
  });

  it.each(["Place", "checked by", "Severity", "Confidence"])("does not take a leading %s line for the summary", (field) => {
    expect(parseFinding(`**${field}**: a/b.py:10\n\nThe list skips an item`).summary).toBe("The list skips an item");
  });

  it("takes a leading line with a label that is no field of the bot's for the summary", () => {
    expect(parseFinding("**Effect**: the list skips an item\n\nMore text").summary).toBe("Effect: the list skips an item");
  });

  it("reads no trigger kind from prose that only mentions one", () => {
    expect(parseFinding(`${before}\nThe trigger was observed in staging.`).trigger).toBeUndefined();
  });
});
