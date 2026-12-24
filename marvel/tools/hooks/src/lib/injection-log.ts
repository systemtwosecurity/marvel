/**
 * Durable per-run injection log.
 *
 * The utility ledger correlates which lessons were injected with the run's outcome +
 * corrections. `run.json`'s `recentActivity` array cannot be its source: that is a ring buffer
 * capped at `MAX_RECENT_ACTIVITY` into which EVERY tool call pushes, so injection events are
 * evicted long before the run ends and the ledger would correlate against nothing.
 *
 * This module is the durable sink: `pre-tool-use` appends each injection here at injection time,
 * and the ledger reads it back, so the record survives regardless of how many tool calls follow.
 * Append-only and fail-open — a logging failure must never break an edit.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { recordContext } from './record-context';

/**
 * What pairs an injection with the edit outcome that followed it.
 *
 * Deliberately not a bare basename: a name like `index.ts` can live in many
 * directories of one repository, so joining on the basename alone lets one
 * file's outcome claim a different file's injection and charge the wrong packs
 * with the result. The directory is folded in as a hash rather than a path so
 * the log still never carries the tree.
 */
export type EditJoinKey = string & { readonly __editJoinKey: unique symbol };

/** The one place an edited file path becomes an `EditJoinKey`. */
export function editJoinKey(filePath: string): EditJoinKey {
  const dir = crypto.createHash('sha256').update(path.dirname(filePath)).digest('hex').slice(0, 8);
  return `${path.basename(filePath)}#${dir}` as EditJoinKey;
}

/** Subagent preloads precede no edit, so this key never matches an outcome. */
export function subagentJoinKey(agentType: string): EditJoinKey {
  return `subagent:${agentType}` as EditJoinKey;
}

/** A command, content or failure trigger fired: like a preload, it is joined to no edit outcome. */
export function triggerJoinKey(kind: string): EditJoinKey {
  return `trigger:${kind}` as EditJoinKey;
}

/**
 * Join key for a UserPromptSubmit injection.
 *
 * Keyed by the run's injection ordinal rather than by anything from the prompt.
 * The prompt is user text — it would put whatever was typed into a durable log
 * that `/marvel-status` and the utility ledger read, and no consumer needs its
 * content. The ordinal is enough to tell two prompt injections apart, which is
 * all a join key has to do.
 */
export function promptJoinKey(injectionSeq: number): EditJoinKey {
  return `prompt:${injectionSeq}` as EditJoinKey;
}

/** One injection event — the (pack, title) pairs shown for one Edit/Write. */
export interface InjectionRecord {
  /** ISO timestamp of the injection. */
  timestamp: string;
  /** Join key for the edited file — see `EditJoinKey`. */
  file: EditJoinKey;
  /** Distinct packs that contributed lessons in this injection. */
  packs: string[];
  /** Per-pack-paired lesson titles (so the ledger correlates the right lesson with the right pack). */
  lessons: { pack: string; title: string }[];
}

/**
 * What happened to the edit an injection preceded.
 *
 * `injections.jsonl` records sends only, so nothing downstream could tell a lesson that helped
 * from one that was ignored. The formatter/linter already runs on every Edit/Write in
 * `handleFormatLint` and knows, for that exact file and that exact edit, whether it came out
 * clean. Writing that down next to the injections gives the closest honest join available
 * without a model: not "was lesson X obeyed", but "the edit lesson X was shown for was clean".
 *
 * Every Edit/Write with a handler is recorded, including ones that got no injection — the
 * un-injected edits are the baseline a pack's clean-rate has to beat to mean anything.
 */
export interface EditOutcomeRecord {
  /** ISO timestamp, after format/lint ran. */
  timestamp: string;
  /** Join key back to `InjectionRecord.file` — see `EditJoinKey`. */
  file: EditJoinKey;
  /** Formatter exited clean (absent when the file type has no formatter). */
  formatOk?: boolean;
  /** Linter exited clean after --fix (absent when the file type has no linter). */
  lintOk?: boolean;
}

/** Path of the durable injection log inside a run directory. */
export function injectionLogPath(runDir: string): string {
  return path.join(runDir, 'injections.jsonl');
}

/** Path of the per-edit outcome log inside a run directory. */
export function editOutcomeLogPath(runDir: string): string {
  return path.join(runDir, 'edit-outcomes.jsonl');
}

/** Append one JSON line. Fail-open — a logging problem must never reach the edit path. */
function appendJsonl(file: string, record: object): void {
  try {
    fs.appendFileSync(file, JSON.stringify({ ...recordContext(), ...record }) + '\n');
  } catch {
    /* never propagate */
  }
}

/**
 * Read a JSONL log. Returns [] when absent; skips malformed lines (a partial write must not
 * poison the whole corpus) and lines the caller's guard rejects.
 */
function readJsonl<T>(file: string, isValid: (rec: T) => boolean): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as T;
      if (rec && isValid(rec)) out.push(rec);
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

/** Append one injection record. */
export function appendInjection(runDir: string, record: InjectionRecord): void {
  appendJsonl(injectionLogPath(runDir), record);
}

/** Read all injection records for a run. */
export function readInjections(runDir: string): InjectionRecord[] {
  return readJsonl<InjectionRecord>(injectionLogPath(runDir), (r) => Array.isArray(r.lessons));
}

/** Append one edit-outcome record. */
export function appendEditOutcome(runDir: string, record: EditOutcomeRecord): void {
  appendJsonl(editOutcomeLogPath(runDir), record);
}

/** Read all edit-outcome records for a run. */
export function readEditOutcomes(runDir: string): EditOutcomeRecord[] {
  return readJsonl<EditOutcomeRecord>(
    editOutcomeLogPath(runDir),
    (r) => typeof r.file === 'string' && typeof r.timestamp === 'string',
  );
}
