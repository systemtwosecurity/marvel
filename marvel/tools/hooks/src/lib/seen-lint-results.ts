/**
 * Lint-Result Dedup Tracker (Per-Run, Persisted)
 *
 * The post-tool-use format/lint hook re-emits the same ~150-200 token
 * "Format/Lint Results for `<file>`" block on every Edit even when the
 * underlying lint output hasn't changed. In a long edit-burst against a
 * file with persistent lint state (e.g., a stale snapshot diagnostic), the
 * model gets the same payload 5–10× back-to-back.
 *
 * This module hashes a normalized lint signature per (file, output) and
 * persists which signatures have already been emitted to
 * `runDir/seen-lint-results.json`. The hook can then skip emission of
 * unchanged blocks (or downgrade to a 1-line "(N prior lint findings
 * unchanged)" pointer).
 *
 * Window semantics: a signature stays "seen" until either (a) the lint
 * output changes (different signature) or (b) the window expires
 * (default 60 minutes — long enough that a stale finding will resurface
 * if the user comes back later, short enough that the model is reminded
 * before forgetting).
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { writeJsonAtomic } from './file-ops';

const FILE = 'seen-lint-results.json';

/** Default window after which a seen signature re-fires. Configurable via env. */
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

function getWindowMs(): number {
  const raw = process.env.MARVEL_LINT_DEDUP_WINDOW_MS;
  if (!raw) return DEFAULT_WINDOW_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_WINDOW_MS;
  return parsed;
}

export interface SeenLintEntry {
  /** sha1 of the normalized lint output for the file. */
  signature: string;
  /** ISO timestamp of last emission. */
  lastEmittedAt: string;
  /** How many times this signature was seen (including suppressed re-emits). */
  hits: number;
}

export interface SeenLintState {
  /** Absolute or repo-relative file path -> last seen entry. */
  byFile: Record<string, SeenLintEntry>;
  updatedAt: string;
}

function statePath(runDir: string): string {
  return path.join(runDir, FILE);
}

/**
 * Stable signature for a lint output block.
 *
 * Lines that are just absolute paths to the linted file (eslint emits
 * one as a header on each block) are collapsed to the basename so the
 * same finding from two worktrees collides. All other lines have
 * trailing whitespace stripped before hashing. Empty inputs hash to a
 * sentinel so two empty outputs don't collide with arbitrary errors.
 */
export function lintSignature(file: string, output: string): string {
  const trimmed = (output ?? '').trim();
  if (trimmed.length === 0) return 'empty';
  const fileBasename = path.basename(file);
  const normalized = trimmed
    .split('\n')
    .map((line) => {
      const t = line.trimEnd();
      // Whole-line absolute path ending in our filename → collapse.
      if (/^\s*\/[^\s]+$/.test(t) && t.endsWith(fileBasename)) {
        return fileBasename;
      }
      return t;
    })
    .join('\n');
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

export function loadSeenLint(runDir: string): SeenLintState {
  const f = statePath(runDir);
  if (!fs.existsSync(f)) return { byFile: {}, updatedAt: new Date(0).toISOString() };
  try {
    const raw = fs.readFileSync(f, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SeenLintState>;
    return {
      byFile: parsed.byFile ?? {},
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
    };
  } catch {
    return { byFile: {}, updatedAt: new Date(0).toISOString() };
  }
}

export interface DedupDecision {
  /** Whether the caller should emit the lint block. */
  shouldEmit: boolean;
  /**
   * When `shouldEmit === false`, this is the prior signature's hit count
   * (so the caller can decide whether to emit a "(N prior unchanged)"
   * pointer instead of staying silent). 0 when shouldEmit is true.
   */
  priorHits: number;
}

/**
 * Decide whether to emit the lint block for this file/output. Updates
 * the persisted state regardless of decision (so we know the signature
 * was observed even when suppressed).
 */
export function reconcileLintEmission(
  runDir: string,
  filePath: string,
  output: string,
): DedupDecision {
  const sig = lintSignature(filePath, output);
  const state = loadSeenLint(runDir);
  const existing = state.byFile[filePath];
  const now = Date.now();
  const windowMs = getWindowMs();

  let shouldEmit = true;
  let priorHits = 0;

  if (existing && existing.signature === sig) {
    const last = Date.parse(existing.lastEmittedAt) || 0;
    const inWindow = windowMs === 0 ? false : now - last < windowMs;
    if (inWindow) {
      shouldEmit = false;
      priorHits = existing.hits;
    }
  }

  state.byFile[filePath] = {
    signature: sig,
    lastEmittedAt: shouldEmit ? new Date(now).toISOString() : (existing?.lastEmittedAt ?? new Date(now).toISOString()),
    hits: (existing?.signature === sig ? existing.hits : 0) + 1,
  };
  state.updatedAt = new Date(now).toISOString();
  // Atomic rename — protects against torn files / mid-write crashes,
  // NOT against lost-update races between concurrent writers. See
  // seen-lessons.markInjection for the full guarantee/limitation
  // discussion. Failure mode here is one extra ~150-token lint
  // emission, never corruption.
  writeJsonAtomic(statePath(runDir), state);

  return { shouldEmit, priorHits };
}
