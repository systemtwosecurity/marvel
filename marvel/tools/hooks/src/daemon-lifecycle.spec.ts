import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { buildSync } from "esbuild";

// Drives a real daemon process over its socket. Bundled from source so the
// spec never runs a stale dist/, and written inside the package so the
// external @anthropic-ai/claude-agent-sdk import still resolves.
const hooksDir = path.resolve(__dirname, "..");
let buildDir: string;
let daemonBundle: string;

beforeAll(() => {
  buildDir = fs.mkdtempSync(path.join(hooksDir, ".daemon-spec-"));
  // The daemon's own checkout, whose settings keep the evaluator off so it never spawns an eval CLI child.
  const engine = path.join(buildDir, "marvel");
  for (const dir of ["packs", "security", "tools/hooks/dist"]) fs.mkdirSync(path.join(engine, dir), { recursive: true });
  fs.writeFileSync(
    path.join(engine, "security", "config.json"),
    JSON.stringify({ agent_evaluator: { enabled: false } }),
  );
  daemonBundle = path.join(engine, "tools/hooks/dist/daemon.cjs");
  buildSync({
    entryPoints: [path.join(hooksDir, "src", "daemon.ts")],
    bundle: true,
    platform: "node",
    target: "node26",
    format: "cjs",
    outfile: daemonBundle,
    external: ["fsevents", "@anthropic-ai/claude-agent-sdk"],
    logLevel: "silent",
  });
});

afterAll(() => {
  fs.rmSync(buildDir, { recursive: true, force: true });
});

interface Daemon {
  child: ChildProcess;
  project: string;
  logPath: string;
  send: (hook: string, sessionId: string, ownerPid?: number, source?: string) => Promise<string>;
  sendRaw: (line: string) => Promise<string>;
  exited: Promise<void>;
  cleanup: () => Promise<void>;
}

const REAP_INTERVAL_MS = 200;

async function startDaemon(): Promise<Daemon> {
  // Short root: the socket path must fit the macOS sun_path limit.
  const root = fs.mkdtempSync("/tmp/mdl-");
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, "marvel", "security"), { recursive: true });
  fs.mkdirSync(path.join(project, "marvel", "packs"));
  const tmpDir = path.join(root, "t");
  fs.mkdirSync(tmpDir);
  const logPath = path.join(root, "daemon.log");
  const daemonDir = path.join(tmpDir, `mhd-${process.getuid?.() ?? "nouid"}`);
  const socketPath = path.join(daemonDir, "p-spec.sock");
  const pidPath = path.join(daemonDir, "p-spec.pid");

  const child = spawn(process.execPath, [daemonBundle, "start", "spec"], {
    cwd: project,
    env: {
      ...withoutRunEnv(process.env),
      TMPDIR: tmpDir,
      MARVEL_SKIP_BUILD_CHECK: "1",
      CLAUDE_PROJECT_DIR: project,
      MARVEL_LOG_PATH: logPath,
      MARVEL_DEBUG: "1",
      MARVEL_DAEMON_REAP_INTERVAL_MS: String(REAP_INTERVAL_MS),
    },
    stdio: "ignore",
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  // The pid file, not the socket: the socket file appears when the daemon binds, a moment before
  // it listens, and a connection made in between is refused. The daemon writes the pid file once
  // it is listening, which is also what marvel-hook.sh waits for before it sends.
  for (let i = 0; i < 100 && !fs.existsSync(pidPath); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const sendRaw = (line: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const client = net.createConnection(socketPath, () => client.write(`${line}\n`));
      let response = "";
      client.on("data", (chunk) => (response += chunk.toString()));
      client.on("end", () => resolve(response));
      client.on("error", reject);
    });

  const send = (hook: string, sessionId: string, ownerPid?: number, source = "startup"): Promise<string> =>
    sendRaw(
      JSON.stringify({
        hook,
        request_id: `${hook}-${sessionId}`,
        ...(ownerPid === undefined ? {} : { owner_pid: ownerPid }),
        input: { session_id: sessionId, source, reason: "other", cwd: project },
      }),
    );

  const cleanup = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { child, project, logPath, send, sendRaw, exited, cleanup };
}

// The run this spec's own session may be in must not leak into the fixture daemon.
function withoutRunEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { MARVEL_ROOT: _root, MARVEL_RUN_DIR: _runDir, MARVEL_RUN_ID: _runId, ...rest } = env;
  return rest;
}

interface RunState {
  sessionId: string;
  endedAt?: string;
}

function readRuns(project: string): Map<string, { dir: string; state: RunState }> {
  const runsDir = path.join(project, "marvel", "runs");
  const runs = new Map<string, { dir: string; state: RunState }>();
  for (const name of fs.readdirSync(runsDir)) {
    if (name.startsWith("_") || name.startsWith(".")) continue;
    const dir = path.join(runsDir, name);
    const state = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")) as RunState;
    runs.set(name, { dir, state });
  }
  return runs;
}

function runOf(project: string, sessionId: string): { name: string; state: RunState } {
  const owned = [...readRuns(project)].filter(([, run]) => run.state.sessionId === sessionId);
  expect(owned).toHaveLength(1);
  const [name, run] = owned[0];
  return { name, state: run.state };
}

function runIdsLogged(logPath: string, sessionId: string, hookType: string): Array<string | undefined> {
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { context?: { sessionId?: string; hookType?: string; runId?: string } }).context)
    .filter((context) => context?.sessionId === sessionId && context.hookType === hookType)
    .map((context) => context?.runId);
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function spawnOwner(): Promise<ChildProcess> {
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    owner.once("spawn", resolve);
    owner.once("error", reject);
  });
  return owner;
}

async function killOwner(owner: ChildProcess): Promise<void> {
  if (!isRunning(owner)) return;
  const exited = new Promise<void>((resolve) => owner.once("exit", () => resolve()));
  owner.kill("SIGKILL");
  await exited;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function within<T>(promise: Promise<T>, ms: number): Promise<T | "timed out"> {
  return Promise.race([promise, new Promise<"timed out">((resolve) => setTimeout(() => resolve("timed out"), ms))]);
}

describe("daemon request that cannot be read", () => {
  // marvel-hook.sh splices the stdin it read (cut off after 1 s) into the
  // request line unescaped, so a cut-off payload makes the whole line invalid.
  const CUT_OFF = '{"tool_name":"Bash","tool_input":{"comm';
  const line = (hook: string, input: string) =>
    `{"hook":"${hook}","request_id":"cut-off","input":${input}}`;

  it.each([
    ["a cut-off payload", line("pre-tool-use", CUT_OFF)],
    ["an empty object payload", line("pre-tool-use", "{}")],
    ["a payload that is not an object", line("pre-tool-use", '"x"')],
  ])("pre-tool-use asks on %s", async (_label, request) => {
    const daemon = await startDaemon();
    try {
      expect(JSON.parse(await daemon.sendRaw(request))).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: expect.stringContaining("user confirmation required"),
        },
      });
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it.each([
    ["a cut-off payload", line("permission-request", CUT_OFF)],
    ["an empty object payload", line("permission-request", "{}")],
  ])("permission-request leaves the decision to the user on %s", async (_label, request) => {
    const daemon = await startDaemon();
    try {
      expect(JSON.parse(await daemon.sendRaw(request))).toEqual({});
    } finally {
      await daemon.cleanup();
    }
  }, 20000);
});

describe("shared Claude and Codex daemon", () => {
  it("accepts the native handshake and keeps a late Codex request alive during Claude shutdown", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "closing");
      await daemon.send("session-end", "closing");
      // The shutdown timer is now armed. Send both frames over the same connection.
      const frame = JSON.stringify({
        runtime: "codex", hook: "session-start",
        input_json: JSON.stringify({ session_id: "joining", cwd: daemon.project, source: "startup" }),
      });
      const response = await daemon.sendRaw('{"hook":"marvel-client-v1"}\n' + frame);
      const [version, reply] = response.trim().split("\n");
      expect(version).toBe("v1");
      expect(JSON.parse(reply).hookSpecificOutput.hookEventName).toBe("SessionStart");
      await sleep(700);
      expect(isRunning(daemon.child)).toBe(true);
      expect(runOf(daemon.project, "joining").state.endedAt).toBeUndefined();
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("keeps the Codex adapter, request IDs and session runs separate across overlapping requests", async () => {
    const daemon = await startDaemon();
    const codex = (hook: string, extra: Record<string, unknown> = {}) =>
      daemon.sendRaw(JSON.stringify({
        hook, runtime: "codex", request_id: `cx-${hook}`,
        input_json: JSON.stringify({ cwd: daemon.project, session_id: "cx", ...extra }, null, 2),
      }));
    try {
      await daemon.send("session-start", "cc");
      const result = JSON.parse(await codex("session-start", { source: "startup" }));
      expect(result.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(result.systemMessage).toBeUndefined();
      // Codex records one Edit per patched file. No files exist in this fixture,
      // so formatting exits before invoking any external tools.
      const command = "*** Begin Patch\n*** Update File: a.txt\n@@\n+x\n*** Add File: b.txt\n+y\n*** End Patch";
      await Promise.all([
        codex("post-tool-use", { tool_name: "apply_patch", tool_input: { command } }),
        daemon.sendRaw(JSON.stringify({
          hook: "post-tool-use", request_id: "cc-post",
          input: { cwd: daemon.project, session_id: "cc", tool_name: "Read", tool_input: { file_path: "c.txt" } },
        })),
      ]);
      const records = (sid: string, name: string) => fs.readFileSync(
        path.join(daemon.project, "marvel", "runs", runOf(daemon.project, sid).name, name), "utf8",
      ).trim().split("\n").map((line) => JSON.parse(line));
      expect(records("cx", "tool_calls.jsonl").map((r) => [r.tool, r.request_id])).toEqual([
        ["Edit", "cx-post-tool-use"], ["Edit", "cx-post-tool-use"],
      ]);
      expect(records("cc", "tool_calls.jsonl").map((r) => [r.tool, r.request_id])).toEqual([["Read", "cc-post"]]);
      await daemon.send("session-end", "cc");
      await sleep(700);
      expect(isRunning(daemon.child)).toBe(true);
      await codex("pre-compact");
      expect(records("cx", "hook-requests.jsonl").at(-1)).toMatchObject({ via: "daemon", hook: "pre-compact" });
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it.each(["claude", "codex"])("preserves the prompt on unreadable %s input", async (runtime) => {
    const daemon = await startDaemon();
    try {
      const line = JSON.stringify({ runtime, hook: "pre-tool-use", input_json: '{\n"tool_name":"Bas' });
      expect(JSON.parse(await daemon.sendRaw(line)).hookSpecificOutput.permissionDecision).toBe("ask");
    } finally {
      await daemon.cleanup();
    }
  });
});

describe("daemon session lifecycle", () => {
  // Shutdown waits for requests in flight, and the last session-end must not
  // count itself among them, or the daemon exits only at the handler timeout.
  it("answers the last session-end at once and then exits", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "only");
      const started = Date.now();
      await daemon.send("session-end", "only");
      const answeredInMs = Date.now() - started;

      expect(answeredInMs).toBeLessThan(3000);
      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("stays up for a session that starts while the previous one's shutdown is pending", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "before-clear");
      const ending = daemon.send("session-end", "before-clear");
      await daemon.send("session-start", "after-clear");
      await ending;
      await new Promise((resolve) => setTimeout(resolve, 1500));

      expect(isRunning(daemon.child)).toBe(true);

      await daemon.send("session-end", "after-clear");
      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("keeps a session while its Claude Code process lives and exits once it dies", async () => {
    const daemon = await startDaemon();
    const owner = await spawnOwner();
    try {
      await daemon.send("session-start", "owned", owner.pid);
      await sleep(REAP_INTERVAL_MS * 5);
      expect(isRunning(daemon.child)).toBe(true);

      await killOwner(owner);
      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await killOwner(owner);
      await daemon.cleanup();
    }
  }, 20000);

  it("releases a dead session while another session keeps the daemon up", async () => {
    const daemon = await startDaemon();
    const dying = await spawnOwner();
    const living = await spawnOwner();
    try {
      await daemon.send("session-start", "dying", dying.pid);
      await daemon.send("session-start", "living", living.pid);
      await killOwner(dying);
      await sleep(REAP_INTERVAL_MS * 5);

      expect(isRunning(daemon.child)).toBe(true);

      // Ending the live session empties the set only if the reaper released
      // the dead one; otherwise the daemon would stay up for it.
      await daemon.send("session-end", "living");
      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await killOwner(dying);
      await killOwner(living);
      await daemon.cleanup();
    }
  }, 20000);

  it("reaps a session the daemon first sees at compaction once its process dies", async () => {
    const daemon = await startDaemon();
    const owner = await spawnOwner();
    try {
      await daemon.send("session-start", "restarted", owner.pid, "compact");
      await sleep(REAP_INTERVAL_MS * 5);
      expect(isRunning(daemon.child)).toBe(true);

      await killOwner(owner);
      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await killOwner(owner);
      await daemon.cleanup();
    }
  }, 20000);

  it("exits once its project dir is removed, even with a live session", async () => {
    const daemon = await startDaemon();
    const owner = await spawnOwner();
    try {
      await daemon.send("session-start", "owned", owner.pid);
      fs.rmSync(daemon.project, { recursive: true, force: true });

      expect(await within(daemon.exited, 5000)).not.toBe("timed out");
    } finally {
      await killOwner(owner);
      await daemon.cleanup();
    }
  }, 20000);
});

describe("daemon per-session runs", () => {
  it("gives concurrent sessions their own runs and ends each one with its own session", async () => {
    const daemon = await startDaemon();
    try {
      await Promise.all([daemon.send("session-start", "first"), daemon.send("session-start", "second")]);

      expect(readRuns(daemon.project).size).toBe(2);
      expect(runOf(daemon.project, "first").name).not.toBe(runOf(daemon.project, "second").name);

      await daemon.send("session-end", "first");

      expect(runOf(daemon.project, "first").state.endedAt).toEqual(expect.any(String));
      expect(runOf(daemon.project, "second").state.endedAt).toBeUndefined();
      expect(isRunning(daemon.child)).toBe(true);
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("finalizes the last session's run before the daemon exits", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "solo");
      await daemon.send("session-end", "solo");
      await within(daemon.exited, 5000);

      expect(runOf(daemon.project, "solo").state.endedAt).toEqual(expect.any(String));
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("keeps a session's run across compaction and resume, and ends it again after the resume", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "kept");
      await daemon.send("session-start", "peer");
      const run = runOf(daemon.project, "kept").name;
      const guidancePath = path.join(daemon.project, "marvel", "runs", run, "guidance.jsonl");
      const archivePath = path.join(daemon.project, "marvel", "guidance-archive.jsonl");
      fs.appendFileSync(guidancePath, `${JSON.stringify({ type: "correction", content: "before the resume" })}\n`);

      await daemon.send("session-start", "kept", undefined, "compact");
      expect(runOf(daemon.project, "kept").name).toBe(run);

      await daemon.send("session-end", "kept");
      await daemon.send("session-start", "kept", undefined, "resume");
      expect(runOf(daemon.project, "kept")).toEqual({ name: run, state: expect.not.objectContaining({ endedAt: expect.anything() }) });

      fs.appendFileSync(guidancePath, `${JSON.stringify({ type: "correction", content: "after the resume" })}\n`);
      await daemon.send("session-end", "kept");
      expect(runOf(daemon.project, "kept").state.endedAt).toEqual(expect.any(String));
      expect(readRuns(daemon.project).size).toBe(2);
      const archived = fs.readFileSync(archivePath, "utf8").trim().split("\n");
      expect(archived.map((line) => (JSON.parse(line) as { content: string }).content)).toEqual([
        "before the resume",
        "after the resume",
      ]);
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("logs each session's hooks under its own run, not the last one started", async () => {
    const daemon = await startDaemon();
    try {
      await daemon.send("session-start", "first");
      await daemon.send("session-start", "second");
      await daemon.send("stop", "first");

      const runIds = runIdsLogged(daemon.logPath, "first", "stop");
      expect(runIds.length).toBeGreaterThan(0);
      expect(new Set(runIds)).toEqual(new Set([runOf(daemon.project, "first").name]));
    } finally {
      await daemon.cleanup();
    }
  }, 20000);

  it("does not put a session into a run through a legacy alias marker", async () => {
    const daemon = await startDaemon();
    try {
      const legacyRun = path.join(daemon.project, "marvel", "runs", "legacy-shared");
      const marker = crypto.createHash("sha256").update("aliased").digest("hex");
      fs.mkdirSync(path.join(legacyRun, ".session-aliases"), { recursive: true });
      fs.writeFileSync(path.join(legacyRun, ".session-aliases", marker), "");
      fs.writeFileSync(
        path.join(legacyRun, "run.json"),
        JSON.stringify({ runId: "legacy-shared", sessionId: "owner", startedAt: new Date().toISOString() }),
      );

      await daemon.send("session-start", "aliased");

      expect(runOf(daemon.project, "aliased").name).not.toBe("legacy-shared");
    } finally {
      await daemon.cleanup();
    }
  }, 20000);
});
