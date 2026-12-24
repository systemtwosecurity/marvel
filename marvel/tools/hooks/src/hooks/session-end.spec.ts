import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEndHookInput, StopHookInput } from "../sdk-types";
import { handleSessionEnd } from "./session-end";
import { handleStop } from "./stop";

describe("MARVEL run lifecycle", () => {
  let root: string;
  let runDir: string;
  let runStatePath: string;
  const sessionId = "lifecycle-session";
  const originalMarvelRoot = process.env.MARVEL_ROOT;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-run-lifecycle-"));
    const marvelRoot = path.join(root, "marvel");
    runDir = path.join(marvelRoot, "runs", "lifecycle-run");
    runStatePath = path.join(runDir, "run.json");
    fs.mkdirSync(path.join(marvelRoot, "packs"), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      runStatePath,
      JSON.stringify({
        runId: "lifecycle-run",
        sessionId,
        startedAt: "2026-07-22T18:00:00.000Z",
        toolCallCount: 0,
        correctionCount: 0,
        recentActivity: [],
      }),
    );
    fs.writeFileSync(path.join(runDir, "guidance.jsonl"), "");
    process.env.MARVEL_ROOT = marvelRoot;
  });

  afterEach(() => {
    if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
    else delete process.env.MARVEL_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not mark a run ended when the per-turn Stop hook fires", async () => {
    await handleStop({
      hook_event_name: "Stop",
      session_id: sessionId,
      transcript_path: path.join(root, "transcript.jsonl"),
      cwd: root,
      stop_hook_active: false,
    });

    expect(JSON.parse(fs.readFileSync(runStatePath, "utf8"))).not.toHaveProperty("endedAt");
  });

  it("marks a run ended when SessionEnd fires", () => {
    handleSessionEnd({
      hook_event_name: "SessionEnd",
      session_id: sessionId,
      transcript_path: path.join(root, "transcript.jsonl"),
      cwd: root,
      reason: "other",
    });

    expect(JSON.parse(fs.readFileSync(runStatePath, "utf8"))).toEqual(
      expect.objectContaining({ endedAt: expect.any(String) }),
    );
  });

  it("does not let another session end the owner's active run", () => {
    handleSessionEnd({
      hook_event_name: "SessionEnd",
      session_id: "peer-session",
      transcript_path: path.join(root, "peer-transcript.jsonl"),
      cwd: root,
      reason: "other",
    });

    expect(JSON.parse(fs.readFileSync(runStatePath, "utf8"))).not.toHaveProperty("endedAt");
  });

  it("archives guidance once at SessionEnd instead of on every Stop", async () => {
    const guidance = {
      type: "correction",
      timestamp: "2026-07-22T18:15:00.000Z",
      content: "Use the owner-resolving lifecycle seam",
    };
    fs.writeFileSync(path.join(runDir, "guidance.jsonl"), `${JSON.stringify(guidance)}\n`);
    const stopInput = {
      hook_event_name: "Stop",
      session_id: sessionId,
      transcript_path: path.join(root, "transcript.jsonl"),
      cwd: root,
      stop_hook_active: false,
    } as StopHookInput;
    const endInput = {
      ...stopInput,
      hook_event_name: "SessionEnd",
      reason: "other",
    } as SessionEndHookInput;
    const archivePath = path.join(root, "marvel", "guidance-archive.jsonl");

    await handleStop(stopInput);
    expect(fs.existsSync(archivePath)).toBe(false);

    handleSessionEnd(endInput);
    handleSessionEnd(endInput);

    expect(fs.readFileSync(archivePath, "utf8").trim().split("\n")).toEqual([
      JSON.stringify(guidance),
    ]);
  });
});
