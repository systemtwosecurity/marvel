/**
 * Tests for the per-run verification outcome label.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  detectVerification,
  parseVerificationPassed,
  parseVerificationEvidence,
  gradeOutcome,
  recordVerification,
  readVerifications,
  writeRunOutcome,
  readRunOutcome,
  type VerificationVerdict,
} from "./verification-outcome";

describe("detectVerification", () => {
  it("recognizes Nx verification targets across invocation forms", () => {
    expect(detectVerification("pnpm nx run-many -t lint test build --projects=foo")).toBe("test");
    expect(detectVerification("pnpm nx affected -t lint,test,build --base=origin/main")).toBe("test");
    expect(detectVerification("nx affected -t build")).toBe("build");
    expect(detectVerification("pnpm nx lint marvel-hooks")).toBe("lint");
    expect(detectVerification("nx typecheck site")).toBe("typecheck");
    expect(detectVerification("pnpm nx run foo:build")).toBe("build");
    expect(detectVerification("pnpm nx py:test api")).toBe("test");
    expect(detectVerification("pnpm nx py:check api")).toBe("test");
  });

  it("recognizes oxfmt --check, tsc --noEmit and tsgo --noEmit", () => {
    expect(detectVerification("pnpm exec oxfmt --check 'src/**/*.ts'")).toBe("format");
    expect(detectVerification("oxfmt --list-different src/index.ts")).toBe("format");
    expect(detectVerification("tsc --noEmit -p tsconfig.json")).toBe("typecheck");
    expect(detectVerification("pnpm exec tsgo --noEmit -p tsconfig.spec.json")).toBe("typecheck");
  });

  it("returns null for non-verification commands", () => {
    expect(detectVerification("git status")).toBeNull();
    expect(detectVerification("pnpm nx serve build-app")).toBeNull(); // 'build' is the project, not a target
    expect(detectVerification("pnpm nx e2e site")).toBeNull();
    expect(detectVerification("oxfmt src/index.ts")).toBeNull(); // write, not check
    expect(detectVerification("ls -la")).toBeNull();
    expect(detectVerification("")).toBeNull();
  });
});

describe("parseVerificationPassed", () => {
  it("reads Nx pass/fail from output text", () => {
    expect(parseVerificationPassed({ stdout: "> NX   Successfully ran target test for 3 projects" })).toBe(true);
    expect(parseVerificationPassed({ stdout: "NX   Running target lint failed for project foo" })).toBe(false);
    expect(parseVerificationPassed({ stderr: "\nFailed tasks:\n  - foo:build" })).toBe(false);
  });

  it("reads oxfmt --check pass/fail", () => {
    expect(parseVerificationPassed("Checking formatting...\n\nAll matched files use the correct format.")).toBe(true);
    expect(
      parseVerificationPassed("Checking formatting...\n\nsrc/x.ts (2ms)\n\nFormat issues found in above 1 files."),
    ).toBe(false);
  });

  it("prefers an explicit error flag / exit code", () => {
    expect(parseVerificationPassed({ stdout: "", is_error: true })).toBe(false);
    expect(parseVerificationPassed({ stdout: "whatever", exitCode: 2 })).toBe(false);
    expect(parseVerificationPassed({ stdout: "Successfully ran target", exitCode: 0 })).toBe(true);
  });

  it("returns null when indeterminate or interrupted", () => {
    expect(parseVerificationPassed({ stdout: "some unrelated chatter" })).toBeNull();
    expect(parseVerificationPassed({ stdout: "Successfully ran target", interrupted: true })).toBeNull();
    expect(parseVerificationPassed(null)).toBeNull();
    expect(parseVerificationPassed(42)).toBeNull();
  });
});

describe("parseVerificationEvidence", () => {
  it("captures the actual exit code and bounded output tail", () => {
    const output = `${"prefix ".repeat(400)}NX Successfully ran target test`;

    const evidence = parseVerificationEvidence({ output, exit_code: 0 });

    expect(evidence.passed).toBe(true);
    expect(evidence.exitCode).toBe(0);
    expect(evidence.outputTail).toContain("Successfully ran target test");
    expect(evidence.outputTail!.length).toBeLessThanOrEqual(2000);
  });

  it("redacts secrets from captured output", () => {
    const secret = "verification-secret-123456789012345678901234567890";

    const evidence = parseVerificationEvidence({
      output: `NX Successfully ran target test token=${secret}`,
      exit_code: 0,
    });

    expect(evidence.outputTail).toContain("token=[REDACTED]");
    expect(evidence.outputTail).not.toContain(secret);
  });
});

describe("gradeOutcome", () => {
  const v = (passed: boolean): VerificationVerdict => ({
    timestamp: "2026-06-26T00:00:00Z",
    kind: "test",
    command: "nx test",
    passed,
  });

  it("labels a run with no verifications", () => {
    expect(gradeOutcome([], 0, "t").label).toBe("no-verification");
  });

  it("labels a clean pass only when nothing failed and nothing was corrected", () => {
    expect(gradeOutcome([v(true), v(true)], 0, "t").label).toBe("pass");
    expect(gradeOutcome([v(true)], 1, "t").label).toBe("mixed"); // passed but user had to correct
  });

  it("labels fail vs mixed by whether anything passed", () => {
    expect(gradeOutcome([v(false), v(false)], 0, "t").label).toBe("fail");
    expect(gradeOutcome([v(true), v(false)], 0, "t").label).toBe("mixed");
  });

  it("reports the underlying counts", () => {
    const o = gradeOutcome([v(true), v(true), v(false)], 2, "t");
    expect(o).toMatchObject({ verifications: 3, passed: 2, failed: 1, corrections: 2 });
  });
});

describe("persistence round-trip", () => {
  let runDir: string;
  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-vo-"));
  });

  it("records, reads back, grades, and persists the outcome", () => {
    recordVerification(runDir, {
      timestamp: "2026-06-26T00:00:00Z",
      kind: "lint",
      command: "nx lint x",
      passed: true,
      exitCode: 0,
      outputTail: "Successfully ran target lint",
    });
    recordVerification(runDir, { timestamp: "2026-06-26T00:01:00Z", kind: "test", command: "nx test x", passed: false });

    const verdicts = readVerifications(runDir);
    expect(verdicts).toHaveLength(2);
    expect(verdicts[0]).toMatchObject({
      command: "nx lint x",
      exitCode: 0,
      outputTail: "Successfully ran target lint",
    });

    const outcome = gradeOutcome(verdicts, 0, "2026-06-26T00:02:00Z");
    expect(outcome.label).toBe("mixed");

    writeRunOutcome(runDir, outcome);
    expect(readRunOutcome(runDir)).toEqual(outcome);
  });

  it("reads no verdicts and a null outcome from an empty run dir", () => {
    expect(readVerifications(runDir)).toEqual([]);
    expect(readRunOutcome(runDir)).toBeNull();
  });

  it("redacts secrets before persisting verification output", () => {
    const secret = "persisted-secret-123456789012345678901234567890";

    recordVerification(runDir, {
      timestamp: "2026-06-26T00:00:00Z",
      kind: "test",
      command: "nx test x",
      passed: true,
      outputTail: `Successfully ran target token=${secret}`,
    });

    const persisted = fs.readFileSync(path.join(runDir, "verifications.jsonl"), "utf8");
    expect(persisted).toContain("token=[REDACTED]");
    expect(persisted).not.toContain(secret);
  });

  it("scrubs a token from the persisted command and keeps the rest of it", () => {
    const token = "ghp" + "_" + "X".repeat(36);

    recordVerification(runDir, {
      timestamp: "2026-06-26T00:00:00Z",
      kind: "test",
      command: `GH_TOKEN=${token} pnpm nx test marvel-hooks --parallel=1`,
      passed: true,
    });

    expect(fs.readFileSync(path.join(runDir, "verifications.jsonl"), "utf8")).not.toContain(token);
    expect(readVerifications(runDir)).toMatchObject([
      { kind: "test", command: "GH_TOKEN=[REDACTED_GH_TOKEN] pnpm nx test marvel-hooks --parallel=1" },
    ]);
  });

  it("scrubs a token that straddles the persisted command's length limit", () => {
    const tokenPrefix = "ghp" + "_";
    const filler = "x".repeat(185);

    recordVerification(runDir, {
      timestamp: "2026-06-26T00:00:00Z",
      kind: "test",
      command: `${filler} ${tokenPrefix}${"X".repeat(36)}`,
      passed: true,
    });

    expect(fs.readFileSync(path.join(runDir, "verifications.jsonl"), "utf8")).not.toContain(tokenPrefix);
    expect(readVerifications(runDir)).toMatchObject([{ command: `${filler} [REDACTED_GH_T` }]);
  });
});

describe("outcome.json is authoritative", () => {
  it("a no-verification run still grades + persists a readable label (not skipped)", () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-vo-ungraded-"));
    // No verifications, no corrections — the common "did some edits, ran no checks" run.
    const outcome = gradeOutcome([], 0, "2026-06-30T12:00:00.000Z");
    expect(outcome.label).toBe("no-verification");
    writeRunOutcome(runDir, outcome);
    // The ledger/measurement layer can now distinguish "completed, ungraded" from "never ran".
    expect(readRunOutcome(runDir)?.label).toBe("no-verification");
  });
});
