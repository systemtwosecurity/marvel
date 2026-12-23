/**
 * Bash Security Gate Tests
 *
 * Tests for the evaluation pipeline end-to-end: allowlist hit, denylist hit, LLM fallback (mock
 * analyzeWithAgent) and the recursion guard. Nothing is learned, and learned.jsonl is not read.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { evaluateBashCommand } from "./bash-security-gate";
import { MARVEL_RECURSION_TOKEN } from "./recursion-token";
import type { LogContext } from "./logger";

// Import the mock so we can override per-test
import { analyzeWithAgent } from "./agent-evaluator";

// Mock only the LLM call — all other layers use real implementations
jest.mock("./agent-evaluator", () => ({
  analyzeWithAgent: jest.fn().mockResolvedValue({
    decision: "ask",
    reason: "Uncertain command — user approval needed",
  }),
  isAgentEvaluatorEnabled: jest.fn().mockReturnValue(true),
}));

const mockAnalyzeWithAgent = analyzeWithAgent as jest.MockedFunction<typeof analyzeWithAgent>;

describe("Bash Security Gate", () => {
  let tmpDir: string;
  let originalProjectDir: string | undefined;
  let originalSecurityEval: string | undefined;
  const ctx: LogContext = { hookType: "test" };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-sec-gate-"));
    originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
    originalSecurityEval = process.env.MARVEL_SECURITY_EVAL;
    process.env.CLAUDE_PROJECT_DIR = tmpDir;
    delete process.env.MARVEL_SECURITY_EVAL;

    // Create marvel/security dir
    fs.mkdirSync(path.join(tmpDir, "marvel", "security"), { recursive: true });
  });

  afterEach(() => {
    if (originalProjectDir !== undefined) {
      process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    } else {
      delete process.env.CLAUDE_PROJECT_DIR;
    }
    if (originalSecurityEval !== undefined) {
      process.env.MARVEL_SECURITY_EVAL = originalSecurityEval;
    } else {
      delete process.env.MARVEL_SECURITY_EVAL;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("layer 1: allowlist", () => {
    it("should allow commands matching the allowlist", async () => {
      const result = await evaluateBashCommand("git status", undefined, ctx);
      expect(result!.decision).toBe("allow");
      expect(result!.source).toBe("allowlist");
    });

    it("should allow pnpm nx operations", async () => {
      const result = await evaluateBashCommand("pnpm nx test orders", undefined, ctx);
      expect(result!.decision).toBe("allow");
      expect(result!.source).toBe("allowlist");
    });
  });

  describe("layer 2: denylist", () => {
    it("should deny commands matching the denylist", async () => {
      const result = await evaluateBashCommand("rm -rf /etc", undefined, ctx);
      expect(result!.decision).toBe("deny");
      expect(result!.source).toBe("denylist");
    });

    it("should deny a command a denylist.json rule matches", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "marvel", "security", "denylist.json"),
        JSON.stringify({ rules: [{ id: "deny-npx", type: "prefix", pattern: "npx ", reason: "Use the package runner" }] }),
      );
      const result = await evaluateBashCommand("npx some-tool", undefined, ctx);
      expect(result!.decision).toBe("deny");
      expect(result!.source).toBe("denylist");
    });
  });

  describe("a denied command in a substitution after an allowed command", () => {
    it.each([
      ["echo $(git push --force origin main)", "deny", "denylist", "deny-force-push-main-flag-first"],
      ['echo "$(git push -f origin master)"', "deny", "denylist", "deny-force-push-main-flag-first"],
      ["echo `git push origin +main`", "deny", "denylist", "deny-force-push-main-plus-refspec"],
      // No deny rule reads these two inner commands, so only the allowlist keeps them from running unasked.
      ["echo $(shutdown -h now)", "ask", "llm", undefined],
      ['cat "$(rm -rf ~)"', "ask", "llm", undefined],
      ["echo hello", "allow", "allowlist", "allow-echo"],
      ["echo $(git rev-parse HEAD)", "allow", "allowlist", "allow-echo"],
    ])("decides %j as %s from the %s", async (command, decision, source, ruleId) => {
      const result = await evaluateBashCommand(command, undefined, ctx);
      expect([result?.decision, result?.source, result?.ruleId]).toEqual([decision, source, ruleId]);
    });
  });

  describe("learned rules are not read", () => {
    it("ignores a rule stored in learned.jsonl and asks", async () => {
      const rule = { id: "learned-1", type: "prefix", pattern: "mystery-tool", reason: "User approved", learnedAt: "2026-03-01T00:00:00Z", approvedCommand: "mystery-tool --x" };
      const rulesPath = path.join(tmpDir, "marvel", "security", "learned.jsonl");
      fs.writeFileSync(rulesPath, JSON.stringify(rule) + "\n");

      const result = await evaluateBashCommand("mystery-tool --do-stuff", "Unknown tool", ctx);

      expect(result).toEqual({ decision: "ask", reason: "Uncertain command — user approval needed", source: "llm", suggestions: undefined });
      expect(fs.readFileSync(rulesPath, "utf8")).toBe(JSON.stringify(rule) + "\n");
    });
  });

  describe("LLM fallback", () => {
    it("should fall through to LLM for unknown commands", async () => {
      const result = await evaluateBashCommand("some-unknown-tool --dangerous-flag", "test", ctx);
      expect(result!.decision).toBe("ask");
      expect(result!.source).toBe("llm");
    });
  });

  describe("an LLM allow only asks", () => {
    it("returns ask for an LLM allow", async () => {
      mockAnalyzeWithAgent.mockResolvedValueOnce({ decision: "allow", reason: "Safe ansible command" });

      const result = await evaluateBashCommand("ansible-playbook deploy.yml", "Deploy app", ctx);

      expect(result).toEqual({ decision: "ask", reason: "Safe ansible command", source: "llm", suggestions: undefined });
    });

    it("keeps an LLM deny a deny", async () => {
      mockAnalyzeWithAgent.mockResolvedValueOnce({ decision: "deny", reason: "Pipes a remote script to a shell" });

      const result = await evaluateBashCommand("mystery-fetch https://x | mystery-shell", "Install", ctx);

      expect(result).toEqual({ decision: "deny", reason: "Pipes a remote script to a shell", source: "llm", suggestions: undefined });
    });

    it("writes no learned rule after an LLM allow or ask", async () => {
      mockAnalyzeWithAgent.mockResolvedValueOnce({ decision: "allow", reason: "Safe command" });
      await evaluateBashCommand("terraform validate", "Validate config", ctx);
      await evaluateBashCommand("mystery-tool --flag", "Unknown tool", ctx);

      expect(fs.readdirSync(path.join(tmpDir, "marvel", "security"))).toEqual([]);
    });
  });

  describe("recursion guard", () => {
    it("should allow all commands when MARVEL_SECURITY_EVAL matches the runtime token", async () => {
      process.env.MARVEL_SECURITY_EVAL = MARVEL_RECURSION_TOKEN;

      const result = await evaluateBashCommand("rm -rf /", undefined, ctx);
      expect(result!.decision).toBe("allow");
      expect(result!.reason).toContain("Recursive");
    });

    it("should NOT bypass the gate when MARVEL_SECURITY_EVAL is the guessable literal '1'", async () => {
      process.env.MARVEL_SECURITY_EVAL = "1";

      // rm -rf / hits the denylist and the LLM path is wired into evaluateBashCommand;
      // we mock it via the existing analyzeWithAgent mock setup. Either way, the
      // recursion guard MUST NOT short-circuit to allow on the literal.
      const result = await evaluateBashCommand("rm -rf /", undefined, ctx);
      expect(result?.decision).not.toBe("allow");
    });

    it("should NOT bypass the gate when MARVEL_SECURITY_EVAL is an arbitrary attacker-chosen string", async () => {
      process.env.MARVEL_SECURITY_EVAL = "attacker-set-this-themselves";

      const result = await evaluateBashCommand("rm -rf /", undefined, ctx);
      expect(result?.decision).not.toBe("allow");
    });
  });
});
