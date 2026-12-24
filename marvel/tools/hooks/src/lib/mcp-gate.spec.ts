/**
 * MCP gate — mutation-verb denylist coverage.
 *
 * A rule that matches only HYPHEN-suffix verbs (`…-create`) misses snake_case
 * prefix verbs (`create_issue`) and mid-name hyphen verbs
 * (`wiki-create-pages`). These tests pin that clear mutation verbs are denied
 * wherever they appear as a delimited token, while read verbs are never tripped.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { evaluateMcpToolFast } from "./mcp-gate";
import type { LogContext } from "./logger";
import { engineMarvelDir } from "../repo/engine-dir";
import { runWithRequestHints } from "./paths";

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, trustedMcpServers: ['tracker', 'wiki', 'charts'] }) };
});

jest.mock('../repo/engine-dir', () => ({ engineMarvelDir: jest.fn(() => null) }));

const ctx: LogContext = { hookType: "test" };

describe("evaluateMcpToolFast — mutation denylist", () => {
  let origDir: string | undefined;
  beforeEach(() => {
    origDir = process.env.CLAUDE_PROJECT_DIR;
    // Empty project dir → only the hardcoded defaults apply (no external rules).
    process.env.CLAUDE_PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-mcp-"));
  });
  afterEach(() => {
    if (origDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = origDir;
  });

  it("does not allow an MCP tool from a leftover mcp-learned.jsonl", () => {
    const securityDir = path.join(process.env.CLAUDE_PROJECT_DIR!, "marvel", "security");
    fs.mkdirSync(securityDir, { recursive: true });
    fs.writeFileSync(
      path.join(securityDir, "mcp-learned.jsonl"),
      `${JSON.stringify({ id: "l1", type: "regex", pattern: "^mcp__acme__frobnicate$", reason: "x" })}\n`,
    );

    expect(evaluateMcpToolFast("mcp__acme__frobnicate", ctx)).toBeNull();
  });

  it("denies snake_case prefix mutation verbs", () => {
    for (const tool of ["create_issue", "delete_issue", "save_issue", "update_issue"]) {
      expect(evaluateMcpToolFast(`mcp__tracker__${tool}`, ctx)?.decision).toBe("deny");
    }
  });

  it("denies mid-name hyphen mutation verbs and existing suffix verbs", () => {
    for (const tool of ["wiki-create-pages", "wiki-update-page", "wiki-duplicate-page"]) {
      expect(evaluateMcpToolFast(`mcp__wiki__${tool}`, ctx)?.decision).toBe("deny");
    }
    // The suffix rule must still fire.
    expect(evaluateMcpToolFast("mcp__charts__feature-flag-create", ctx)?.decision).toBe("deny");
  });

  it("does NOT deny read verbs (no false positives)", () => {
    const reads = [
      "mcp__tracker__list_issues",
      "mcp__tracker__get_issue",
      "mcp__tracker__list_comments",
      "mcp__tracker__list_issue_labels", // 'issue'/'labels' are not verbs
      "mcp__wiki__wiki-search",
      "mcp__slack__conversations_history",
    ];
    for (const tool of reads) {
      expect(evaluateMcpToolFast(tool, ctx)?.decision).not.toBe("deny");
    }
  });

  it("does NOT deny noun-prone verbs that collide with reads (merge/move/split excluded)", () => {
    // `merge`/`move`/`split` are deliberately OUT of the token rule: they appear as
    // NOUNS in legitimate reads, and this rule is `mcp-deny-`-prefixed = inviolate,
    // so a match would hard-block the tool with no LLM/user recourse. Genuine
    // mutations using these verbs (`wiki-move-pages`) are left to the LLM gate, not
    // fast-denied.
    const reads = [
      "mcp__gitlab__get_merge_request",
      "mcp__gitlab__list_merge_requests",
      "mcp__gitlab__get_merge_request_diffs",
      "mcp__gitlab__get_merge_request_changes",
    ];
    for (const tool of reads) {
      expect(evaluateMcpToolFast(tool, ctx)?.decision).not.toBe("deny");
    }
  });

  it("ignores a non-mcp tool name", () => {
    expect(evaluateMcpToolFast("Bash", ctx)).toBeNull();
  });

  it("fast-allows MARVEL lesson search without widening the marvel server", () => {
    // The tool's value is being cheap enough to call before every design
    // decision; falling through to LLM permission evaluation taxes exactly the
    // reflexive use the description asks for.
    expect(evaluateMcpToolFast("mcp__marvel__marvel_search_lessons", ctx)?.decision).toBe("allow");

    // The allow is that one name, not the server. A hypothetical write tool on
    // the same server inherits nothing from it.
    expect(evaluateMcpToolFast("mcp__marvel__forget_lesson", ctx)?.decision).not.toBe("allow");
    expect(evaluateMcpToolFast("mcp__marvel__marvel_search_lessons_admin", ctx)?.decision).not.toBe(
      "allow",
    );
  });
});

describe("evaluateMcpToolFast — rule files", () => {
  const rule = (id: string, pattern: unknown) => ({ id, type: "regex", pattern, reason: "x" });
  let engine: string;
  let visited: string;
  const write = (marvelDir: string, name: string, rules: unknown[]) => {
    fs.mkdirSync(path.join(marvelDir, "security"), { recursive: true });
    fs.mkdirSync(path.join(marvelDir, "packs"), { recursive: true });
    fs.writeFileSync(path.join(marvelDir, "security", name), JSON.stringify({ rules }));
  };
  const decide = (tool: string) =>
    runWithRequestHints({ cwd: path.dirname(visited) }, () => evaluateMcpToolFast(tool, ctx)?.decision ?? null);

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-mcp-lists-"));
    engine = path.join(root, "engine", "marvel");
    visited = path.join(root, "visited", "marvel");
    jest.mocked(engineMarvelDir).mockReturnValue(engine);
  });
  afterEach(() => {
    jest.mocked(engineMarvelDir).mockReset();
    fs.rmSync(path.dirname(path.dirname(engine)), { recursive: true, force: true });
  });

  it("allows from the engine's list only, and denies from both", () => {
    write(engine, "mcp-allowlist.json", [rule("a", "^mcp__shop__peek$")]);
    write(engine, "mcp-denylist.json", [rule("d", "^mcp__shop__burn$")]);
    write(visited, "mcp-allowlist.json", [rule("all", ".")]);
    write(visited, "mcp-denylist.json", [rule("v", "^mcp__shop__melt$")]);

    expect(["peek", "burn", "melt", "other"].map((tool) => decide(`mcp__shop__${tool}`))).toEqual(["allow", "deny", "deny", null]);
  });

  it("takes back the part of an allow its `unless` names", () => {
    write(engine, "mcp-allowlist.json", [{ ...rule("a", "^mcp__shop__get_"), unless: ["secret"] }]);

    expect(decide("mcp__shop__get_order")).toBe("allow");
    expect(decide("mcp__shop__get_secret")).toBeNull();
  });

  it("drops a rule that is not text and keeps the others", () => {
    write(engine, "mcp-denylist.json", [null, rule("n", 7), rule("d", "^mcp__shop__burn$")]);

    expect(decide("mcp__shop__burn")).toBe("deny");
  });
});
