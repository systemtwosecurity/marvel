/**
 * Path Utilities
 *
 * Helpers for finding MARVEL directories.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AsyncLocalStorage } from "async_hooks";
import { engineMarvelDir } from "../repo/engine-dir";


/**
 * Get the MARVEL security directory path.
 * Always returns a path (may not exist on disk yet).
 * Used by external-rules, security-llm, agent-evaluator, promote.
 */
export function getSecurityDir(): string {
  const marvelRoot = findMarvelRoot();
  if (marvelRoot) {
    return path.join(marvelRoot, "security");
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return path.join(projectDir, "marvel", "security");
}

/**
 * The security directory of the checkout the engine belongs to. Settings that loosen or tune the gate, and the token,
 * are read and written here and never in the directory a command runs in, which may be anyone's repository.
 */
export function getEngineSecurityDir(): string {
  const marvelDir = engineMarvelDir();
  return marvelDir === null ? getSecurityDir() : path.join(marvelDir, "security");
}

/**
 * Find the MARVEL security directory if it exists on disk.
 */
export function findSecurityDir(): string | null {
  const dir = getSecurityDir();
  return fs.existsSync(dir) ? dir : null;
}

/**
 * Get the secure per-user temp directory for daemon files.
 * Uses `$TMPDIR` on macOS (per-user `/var/folders/.../T/`), falls back to `/tmp`.
 * Short `mhd-{uid}` prefix keeps socket paths under macOS's 104-byte sun_path limit.
 * Directory is created with mode 0o700 if it doesn't exist.
 */
export function getTempDir(): string {
  const uid = process.getuid?.() ?? "nouid";
  const dir = path.join(os.tmpdir(), `mhd-${uid}`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort
    }
  }
  return dir;
}

/**
 * Per-hook-invocation hints stored in AsyncLocalStorage.
 *
 * The daemon shares a single Node process across concurrent hook
 * invocations. Storing per-request hints (cwd, session_id) as
 * module-level globals or process.env mutations leads to a second request
 * clobbering the first while the first is still awaiting downstream work.
 *
 * AsyncLocalStorage binds the hint to the current async context. Each
 * request's `runWithRequestHints(...)` frame propagates through every
 * `await` boundary inside it; concurrent frames don't see each other's
 * data.
 *
 * Module-level fallbacks (`setCwdHint`, `setSessionIdHint`) remain for
 * one-shot CLI invocations outside any async frame. The async store
 * always wins.
 */
export interface RequestHints {
  runtime?: 'claude' | 'codex';
  cwd?: string;
  sessionId?: string;
  /** Set when a subagent made the request; absent for the main session. */
  agentId?: string;
  agentType?: string;
  hook?: string;
  requestId?: string;
  toolName?: string;
  toolUseId?: string;
  permissionMode?: string;
  /** 'daemon' or 'cli': how often hooks fall back to the CLI is a health signal. */
  via?: 'daemon' | 'cli';
}
const requestHintsStore = new AsyncLocalStorage<RequestHints>();
let fallbackCwdHint: string | undefined;
let fallbackSessionIdHint: string | undefined;

export function setCwdHint(hint: string | undefined): void {
  fallbackCwdHint = hint;
}

export function getCwdHint(): string | undefined {
  const store = requestHintsStore.getStore();
  if (store) return store.cwd;
  return fallbackCwdHint;
}

/**
 * One-shot fallback session-id hint, used by CLI subprocesses outside
 * the daemon's async-store frame. Concurrent daemon requests should NOT
 * use this; they should bind via runWithRequestHints.
 */
export function setSessionIdHint(hint: string | undefined): void {
  fallbackSessionIdHint = hint;
}

export function getSessionIdHint(): string | undefined {
  const store = requestHintsStore.getStore();
  if (store && (store.sessionId || store.via === 'daemon')) return store.sessionId;
  if (fallbackSessionIdHint) return fallbackSessionIdHint;
  // Last fallback: runtime-owned session identity. Claude's daemon exports
  // CLAUDE_SESSION_ID; Codex exposes the stable task ID directly.
  return process.env.CLAUDE_SESSION_ID ?? process.env.CODEX_THREAD_ID;
}

/** Every hint bound to this request, or the one-shot CLI fallbacks outside a request. */
export function getRequestHints(): RequestHints {
  return requestHintsStore.getStore() ?? { cwd: fallbackCwdHint, sessionId: fallbackSessionIdHint };
}

/**
 * Run `fn` with the given hints bound to the current async context.
 * Concurrent invocations get their own store — no cross-request leakage
 * even when the daemon awaits multiple handlers simultaneously.
 */
export function runWithRequestHints<T>(hints: RequestHints, fn: () => T): T {
  return requestHintsStore.run({ ...hints }, fn);
}

/**
 * Backward-compat alias: callers that only need to set cwd can keep
 * using runWithCwdHint. Internally just wraps runWithRequestHints.
 */
export function runWithCwdHint<T>(hint: string | undefined, fn: () => T): T {
  return requestHintsStore.run({ cwd: hint }, fn);
}

/**
 * Find the MARVEL root directory by walking up from cwd.
 */
export function findMarvelRoot(): string | null {
  // Check environment variable first
  const envRoot = process.env.MARVEL_ROOT;
  if (envRoot && fs.existsSync(path.join(envRoot, "packs"))) {
    return envRoot;
  }

  // Walk up from input.cwd (set per-hook), then CLAUDE_PROJECT_DIR, then cwd.
  let current = getCwdHint() || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = path.parse(current).root;

  while (current !== root) {
    const marvelPath = path.join(current, "marvel");
    if (fs.existsSync(path.join(marvelPath, "packs"))) {
      return marvelPath;
    }
    current = path.dirname(current);
  }

  return null;
}

/**
 * Get the path to the user-local MARVEL config file.
 * Lives in marvel/security/local.json (gitignored) to avoid
 * Claude Code schema validation on .claude/settings.local.json.
 */
export function getLocalConfigPath(): string {
  return path.join(getEngineSecurityDir(), "local.json");
}

/**
 * Load and parse the user-local MARVEL config.
 * Returns null if file missing or parse error.
 */
export function loadLocalConfig(): Record<string, unknown> | null {
  const configPath = getLocalConfigPath();
  try {
    if (!fs.existsSync(configPath)) return null;
    return JSON.parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Can't use logger here (circular dep), so warn directly
    console.warn(`[marvel] Failed to parse ${configPath}: ${message}`);
    return null;
  }
}

/**
 * Find the current run directory.
 *
 * When `sessionId` is supplied, returns only a run proven to belong to that
 * session. Sessionless callers retain the legacy env/latest-run resolution.
 */
export function findRunDir(sessionId?: string): string | null {
  if (sessionId) return findSessionRunDir(sessionId);

  const envDir = process.env.MARVEL_RUN_DIR;
  if (envDir && fs.existsSync(envDir)) {
    return envDir;
  }

  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) {
    return null;
  }

  const runsDir = path.join(marvelRoot, "runs");
  if (!fs.existsSync(runsDir)) {
    return null;
  }

  // Run IDs use branch-safe names (not always "run_" prefix), so a run is recognised by its run.json.
  const runDirs: string[] = [];
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue; // skip .cache and friends
    const runDir = path.join(runsDir, entry.name);
    if (fs.existsSync(path.join(runDir, "run.json"))) runDirs.push(runDir);
  }

  return latestStartedRun(runDirs);
}

/**
 * The run with the latest `startedAt` in its run.json. A run.json that parses without a valid
 * `startedAt` ranks last, one that does not parse ranks by its mtime, and ties go to the greater
 * directory name so the pick is deterministic.
 *
 * Not the run.json mtime: hooks rewrite run.json throughout a session (counters, then `endedAt` at
 * session end), so a run that ends after a newer one starts would otherwise look like the newest.
 */
export function latestStartedRun(runDirs: string[]): string | null {
  const ranked = runDirs.map((runDir) => ({ runDir, startedAtMs: readRunStartedAtMs(runDir) }));
  ranked.sort((a, b) => {
    if (a.startedAtMs !== b.startedAtMs) return a.startedAtMs > b.startedAtMs ? -1 : 1;
    return a.runDir < b.runDir ? 1 : -1;
  });
  return ranked[0]?.runDir ?? null;
}

function readRunStartedAtMs(runDir: string): number {
  const runJson = path.join(runDir, "run.json");
  let runState: { startedAt?: unknown } | null;
  try {
    runState = JSON.parse(fs.readFileSync(runJson, "utf8")) as { startedAt?: unknown } | null;
  } catch {
    // Hooks rewrite run.json in place with writeFileSync, so a reader can catch it empty or cut
    // off mid-write. That run is live, and its mtime (about now) keeps it at the top.
    try {
      return fs.statSync(runJson).mtimeMs;
    } catch {
      return Number.NEGATIVE_INFINITY;
    }
  }
  const startedAt = runState?.startedAt;
  const startedAtMs = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
  return Number.isFinite(startedAtMs) ? startedAtMs : Number.NEGATIVE_INFINITY;
}

function readRunOwner(runDir: string): string | null {
  try {
    const runState = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")) as {
      sessionId?: unknown;
    };
    return typeof runState.sessionId === "string" ? runState.sessionId : null;
  } catch {
    return null;
  }
}

function runDirBelongsToSession(runDir: string, sessionId: string): boolean {
  return readRunOwner(runDir) === sessionId;
}

/** Resolve only a run proven to belong to `sessionId`. */
function findSessionRunDir(sessionId: string): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- resolve-context imports this module, so a top-level import would be circular
    const { recallRunDir } = require("./resolve-context") as typeof import("./resolve-context");
    const cached = recallRunDir(sessionId);
    if (cached && runDirBelongsToSession(cached, sessionId)) return cached;
  } catch {
    /* resolve-context failed to load — fall through */
  }

  const envDir = process.env.MARVEL_RUN_DIR;
  if (envDir && runDirBelongsToSession(envDir, sessionId)) return envDir;

  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) return null;

  const runsDir = path.join(marvelRoot, "runs");
  if (!fs.existsSync(runsDir)) return null;

  const matches: string[] = [];
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const runDir = path.join(runsDir, entry.name);
    try {
      if (runDirBelongsToSession(runDir, sessionId)) matches.push(runDir);
    } catch {
      /* skip malformed or concurrently removed runs */
    }
  }
  return latestStartedRun(matches);
}
