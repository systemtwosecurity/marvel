/**
 * Behavior tests for scripts/agent-worktree.sh — the WorktreeCreate /
 * WorktreeRemove handler that marvel-hook.sh delegates to.
 *
 * Two populations:
 *  - FALLBACK (no managed worktree layout): what a normal clone / CI hits. The
 *    load-bearing assertion is that the hook echoes a REAL worktree directory,
 *    never the literal `{}` that Claude Code would treat as a bogus path and
 *    abort on.
 *  - DELEGATE (a managed layout present): creation is routed to the script
 *    that `worktreeScripts.create` of marvel/repo.json names.
 */
import { spawnSync, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

// A developer's mise can shim `git` and `bash`. A shim reads the .mise.toml in
// its working directory, so the spec's own `git add` fails in a temp repo whose
// .mise.toml is untrusted, and a fake `git` that execs the shim recurses, since
// the shim falls back to the first `git` on PATH. Every child
// takes this env explicitly: Jest's process.env is a copy, so a child spawned without `env` would still inherit the real PATH.
const MISE_SHIMS_DIR = path.join(process.env.MISE_DATA_DIR ?? path.join(homedir(), ".local/share/mise"), "shims");
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir !== MISE_SHIMS_DIR)
    .join(path.delimiter),
};

// Resolve symlinks (macOS /var -> /private/var) up front so paths the script
// echoes match what `git worktree list` reports.
const mkTempRepo = (prefix: string): string =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

// These tests shell out to real `git` (init/clone/worktree add) — generous
// timeout so they don't flake on the default 5s under heavy parallel load.
jest.setTimeout(30_000);

const SOURCE = path.resolve(__dirname, "../../scripts/agent-worktree.sh");

/** A copy of the hook in a checkout of its own, so `marvel/repo.json` there says what the case needs. */
function engineWith(settings: object): string {
  const checkout = mkTempRepo("agent-wt-engine-");
  const script = path.join(checkout, "marvel", "tools", "hooks", "scripts", "agent-worktree.sh");
  mkdirSync(path.dirname(script), { recursive: true });
  copyFileSync(SOURCE, script);
  writeFileSync(path.join(checkout, "marvel", "repo.json"), JSON.stringify(settings));
  return script;
}

const SCRIPT = engineWith({
  baseBranch: "main",
  worktreeScripts: { install: null, create: "setup/create.sh", remove: "setup/remove.sh" },
});
afterAll(() => rmSync(checkoutOf(SCRIPT), { recursive: true, force: true }));

function checkoutOf(script: string): string {
  return path.resolve(path.dirname(script), "../../../..");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", env: ENV }).trim();
}

/** Run the hook — never throws; returns stdout, stderr, and exit status. */
function runHook(
  action: "create" | "remove",
  input: Record<string, unknown>,
  repo: string,
): { stdout: string; stderr: string; status: number } {
  const r = spawnSync("bash", [SCRIPT, action], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    env: { ...ENV, CLAUDE_PROJECT_DIR: repo },
  });
  return {
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
    status: r.status ?? 1,
  };
}

// ── Fallback (no managed layout) ────────────────────────────────────────────────
describe("agent-worktree.sh — fallback (no managed layout)", () => {
  let repo: string;

  beforeEach(() => {
    // A plain git repo in the temp dir — no sibling `worktrees/` dir, so the
    // script takes the .claude/worktrees fallback rather than delegating.
    repo = mkTempRepo("agent-wt-fb-");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "commit", "--allow-empty", "-m", "init");
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("create echoes a real linked worktree, never `{}`", () => {
    const { stdout, status } = runHook("create", { name: "agent-abc123" }, repo);

    expect(status).toBe(0);
    expect(stdout).not.toContain("{}");
    expect(stdout).toBe(path.join(repo, ".claude/worktrees/agent-abc123"));
    expect(existsSync(stdout)).toBe(true);
    // It is a real linked worktree (git bookkeeping present) on the branch.
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${stdout}`);
    expect(git(stdout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent-abc123");
  });

  it("create is idempotent — re-running returns the same existing worktree", () => {
    const first = runHook("create", { name: "agent-dup" }, repo);
    const second = runHook("create", { name: "agent-dup" }, repo);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(existsSync(second.stdout)).toBe(true);
  });

  it("create adopts an EXISTING local branch rather than cutting a new one", () => {
    git(repo, "branch", "agent-existing");
    const { stdout, status } = runHook("create", { name: "agent-existing" }, repo);
    expect(status).toBe(0);
    expect(git(stdout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent-existing");
  });

  it("create with no name fails, prints the guard message, and no path", () => {
    const { stdout, stderr, status } = runHook("create", { name: "" }, repo);
    expect(status).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("received no name");
  });

  it("create rejects a name starting with `-` (git flag injection)", () => {
    const { stdout, stderr, status } = runHook("create", { name: "-b" }, repo);
    expect(status).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("refusing worktree name starting with '-'");
  });

  it("create refuses to adopt a stale non-worktree dir at the target path", () => {
    // Simulate a partial prior failure that left a plain directory behind.
    const dest = path.join(repo, ".claude/worktrees/agent-stale");
    execFileSync("mkdir", ["-p", path.join(dest, "sub")]);
    const { stdout, stderr, status } = runHook("create", { name: "agent-stale" }, repo);
    expect(status).not.toBe(0); // must NOT silently return a non-worktree path
    expect(stdout).toBe("");
    expect(stderr).toContain("is not a linked worktree");
  });

  it("remove deletes the worktree AND prunes git's bookkeeping", () => {
    const { stdout: wtPath } = runHook("create", { name: "agent-rm" }, repo);
    expect(existsSync(wtPath)).toBe(true);

    const { status } = runHook("remove", { worktree_path: wtPath }, repo);
    expect(status).toBe(0);
    expect(existsSync(wtPath)).toBe(false);
    // Not just the directory — the linked-worktree metadata is gone too.
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(wtPath);
  });

  it("remove refuses any path outside .claude/worktrees (incl. the main checkout)", () => {
    const { stderr, status } = runHook("remove", { worktree_path: repo }, repo);
    expect(status).toBe(0); // non-blocking
    expect(stderr).toContain("refusing to remove path outside .claude/worktrees");
    expect(existsSync(path.join(repo, ".git"))).toBe(true);
  });

  it("remove keeps a worktree that has uncommitted changes", () => {
    const { stdout: wtPath } = runHook("create", { name: "agent-dirty" }, repo);
    writeFileSync(path.join(wtPath, "dirty.txt"), "hi");

    const { stderr, status } = runHook("remove", { worktree_path: wtPath }, repo);
    expect(status).toBe(0);
    expect(stderr).toContain("keeping worktree with uncommitted changes");
    expect(existsSync(wtPath)).toBe(true); // preserved because dirty
  });

  it.each([true, false])("runs the install script marvel/repo.json names in the new worktree, when it exists: %p", (exists) => {
    const script = engineWith({ worktreeScripts: { install: "setup/install.sh", installFlag: "--quick" } });
    const calls = path.join(repo, "install-calls.log");
    if (exists) {
      const install = path.join(checkoutOf(script), "setup", "install.sh");
      mkdirSync(path.dirname(install));
      writeFileSync(install, `#!/usr/bin/env bash\necho "$*" >> "${calls}"\n`);
      chmodSync(install, 0o755);
    }

    const r = spawnSync("bash", [script, "create"], {
      input: JSON.stringify({ name: "agent-install" }),
      encoding: "utf-8",
      env: { ...ENV, CLAUDE_PROJECT_DIR: repo },
    });

    expect(r.status).toBe(0);
    if (exists) expect(readFileSync(calls, "utf-8")).toBe(`--quick ${r.stdout.trim()}\n`);
    else expect(r.stderr).toContain("setup/install.sh not found; skipping install");
    rmSync(checkoutOf(script), { recursive: true, force: true });
  });

  it("reads the script and its flag from worktreeScripts alone, and drops a flag that is not one", () => {
    const script = engineWith({
      packs: { categoryAlias: { install: "setup", installFlag: "--other" } },
      worktreeScripts: { install: "setup/install.sh", installFlag: "/tmp/other" },
    });
    const calls = path.join(repo, "install-calls.log");
    const install = path.join(checkoutOf(script), "setup", "install.sh");
    mkdirSync(path.dirname(install));
    writeFileSync(install, `#!/usr/bin/env bash\necho "$*" >> "${calls}"\n`);
    chmodSync(install, 0o755);

    const r = spawnSync("bash", [script, "create"], {
      input: JSON.stringify({ name: "agent-scoped" }),
      encoding: "utf-8",
      env: { ...ENV, CLAUDE_PROJECT_DIR: repo },
    });

    expect(readFileSync(calls, "utf-8")).toBe(`${r.stdout.trim()}\n`);
    expect(r.stderr).toContain("refusing worktreeScripts.installFlag '/tmp/other'");
    rmSync(checkoutOf(script), { recursive: true, force: true });
  });

  it.each(["../outside.sh", "setup/../../outside.sh", "/tmp/outside.sh"])("runs no script outside the repository: %s", (install) => {
    const script = engineWith({ worktreeScripts: { install } });
    const calls = path.join(repo, "outside-calls.log");
    const outside = path.resolve(checkoutOf(script), "..", "outside.sh");
    writeFileSync(outside, `#!/usr/bin/env bash\necho ran >> "${calls}"\n`);
    chmodSync(outside, 0o755);

    const r = spawnSync("bash", [script, "create"], {
      input: JSON.stringify({ name: "agent-outside" }),
      encoding: "utf-8",
      env: { ...ENV, CLAUDE_PROJECT_DIR: repo },
    });

    rmSync(outside);
    rmSync(checkoutOf(script), { recursive: true, force: true });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`refusing worktreeScripts.install '${install}'`);
    expect(existsSync(calls)).toBe(false);
  });

  it("installs nothing and says nothing when marvel/repo.json names no script", () => {
    const { stderr, status } = runHook("create", { name: "agent-plain" }, repo);

    expect(status).toBe(0);
    expect(stderr).not.toContain("install");
  });

  describe("with an origin remote", () => {
    let clone: string;

    beforeEach(() => {
      const origin = path.join(repo, "origin.git");
      execFileSync("git", ["clone", "-q", "--bare", repo, origin]);
      execFileSync("git", ["-C", origin, "branch", "agent-remote"]);
      clone = path.join(repo, "clone");
      execFileSync("git", ["clone", "-q", origin, clone]);
    });

    // An upstream is a write to the shared .git/config, and concurrent hooks
    // fail on its lock, so the new-branch path must not write one.
    it("cuts a new branch from the base branch marvel/repo.json names, when origin has it", () => {
      const script = engineWith({ baseBranch: "agent-remote" });
      git(repo, "commit", "--allow-empty", "-m", "only on agent-remote");
      git(repo, "push", "-q", path.join(repo, "origin.git"), "HEAD:agent-remote");
      git(clone, "fetch", "-q");

      const r = spawnSync("bash", [script, "create"], {
        input: JSON.stringify({ name: "agent-base" }),
        encoding: "utf-8",
        env: { ...ENV, CLAUDE_PROJECT_DIR: clone },
      });

      expect(r.status).toBe(0);
      expect(git(r.stdout.trim(), "rev-parse", "HEAD")).toBe(git(clone, "rev-parse", "origin/agent-remote"));
      expect(git(clone, "rev-parse", "origin/agent-remote")).not.toBe(git(clone, "rev-parse", "origin/main"));
      rmSync(checkoutOf(script), { recursive: true, force: true });
    });

    it("cuts a new branch from origin/main without an upstream", () => {
      const { stdout, status } = runHook("create", { name: "agent-fresh" }, clone);
      expect(status).toBe(0);
      expect(git(stdout, "rev-parse", "HEAD")).toBe(git(clone, "rev-parse", "origin/main"));
      expect(spawnSync("git", ["-C", clone, "config", "--get", "branch.agent-fresh.merge"]).status).toBe(1);
    });

    it("retries when a concurrent hook makes the first git worktree add fail", () => {
      // The real race leaves the new branch behind with no worktree, so the
      // fake does the same: it creates the branch, then fails like git does.
      const realGit = execFileSync("which", ["git"], { encoding: "utf-8", env: ENV }).trim();
      const fakeBin = path.join(repo, ".fakebin");
      mkdirSync(fakeBin);
      const failedOnce = path.join(repo, "failed-once");
      writeFileSync(
        path.join(fakeBin, "git"),
        [
          "#!/usr/bin/env bash",
          `if [[ " $* " == *" worktree add "* && ! -e "${failedOnce}" ]]; then`,
          `  touch "${failedOnce}"`,
          `  "${realGit}" -C "${clone}" branch agent-retry origin/main`,
          `  echo "error: could not lock config file .git/config: File exists" >&2`,
          "  exit 255",
          "fi",
          `exec "${realGit}" "$@"`,
        ].join("\n") + "\n",
      );
      chmodSync(path.join(fakeBin, "git"), 0o755);

      const r = spawnSync("bash", [SCRIPT, "create"], {
        input: JSON.stringify({ name: "agent-retry" }),
        encoding: "utf-8",
        env: {
          ...ENV,
          CLAUDE_PROJECT_DIR: clone,
          MISE_DATA_DIR: "/nonexistent",
          PATH: `${fakeBin}:${ENV.PATH}`,
        },
      });

      expect(r.status).toBe(0);
      expect((r.stdout ?? "").trim()).toBe(path.join(clone, ".claude/worktrees/agent-retry"));
      expect(r.stderr).toContain("could not lock config file .git/config");
      expect(r.stderr).toContain("git worktree add failed (attempt 1 of 5)");
    });

    it("tracks the remote branch when the name matches one on origin", () => {
      const { stdout, status } = runHook("create", { name: "agent-remote" }, clone);
      expect(status).toBe(0);
      expect(git(stdout, "rev-parse", "--abbrev-ref", "agent-remote@{upstream}")).toBe("origin/agent-remote");
    });
  });

});

// ── Delegate (managed layout present)─────────────────────────────────
describe("agent-worktree.sh — delegate (managed layout present)", () => {
  let mgmt: string;
  let worktreeCwd: string;
  let createRecord: string;

  let removeRecord: string;

  beforeEach(() => {
    // Replicate the layout: a bare repo + a sibling `worktrees/` dir + BOTH
    // setup/{create,remove}.sh, all under one management root.
    mgmt = mkTempRepo("agent-wt-mgmt-");
    const seed = path.join(mgmt, "seed");
    const bare = path.join(mgmt, "repo.git");
    git(mgmt, "init", "-q", seed);
    git(seed, "config", "user.email", "test@example.com");
    git(seed, "config", "user.name", "Test");
    git(seed, "commit", "--allow-empty", "-m", "init");
    git(seed, "branch", "-M", "main");
    execFileSync("git", ["clone", "-q", "--bare", seed, bare]);
    execFileSync("git", ["-C", bare, "worktree", "add", "-q", path.join(mgmt, "worktrees/main"), "main"]);
    worktreeCwd = path.join(mgmt, "worktrees/main");

    createRecord = path.join(mgmt, "delegate-create-stdin");
    removeRecord = path.join(mgmt, "delegate-remove-stdin");
    const setup = path.join(mgmt, "setup");
    mkdirSync(setup);

    // Create delegate: record stdin, then create a REAL worktree (like a real
    // one) and echo its path — the handler now validates the delegate's
    // output is a genuine linked worktree.
    const createStub = path.join(setup, "create.sh");
    writeFileSync(
      createStub,
      [
        `#!/usr/bin/env bash`,
        `cat > "${createRecord}"`,
        `name=$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "${createRecord}")`,
        `base="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"`,
        `dest="$base/worktrees/$name"`,
        `git -C "$base/repo.git" worktree add "$dest" -b "$name" main >/dev/null 2>&1`,
        `echo "$dest"`,
      ].join("\n") + "\n",
    );
    chmodSync(createStub, 0o755);

    // Remove delegate: record the stdin it received. Both hooks must be
    // executable for the handler to enter delegate mode (create+remove symmetry).
    const removeStub = path.join(setup, "remove.sh");
    writeFileSync(removeStub, `#!/usr/bin/env bash\ncat > "${removeRecord}"\n`);
    chmodSync(removeStub, 0o755);
  });

  afterEach(() => rmSync(mgmt, { recursive: true, force: true }));

  it("create delegates to the create script, forwards stdin, and returns a real worktree", () => {
    const { stdout, status } = runHook("create", { name: "agent-xyz" }, worktreeCwd);
    expect(status).toBe(0);
    const expected = path.join(mgmt, "worktrees/agent-xyz");
    expect(stdout).toBe(expected); // the delegate's worktree, not the fallback
    expect(existsSync(path.join(expected, ".git"))).toBe(true); // a real linked worktree
    // The stub actually received the JSON on stdin.
    expect(JSON.parse(readFileSync(createRecord, "utf-8"))).toMatchObject({ name: "agent-xyz" });
  });

  it("remove delegates to the remove script", () => {
    const target = path.join(mgmt, "worktrees/agent-anything");
    const { status } = runHook("remove", { worktree_path: target }, worktreeCwd);
    expect(status).toBe(0);
    expect(JSON.parse(readFileSync(removeRecord, "utf-8"))).toMatchObject({ worktree_path: target });
  });

  it("does NOT delegate when the script exists but the `worktrees/` dir does not", () => {
    // A plain clone that coincidentally ships setup/create.sh but
    // has no sibling worktrees/ dir must fall back, not misdelegate.
    const clone = mkTempRepo("agent-wt-clone-");
    git(clone, "init", "-b", "main");
    git(clone, "config", "user.email", "test@example.com");
    git(clone, "config", "user.name", "Test");
    git(clone, "commit", "--allow-empty", "-m", "init");
    mkdirSync(path.join(clone, "setup"));
    const stub = path.join(clone, "setup/create.sh");
    writeFileSync(stub, `#!/usr/bin/env bash\necho "DELEGATED-SHOULD-NOT-HAPPEN"\n`);
    chmodSync(stub, 0o755);

    const { stdout, status } = runHook("create", { name: "agent-q" }, clone);
    expect(status).toBe(0);
    expect(stdout).toBe(path.join(clone, ".claude/worktrees/agent-q")); // fell back
    expect(stdout).not.toContain("DELEGATED");
    rmSync(clone, { recursive: true, force: true });
  });
});
