/**
 * Tests for the shared lesson-title similarity / near-duplicate check.
 */

import {
  titleSimilarity,
  isNearDuplicateTitle,
  SIMILARITY_THRESHOLD,
} from "./lesson-similarity";

describe("titleSimilarity", () => {
  it("is 1 for identical titles", () => {
    const t = "Always close open files before exiting";
    expect(titleSimilarity(t, t)).toBe(1);
  });

  it("scores a genuine near-duplicate above the threshold", () => {
    const sim = titleSimilarity(
      "Use const not let in loop headers",
      "Use const instead of let in loop headers",
    );
    expect(sim).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
  });

  it("keeps the documented parallel-pattern pair BELOW the threshold (Chrome vs Safari)", () => {
    const sim = titleSimilarity(
      "Chrome will not cache every large image",
      "Mobile Safari will not cache every big image",
    );
    expect(sim).toBeLessThan(SIMILARITY_THRESHOLD);
  });

  it("is near 0 for unrelated titles and exactly 0 for undefined", () => {
    expect(
      titleSimilarity("Cache keys must include the locale", "Buttons have rounded corners"),
    ).toBeLessThan(0.25);
    expect(titleSimilarity(undefined, "x")).toBe(0);
    expect(titleSimilarity("x", undefined)).toBe(0);
  });
});

describe("isNearDuplicateTitle", () => {
  const existing = [
    "Use const not let in loop headers",
    "Sort imports before committing files",
  ];

  it("flags a near-duplicate of an existing title", () => {
    expect(isNearDuplicateTitle("Use const instead of let in loop headers", existing)).toBe(true);
  });

  it("does not flag an unrelated title", () => {
    expect(isNearDuplicateTitle("Round prices to two decimals on display", existing)).toBe(false);
  });

  it("returns false for an empty/undefined title", () => {
    expect(isNearDuplicateTitle("", existing)).toBe(false);
    expect(isNearDuplicateTitle(undefined, existing)).toBe(false);
  });

  it("honors a custom threshold", () => {
    const pair = ["Chrome will not cache every large image"];
    const candidate = "Mobile Safari will not cache every big image";
    expect(isNearDuplicateTitle(candidate, pair)).toBe(false); // default 0.75
    expect(isNearDuplicateTitle(candidate, pair, 0.5)).toBe(true); // looser → flags it
  });
});
