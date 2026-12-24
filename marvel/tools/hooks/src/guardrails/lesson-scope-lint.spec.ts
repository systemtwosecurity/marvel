/**
 * Exercised against real files in a temp dir: the module reads a path off disk
 * and checks it against a file list, so faking either tests nothing.
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scopeIssuesInLessonFile, trackedRepoFiles } from "./lesson-scope-lint";

const REPO = [
  "apps/site/src/orders/useOrders.ts",
  "apps/site/src/components/ColorPicker.tsx",
  "services/api/src/orders/orders.controller.ts",
  "services/api/Dockerfile",
];

let file: string;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-scope-lint-"));
  file = path.join(dir, "lessons.jsonl");
});

function write(...rows: object[]): void {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

it("passes a lesson whose globs cover its own evidence", () => {
  write({
    title: "x",
    applies_to: { paths: ["apps/site/src/**/use*.ts"] },
    context: { files_affected: ["apps/site/src/orders/useOrders.ts"] },
  });
  expect(scopeIssuesInLessonFile(file, REPO)).toEqual([]);
});

it("flags globs that exclude every evidence file, naming the first one", () => {
  write({
    title: "x",
    applies_to: { paths: ["apps/site/src/orders/"] },
    context: { files_affected: ["apps/site/src/components/ColorPicker.tsx"] },
  });
  const issues = scopeIssuesInLessonFile(file, REPO);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ line: 1, field: "applies_to.paths" });
  expect(issues[0].message).toContain("ColorPicker.tsx");
});

it("still judges evidence that names a file no longer tracked — evidence outlives the file", () => {
  write({
    title: "x",
    applies_to: { paths: ["apps/site/src/orders/"] },
    context: { files_affected: ["apps/site/src/components/renamed/Gone.tsx"] },
  });
  const issues = scopeIssuesInLessonFile(file, REPO);
  expect(issues).toHaveLength(1);
  expect(issues[0].message).toContain("Gone.tsx");
});

it("counts an extensionless path such as a Dockerfile as evidence", () => {
  write({
    title: "x",
    applies_to: { paths: ["apps/site/src/orders/"] },
    context: { files_affected: ["services/api/Dockerfile"] },
  });
  expect(scopeIssuesInLessonFile(file, REPO)).toHaveLength(1);
});

it("ignores directory pointers, bare names, and glob-shaped entries when judging coverage", () => {
  write({
    title: "x",
    applies_to: { paths: ["apps/site/src/orders/"] },
    context: { files_affected: ["apps/site/src/", "SettingsModal", "apps/site/src/**/*Cart*.tsx"] },
  });
  expect(scopeIssuesInLessonFile(file, REPO)).toEqual([]);
});

it("flags globs that match no tracked file, and reports that instead of the evidence gap", () => {
  write({
    title: "x",
    applies_to: { paths: ["services/*/src/**/invoice*.ts"] },
    context: { files_affected: ["apps/site/src/orders/useOrders.ts"] },
  });
  const issues = scopeIssuesInLessonFile(file, REPO);
  expect(issues).toHaveLength(1);
  expect(issues[0].message).toContain("matches no tracked file");
});

it("flags a paths value that is not a non-empty string array, which the loader reads as no gate", () => {
  write(
    { title: "string", applies_to: { paths: "apps/site/src/orders/useOrders.ts" } },
    { title: "empty", applies_to: { paths: [] } },
    { title: "mixed", applies_to: { paths: ["apps/site/src/", 3] } },
  );
  const issues = scopeIssuesInLessonFile(file, REPO);
  expect(issues.map((i) => i.line)).toEqual([1, 2, 3]);
  for (const issue of issues) expect(issue.message).toContain("non-empty array of strings");
});

it("skips rows without applies_to.paths and unparseable rows", () => {
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ title: "no paths", context: { files_affected: ["nowhere/x.ts"] } }),
      JSON.stringify({ title: "extensions only", applies_to: { extensions: [".ts"] } }),
      JSON.stringify({ title: "null applies_to", applies_to: null }),
      JSON.stringify({ title: "string applies_to", applies_to: "services/foo/" }),
      "{not json",
      "",
    ].join("\n"),
  );
  expect(scopeIssuesInLessonFile(file, REPO)).toEqual([]);
});

it("lists the tracked files of a repository, forward-slashed, and no untracked one", () => {
  const repo = path.join(path.dirname(file), "repo");
  fs.mkdirSync(path.join(repo, "src", "a"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a", "tracked.ts"), "");
  fs.writeFileSync(path.join(repo, "untracked.ts"), "");
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["add", "src/a/tracked.ts"], { cwd: repo });

  expect(trackedRepoFiles(repo)).toEqual(["src/a/tracked.ts"]);
});
