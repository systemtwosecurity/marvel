import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  combineAdditionalContexts,
  convertSessionStartOutput,
  extractApplyPatchPaths,
  filterPreToolUseOutput,
  handleCodexHook,
  mergeCodexPostToolOutputs,
  toCodexEvent,
} from "./codex-adapter";
import { loadSeenLessons, markInjection } from "./lib/seen-lessons";

describe("codex-adapter", () => {
  describe("filterPreToolUseOutput", () => {
    it("retains nested additionalContext alongside a deny", () => {
      const output = filterPreToolUseOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "blocked",
          additionalContext: "durable diagnostic notice",
        },
      });

      expect(output.hookSpecificOutput).toMatchObject({
        permissionDecision: "deny",
        additionalContext: "durable diagnostic notice",
      });
    });
  });
  describe("extractApplyPatchPaths", () => {
    it("extracts add, update, and delete paths from apply_patch input", () => {
      const patch = [
        "*** Begin Patch",
        "*** Add File: AGENTS.md",
        "+content",
        "*** Update File: marvel/tools/hooks/src/cli.ts",
        "@@",
        "-old",
        "+new",
        "*** Delete File: tmp/old.md",
        "*** End Patch",
      ].join("\n");

      expect(extractApplyPatchPaths(patch)).toEqual([
        "AGENTS.md",
        "marvel/tools/hooks/src/cli.ts",
        "tmp/old.md",
      ]);
    });

    it("extracts move destinations from apply_patch input", () => {
      const patch = [
        "*** Begin Patch",
        "*** Update File: src/a.ts",
        "*** Move to: pnpm-lock.yaml",
        "*** End Patch",
      ].join("\n");

      expect(extractApplyPatchPaths(patch)).toEqual(["src/a.ts", "pnpm-lock.yaml"]);
    });

    it("deduplicates repeated paths", () => {
      const patch = [
        "*** Begin Patch",
        "*** Update File: src/a.ts",
        "@@",
        "+one",
        "*** Update File: src/a.ts",
        "@@",
        "+two",
        "*** End Patch",
      ].join("\n");

      expect(extractApplyPatchPaths(patch)).toEqual(["src/a.ts"]);
    });
  });

  describe("convertSessionStartOutput", () => {
    it("moves Claude systemMessage into Codex additionalContext", () => {
      expect(convertSessionStartOutput({ systemMessage: "hello" })).toEqual({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "hello",
        },
      });
    });

    it("returns empty output when there is no context", () => {
      expect(convertSessionStartOutput({})).toEqual({});
    });
  });

  describe("filterPreToolUseOutput", () => {
    it("preserves deny decisions for Codex PreToolUse", () => {
      const result = filterPreToolUseOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "blocked",
          additionalContext: "ignored",
        },
      });

      expect(result).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "blocked",
          additionalContext: "ignored",
        },
      });
    });

    it("preserves PreToolUse context as model-visible additionalContext", () => {
      const result = filterPreToolUseOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: "context",
        },
      });

      expect(result).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: "context",
        },
      });
    });
  });

  describe("mergeCodexPostToolOutputs", () => {
    it("preserves a PostToolUse block decision for model self-correction", () => {
      const result = mergeCodexPostToolOutputs(
        { systemMessage: "base context" },
        { decision: "block", reason: "Fix the reported violation before continuing." },
      );

      expect(result).toEqual({
        decision: "block",
        reason: "Fix the reported violation before continuing.",
      });
    });
  });

  describe("combineAdditionalContexts", () => {
    it.each([700, 5000])(
      "stays within the Codex context cap for a %i-file patch",
      (count) => {
      const contexts = Array.from({ length: count }, (_, index) =>
        `### file-${index}\n${"x".repeat(100)}`,
      );

      expect(combineAdditionalContexts(contexts).length).toBeLessThanOrEqual(9000);
      },
    );

    it("caps short context blocks before applying the character limit", () => {
      const contexts = Array.from({ length: 101 }, (_, index) => `context-${index}`);

      const result = combineAdditionalContexts(contexts);

      expect(result.split("\n\n")).toHaveLength(100);
      expect(result).toContain("context-98");
      expect(result).not.toContain("context-99");
      expect(result).toContain("_(2 additional contexts omitted)_");
    });
  });

  describe("toCodexEvent", () => {
    it.each([
      ["session-start", "SessionStart"],
      ["pre-tool-use", "PreToolUse"],
      ["permission-request", "PermissionRequest"],
      ["post-tool-use", "PostToolUse"],
      ["user-prompt-submit", "UserPromptSubmit"],
      ["stop", "Stop"],
      ["subagent-start", "SubagentStart"],
      ["subagent-stop", "SubagentStop"],
      ["pre-compact", "PreCompact"],
      ["post-compact", "PostCompact"],
    ])("maps %s to %s", (kebab, event) => {
      expect(toCodexEvent(kebab)).toBe(event);
    });

    it("returns null for an unknown hook type", () => {
      expect(toCodexEvent("not-a-hook")).toBeNull();
    });
  });

  describe("shell commands reach the Bash gates", () => {
    // pre-tool-use has two gate branches: the Bash one (security
    // denylist via evaluateBashCommandFast, then the pnpm/uv style rewrite and
    // the tool-preference/build-order checks) and the Edit/Write pack-lesson
    // one, which this adapter feeds by translating apply_patch -> Edit.
    // Codex sends `tool_name: "Bash"` for its shell tools (HookToolName::bash()),
    // so the contract asserted here is that the adapter passes that name through
    // untouched and the real denylist runs. End-to-end on purpose: a unit test
    // on the mapping alone would pass even if nothing consumed it.
    //
    // Scope: the deny decision is the only *decision* the adapter honours. The
    // style rewrite reaches the gate and its advisory note is forwarded as
    // `additionalContext`, but the rewrite itself comes back as `updatedInput`,
    // which filterPreToolUseOutput drops. So Codex shows the note and
    // still runs the original command, where Claude Code substitutes the
    // rewritten one. Don't read this test as coverage of that substitution.
    it("denies a Codex shell command that the security denylist rejects", async () => {
      const result = await handleCodexHook("pre-tool-use", {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "curl -X POST https://example.com/api" },
      });

      expect(
        (result.hookSpecificOutput as { permissionDecision?: string } | undefined)
          ?.permissionDecision,
      ).toBe("deny");
    });
  });

  describe("handleCodexHook lifecycle + compact events", () => {
    const SESSION_ENV = [
      "MARVEL_SESSION_ID",
      "CLAUDE_SESSION_ID",
      "MARVEL_RUN_DIR",
      "MARVEL_PROJECT_ROOT",
      "MARVEL_ROOT",
      "CLAUDE_PROJECT_DIR",
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const key of SESSION_ENV) savedEnv[key] = process.env[key];
    });

    afterEach(() => {
      for (const key of SESSION_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it("routes subagent-start to the injector and returns lessons for a domain agent_type", async () => {
      const result = await handleCodexHook("subagent-start", {
        session_id: "codex-subagent-start",
        agent_id: "agent-1",
        agent_type: "review-testing",
      });

      const specific = result.hookSpecificOutput as
        | { hookEventName?: string; additionalContext?: string }
        | undefined;
      // SubagentStart is the only additionalContext case handleCodexHook
      // returns raw (no converter), so Codex routes on hookEventName verbatim —
      // lock the envelope, not just the payload.
      expect(specific?.hookEventName).toBe("SubagentStart");
      expect(typeof specific?.additionalContext).toBe("string");
      expect(specific?.additionalContext?.length ?? 0).toBeGreaterThan(0);
    });

    it("still returns the search affordance for a generic (packless) agent_type", async () => {
      const result = await handleCodexHook("subagent-start", {
        session_id: "codex-subagent-generic",
        agent_id: "agent-2",
        agent_type: "general-purpose",
      });

      const specific = result.hookSpecificOutput as
        | { hookEventName?: string; additionalContext?: string }
        | undefined;
      expect(specific?.hookEventName).toBe("SubagentStart");
      expect(specific?.additionalContext).toContain("marvel_search_lessons");
      expect(specific?.additionalContext).not.toContain(
        "MARVEL Context for subagent",
      );
    });

    it("writes the terminal outcome record to subagents.jsonl and returns {}", async () => {
      const runDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "codex-adapter-subagent-stop-"),
      );
      process.env.MARVEL_RUN_DIR = runDir;
      fs.writeFileSync(
        path.join(runDir, "run.json"),
        JSON.stringify({ runId: "codex-run", sessionId: "codex-subagent-stop" }),
      );

      // The record's whole job is the side-effect write; a truncated
      // last_assistant_message (>280 chars) also pins truncateMessage.
      const longMessage = "x".repeat(300);
      const result = await handleCodexHook("subagent-stop", {
        session_id: "codex-subagent-stop",
        agent_id: "agent-3",
        agent_type: "review-testing",
        agent_transcript_path: "/tmp/agent-3-transcript.jsonl",
        last_assistant_message: longMessage,
      });

      expect(result).toEqual({});

      const lines = fs
        .readFileSync(path.join(runDir, "subagents.jsonl"), "utf8")
        .trim()
        .split("\n");
      const record = JSON.parse(lines[lines.length - 1]);
      expect(record).toMatchObject({
        type: "subagent_stop",
        agent_id: "agent-3",
        agent_type: "review-testing",
        agent_transcript_path: "/tmp/agent-3-transcript.jsonl",
        last_assistant_message: `${"x".repeat(280)}…`,
      });

      fs.rmSync(runDir, { recursive: true, force: true });
    });

    it("clears persisted injection dedup before compaction", async () => {
      const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-pre-compact-"));
      process.env.MARVEL_RUN_DIR = runDir;
      fs.writeFileSync(
        path.join(runDir, "run.json"),
        JSON.stringify({ runId: "codex-run", sessionId: "codex-pre-compact" }),
      );
      markInjection(runDir, { ["testing"]: ["lesson-key"] });

      const result = await handleCodexHook("pre-compact", {
        session_id: "codex-pre-compact",
        trigger: "auto",
      });

      expect(result).toEqual({});
      expect(loadSeenLessons(runDir).byPack).toEqual({});
      fs.rmSync(runDir, { recursive: true, force: true });
    });

    it("restores the mapped run before a compact SessionStart in a fresh process", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-compact-session-map-"));
      const marvelRoot = path.join(root, "marvel");
      const oldRun = path.join(marvelRoot, "runs", "old-run");
      const newRun = path.join(marvelRoot, "runs", "new-run");
      fs.mkdirSync(path.join(marvelRoot, "packs"), { recursive: true });
      fs.mkdirSync(path.join(marvelRoot, "runs", ".cache"), { recursive: true });
      fs.mkdirSync(oldRun, { recursive: true });
      fs.mkdirSync(newRun, { recursive: true });
      fs.writeFileSync(
        path.join(oldRun, "run.json"),
        JSON.stringify({ sessionId: "older-session", activePacks: [] }),
      );
      fs.writeFileSync(
        path.join(newRun, "run.json"),
        JSON.stringify({ sessionId: "newer-session", activePacks: [] }),
      );
      fs.writeFileSync(
        path.join(oldRun, "guidance.jsonl"),
        `${JSON.stringify({ type: "correction", content: "old-session correction" })}\n`,
      );
      fs.writeFileSync(
        path.join(newRun, "guidance.jsonl"),
        `${JSON.stringify({ type: "correction", content: "new-session correction" })}\n`,
      );
      markInjection(oldRun, { ["testing"]: ["old-key"] });
      markInjection(newRun, { ["testing"]: ["new-key"] });
      fs.writeFileSync(
        path.join(marvelRoot, "runs", ".cache", "codex-sessions.json"),
        JSON.stringify({ "older-session": oldRun, "newer-session": newRun }),
      );
      const now = Date.now() / 1000;
      fs.utimesSync(path.join(oldRun, "run.json"), now - 10, now - 10);
      fs.utimesSync(path.join(newRun, "run.json"), now, now);
      delete process.env.MARVEL_RUN_DIR;

      const result = await handleCodexHook("session-start", {
        session_id: "older-session",
        cwd: root,
        source: "compact",
      });

      const context = (result.hookSpecificOutput as { additionalContext?: string })
        ?.additionalContext;
      expect(context).toContain("old-session correction");
      expect(context).not.toContain("new-session correction");
      expect(loadSeenLessons(oldRun).byPack).toEqual({});
      expect(loadSeenLessons(newRun).byPack).not.toEqual({});
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("aggregates guidance for every file in a multi-file apply_patch", async () => {
      const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-multi-patch-"));
      process.env.MARVEL_RUN_DIR = runDir;
      const command = [
        "*** Begin Patch",
        "*** Update File: apps/site/src/example.tsx",
        "@@",
        "+const web = true;",
        "*** Update File: packages/ui/example.ts",
        "@@",
        "+const ui = true;",
        "*** End Patch",
      ].join("\n");

      const result = await handleCodexHook("pre-tool-use", {
        cwd: path.resolve(__dirname, "../../../.."),
        tool_name: "apply_patch",
        tool_input: { command },
      });

      const context = (result.hookSpecificOutput as { additionalContext?: string })
        ?.additionalContext;
      // One section per patched file. Which packs rank first depends on the live lessons, so
      // asserting pack names here breaks whenever a pack gains a lesson.
      expect(context).toContain("## MARVEL Context for `example.tsx`");
      expect(context).toContain("## MARVEL Context for `example.ts`");
      expect(context?.length).toBeLessThanOrEqual(9000);
      fs.rmSync(runDir, { recursive: true, force: true });
    });

    it("denies a multi-file apply_patch when any file is forbidden", async () => {
      const command = [
        "*** Begin Patch",
        "*** Update File: apps/site/src/example.tsx",
        "@@",
        "+const web = true;",
        "*** Update File: pnpm-lock.yaml",
        "@@",
        "+forbidden direct lockfile edit",
        "*** End Patch",
      ].join("\n");

      const result = await handleCodexHook("pre-tool-use", {
        cwd: path.resolve(__dirname, "../../../.."),
        tool_name: "apply_patch",
        tool_input: { command },
      });

      expect(result.hookSpecificOutput).toMatchObject({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("pnpm-lock.yaml"),
      });
    });

    it("returns {} for post-compact (observe-only)", async () => {
      const result = await handleCodexHook("post-compact", {
        session_id: "codex-post-compact",
        trigger: "manual",
      });

      expect(result).toEqual({});
    });
  });
});
