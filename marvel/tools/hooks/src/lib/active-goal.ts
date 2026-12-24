/**
 * Active Goal Detector
 *
 * Best-effort detection for Claude versions that emit goal-shaped system
 * transcript markers. Claude's hook contract does not expose a definitive
 * active-goal field, so the absence of these markers is always unknown.
 *
 * This module exposes a small reader that scans the transcript and returns
 * whether a /goal is currently active for the session. MARVEL's Stop hook
 * records the answer in telemetry, and the status views display it.
 *
 * Returns `undefined` when the transcript is unreadable or contains no known
 * marker. Callers must render that state as unknown, never as inactive.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getSessionIdHint } from './paths';

const GOAL_SET_SUBTYPES = new Set(['goal_set']);
// `goal_status` is a pure read (the user typed `/goal` with no args). It
// must not flip state — if the prior marker was `goal_met`, a status query
// should NOT inflate goal_active back to true. So `goal_status` is skipped
// entirely during the scan and the prior state-changing marker decides.
const GOAL_INACTIVE_SUBTYPES = new Set(['goal_met', 'goal_cleared', 'goal_clear']);

interface TranscriptEntry {
  type?: string;
  subtype?: string;
}

export function detectActiveGoal(transcriptPath: string | undefined): boolean | undefined {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return undefined;

  let raw: string;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return undefined;
  }

  // Scan forward so insertion order wins; the last marker reflects the
  // current goal state.
  let lastSubtype: string | undefined;
  let sawGoalMarker = false;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    // Cheap pre-filter: most transcript lines never mention goals.
    if (line.indexOf('"goal_') === -1) continue;

    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line) as TranscriptEntry;
    } catch {
      continue;
    }
    if (entry.type !== 'system' || typeof entry.subtype !== 'string') continue;
    if (!entry.subtype.startsWith('goal_')) continue;
    // Skip pure read markers — they don't change state and shouldn't
    // override the prior state-changing marker.
    if (entry.subtype === 'goal_status') continue;
    sawGoalMarker = true;
    lastSubtype = entry.subtype;
  }

  if (!sawGoalMarker || !lastSubtype) return undefined;
  if (GOAL_INACTIVE_SUBTYPES.has(lastSubtype)) return false;
  if (GOAL_SET_SUBTYPES.has(lastSubtype)) return true;
  return undefined;
}

/**
 * Derive the session transcript JSONL path from CLAUDE_SESSION_ID + cwd.
 * Claude Code stores transcripts at
 *   `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`
 * where the encoding replaces `/`, `.`, and `_` with `-`. (Claude Code's
 * encoding rule changed over time — older versions left `_` and `.`
 * untouched; recent versions normalize all three. We match the recent
 * behavior here, then fall through to a glob fallback so older directory
 * names also resolve.) Returns `undefined` when sessionId is unset or no
 * matching transcript exists.
 */
export function deriveTranscriptPath(
  sessionId: string | undefined = getSessionIdHint(),
  cwd: string = process.cwd(),
): string | undefined {
  if (!sessionId) return undefined;
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');

  // Primary: current Claude Code encoding (/, ., _ → -).
  const encoded = cwd.replace(/[/._]/g, '-');
  const primary = path.join(projectsDir, encoded, `${sessionId}.jsonl`);
  if (fs.existsSync(primary)) return primary;

  // Fallback: scan project subdirs for the transcript by sessionId. Covers
  // older encoding variants (`/` only) and any future tweak to the rule.
  if (!fs.existsSync(projectsDir)) return undefined;
  try {
    const filename = `${sessionId}.jsonl`;
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsDir, entry.name, filename);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* best-effort */
  }
  return undefined;
}
