/**
 * Discoverability writeback.
 *
 * On the first SessionStart for a repo, propose adding a small MARVEL pointer to
 * the substantive root instructions file (CLAUDE.md or AGENTS.md). The user
 * decision is persisted in `.marvel/discoverability.json` so we never re-prompt.
 *
 * Pure helper — does not perform IO without explicit invocation. The hook layer
 * (session-start) decides when to call ensureDiscoverabilityPointer().
 */

import * as fs from "fs";
import * as path from "path";

const POINTER_HEADING = "## MARVEL";
const POINTER_BODY = [
  "## MARVEL",
  "",
  "Lessons live in `marvel/packs/`. Useful commands:",
  "",
  "- `/marvel-status` — list active packs and recent activity",
  "- `/marvel-tour` — orientation walkthrough of the lesson store",
  "- `/marvel-why` — explain why lessons were injected on the last file edit",
  "- `/marvel-lessons <pack>` — read the lessons for a pack",
  "- `/marvel-teach` — add a lesson; `/marvel-reflect` — promote captured guidance",
  "",
  "_Auto-added by MARVEL session-start. Edit freely; the marker line is the heading._",
].join("\n");

export interface DiscoverabilityState {
  decision: "accepted" | "declined" | "pending";
  decided_at?: string;
  target_file?: string;
  marvel_root?: string;
}

export interface DiscoverabilityResult {
  status: "added" | "already-present" | "no-target" | "declined" | "pending-prompt";
  targetFile?: string;
  message?: string;
}

const TARGET_PRIORITY = ["CLAUDE.md", "AGENTS.md"];

/**
 * Choose the substantive root instructions file. Prefers existing CLAUDE.md or
 * AGENTS.md whose content is more than a one-line `@`-shim. Returns absolute
 * path or null if neither file is suitable.
 */
export function chooseTargetFile(repoRoot: string): string | null {
  for (const name of TARGET_PRIORITY) {
    const full = path.join(repoRoot, name);
    if (!fs.existsSync(full)) continue;
    const content = fs.readFileSync(full, "utf8").trim();
    // Skip pure `@`-shim files (e.g. "@CLAUDE.md")
    const isShim = content.length < 60 && content.startsWith("@");
    if (!isShim) return full;
  }
  return null;
}

export function pointerPresent(content: string): boolean {
  return content.split("\n").some((line) => line.trim() === POINTER_HEADING);
}

export function appendPointer(content: string): string {
  const trimmed = content.replace(/\s+$/, "");
  return `${trimmed}\n\n${POINTER_BODY}\n`;
}

function stateFilePath(marvelRoot: string): string {
  // Stored under marvel/runs/.cache/ so it never lands at marvel/ root where
  // a developer might accidentally commit it. The runs/ tree is conventionally
  // local-only.
  return path.join(marvelRoot, "runs", ".cache", "discoverability.json");
}

export function readState(marvelRoot: string): DiscoverabilityState | null {
  const f = stateFilePath(marvelRoot);
  if (!fs.existsSync(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, "utf8")) as DiscoverabilityState;
  } catch {
    return null;
  }
}

export function writeState(marvelRoot: string, state: DiscoverabilityState): void {
  const f = stateFilePath(marvelRoot);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(state, null, 2) + "\n");
}

export interface EnsureOptions {
  /**
   * If true, write the pointer immediately without prompting (used by tests
   * and the eval harness). Default false: returns "pending-prompt" status so
   * the hook surface can render the user prompt and persist their decision.
   */
  autoApply?: boolean;
}

/**
 * Idempotent. Returns a status describing what happened.
 *
 * - "already-present": pointer is in the target file; nothing to do.
 * - "no-target": no CLAUDE.md or AGENTS.md to write into.
 * - "declined": persisted state says the user declined; do nothing.
 * - "added": pointer was appended (only when autoApply or after user accepts).
 * - "pending-prompt": caller should ask the user; persist their decision via
 *   recordDecision().
 */
export function ensureDiscoverabilityPointer(
  repoRoot: string,
  marvelRoot: string,
  opts: EnsureOptions = {}
): DiscoverabilityResult {
  const target = chooseTargetFile(repoRoot);
  if (!target) {
    return { status: "no-target", message: "No CLAUDE.md or AGENTS.md found at repo root." };
  }

  const content = fs.readFileSync(target, "utf8");
  if (pointerPresent(content)) {
    // Self-heal state: if pointer is present and we have no record, mark accepted.
    const existing = readState(marvelRoot);
    if (!existing) {
      writeState(marvelRoot, {
        decision: "accepted",
        decided_at: new Date().toISOString(),
        target_file: target,
        marvel_root: marvelRoot,
      });
    }
    return { status: "already-present", targetFile: target };
  }

  const state = readState(marvelRoot);
  if (state?.decision === "declined") {
    return { status: "declined", targetFile: target };
  }

  if (opts.autoApply) {
    fs.writeFileSync(target, appendPointer(content));
    writeState(marvelRoot, {
      decision: "accepted",
      decided_at: new Date().toISOString(),
      target_file: target,
      marvel_root: marvelRoot,
    });
    return { status: "added", targetFile: target };
  }

  return { status: "pending-prompt", targetFile: target };
}

/**
 * Persist a user decision after the hook surface has prompted them.
 * Returns true if the pointer was actually written.
 */
export function recordDecision(
  repoRoot: string,
  marvelRoot: string,
  decision: "accepted" | "declined"
): boolean {
  const target = chooseTargetFile(repoRoot);
  if (!target) return false;
  const content = fs.readFileSync(target, "utf8");

  if (decision === "accepted" && !pointerPresent(content)) {
    fs.writeFileSync(target, appendPointer(content));
  }
  writeState(marvelRoot, {
    decision,
    decided_at: new Date().toISOString(),
    target_file: target,
    marvel_root: marvelRoot,
  });
  return decision === "accepted";
}

export const _internal = {
  POINTER_HEADING,
  POINTER_BODY,
};
