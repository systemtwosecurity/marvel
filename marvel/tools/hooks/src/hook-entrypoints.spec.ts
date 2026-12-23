import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { peekHookName } from "./lib/daemon-request";

const repoRoot = path.resolve(__dirname, "../../../..");
const scriptsDir = path.join(repoRoot, "marvel", "tools", "hooks", "scripts");

// The hook treats a lock owner as alive when `kill -0` succeeds. A fixed number such as 999999 can never exist on
// macOS (PIDs stop at 99998), but on a Linux CI host it can belong to a live process, and the stale lock is then
// never reclaimed. The PID of a child that has already exited and been reaped is dead on any OS.
const DEAD_PID = String(spawnSync(process.execPath, ["-e", ""]).pid);

function resolveExecutable(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return undefined;
}

function findExecutable(name: string): string {
  const executable = resolveExecutable(name);
  if (executable === undefined) throw new Error(`Required test executable not found: ${name}`);
  return executable;
}

// The hook scripts prefer sha256sum and fall back to shasum, because neither
// tool is present on both macOS and a minimal Linux host. The isolated-PATH
// case below runs once per tool this machine has, so a machine carrying both
// exercises the fallback branch too.
type HashExecutable = { name: string; realPath: string };

// Returns an empty list rather than throwing: this is called at module scope,
// where a throw fails the whole file instead of one named test. The empty case
// is handled at the call site.
function findHashExecutables(): HashExecutable[] {
  const found: HashExecutable[] = [];
  for (const name of ["sha256sum", "shasum"]) {
    try {
      found.push({ name, realPath: findExecutable(name) });
    } catch {
      continue;
    }
  }
  return found;
}

const hashExecutables = findHashExecutables();

// The hook's own output plus the stderr that explains it, so a `{}` in a failed
// assertion names the fail-open branch the script took instead of only the
// mismatch.
function expectCliOutput(
  result: { status: number | null; stdout: string; stderr: string },
  output: Record<string, unknown>,
  projectRoot: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // Empty or non-JSON stdout is the case that most needs the stderr shown,
    // so it lands in the diff instead of throwing before the assertion.
    parsed = { unparseableStdout: result.stdout };
  }
  try {
    expect({ status: result.status, output: parsed }).toEqual({ status: 0, output });
  } catch (error) {
    // Jest's diff elides a key that matched an asymmetric matcher, so a
    // `stderr: expect.any(String)` entry would print `Any<String>` and not the
    // text. Append both streams the script explains itself on instead.
    // marvel-codex-hook.sh logs under the project root; marvel-hook.sh logs
    // under its per-project temp dir (`p-project-<hash>.log`, hash possibly
    // empty), which the fixture places at <root>/tmp.
    const logs = [path.join(projectRoot, "marvel", "runs", ".cache", "codex-hooks.log")];
    const claudeLogDir = path.join(projectRoot, "tmp", `mhd-${process.getuid?.() ?? "nouid"}`);
    if (fs.existsSync(claudeLogDir)) {
      for (const name of fs.readdirSync(claudeLogDir)) {
        if (name.endsWith(".log")) logs.push(path.join(claudeLogDir, name));
      }
    }
    const dumped = logs
      .map((file) => `--- ${file} ---\n${fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "(absent)"}`)
      .join("\n");
    throw new Error(`${(error as Error).message}\n--- stderr ---\n${result.stderr}\n${dumped}`, { cause: error });
  }
}

// Git exports GIT_DIR (and friends) into hook environments, and a suite started
// from a git hook or a Codex session inherits them. GIT_DIR bypasses repository
// discovery entirely, so it defeats GIT_CEILING_DIRECTORIES and makes `git init`
// re-initialise the ambient repo instead of the target. The project-dir
// variables would make a fixture resolve the real repo.
function withoutAmbientRepoEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("GIT_") && key !== "GIT_EXEC_PATH" && key !== "GIT_EDITOR") continue;
    if (key === "CODEX_PROJECT_DIR" || key === "CLAUDE_PROJECT_DIR") continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function createStaleProject(parent = os.tmpdir()): { root: string; env: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(parent, "marvel-hook-entrypoint-"));
  const hooksDir = path.join(root, "marvel", "tools", "hooks");
  const source = path.join(hooksDir, "src", "cli.ts");
  const distCli = path.join(hooksDir, "dist", "cli.cjs");
  const distDaemon = path.join(hooksDir, "dist", "daemon.cjs");
  const fakeBin = path.join(root, "bin");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(distCli), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
  // These fixtures model an INSTALLED repo (the fake pnpm/tsx toolchain below
  // stands in for a working install), so root and engine carry node_modules — the
  // cursor cloud bootstrap fail-open (no cli.cjs AND no engine node_modules -> emit
  // {} and exit) must not swallow the rebuild/fallback paths under test.
  for (const installed of [root, hooksDir]) fs.mkdirSync(path.join(installed, "node_modules"), { recursive: true });
  fs.writeFileSync(source, "export {};\n");
  fs.writeFileSync(distCli, 'console.log("{\\"source\\":\\"stale\\"}");\n');
  fs.writeFileSync(distDaemon, "process.exit(1);\n");
  fs.writeFileSync(
    path.join(fakeBin, "pnpm"),
    [
      "#!/bin/sh",
      'if [ "$1" = "run" ]; then',
      '  if [ -n "${MARVEL_TEST_BUILD_ATTEMPTS_FILE:-}" ]; then printf x >> "$MARVEL_TEST_BUILD_ATTEMPTS_FILE"; fi',
      '  if [ -n "${MARVEL_TEST_BUILD_HOLD_SECONDS:-}" ]; then sleep "$MARVEL_TEST_BUILD_HOLD_SECONDS"; fi',
      '  if [ -n "${MARVEL_TEST_BUILD_LOCK_RECLAIMED_BY:-}" ]; then printf "%s\\n" "$MARVEL_TEST_BUILD_LOCK_RECLAIMED_BY" > "$MARVEL_TEST_BUILD_LOCK_OWNER"; fi',
      '  if [ -n "${MARVEL_TEST_BUILD_SUCCEEDS:-}" ]; then touch dist/cli.cjs dist/daemon.cjs; exit 0; fi',
      '  exit 42',
      'fi',
      'if [ "$1" = "exec" ] && [ "$2" = "tsx" ]; then',
      '  if [ "${MARVEL_TEST_TSX_FAIL:-}" = "1" ]; then exit 17; fi',
      '  if [ -n "${MARVEL_TEST_SKIP_BUILD_FILE:-}" ]; then printf "%s" "${MARVEL_SKIP_BUILD_CHECK:-}" > "$MARVEL_TEST_SKIP_BUILD_FILE"; fi',
      "  printf '%s\\n' '{\"source\":\"typescript\"}'",
      "  exit 0",
      "fi",
      "exit 43",
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(fakeBin, "pnpm"), 0o755);
  fs.writeFileSync(
    path.join(fakeBin, "timeout"),
    [
      "#!/bin/sh",
      'duration="$1"',
      'if [ -n "${MARVEL_TEST_TIMEOUT_ARGS_FILE:-}" ]; then printf "%s\\n" "$duration" >> "$MARVEL_TEST_TIMEOUT_ARGS_FILE"; fi',
      "shift",
      'exec "$@"',
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(fakeBin, "timeout"), 0o755);
  fs.writeFileSync(
    path.join(fakeBin, "nc"),
    [
      "#!/bin/sh",
      'if [ -n "${MARVEL_TEST_DAEMON_ANSWERS_WITHOUT_READING:-}" ]; then',
      "  printf '%s\\n' '{\"source\":\"daemon\"}'",
      "  exit 0",
      "fi",
      'if [ -n "${MARVEL_TEST_DAEMON_REQUEST_FILE:-}" ]; then',
      '  cat > "$MARVEL_TEST_DAEMON_REQUEST_FILE"',
      "else",
      "  cat >/dev/null",
      "fi",
      "printf '%s\\n' '{\"source\":\"daemon\"}'",
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(fakeBin, "nc"), 0o755);
  fs.writeFileSync(
    path.join(fakeBin, "stat"),
    [
      "#!/bin/sh",
      'if [ -n "${MARVEL_TEST_STAT_MTIME:-}" ]; then',
      '  if [ "$1" = "-f" ]; then',
      "    exit 1",
      "  else",
      '    printf \'%s\\n\' "$MARVEL_TEST_STAT_MTIME"',
      "  fi",
      "  exit 0",
      "fi",
      'exec /usr/bin/stat "$@"',
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(fakeBin, "stat"), 0o755);
  fs.writeFileSync(
    path.join(fakeBin, "rm"),
    [
      "#!/bin/sh",
      'target=""',
      'for argument in "$@"; do target="$argument"; done',
      'case "$target" in',
      '  *.build-lock/owner)',
      '    if [ -n "${MARVEL_TEST_STALE_OWNER_PID:-}" ] && [ -n "${MARVEL_TEST_RECLAIM_MARKER:-}" ]; then',
      '      if mkdir "${MARVEL_TEST_RECLAIM_MARKER}.first" 2>/dev/null; then',
      `        exec ${JSON.stringify(findExecutable("rm"))} "$@"`,
      '      fi',
      '      if mkdir "${MARVEL_TEST_RECLAIM_MARKER}.second" 2>/dev/null; then',
      '        wait_attempts=0',
      '        while [ "$wait_attempts" -lt 200 ]; do',
      '          current_owner=$(cat "$target" 2>/dev/null)',
      '          if [ -n "$current_owner" ] && [ "$current_owner" != "$MARVEL_TEST_STALE_OWNER_PID" ]; then break; fi',
      '          sleep 0.01',
      '          wait_attempts=$((wait_attempts + 1))',
      '        done',
      '      fi',
      '    fi',
      '    ;;',
      'esac',
      `exec ${JSON.stringify(findExecutable("rm"))} "$@"`,
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(fakeBin, "rm"), 0o755);

  const now = Date.now() / 1000;
  fs.utimesSync(distCli, now - 10, now - 10);
  fs.utimesSync(distDaemon, now - 10, now - 10);
  fs.utimesSync(source, now, now);

  return {
    root,
    env: {
      ...withoutAmbientRepoEnv(process.env),
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      TMPDIR: path.join(root, "tmp"),
      MISE_DATA_DIR: path.join(root, "no-mise"),
      // marvel-codex-hook.sh resolves the project root from `git rev-parse
      // --show-toplevel` before CODEX_PROJECT_DIR. A fixture created under a
      // temp dir that sits inside a git repo (a CI runner whose tmpdir lives
      // under a checkout) would resolve to THAT repo and emit `{}`. Stop git
      // discovery at the fixture's parent so the fixture is the only root.
      GIT_CEILING_DIRECTORIES: path.dirname(root),
    },
  };
}

function runHook(
  scriptName: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  hookType = "pre-tool-use",
  input = "{}\n",
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [path.join(scriptsDir, scriptName), hookType], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe("hook entrypoint stale-build fallback", () => {
  it("Codex executes TypeScript source instead of a stale bundle when rebuild fails", () => {
    const project = createStaleProject();
    const skipBuildFile = path.join(project.root, "skip-build");
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "session-start"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CODEX_PROJECT_DIR: project.root,
          MARVEL_TEST_SKIP_BUILD_FILE: skipBuildFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    expect(result.stderr).toContain(
      "stale build failed; using TypeScript source",
    );
    expect(
      fs.readFileSync(
        path.join(project.root, "marvel", "runs", ".cache", "codex-hooks.log"),
        "utf8",
      ),
    ).toContain("stale build failed; using TypeScript source");
    expect(fs.readFileSync(skipBuildFile, "utf8")).toBe("1");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Codex warns when direct TypeScript execution fails", () => {
    const project = createStaleProject();
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "session-start"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CODEX_PROJECT_DIR: project.root,
          MARVEL_TEST_TSX_FAIL: "1",
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toContain(
      "hook execution failed (exit 17) for session-start",
    );
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each([
    ["pre-tool-use", 1],
    ["post-tool-use", 0],
  ])("Claude reports direct CLI failure for %s with exit %i", async (hook, expectedStatus) => {
    const project = createStaleProject();
    try {
      const result = await runHook(
        "marvel-hook.sh",
        project.root,
        { ...project.env, CLAUDE_PROJECT_DIR: project.root, MARVEL_TEST_TSX_FAIL: "1" },
        hook,
      );

      expect(result.status).toBe(expectedStatus);
      expect(result.stderr).toContain("Direct execution failed (exit 17");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("Codex does not retry an unchanged failed build on every hook", () => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const env = {
      ...project.env,
      CODEX_PROJECT_DIR: project.root,
      MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
    };

    for (const hook of ["session-start", "pre-tool-use"]) {
      const result = spawnSync(
        "bash",
        [path.join(scriptsDir, "marvel-codex-hook.sh"), hook],
        { cwd: project.root, env, input: "{}\n", encoding: "utf8" },
      );
      expectCliOutput(result, { source: "typescript" }, project.root);
    }

    expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each([
    ["Codex", "marvel-codex-hook.sh", "CODEX_PROJECT_DIR"],
    ["Claude", "marvel-hook.sh", "CLAUDE_PROJECT_DIR"],
  ])("%s does not reclaim a fresh ownerless build lock", (_, scriptName, projectEnv) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const buildLockDir = path.join(
      project.env.TMPDIR!,
      `mhd-${process.getuid?.() ?? "nouid"}`,
      `p-project-${projectHash}.build-lock`,
    );
    fs.mkdirSync(buildLockDir, { recursive: true });

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, scriptName), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          [projectEnv]: project.root,
          MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expectCliOutput(result, { source: "typescript" }, project.root);
    expect(fs.existsSync(attemptsFile)).toBe(false);
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each([
    ["Codex", "marvel-codex-hook.sh", "CODEX_PROJECT_DIR", false],
    ["Codex interrupted reclaim", "marvel-codex-hook.sh", "CODEX_PROJECT_DIR", true],
    ["Claude", "marvel-hook.sh", "CLAUDE_PROJECT_DIR", false],
    ["Claude interrupted reclaim", "marvel-hook.sh", "CLAUDE_PROJECT_DIR", true],
  ])("%s atomically reclaims a dead-owner build lock", async (_, scriptName, projectEnv, interruptedReclaim) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const reclaimMarker = path.join(project.root, "reclaim");
    const staleOwnerPid = DEAD_PID;
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const buildLockDir = path.join(
      project.env.TMPDIR!,
      `mhd-${process.getuid?.() ?? "nouid"}`,
      `p-project-${projectHash}.build-lock`,
    );
    fs.mkdirSync(buildLockDir, { recursive: true });
    const ownerPath = path.join(buildLockDir, "owner");
    fs.writeFileSync(ownerPath, staleOwnerPid);
    if (interruptedReclaim) {
      fs.linkSync(ownerPath, path.join(buildLockDir, "reclaim"));
      const staleTime = Date.now() / 1000 - 60;
      fs.utimesSync(buildLockDir, staleTime, staleTime);
    }
    const env = {
      ...project.env,
      [projectEnv]: project.root,
      MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
      MARVEL_TEST_BUILD_HOLD_SECONDS: "0.3",
      MARVEL_TEST_STALE_OWNER_PID: staleOwnerPid,
      MARVEL_TEST_RECLAIM_MARKER: reclaimMarker,
    };

    const results = await Promise.all([
      runHook(scriptName, project.root, env),
      runHook(scriptName, project.root, env),
    ]);

    for (const result of results) {
      expectCliOutput(result, { source: "typescript" }, project.root);
    }
    expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  const lockProviders = [
    { provider: "Codex", scriptName: "marvel-codex-hook.sh", projectEnv: "CODEX_PROJECT_DIR" },
    { provider: "Claude", scriptName: "marvel-hook.sh", projectEnv: "CLAUDE_PROJECT_DIR" },
  ];

  function buildLockDirOf(project: { root: string; env: NodeJS.ProcessEnv }): string {
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    return path.join(project.env.TMPDIR!, `mhd-${process.getuid?.() ?? "nouid"}`, `p-project-${projectHash}.build-lock`);
  }

  // Each shim holds one hook at one lock step until the other hook has reached the step it names,
  // so the interleaving under test happens on every run and not only on a loaded machine. Both
  // sides of a window wait for each other, so a hook that starts late still meets it. A wait gives
  // up after its budget in seconds; the scripts must build once in every interleaving, so a wait
  // that gives up turns the run into an ordinary one and cannot fail it. The finished-build race is
  // the exception: a second hook that gives up while the lock is held answers from source, so its
  // budget covers a slow machine.
  type LockStepShims = Partial<Record<"cat" | "ln" | "lock-guard" | "mkdir" | "rm" | "rmdir" | "touch", string[]>>;
  const lockRaces: {
    race: string;
    lock: "none" | "stale-empty" | "dead-owner" | "interrupted-reclaim";
    buildSucceeds: boolean;
    first: LockStepShims;
    second: LockStepShims;
  }[] = [
    {
      race: "both judge an empty lock stale and the second removes the one the first re-made",
      lock: "stale-empty",
      buildSucceeds: false,
      first: {
        rmdir: ['case "$1" in *.build-lock) wait_until 3 \'[ -e "$marker.second-at-rmdir" ]\' ;; esac', 'exec "$real" "$@"'],
        mkdir: [
          '"$real" "$@"',
          "status=$?",
          'case "$1" in *.build-lock)',
          '  if [ "$status" -eq 0 ]; then : >"$marker.lock-remade"; wait_until 3 \'[ -e "$marker.second-remade-it" ]\'; fi ;;',
          "esac",
          'exit "$status"',
        ],
      },
      second: {
        rmdir: [
          'case "$1" in *.build-lock)',
          '  : >"$marker.second-at-rmdir"',
          '  wait_until 3 \'[ -e "$marker.lock-remade" ]\' ;;',
          "esac",
          'exec "$real" "$@"',
        ],
        mkdir: [
          '"$real" "$@"',
          "status=$?",
          'case "$1" in *.build-lock)',
          '  if [ "$status" -eq 0 ] && [ -e "$marker.lock-remade" ]; then : >"$marker.second-remade-it"; fi ;;',
          "esac",
          'exit "$status"',
        ],
      },
    },
    {
      race: "one claims the owner after the other has finished reclaiming it",
      lock: "dead-owner",
      buildSucceeds: false,
      first: {
        ln: ['case "$last" in *.build-lock/reclaim) wait_until 3 \'[ -e "$marker.second-at-claim" ]\' ;; esac', 'exec "$real" "$@"'],
      },
      second: {
        ln: [
          'case "$last" in *.build-lock/reclaim)',
          '  : >"$marker.second-at-claim"',
          '  owner="$1"',
          `  wait_until 3 'pid=$(cat "$owner" 2>/dev/null); [ -n "$pid" ] && [ "$pid" != ${DEAD_PID} ]' ;;`,
          "esac",
          'exec "$real" "$@"',
        ],
      },
    },
    {
      race: "one stalls while it holds the reclaim claim",
      lock: "dead-owner",
      buildSucceeds: false,
      first: {
        rm: [
          'case "$* " in *.build-lock/owner\\ *.build-lock/reclaim\\ )',
          '  owner="${last%/reclaim}/owner"',
          `  wait_until 2 'pid=$(cat "$owner" 2>/dev/null); [ -n "$pid" ] && [ "$pid" != ${DEAD_PID} ]' ;;`,
          "esac",
          'exec "$real" "$@"',
        ],
      },
      second: {
        mkdir: [
          'case "$1" in *.build-lock)',
          '  if [ ! -e "$marker.second-waited" ]; then',
          '    : >"$marker.second-waited"',
          '    lock="$1"',
          '    wait_until 3 \'[ -e "$lock/reclaim" ]\'',
          "  fi ;;",
          "esac",
          'exec "$real" "$@"',
        ],
      },
    },
    {
      race: "both clean up the same interrupted reclaim",
      lock: "interrupted-reclaim",
      buildSucceeds: false,
      first: {
        rm: [
          'case "$#:$last" in 2:*.build-lock/reclaim)',
          '  if [ ! -e "$marker.first-at-remove" ]; then',
          '    : >"$marker.first-at-remove"',
          '    wait_until 2 \'[ -e "$marker.second-at-remove" ]\'',
          '  else',
          '    wait_until 2 \'[ -e "$marker.second-claimed" ]\'',
          '    "$real" "$@" || exit',
          '    : >"$marker.first-removed"',
          '    exit 0',
          '  fi ;;',
          'esac',
          'exec "$real" "$@"',
        ],
        ln: [
          '"$real" "$@" || exit',
          'case "$last" in *.build-lock/reclaim) : >"$marker.first-claimed" ;; esac',
        ],
        cat: [
          'case "$last" in *.build-lock/reclaim)',
          '  wait_until 2 \'[ -e "$marker.second-removed" ]\'',
          '  "$real" "$@"; status=$?',
          '  : >"$marker.first-checked"',
          '  exit "$status" ;;',
          'esac',
          'exec "$real" "$@"',
        ],
      },
      second: {
        rm: [
          'case "$#:$last" in 2:*.build-lock/reclaim)',
          '  if [ ! -e "$marker.second-at-remove" ]; then',
          '    : >"$marker.second-at-remove"',
          '    wait_until 2 \'[ -e "$marker.first-claimed" ]\'',
          '    "$real" "$@" || exit',
          '    : >"$marker.second-removed"',
          '    exit 0',
          '  fi ;;',
          'esac',
          'exec "$real" "$@"',
        ],
        ln: [
          'case "$last" in *.build-lock/reclaim) wait_until 2 \'[ -e "$marker.first-checked" ]\' ;; esac',
          '"$real" "$@" || exit',
          'case "$last" in *.build-lock/reclaim) : >"$marker.second-claimed" ;; esac',
        ],
        cat: ['case "$last" in *.build-lock/reclaim) wait_until 2 \'[ -e "$marker.first-removed" ]\' ;; esac', 'exec "$real" "$@"'],
      },
    },
    ...[false, true].map((buildSucceeds) => ({
      race: `one reaches the lock after the other's ${buildSucceeds ? "finished" : "failed"} build released it`,
      lock: "none" as const,
      buildSucceeds,
      first: {
        touch: [
          'case "$last" in *.build-failed | dist/daemon.cjs) wait_until 3 \'[ -e "$marker.second-at-lock" ]\' ;; esac',
          'exec "$real" "$@"',
        ],
        // The release deletes the lock directory before it lets go of the guard, so the second hook
        // reaches the guard while it is still held.
        rmdir: ['"$real" "$@"', "status=$?", 'case "$1" in *.build-lock) sleep 0.2 ;; esac', 'exit "$status"'],
      },
      second: {
        "lock-guard": [
          'if [ ! -e "$marker.second-at-lock" ]; then',
          '  : >"$marker.second-at-lock"',
          '  wait_until 15 \'[ -s "$MARVEL_TEST_BUILD_ATTEMPTS_FILE" ] && [ ! -e "$MARVEL_TEST_BUILD_LOCK_DIR" ]\'',
          "fi",
          'exec "$real" "$@"',
        ],
      },
    })),
  ];

  function pathWithLockStepShims(project: { root: string; env: NodeJS.ProcessEnv }, hook: string, shims: LockStepShims): string {
    const bin = path.join(project.root, `${hook}-bin`);
    fs.mkdirSync(bin);
    for (const [command, body] of Object.entries(shims)) {
      const executable =
        command === "lock-guard"
          ? ["flock", "lockf", "perl"].find((name) => resolveExecutable(name) !== undefined)
          : command;
      if (executable === undefined) throw new Error("No build lock utility on PATH");
      const file = path.join(bin, executable);
      fs.writeFileSync(
        file,
        [
          "#!/bin/sh",
          `real=${JSON.stringify(findExecutable(executable))}`,
          `marker=${JSON.stringify(path.join(project.root, "lock-step"))}`,
          "wait_until() {",
          "  deadline=$(($(date +%s) + $1))",
          '  while ! eval "$2" && [ "$(date +%s)" -lt "$deadline" ]; do sleep 0.01; done',
          "}",
          'last=""',
          'for argument in "$@"; do last="$argument"; done',
          ...body,
          "",
        ].join("\n"),
      );
      fs.chmodSync(file, 0o755);
    }
    return `${bin}:${project.env.PATH}`;
  }

  it.each(lockProviders.flatMap((provider) => lockRaces.map((lockRace) => ({ ...provider, ...lockRace }))))(
    "$provider builds once when $race",
    async ({ scriptName, projectEnv, lock, buildSucceeds, first, second }) => {
      const project = createStaleProject();
      const attemptsFile = path.join(project.root, "build-attempts");
      const buildLockDir = buildLockDirOf(project);
      if (lock !== "none") {
        fs.mkdirSync(buildLockDir, { recursive: true });
      }
      if (lock === "dead-owner" || lock === "interrupted-reclaim") {
        fs.writeFileSync(path.join(buildLockDir, "owner"), DEAD_PID);
      }
      if (lock === "interrupted-reclaim") {
        fs.linkSync(path.join(buildLockDir, "owner"), path.join(buildLockDir, "reclaim"));
      }
      if (lock === "stale-empty" || lock === "interrupted-reclaim") {
        const staleTime = Date.now() / 1000 - 60;
        fs.utimesSync(buildLockDir, staleTime, staleTime);
      }
      const env = {
        ...project.env,
        [projectEnv]: project.root,
        MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
        MARVEL_TEST_BUILD_LOCK_DIR: buildLockDir,
        MARVEL_TEST_BUILD_HOLD_SECONDS: "0.3",
        ...(buildSucceeds ? { MARVEL_TEST_BUILD_SUCCEEDS: "1" } : {}),
      };

      const results = await Promise.all([
        runHook(scriptName, project.root, { ...env, PATH: pathWithLockStepShims(project, "first", first) }),
        runHook(scriptName, project.root, { ...env, PATH: pathWithLockStepShims(project, "second", second) }),
      ]);

      expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
      // The fixture's bundle answers "stale", so that answer means a hook ran the bundle a build refreshed.
      for (const result of results) {
        expectCliOutput(result, { source: buildSucceeds ? "stale" : "typescript" }, project.root);
      }
      fs.rmSync(project.root, { recursive: true, force: true });
    },
    20_000,
  );

  it.each(
    lockProviders.flatMap((provider) => [
      { ...provider, owner: "an empty owner file", ownerText: "" },
      { ...provider, owner: "an owner naming a live process that is not a hook", ownerText: String(process.pid) },
    ]),
  )("$provider recovers a build lock older than any build, left with $owner", ({ scriptName, projectEnv, ownerText }) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const buildLockDir = buildLockDirOf(project);
    fs.mkdirSync(buildLockDir, { recursive: true });
    const ownerPath = path.join(buildLockDir, "owner");
    fs.writeFileSync(ownerPath, ownerText);
    const pastTheOwnerAgeLimit = Date.now() / 1000 - 300;
    fs.utimesSync(ownerPath, pastTheOwnerAgeLimit, pastTheOwnerAgeLimit);

    const result = spawnSync("bash", [path.join(scriptsDir, scriptName), "pre-tool-use"], {
      cwd: project.root,
      env: { ...project.env, [projectEnv]: project.root, MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile },
      input: "{}\n",
      encoding: "utf8",
    });

    expectCliOutput(result, { source: "typescript" }, project.root);
    expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
    expect(fs.existsSync(buildLockDir)).toBe(false);
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each(lockProviders)(
    "$provider leaves the lock to the hook that reclaimed it during a long build",
    ({ scriptName, projectEnv }) => {
      const project = createStaleProject();
      const attemptsFile = path.join(project.root, "build-attempts");
      const ownerPath = path.join(buildLockDirOf(project), "owner");

      const result = spawnSync("bash", [path.join(scriptsDir, scriptName), "pre-tool-use"], {
        cwd: project.root,
        env: {
          ...project.env,
          [projectEnv]: project.root,
          MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
          MARVEL_TEST_BUILD_LOCK_OWNER: ownerPath,
          MARVEL_TEST_BUILD_LOCK_RECLAIMED_BY: String(process.pid),
        },
        input: "{}\n",
        encoding: "utf8",
      });

      expectCliOutput(result, { source: "typescript" }, project.root);
      expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
      expect(fs.readFileSync(ownerPath, "utf8").trim()).toBe(String(process.pid));
      fs.rmSync(project.root, { recursive: true, force: true });
    },
  );

  it.each(lockProviders)("$provider leaves a build lock with its live owner", ({ scriptName, projectEnv }) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const buildLockDir = buildLockDirOf(project);
    fs.mkdirSync(buildLockDir, { recursive: true });
    const ownerPath = path.join(buildLockDir, "owner");
    fs.writeFileSync(ownerPath, String(process.pid));
    const withinTheOwnerAgeLimit = Date.now() / 1000 - 60;
    fs.utimesSync(ownerPath, withinTheOwnerAgeLimit, withinTheOwnerAgeLimit);
    fs.utimesSync(buildLockDir, withinTheOwnerAgeLimit, withinTheOwnerAgeLimit);

    const result = spawnSync("bash", [path.join(scriptsDir, scriptName), "pre-tool-use"], {
      cwd: project.root,
      env: { ...project.env, [projectEnv]: project.root, MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile },
      input: "{}\n",
      encoding: "utf8",
    });

    expectCliOutput(result, { source: "typescript" }, project.root);
    expect(fs.existsSync(attemptsFile)).toBe(false);
    expect(fs.readFileSync(ownerPath, "utf8")).toBe(String(process.pid));
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each([
    { provider: "Codex", scriptName: "marvel-codex-hook.sh", projectEnv: "CODEX_PROJECT_DIR", lockState: "reclaim" },
    { provider: "Codex", scriptName: "marvel-codex-hook.sh", projectEnv: "CODEX_PROJECT_DIR", lockState: "empty" },
    { provider: "Codex", scriptName: "marvel-codex-hook.sh", projectEnv: "CODEX_PROJECT_DIR", lockState: "owner-reclaim" },
    { provider: "Claude", scriptName: "marvel-hook.sh", projectEnv: "CLAUDE_PROJECT_DIR", lockState: "reclaim" },
    { provider: "Claude", scriptName: "marvel-hook.sh", projectEnv: "CLAUDE_PROJECT_DIR", lockState: "empty" },
    { provider: "Claude", scriptName: "marvel-hook.sh", projectEnv: "CLAUDE_PROJECT_DIR", lockState: "owner-reclaim" },
  ])("$provider recovers a build lock left mid-reclaim ($lockState state)", ({ scriptName, projectEnv, lockState }) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const buildLockDir = path.join(
      project.env.TMPDIR!,
      `mhd-${process.getuid?.() ?? "nouid"}`,
      `p-project-${projectHash}.build-lock`,
    );
    fs.mkdirSync(buildLockDir, { recursive: true });
    if (lockState === "reclaim") {
      fs.writeFileSync(path.join(buildLockDir, "reclaim"), DEAD_PID);
    } else if (lockState === "owner-reclaim") {
      const ownerPath = path.join(buildLockDir, "owner");
      fs.writeFileSync(ownerPath, DEAD_PID);
      fs.linkSync(ownerPath, path.join(buildLockDir, "reclaim"));
    }
    if (lockState !== "reclaim") {
      const staleTime = Date.now() / 1000 - 60;
      fs.utimesSync(buildLockDir, staleTime, staleTime);
    }

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, scriptName), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          [projectEnv]: project.root,
          MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
          ...(lockState === "empty"
            ? { MARVEL_TEST_STAT_MTIME: String(Math.floor(Date.now() / 1000) - 60) }
            : {}),
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Codex runs stale rebuilds through the bounded command wrapper", () => {
    const project = createStaleProject();
    const timeoutArgsFile = path.join(project.root, "timeout-args");
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CODEX_PROJECT_DIR: project.root,
          MARVEL_TEST_TIMEOUT_ARGS_FILE: timeoutArgsFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(fs.readFileSync(timeoutArgsFile, "utf8").trim().split("\n")).toContain("30");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  // jest-each turns an empty table into a single failing test ("called with an
  // empty Array of table data"), which names the harness rather than the host.
  // The suite cannot go green either way; this just says which machine is at
  // fault.
  it("finds a hash tool to hand the isolated PATH", () => {
    expect(hashExecutables.length).toBeGreaterThan(0);
  });

  it.each(hashExecutables.map((tool) => [tool.name, tool] as const))(
    "Codex uses TypeScript source when no bounded command wrapper is available (hashing with %s)",
    (_, hashTool) => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const isolatedBin = path.join(project.root, "isolated-bin");
    fs.mkdirSync(isolatedBin);
    fs.symlinkSync(
      path.join(project.root, "bin", "pnpm"),
      path.join(isolatedBin, "pnpm"),
    );
    for (const command of [
      "cat",
      "chmod",
      "cut",
      "dirname",
      "find",
      "git",
      "id",
      "ln",
      "mkdir",
      "rm",
      "rmdir",
      "touch",
    ]) {
      fs.symlinkSync(findExecutable(command), path.join(isolatedBin, command));
    }
    fs.symlinkSync(hashTool.realPath, path.join(isolatedBin, hashTool.name));

    const result = spawnSync(
      "/bin/bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          PATH: isolatedBin,
          CODEX_PROJECT_DIR: project.root,
          MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    expect(fs.existsSync(attemptsFile)).toBe(false);
    expect(result.stderr).toContain("no bounded timeout command available");
    fs.rmSync(project.root, { recursive: true, force: true });
    },
  );

  // Security: PROJECT_HASH scopes the daemon socket and the build lock, nothing
  // else, so an unresolvable hash must degrade lock scoping and never
  // short-circuit the hook, which is where the PreToolUse bash denylist and the
  // permission-request MCP gate run. Asserting on the CLI's own output is what
  // makes that observable: `{ source: "typescript" }` can only come from the
  // dispatched CLI, whereas a short-circuit's `{}` comes from the shell.
  it.each([
    ["Codex", "marvel-codex-hook.sh", "CODEX_PROJECT_DIR"],
    ["Claude", "marvel-hook.sh", "CLAUDE_PROJECT_DIR"],
  ])("%s still reaches the CLI when no hash tool is on PATH", (_, scriptName, projectEnv) => {
    const project = createStaleProject();
    const isolatedBin = path.join(project.root, "isolated-bin");
    fs.mkdirSync(isolatedBin);
    fs.symlinkSync(
      path.join(project.root, "bin", "pnpm"),
      path.join(isolatedBin, "pnpm"),
    );
    // Same set the case above links, minus any hash tool.
    for (const command of [
      "cat",
      "chmod",
      "cut",
      "dirname",
      "find",
      "git",
      "id",
      "date",
      "mkdir",
      "rm",
      "rmdir",
      "touch",
    ]) {
      fs.symlinkSync(findExecutable(command), path.join(isolatedBin, command));
    }

    const result = spawnSync(
      "/bin/bash",
      [path.join(scriptsDir, scriptName), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          PATH: isolatedBin,
          [projectEnv]: project.root,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expectCliOutput(result, { source: "typescript" }, project.root);
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  // marvel-codex-hook.sh asks git for the project root before it reads
  // CODEX_PROJECT_DIR. A fixture under a tmpdir that lives inside some other
  // git checkout therefore resolves to that checkout, finds no hooks there,
  // and emits `{}` with exit 0. marvel-hook.sh reads CLAUDE_PROJECT_DIR
  // directly, so only Codex is exposed. The fixture's git ceiling is what keeps
  // the fixture the only root git can find.
  it("Codex resolves the fixture, not an enclosing git repo, as the project root", () => {
    const enclosingRepo = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-enclosing-repo-"));
    const init = spawnSync("git", ["init", "-q", enclosingRepo], {
      encoding: "utf8",
      env: withoutAmbientRepoEnv(process.env),
    });
    expect(init.status).toBe(0);
    expect(fs.existsSync(path.join(enclosingRepo, ".git"))).toBe(true);
    const project = createStaleProject(enclosingRepo);

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "pre-tool-use"],
      {
        cwd: project.root,
        env: { ...project.env, CODEX_PROJECT_DIR: project.root },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expectCliOutput(result, { source: "typescript" }, project.root);
    fs.rmSync(enclosingRepo, { recursive: true, force: true });
  });

  // The branch real Codex takes: .codex/hooks.json locates the script through
  // `git rev-parse --show-toplevel`, and the toplevel outranks CODEX_PROJECT_DIR
  // so a session started in a subdirectory still finds the hooks at the root.
  it("Codex takes the git toplevel over CODEX_PROJECT_DIR when the fixture is the repo", () => {
    const project = createStaleProject();
    const init = spawnSync("git", ["init", "-q", project.root], {
      encoding: "utf8",
      env: withoutAmbientRepoEnv(process.env),
    });
    expect(init.status).toBe(0);
    const subdirectory = path.join(project.root, "marvel", "tools");
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-elsewhere-"));

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "pre-tool-use"],
      {
        cwd: subdirectory,
        env: { ...project.env, CODEX_PROJECT_DIR: elsewhere },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expectCliOutput(result, { source: "typescript" }, project.root);
    fs.rmSync(elsewhere, { recursive: true, force: true });
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Codex names the rejected project root on stderr instead of emitting {} silently", () => {
    const project = createStaleProject();
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "marvel-no-hooks-"));

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-codex-hook.sh"), "pre-tool-use"],
      {
        cwd: bareDir,
        env: { ...project.env, GIT_CEILING_DIRECTORIES: path.dirname(bareDir) },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expectCliOutput(result, {}, project.root);
    // The script reports bash's PWD, which is the resolved path (macOS /var -> /private/var).
    expect(result.stderr).toContain(
      `no MARVEL hooks under project root '${fs.realpathSync(bareDir)}'`,
    );
    expect(result.stderr).toContain("resolved from PWD");
    fs.rmSync(bareDir, { recursive: true, force: true });
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  // Feeding stdin through `printf | pnpm exec tsx` under pipefail breaks when
  // the CLI answers before draining stdin, as the fake tsx does: the producer
  // takes SIGPIPE and the pipeline reports 141, which the fail-open turns into
  // `{}`. A payload larger than the pipe buffer makes the race deterministic:
  // the producer must block.
  it.each([
    ["Codex", "marvel-codex-hook.sh", "CODEX_PROJECT_DIR"],
    ["Claude", "marvel-hook.sh", "CLAUDE_PROJECT_DIR"],
  ])("%s reaches the CLI when it exits without draining a large stdin", async (_, scriptName, projectEnv) => {
    const project = createStaleProject();
    if (scriptName === "marvel-hook.sh") {
      // Route the Claude script to direct execution the way the stale-daemon
      // case above does: no built CLI, and a daemon bundle newer than its source.
      const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
      fs.rmSync(path.join(hooksDir, "dist", "cli.cjs"));
      const now = Date.now() / 1000;
      fs.utimesSync(path.join(hooksDir, "dist", "daemon.cjs"), now + 10, now + 10);
    }
    const largeInput = JSON.stringify({ pad: "x".repeat(300_000) }) + "\n";

    const result = await runHook(
      scriptName,
      project.root,
      { ...project.env, [projectEnv]: project.root },
      "session-start",
      largeInput,
    );

    expectCliOutput(result, { source: "typescript" }, project.root);
    // marvel-hook.sh echoes the output whatever the status, so there a SIGPIPE
    // surfaces only as a spurious "Direct execution failed (exit 141)" warning.
    expect(result.stderr).not.toContain("execution failed");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  async function withLiveDaemon(check: (project: ReturnType<typeof createStaleProject>) => Promise<void>) {
    const project = createStaleProject();
    let shortTempRoot: string | undefined;
    let daemonOwner: ReturnType<typeof spawn> | undefined;
    const server = net.createServer();
    try {
      // Keep socket paths under the macOS limit.
      shortTempRoot = fs.mkdtempSync("/tmp/mhe-");
      project.env.TMPDIR = shortTempRoot;
      const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
      const tempDir = path.join(shortTempRoot, `mhd-${process.getuid?.() ?? "nouid"}`);
      const socketPath = path.join(tempDir, `p-project-${projectHash}.sock`);
      const pidPath = path.join(tempDir, `p-project-${projectHash}.pid`);
      fs.mkdirSync(tempDir, { recursive: true });

      // Write the fallback stub before setting mtimes. A later write can make it stale on Linux.
      const dist = path.join(project.root, "marvel", "tools", "hooks", "dist");
      fs.writeFileSync(
        path.join(dist, "cli.cjs"),
        "console.log(JSON.stringify({ marvel: process.env.MARVEL_SESSION_ID, claude: process.env.CLAUDE_SESSION_ID }));",
      );
      const future = Date.now() / 1000 + 10;
      fs.utimesSync(path.join(dist, "cli.cjs"), future, future);
      fs.utimesSync(path.join(dist, "daemon.cjs"), future, future);

      daemonOwner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await once(daemonOwner, "spawn");
      fs.writeFileSync(pidPath, String(daemonOwner.pid));
      await once(server.listen(socketPath), "listening");
      await check(project);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      daemonOwner?.kill();
      fs.rmSync(project.root, { recursive: true, force: true });
      if (shortTempRoot) fs.rmSync(shortTempRoot, { recursive: true, force: true });
    }
  }

  // Same SIGPIPE shape on the daemon socket: `echo "$request" | nc` under
  // pipefail reads a daemon that answers and closes before draining a large
  // request as `nc exit 141`, and the hook falls back to direct execution.
  it("Claude keeps the daemon answer when the daemon closes before draining a large request", async () => {
    await withLiveDaemon(async (project) => {
      const result = await runHook(
        "marvel-hook.sh",
        project.root,
        {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
          MARVEL_TEST_DAEMON_ANSWERS_WITHOUT_READING: "1",
        },
        "pre-tool-use",
        JSON.stringify({ pad: "x".repeat(300_000) }) + "\n",
      );

      expectCliOutput(result, { source: "daemon" }, project.root);
      expect(result.stderr).not.toContain("Daemon request failed");
    });
  });

  it("Claude checks both bundles in one walk and forwards the session to a live daemon", async () => {
    await withLiveDaemon(async (project) => {
      const calls = path.join(project.root, "calls");
      const request = path.join(project.root, "request.json");
      for (const command of ["find", "sed", "head", "cut", "id"]) {
        fs.writeFileSync(
          path.join(project.root, "bin", command),
          `#!/bin/sh\necho ${command} >> "$CALLS"\nexec ${JSON.stringify(findExecutable(command))} "$@"\n`,
          { mode: 0o755 },
        );
      }
      const input = { session_id: "warm-session", tool_input: { command: "echo 100%" } };
      const result = await runHook(
        "marvel-hook.sh",
        project.root,
        { ...project.env, CLAUDE_PROJECT_DIR: project.root, CALLS: calls, MARVEL_TEST_DAEMON_REQUEST_FILE: request },
        "pre-tool-use",
        JSON.stringify(input),
      );
      expectCliOutput(result, { source: "daemon" }, project.root);
      expect(fs.readFileSync(calls, "utf8")).toBe("find\n");
      expect(JSON.parse(fs.readFileSync(request, "utf8"))).toEqual({
        hook: "pre-tool-use",
        request_id: expect.stringMatching(/^req_/),
        input,
      });
    });
  });

  it("Claude exports the current session for direct execution after a socket failure", async () => {
    await withLiveDaemon(async (project) => {
      fs.writeFileSync(path.join(project.root, "bin", "nc"), "#!/bin/sh\nexit 1\n");
      const result = await runHook(
        "marvel-hook.sh",
        project.root,
        { ...project.env, CLAUDE_PROJECT_DIR: project.root, MARVEL_SESSION_ID: "old", CLAUDE_SESSION_ID: "old" },
        "post-tool-use",
        JSON.stringify({ session_id: "current" }),
      );
      expect(result.stderr).toContain("Daemon request failed");
      expectCliOutput(result, { marvel: "current", claude: "current" }, project.root);
    });
  });

  it.each(["cli.cjs", "daemon.cjs"])("Claude rebuilds when only %s is current", async (bundle) => {
    const project = createStaleProject();
    try {
      const future = Date.now() / 1000 + 10;
      fs.utimesSync(path.join(project.root, "marvel", "tools", "hooks", "dist", bundle), future, future);
      const result = await runHook("marvel-hook.sh", project.root, { ...project.env, CLAUDE_PROJECT_DIR: project.root });
      expect(result.stderr).toContain("Stale build failed; using TypeScript source");
      expectCliOutput(result, { source: "typescript" }, project.root);
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("Claude executes TypeScript source instead of starting a stale daemon when rebuild fails", () => {
    const project = createStaleProject();
    const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
    fs.rmSync(path.join(hooksDir, "dist", "cli.cjs"));
    const skipBuildFile = path.join(project.root, "skip-build");
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(hooksDir, "dist", "daemon.cjs"), now + 10, now + 10);
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-hook.sh"), "session-start"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
          MARVEL_TEST_SKIP_BUILD_FILE: skipBuildFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    expect(result.stderr).toContain("Stale build failed; using TypeScript source");
    expect(fs.readFileSync(skipBuildFile, "utf8")).toBe("1");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each(["marvel-hook.sh", "marvel-codex-hook.sh"])(
    "%s runs the source with the engine's own tsx, when the engine is installed on its own",
    async (scriptName) => {
      const project = createStaleProject();
      const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
      fs.rmSync(path.join(project.root, "node_modules"), { recursive: true, force: true });
      const tsx = path.join(hooksDir, "node_modules", ".bin", "tsx");
      fs.mkdirSync(path.dirname(tsx), { recursive: true });
      fs.writeFileSync(tsx, "#!/bin/sh\nprintf '%s\\n' '{\"source\":\"engine tsx\"}'\n");
      fs.chmodSync(tsx, 0o755);

      const result = await runHook(scriptName, project.root, {
        ...project.env,
        CLAUDE_PROJECT_DIR: project.root,
        CODEX_PROJECT_DIR: project.root,
      });

      expectCliOutput(result, { source: "engine tsx" }, project.root);
      fs.rmSync(project.root, { recursive: true, force: true });
    },
  );

  it.each(["marvel-hook.sh", "marvel-codex-hook.sh"])("%s runs an old bundle when the engine is not installed to run the source", async (scriptName) => {
    const project = createStaleProject();
    fs.rmSync(path.join(project.root, "marvel", "tools", "hooks", "node_modules"), { recursive: true });

    const result = await runHook(scriptName, project.root, {
      ...project.env,
      CLAUDE_PROJECT_DIR: project.root,
      CODEX_PROJECT_DIR: project.root,
    });

    expectCliOutput(result, { source: "stale" }, project.root);
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each(["nothing is", "only the repository around the engine is"])("emits an empty decision instead of blocking when nothing is built and %s installed (cursor cloud bootstrap)", (installed) => {
    // Pins the fail-open: cursor treats empty/non-JSON hook stdout as a
    // hard tool block, so a checkout with no dist AND no engine node_modules answers
    // {} — and must do so BEFORE attempting a rebuild it has no toolchain for.
    //
    // DELIBERATELY covers the enforcing hooks too (pre-tool-use asserted
    // below): with nothing installed the gates cannot run anyway, and failing
    // closed would deadlock bootstrap — installing the toolchain itself needs
    // tool calls the block would refuse. The exposure ends the moment
    // `pnpm install` materialises node_modules.
    const project = createStaleProject();
    const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
    fs.rmSync(path.join(hooksDir, "dist", "cli.cjs"));
    fs.rmSync(path.join(hooksDir, "node_modules"), { recursive: true });
    if (installed === "nothing is") fs.rmSync(path.join(project.root, "node_modules"), { recursive: true });
    const attemptsFile = path.join(project.root, "attempts");
    for (const hookEvent of ["session-start", "pre-tool-use"]) {
      const result = spawnSync(
        "bash",
        [path.join(scriptsDir, "marvel-hook.sh"), hookEvent],
        {
          cwd: project.root,
          env: {
            ...project.env,
            CLAUDE_PROJECT_DIR: project.root,
            MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
          },
          input: "{}\n",
          encoding: "utf8",
        },
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
      expect(fs.existsSync(attemptsFile)).toBe(false);
    }
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it.each([
    ["TypeScript source fallback", true],
    ["compiled mode", false],
  ])("Claude notifies a live daemon of session-end in %s", async (_, sourceFallback) => {
    const project = createStaleProject();
    const shortTempRoot = fs.mkdtempSync("/tmp/mhe-");
    project.env.TMPDIR = shortTempRoot;
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const tempDir = path.join(
      project.env.TMPDIR,
      `mhd-${process.getuid?.() ?? "nouid"}`,
    );
    const socketPath = path.join(tempDir, `p-project-${projectHash}.sock`);
    const pidPath = path.join(tempDir, `p-project-${projectHash}.pid`);
    const buildFailurePath = path.join(
      tempDir,
      `p-project-${projectHash}.build-failed`,
    );
    const daemonRequestPath = path.join(project.root, "daemon-request.json");
    fs.mkdirSync(tempDir, { recursive: true });
    if (sourceFallback) {
      fs.writeFileSync(buildFailurePath, "");
      const future = Date.now() / 1000 + 10;
      fs.utimesSync(buildFailurePath, future, future);
    } else {
      const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
      const now = Date.now() / 1000;
      fs.utimesSync(path.join(hooksDir, "dist", "cli.cjs"), now + 10, now + 10);
      fs.utimesSync(path.join(hooksDir, "dist", "daemon.cjs"), now + 10, now + 10);
    }
    const daemonOwner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      daemonOwner.once("spawn", resolve);
      daemonOwner.once("error", reject);
    });
    fs.writeFileSync(pidPath, String(daemonOwner.pid));
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      const env = {
        ...project.env,
        CLAUDE_PROJECT_DIR: project.root,
        MARVEL_TEST_DAEMON_REQUEST_FILE: daemonRequestPath,
      };
      const normalResult = await runHook(
        "marvel-hook.sh",
        project.root,
        env,
        "pre-tool-use",
      );
      expect({
        output: JSON.parse(normalResult.stdout),
        stderr: normalResult.stderr,
        ownerAlive: daemonOwner.exitCode === null && daemonOwner.signalCode === null,
      }).toEqual({
        output: { source: sourceFallback ? "typescript" : "daemon" },
        stderr: expect.any(String),
        ownerAlive: true,
      });
      expect(fs.existsSync(daemonRequestPath)).toBe(!sourceFallback);
      fs.rmSync(daemonRequestPath, { force: true });

      const result = await runHook(
        "marvel-hook.sh",
        project.root,
        env,
        "session-end",
        `${JSON.stringify({ session_id: "ending-session" })}\n`,
      );

      expect({
        status: result.status,
        output: JSON.parse(result.stdout),
        stderr: result.stderr,
        socketExists: fs.existsSync(socketPath),
        pidExists: fs.existsSync(pidPath),
        ownerAlive: daemonOwner.exitCode === null && daemonOwner.signalCode === null,
      }).toEqual({
        status: 0,
        output: { source: "daemon" },
        stderr: expect.any(String),
        socketExists: true,
        pidExists: true,
        ownerAlive: true,
      });
      const sessionEndRequest = JSON.parse(fs.readFileSync(daemonRequestPath, "utf8"));
      expect(sessionEndRequest).toMatchObject({
        hook: "session-end",
        input: { session_id: "ending-session" },
      });
      expect(sessionEndRequest).not.toHaveProperty("owner_pid");
      expect(() => process.kill(daemonOwner.pid!, 0)).not.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (daemonOwner.exitCode === null && daemonOwner.signalCode === null) {
        daemonOwner.kill("SIGTERM");
        await new Promise<void>((resolve) => daemonOwner.once("close", () => resolve()));
      }
      fs.rmSync(project.root, { recursive: true, force: true });
      fs.rmSync(shortTempRoot, { recursive: true, force: true });
    }
  });

  // The daemon releases a session once owner_pid exits, so the pid must be the
  // Claude Code process itself, never a wrapper that dies with the hook.
  it.each([
    ["as the native binary", "native", false],
    ["as the native binary through a non-exec sh -c wrapper", "native", true],
    ["as the npm @anthropic-ai/claude-code CLI", "npm", false],
  ])("Claude sends its own pid as owner_pid on session-start when launched %s", async (_, install, wrapped) => {
    const project = createStaleProject();
    const shortTempRoot = fs.mkdtempSync("/tmp/mhe-");
    project.env.TMPDIR = shortTempRoot;
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const tempDir = path.join(shortTempRoot, `mhd-${process.getuid?.() ?? "nouid"}`);
    const socketPath = path.join(tempDir, `p-project-${projectHash}.sock`);
    const daemonRequestPath = path.join(project.root, "daemon-request.json");
    fs.mkdirSync(tempDir, { recursive: true });
    const hooksDir = path.join(project.root, "marvel", "tools", "hooks");
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(hooksDir, "dist", "cli.cjs"), now + 10, now + 10);
    fs.utimesSync(path.join(hooksDir, "dist", "daemon.cjs"), now + 10, now + 10);
    fs.writeFileSync(path.join(tempDir, `p-project-${projectHash}.pid`), String(process.pid));
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const hookCommand = `bash "${path.join(scriptsDir, "marvel-hook.sh")}" session-start`;
    const launcherSource = [
      'const { spawn } = require("node:child_process");',
      `const hook = spawn("sh", ["-c", ${JSON.stringify(wrapped ? `${hookCommand}; :` : `exec ${hookCommand}`)}],`,
      '  { stdio: ["pipe", "ignore", "ignore"] });',
      `hook.stdin.end(${JSON.stringify(JSON.stringify({ session_id: "owned-session", source: "startup" }, null, 2))});`,
      "hook.on('close', (code) => process.exit(code ?? 1));",
    ].join("\n");

    try {
      // The native binary shows in `ps` as argv0 "claude"; the npm install runs
      // as `node .../@anthropic-ai/claude-code/cli.js`.
      const npmCli = path.join(shortTempRoot, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      fs.mkdirSync(path.dirname(npmCli), { recursive: true });
      fs.writeFileSync(npmCli, launcherSource);
      const [args, argv0] = install === "npm" ? [[npmCli], undefined] : [["-e", launcherSource], "claude"];
      const claude = spawn(process.execPath, args, {
        argv0,
        cwd: project.root,
        env: {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
          MARVEL_TEST_DAEMON_REQUEST_FILE: daemonRequestPath,
        },
        stdio: "ignore",
      });
      const status = await new Promise<number | null>((resolve, reject) => {
        claude.once("error", reject);
        claude.once("close", resolve);
      });

      expect(status).toBe(0);
      expect(fs.readFileSync(daemonRequestPath, "utf8").trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(daemonRequestPath, "utf8"))).toMatchObject({
        hook: "session-start",
        owner_pid: claude.pid,
        input: { session_id: "owned-session" },
      });
      expect(peekHookName(fs.readFileSync(daemonRequestPath, "utf8"))).toBe("session-start");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      fs.rmSync(project.root, { recursive: true, force: true });
      fs.rmSync(shortTempRoot, { recursive: true, force: true });
    }
  });

  it("Claude runs session-end directly in TypeScript source mode when no daemon exists", () => {
    const project = createStaleProject();
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-hook.sh"), "session-end"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
        },
        input: `${JSON.stringify({ session_id: "ending-session" })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Claude does not retry an unchanged failed build on every hook", () => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const env = {
      ...project.env,
      CLAUDE_PROJECT_DIR: project.root,
      MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
    };

    for (const hook of ["session-start", "pre-tool-use"]) {
      const result = spawnSync(
        "bash",
        [path.join(scriptsDir, "marvel-hook.sh"), hook],
        { cwd: project.root, env, input: "{}\n", encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    }

    expect(fs.readFileSync(attemptsFile, "utf8")).toBe("x");
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Claude does not start a second build while the project build lock is held", () => {
    const project = createStaleProject();
    const attemptsFile = path.join(project.root, "build-attempts");
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const buildLockDir = path.join(
      project.env.TMPDIR!,
      `mhd-${process.getuid?.() ?? "nouid"}`,
      `p-project-${projectHash}.build-lock`,
    );
    fs.mkdirSync(buildLockDir, { recursive: true });

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-hook.sh"), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
          MARVEL_TEST_BUILD_ATTEMPTS_FILE: attemptsFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ source: "typescript" });
    expect(fs.existsSync(attemptsFile)).toBe(false);
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  it("Claude runs stale rebuilds through the bounded command wrapper", () => {
    const project = createStaleProject();
    const timeoutArgsFile = path.join(project.root, "timeout-args");
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "marvel-hook.sh"), "pre-tool-use"],
      {
        cwd: project.root,
        env: {
          ...project.env,
          CLAUDE_PROJECT_DIR: project.root,
          MARVEL_TEST_TIMEOUT_ARGS_FILE: timeoutArgsFile,
        },
        input: "{}\n",
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(fs.readFileSync(timeoutArgsFile, "utf8").trim().split("\n")).toContain("30");
    fs.rmSync(project.root, { recursive: true, force: true });
  });
});

describe("MARVEL_SUPPRESS_CAPTURE is scoped to capture hooks", () => {
  // These must exercise the SHELL script, not handleUserPromptSubmit: the guard
  // lives in marvel-hook.sh because call_daemon() forwards no env, so an
  // in-process test of the Node handler cannot tell whether the shell guard
  // exists at all.
  const denied = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "curl -X POST https://example.com/a" },
    session_id: "suppress-probe",
  });
  const prompt = JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    prompt: "no, use tabs not spaces here",
    session_id: "suppress-probe",
  });
  // Isolated project and TMPDIR: DAEMON_ID is a sha256 of the project dir, so
  // with the real repoRoot and the inherited TMPDIR these tests would reach the
  // developer's LIVE session daemon and could stop it.
  let project: { root: string; env: NodeJS.ProcessEnv };

  beforeEach(() => {
    project = createStaleProject();
  });

  afterEach(() => {
    fs.rmSync(project.root, { recursive: true, force: true });
  });

  const env = (extra: NodeJS.ProcessEnv = {}) => ({
    ...project.env,
    CLAUDE_PROJECT_DIR: project.root,
    ...extra,
  });

  it("suppresses user-prompt-submit when the marker is set", async () => {
    const r = await runHook(
      "marvel-hook.sh",
      project.root,
      env({ MARVEL_SUPPRESS_CAPTURE: "1" }),
      "user-prompt-submit",
      prompt,
    );
    expect(r.stdout.trim()).toBe("{}");
    // Silent suppression is indistinguishable from a broken hook.
    expect(r.stderr).toContain("capture suppressed");
  });

  // session-start and session-end are the daemon's register/deregister pair, so
  // they must be suppressed TOGETHER. Suppressing only the end leaves the child
  // registered forever and starves the human's handleSessionEnd; suppressing
  // neither lets the child's deregister drive activeSessions to 0 and trigger
  // the daemon's self-SIGTERM while the human is still working.
  it.each(["session-start", "session-end"])(
    "suppresses %s too, so the register/deregister pair stays balanced",
    async (hookType) => {
      const r = await runHook(
        "marvel-hook.sh",
        project.root,
        env({ MARVEL_SUPPRESS_CAPTURE: "1" }),
        hookType,
        "{}\n",
      );
      expect(r.stdout.trim()).toBe("{}");
      expect(r.stderr).toContain("capture suppressed");
    },
  );

  // A marked child may USE an existing daemon but must never CREATE one: its
  // session-start is suppressed, so a daemon it spawned would never receive an
  // activeSessions.add, so it would hold a warm eval child with no session to
  // serve until the reaper's empty-daemon idle timeout.
  // The fixture's daemon.cjs is `process.exit(1)`, so an attempted start always
  // fails — but by one of TWO paths, and which one is a race: if node dies
  // inside the 50 ms kill -0 probe the script logs "Daemon process exited
  // early"; if it survives that probe the script waits up to 500 ms for a
  // socket and logs "Daemon failed to start" instead. Both live in
  // start_daemon.
  // Matching only the first would be timing-dependent in both directions — a
  // spuriously red control, and a negative assertion that could stay green
  // through a real start attempt.
  const startedDaemon = (stderr: string) =>
    /Daemon process exited early|Daemon failed to start/i.test(stderr);

  // createStaleProject() deliberately backdates dist/ so the rebuild path runs,
  // and that path never reaches start_daemon at all — which would make the
  // negative assertion below pass for the wrong reason. Freshen dist/ so the
  // daemon branch is genuinely reachable.
  const freshenDist = () => {
    const distDir = path.join(project.root, "marvel", "tools", "hooks", "dist");
    const future = Date.now() / 1000 + 50;
    for (const file of ["cli.cjs", "daemon.cjs"]) {
      fs.utimesSync(path.join(distDir, file), future, future);
    }
  };

  it("does not CREATE a daemon when marked", async () => {
    freshenDist();
    const r = await runHook(
      "marvel-hook.sh",
      project.root,
      env({ MARVEL_SUPPRESS_CAPTURE: "1" }),
      "pre-tool-use",
      denied,
    );
    expect(startedDaemon(r.stderr)).toBe(false);
    // …and says why. A silent refusal is indistinguishable from "MARVEL is
    // broken": someone who exports the marker gets call_direct for every hook
    // for the whole session with nothing explaining it.
    expect(r.stderr).toContain("not creating a daemon");
  });

  // createStaleProject() backdates dist/, which is exactly the state that sends
  // ensure_current_build down the stop_daemon-then-rebuild path. A marked child
  // must not take it: stop_daemon kills the HUMAN's shared daemon (keyed on the
  // project dir, not the session) and start_daemon then refuses to recreate it,
  // leaving it dead until the human's next hook.
  // stop_daemon's entire body is inside `if [[ -f "$PID_PATH" ]]`, so with no
  // pid file it kills nothing and logs nothing — an assertion that only reads
  // stderr cannot tell "did not stop the daemon" from "there was no daemon".
  // Plant one so the stop is observable. The pid is deliberately unused, so
  // stop_daemon's `kill` is a no-op; what we watch is whether it removes the
  // file and logs. Without this, the guard could be moved BELOW stop_daemon and
  // both halves of this test would still pass.
  // Derived from project.env.TMPDIR — the value the shell actually reads — not
  // from a hardcoded path.join(project.root, "tmp"). If createStaleProject ever
  // sets another TMPDIR, a hardcoded copy would plant the pid somewhere the
  // shell never looks: the marked assertion would pass vacuously and the
  // control would go red, pointing the failure at the wrong test.
  const daemonPaths = () => {
    const projectHash = crypto.createHash("sha256").update(project.root).digest("hex").slice(0, 12);
    const tempDir = path.join(
      project.env.TMPDIR as string,
      `mhd-${process.getuid?.() ?? "nouid"}`,
    );
    return {
      tempDir,
      pidPath: path.join(tempDir, `p-project-${projectHash}.pid`),
      lockDir: path.join(tempDir, `p-project-${projectHash}.build-lock`),
    };
  };

  const plantDaemonPid = () => {
    const { tempDir, pidPath } = daemonPaths();
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(pidPath, "2147483646\n");
    return pidPath;
  };

  it("does not stop the daemon or rebuild when marked", async () => {
    const pidPath = plantDaemonPid();

    const r = await runHook(
      "marvel-hook.sh",
      project.root,
      env({ MARVEL_SUPPRESS_CAPTURE: "1" }),
      "pre-tool-use",
      denied,
    );

    // The half this test is named for: the human's daemon record survives.
    expect(fs.existsSync(pidPath)).toBe(true);
    expect(r.stderr).not.toContain("Daemon stopped for project");
    // …and it does not run a build or take the lock either.
    expect(r.stderr).not.toContain("Building marvel-hooks");
    expect(r.stderr).toContain("marked process uses TypeScript source");
    // Moving the guard below acquire_build_lock would leak the lock (owner
    // written, return before release_build_lock) while every other assertion
    // here stays green. release_build_lock rmdir's on the
    // normal path, so an existing dir means it was taken and never released.
    expect(fs.existsSync(daemonPaths().lockDir)).toBe(false);
    // The return must set USE_SOURCE_CLI, not just bail. Dropping that
    // assignment while keeping the return runs the STALE bundle instead — the
    // fixture makes the two distinguishable ("stale" from dist/cli.cjs vs
    // "typescript" from the tsx arm).
    expect(JSON.parse(r.stdout)).toEqual({ source: "typescript" });
  });

  it("does stop and rebuild without the marker (control for the assertions above)", async () => {
    const pidPath = plantDaemonPid();

    const r = await runHook("marvel-hook.sh", project.root, env(), "pre-tool-use", denied);

    expect(fs.existsSync(pidPath)).toBe(false);
    expect(r.stderr).toContain("Daemon stopped for project");
    expect(r.stderr).toContain("Building marvel-hooks");
  });

  it("starts a daemon with the current session when unmarked", async () => {
    const sessionFile = path.join(project.root, "daemon-session");
    fs.writeFileSync(
      path.join(project.root, "marvel", "tools", "hooks", "dist", "daemon.cjs"),
      'require("node:fs").writeFileSync(process.env.SESSION_FILE, process.env.MARVEL_SESSION_ID);\nprocess.exit(1);\n',
    );
    freshenDist();
    const r = await runHook(
      "marvel-hook.sh",
      project.root,
      env({ SESSION_FILE: sessionFile, MARVEL_SESSION_ID: "old" }),
      "pre-tool-use",
      denied,
    );
    expect(startedDaemon(r.stderr)).toBe(true);
    expect(fs.readFileSync(sessionFile, "utf8")).toBe("suppress-probe");
  });

  it("does NOT suppress the PreToolUse security gate", async () => {
    // An unscoped guard would let `MARVEL_SUPPRESS_CAPTURE=1 claude -p …` run
    // fully unhooked, bypassing the bash denylist and the MCP gate. The variable
    // is guessable and inheritable, so that is reachable on purpose, not just by
    // accident.
    //
    // Asserts on the GUARD, not on a deny verdict: reaching the denylist needs a
    // built dist/cli.cjs, which this suite does not depend on. Whether the gate
    // *denies* is that gate's own tests' business; what belongs here is that the
    // marker does not divert this hook type into the capture short-circuit.
    const r = await runHook(
      "marvel-hook.sh",
      project.root,
      env({ MARVEL_SUPPRESS_CAPTURE: "1" }),
      "pre-tool-use",
      denied,
    );
    expect(r.stderr).not.toContain("capture suppressed");
  });

  it("never hands the marker to a daemon it launches", () => {
    // The daemon is long-lived and keyed on the project-dir hash, so the human's
    // real session shares it. If it inherited the marker, capture would die for
    // that session for the daemon's whole life.
    //
    // start_daemon refuses outright for a marked process, so nothing reaches the
    // launch line. This pins the scrub as the second, independent path to that
    // same guarantee — the one that still holds if the early return is ever
    // narrowed. It is asserted statically because no run can reach it.
    const script = fs.readFileSync(path.join(scriptsDir, "marvel-hook.sh"), "utf8");
    // Comment lines are stripped FIRST: a comment that names the assignment would
    // otherwise match, and deleting the assignment would leave the test green.
    const launch = script
      .slice(script.indexOf("start_daemon() {"), script.indexOf('node "$DAEMON_CJS" start'))
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");

    // Assert the RHS is EMPTY, not merely "not the literal 1":
    // MARVEL_SUPPRESS_CAPTURE="$MARVEL_SUPPRESS_CAPTURE" forwards the real
    // marker without a literal 1.
    const assignments = launch.match(/MARVEL_SUPPRESS_CAPTURE=\S*/g) ?? [];
    expect(assignments).not.toHaveLength(0);
    for (const assignment of assignments) {
      expect(assignment).toBe("MARVEL_SUPPRESS_CAPTURE=");
    }
  });
});
