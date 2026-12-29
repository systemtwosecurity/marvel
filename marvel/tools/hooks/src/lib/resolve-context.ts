/**
 * `resolveContext(input)` — single resolution path for hook handlers.
 *
 * Hooks today reach for `CLAUDE_PROJECT_DIR ?? process.cwd()` ad-hoc, which
 * breaks when the user `cd`s mid-session: the hook runs in a child shell
 * inheriting the post-`cd` cwd, and env-vars set by previous hook invocations
 * (e.g. MARVEL_RUN_DIR) don't propagate.
 *
 * This helper centralizes the resolution. Order:
 *
 *   1. `input.cwd` — Claude Code 2.1+ pipes the project root in every hook
 *      payload regardless of the user's shell cwd. Most reliable signal.
 *   2. `CLAUDE_PROJECT_DIR` env — set by Claude Code at session start.
 *   3. Walk up from `process.cwd()` looking for `marvel/packs/`.
 *   4. `process.cwd()` — last-resort.
 *
 * For the run dir: prefer in-process daemon state if present, else env, else
 * walk `marvel/runs/` for the most-recently-modified `run.json`.
 *
 * The resolver is intentionally synchronous and side-effect-free so callers
 * can use it from any hook handler.
 */

import * as fs from "fs";
import * as path from "path";
import { findRunDir, runWithCwdHint } from "./paths";

/**
 * Loose duck-typed input shape: anything carrying `cwd` and/or `session_id`
 * is fine. Avoids tight-coupling to `HookInputBase` so the resolver can be
 * fed sdk-types from any of the hook input subtypes.
 */
interface ResolveInput {
  cwd?: string;
  session_id?: string;
}

export interface MarvelContext {
  /** Repo / project root (parent of `marvel/`). */
  repoRoot: string;
  /** Absolute path of `<repoRoot>/marvel`. May not exist on disk. */
  marvelRoot: string;
  /** Most-recent run dir if we can find one, else null. */
  runDir: string | null;
  /** Source of `repoRoot`, useful for telemetry / debug. */
  source: "input.cwd" | "env" | "walk-up" | "process.cwd";
}

function existsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Walk up from `start` until a `marvel/packs/` dir is found.
 * Returns the parent of `marvel/` (i.e. the repo root) or null.
 */
function walkUpForMarvel(start: string): string | null {
  let current = path.resolve(start);
  const root = path.parse(current).root;
  while (current !== root) {
    if (existsDir(path.join(current, "marvel", "packs"))) {
      return current;
    }
    current = path.dirname(current);
  }
  // Final check at fs root
  if (existsDir(path.join(root, "marvel", "packs"))) {
    return root;
  }
  return null;
}

/**
 * Daemon-side run-dir map. Populated by session-start; consumed by every
 * other hook. Keyed by Claude session_id when available, else falls back to
 * "default". The daemon shares a single Node process across hooks for a
 * project, so this Map persists across hook invocations.
 */
const daemonRunDirs = new Map<string, string>();

export function rememberRunDir(sessionId: string | undefined, runDir: string): void {
  daemonRunDirs.set(sessionId ?? "default", runDir);
}

export function recallRunDir(sessionId: string | undefined): string | null {
  return daemonRunDirs.get(sessionId ?? "default") ?? null;
}

export function clearRunDir(sessionId: string | undefined): void {
  const key = sessionId ?? "default";
  daemonRunDirs.delete(key);
}

export function clearAllRunDirs(): void {
  daemonRunDirs.clear();
}

export function resolveContext(
  input: ResolveInput = {},
): MarvelContext {
  // 1. input.cwd
  if (input.cwd) {
    const candidate = walkUpForMarvel(input.cwd) ?? input.cwd;
    return finalize(candidate, "input.cwd", input.session_id);
  }

  // 2. CLAUDE_PROJECT_DIR
  const envProject = process.env.CLAUDE_PROJECT_DIR;
  if (envProject) {
    const candidate = walkUpForMarvel(envProject) ?? envProject;
    return finalize(candidate, "env", input.session_id);
  }

  // 3. walk up from process.cwd
  const fromCwd = walkUpForMarvel(process.cwd());
  if (fromCwd) {
    return finalize(fromCwd, "walk-up", input.session_id);
  }

  // 4. fall back to process.cwd
  return finalize(process.cwd(), "process.cwd", input.session_id);
}

function finalize(
  repoRoot: string,
  source: MarvelContext["source"],
  sessionId: string | undefined,
): MarvelContext {
  const marvelRoot = path.join(repoRoot, "marvel");
  const runDir = runWithCwdHint(repoRoot, () => findRunDir(sessionId));

  return { repoRoot, marvelRoot, runDir, source };
}
