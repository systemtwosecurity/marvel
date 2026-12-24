/**
 * Write-seam lesson validation. Exercised against real files in a temp dir —
 * the module's whole job is reading a path off disk, so faking `fs` would test
 * nothing that can break.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  fatalIssuesInLessonFile,
  isLessonsFile,
  lessonWriteWarning,
} from "./lesson-file-validation";
import { LESSON_FIELD_LIMITS, REINJECTION_LIMITS } from "../types/implicit-marvel";

const VALID = {
  timestamp: "2026-01-01T00:00:00Z",
  title: "Thread filePath into the ranker before scoring",
  actionable: "Pass filePath into rankLessons so path-scoped lessons outrank generic ones.",
  // Keeps the fixture out of the fail-open scoping gate.
  applies_to: { extensions: [".ts"] },
};

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-file-validation-"));
  fs.mkdirSync(path.join(dir, "marvel", "packs", "demo"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write rows to the pack's lesson store and return its path. */
function writeLessons(...rows: unknown[]): string {
  const file = path.join(dir, "marvel", "packs", "demo", "lessons.jsonl");
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

describe("isLessonsFile", () => {
  it("matches a pack lesson store and nothing else", () => {
    expect(isLessonsFile("/repo/marvel/packs/chat-agent/lessons.jsonl")).toBe(true);
    // Neither a different file in the pack nor a same-named file outside one.
    expect(isLessonsFile("/repo/marvel/packs/chat-agent/pack.json")).toBe(false);
    expect(isLessonsFile("/repo/services/api/lessons.jsonl")).toBe(false);
  });
});

describe("fatalIssuesInLessonFile", () => {
  it("reports nothing for a clean store", () => {
    const second = { ...VALID, title: "Rank path-scoped lessons ahead of generic ones" };

    expect(fatalIssuesInLessonFile(writeLessons(VALID, second))).toEqual([]);
  });

  it("reports the 1-based line of an over-budget title", () => {
    const tooLong = Array.from(
      { length: REINJECTION_LIMITS.MAX_TITLE_WORDS + 1 },
      (_, i) => `word${i}`,
    ).join(" ");
    const issues = fatalIssuesInLessonFile(writeLessons(VALID, { ...VALID, title: tooLong }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual(
      expect.objectContaining({ line: 2, field: "title" }),
    );
  });

  it("reports an actionable that clips at the injection limit", () => {
    const issues = fatalIssuesInLessonFile(
      writeLessons({ ...VALID, actionable: "x".repeat(LESSON_FIELD_LIMITS.ACTIONABLE + 1) }),
    );
    expect(issues).toEqual([
      expect.objectContaining({ line: 1, field: "actionable" }),
    ]);
  });

  it("reports an unparseable row without abandoning later rows", () => {
    const file = path.join(dir, "marvel", "packs", "demo", "lessons.jsonl");
    fs.writeFileSync(
      file,
      ["{not json", JSON.stringify({ ...VALID, title: "" })].join("\n") + "\n",
    );
    const issues = fatalIssuesInLessonFile(file);
    expect(issues).toEqual([
      expect.objectContaining({ line: 1, field: "<json>" }),
      expect.objectContaining({ line: 2, field: "title" }),
    ]);
  });

  it("ignores blank lines rather than counting them as rows", () => {
    const file = path.join(dir, "marvel", "packs", "demo", "lessons.jsonl");
    fs.writeFileSync(file, `${JSON.stringify(VALID)}\n\n\n`);
    expect(fatalIssuesInLessonFile(file)).toEqual([]);
  });

  it("reports a title a row of the same pack already has, at the later row", () => {
    const other = { ...VALID, title: "Rank path-scoped lessons ahead of generic ones" };
    const sameTitleNewRule = { ...VALID, actionable: "Thread the path through every caller." };

    expect(fatalIssuesInLessonFile(writeLessons(VALID, other, sameTitleNewRule))).toEqual([
      {
        line: 3,
        field: "title",
        message: "the same title as line 1: a title names one lesson within its pack",
      },
    ]);
  });
});

describe("lessonWriteWarning", () => {
  it("is silent for a clean store", () => {
    expect(lessonWriteWarning(writeLessons(VALID))).toBeNull();
  });

  it("is silent for a path that is not a pack lesson store", () => {
    const other = path.join(dir, "notes.jsonl");
    fs.writeFileSync(other, "{not json\n");
    expect(lessonWriteWarning(other)).toBeNull();
  });

  it("is silent rather than throwing when the file does not exist", () => {
    expect(
      lessonWriteWarning(path.join(dir, "marvel", "packs", "demo", "lessons.jsonl")),
    ).toBeNull();
  });

  it("names the offending line and field so the author can fix it in place", () => {
    const warning = lessonWriteWarning(
      writeLessons(VALID, { ...VALID, actionable: "y".repeat(LESSON_FIELD_LIMITS.ACTIONABLE + 1) }),
    );
    expect(warning).toContain("line 2");
    expect(warning).toContain("actionable");
  });
});
