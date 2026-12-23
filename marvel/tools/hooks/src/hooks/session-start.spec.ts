/**
 * Session Start Hook Tests
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionStartHookInput } from "../sdk-types";

// Mock dependencies before importing the module under test
jest.mock("../lib/external-rules", () => ({ gateFileProblems: jest.fn().mockReturnValue([]) }));

jest.mock("../platform/timeout", () => ({
  checkTimeoutCommand: jest.fn().mockReturnValue({ available: true }),
}));

jest.mock("../guardrails/pack-loader", () => ({
  validatePacks: jest.fn().mockResolvedValue({ valid: true, errors: [], warnings: [] }),
  loadAllPacks: jest.fn().mockResolvedValue({ packs: [] }),
  computePackHash: jest.fn().mockResolvedValue("abc123"),
  getSessionContext: jest.fn(),
}));

jest.mock("../lib/logger", () => ({
  buildHookContext: jest.fn().mockReturnValue({}),
  logDebug: jest.fn(),
  logError: jest.fn(),
  logWarn: jest.fn(),
}));

jest.mock("../lib/paths", () => ({
  ...jest.requireActual<typeof import("../lib/paths")>("../lib/paths"),
  findMarvelRoot: jest.fn().mockReturnValue(null),
}));

jest.mock("../lib/file-ops", () => ({
  safeMkdir: jest.fn(),
  safeWriteFile: jest.fn(),
  safeWriteJson: jest.fn(),
}));

import { handleSessionStart, marvelBuildIsStale } from "./session-start";
import { gateFileProblems } from "../lib/external-rules";
import { checkTimeoutCommand } from "../platform/timeout";
import {
  validatePacks,
  loadAllPacks,
  computePackHash,
  getSessionContext,
} from "../guardrails/pack-loader";

const mockedCheckTimeout = checkTimeoutCommand as jest.MockedFunction<typeof checkTimeoutCommand>;
const mockedValidatePacks = validatePacks as jest.MockedFunction<typeof validatePacks>;
const mockedLoadAllPacks = loadAllPacks as jest.MockedFunction<typeof loadAllPacks>;
const mockedComputePackHash = computePackHash as jest.MockedFunction<typeof computePackHash>;
const mockedGetSessionContext = getSessionContext as jest.MockedFunction<typeof getSessionContext>;

const SESSION_CONTEXT = "## MARVEL Session Discipline\n\n### Recall\n\n- **A session lesson**";

describe("marvelBuildIsStale", () => {
  it("uses marvel/tools/hooks/dist and detects source newer than the compiled CLI", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-build-stale-"));
    const source = path.join(root, "marvel", "tools", "hooks", "src", "hook.ts");
    const compiled = path.join(root, "marvel", "tools", "hooks", "dist", "cli.cjs");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(compiled), { recursive: true });
    fs.writeFileSync(source, "export {};\n");
    fs.writeFileSync(compiled, "module.exports = {};\n");

    const now = Date.now() / 1000;
    fs.utimesSync(compiled, now - 10, now - 10);
    fs.utimesSync(source, now, now);
    expect(marvelBuildIsStale(root)).toBe(true);

    fs.utimesSync(compiled, now + 10, now + 10);
    expect(marvelBuildIsStale(root)).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("requires a build when the compiled CLI is missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-build-missing-"));
    expect(marvelBuildIsStale(root)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

function statusHeading(systemMessage: string | undefined): string {
  const heading = systemMessage?.split("\n")[0] ?? "";
  expect(heading).toMatch(/^## MARVEL Active — run `[^`\n]+`$/);
  return heading;
}

describe("handleSessionStart", () => {
  const input: SessionStartHookInput = {
    hook_event_name: "SessionStart",
    session_id: "test-session",
    transcript_path: "/tmp/test-transcript",
    cwd: "/tmp/test-cwd",
    source: "startup",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedCheckTimeout.mockReturnValue({ available: true });
    mockedValidatePacks.mockResolvedValue({ valid: true, errors: [], warnings: [] });
    mockedLoadAllPacks.mockResolvedValue({ packs: [], mergedGuardrails: {} });
    mockedComputePackHash.mockResolvedValue("abc123");
    mockedGetSessionContext.mockResolvedValue(SESSION_CONTEXT);
  });

  it.each(["startup", "resume", "clear"] as const)(
    "puts the model-facing text in additionalContext and only the status in systemMessage on %s",
    async (source) => {
      const result = await handleSessionStart({ ...input, source });

      expect(result.systemMessage).toMatch(/^## MARVEL Active — run `[^`\n]+`$/);
      expect(result.hookSpecificOutput).toEqual({
        hookEventName: "SessionStart",
        additionalContext: `${result.systemMessage}\n\n${SESSION_CONTEXT}`,
      });
    },
  );

  it("returns the restored context as additionalContext with no systemMessage after compaction", async () => {
    const result = await handleSessionStart({ ...input, source: "compact" });

    expect(result).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: expect.stringContaining(SESSION_CONTEXT),
      },
    });
  });

  it("still returns the status to the model when building the session context fails", async () => {
    mockedGetSessionContext.mockRejectedValue(new Error("pack read failed"));

    const result = await handleSessionStart(input);

    expect(result.hookSpecificOutput).toEqual({
      hookEventName: "SessionStart",
      additionalContext: result.systemMessage,
    });
    expect(result.systemMessage).toContain("MARVEL Active");
  });

  it("should return a systemMessage with MARVEL status", async () => {
    const result = await handleSessionStart(input);

    expect(result.systemMessage).toBeDefined();
    expect(result.systemMessage).toContain("MARVEL Active");
  });

  it("should not include timeout warning when timeout is available", async () => {
    mockedCheckTimeout.mockReturnValue({ available: true });

    const result = await handleSessionStart(input);

    expect(result.systemMessage).not.toContain("GNU `timeout` not found");
    expect(result.systemMessage).not.toContain("brew install coreutils");
  });

  it("should include timeout warning when timeout is unavailable", async () => {
    mockedCheckTimeout.mockReturnValue({ available: false });

    const result = await handleSessionStart(input);

    expect(result.systemMessage).toContain("GNU `timeout` not found");
    expect(result.systemMessage).toContain("brew install coreutils");
    expect(result.systemMessage).toContain("**Notes**:");
    expect(result.hookSpecificOutput).toEqual({
      hookEventName: "SessionStart",
      additionalContext: `${statusHeading(result.systemMessage)}\n\n${SESSION_CONTEXT}`,
    });
  });

  it("tells the user when the deny list cannot be used", async () => {
    jest.mocked(gateFileProblems).mockReturnValueOnce(["/work/marvel/security/denylist.json is missing"]);

    const { systemMessage } = await handleSessionStart(input);

    expect(systemMessage).toContain("denylist.json is missing");
  });

  it("keeps pack validation detail with the user and gives the model one fixed line", async () => {
    mockedValidatePacks.mockResolvedValue({
      valid: false,
      errors: ["Pack 'alpha' pack.json: Unexpected token in JSON near \"api_key\""],
      warnings: ["Pack 'beta' missing README.md"],
    });

    const result = await handleSessionStart(input);

    expect(result.systemMessage).toContain("Pack 'alpha' pack.json: Unexpected token");
    expect(result.systemMessage).toContain("Pack 'beta' missing README.md");
    expect(result.hookSpecificOutput).toEqual({
      hookEventName: "SessionStart",
      additionalContext: `${statusHeading(result.systemMessage)}\n\nSome MARVEL packs failed validation; their lessons may be missing this session.\n\n${SESSION_CONTEXT}`,
    });
  });

  it("tells both the user and the model when initialization fails, without the error text in the model's copy", async () => {
    mockedValidatePacks.mockRejectedValue(new Error("ENOENT /home/someone/.secrets/token"));

    const result = await handleSessionStart(input);

    expect(result.systemMessage).toContain("MARVEL Initialization Warning");
    expect(result.systemMessage).toContain("ENOENT /home/someone/.secrets/token");
    expect(result.hookSpecificOutput).toEqual({
      hookEventName: "SessionStart",
      additionalContext:
        "## MARVEL Initialization Warning\n\nMARVEL failed to initialize, so this session has no run id and no session-start lessons. Search `marvel_search_lessons` before you decide.",
    });
  });
});
