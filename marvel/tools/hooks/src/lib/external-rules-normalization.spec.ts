import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { matchesDenylist } from "./external-rules";
import { FORCE_PUSH_MAIN_RULES, matchesForcePushMain } from "./force-push-main";

jest.mock("./force-push-main", () => {
  const actual = jest.requireActual<typeof import("./force-push-main")>("./force-push-main");
  return { ...actual, matchesForcePushMain: jest.fn(actual.matchesForcePushMain) };
});

describe("Git rule argument normalization", () => {
  let directory: string;
  let originalProjectDir: string | undefined;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-rule-words-"));
    originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = directory;
    jest.mocked(matchesForcePushMain).mockClear();
  });

  afterEach(() => {
    if (originalProjectDir === undefined) {
      delete process.env.CLAUDE_PROJECT_DIR;
    } else {
      process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each(["git", "/usr/bin/git"])("passes normalized attached options to every Git rule for %s", (executable) => {
    expect(matchesDenylist(`${executable} --exec-path="/example path name" status`, { hookType: "test" })).toBeNull();
    for (const rule of FORCE_PUSH_MAIN_RULES) {
      expect(matchesForcePushMain).toHaveBeenCalledWith("git --exec-path=_ status", rule, true);
    }
  });
});
