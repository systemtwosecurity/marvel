import * as path from 'node:path';
import type { SessionEndHookInput, SyncHookJSONOutput } from '../sdk-types';
import type { Guidance, RunState } from '../types/implicit-marvel';
import { safeAppendFile, safeParseJsonl, safeReadJson, safeWriteJson } from '../lib/file-ops';
import { findMarvelRoot, findRunDir } from '../lib/paths';
import { buildHookContext, logDebug, logError } from '../lib/logger';
import { writeUtilityLedger } from '../lib/utility-ledger';

export function handleSessionEnd(input: SessionEndHookInput): SyncHookJSONOutput {
  const context = buildHookContext('session-end', input);

  try {
    const runDir = findRunDir(input.session_id);
    if (!runDir) return {};

    const runStatePath = path.join(runDir, 'run.json');
    const state = safeReadJson<RunState>(runStatePath, context);
    if (!state) return {};
    if (state.sessionId !== input.session_id) return {};
    if (state.endedAt) return {};

    const guidance = safeParseJsonl<Guidance>(path.join(runDir, 'guidance.jsonl'), context);
    const endedAt = new Date().toISOString();
    if (!safeWriteJson(runStatePath, { ...state, endedAt, archivedGuidanceCount: guidance.length }, context)) {
      return {};
    }

    const marvelRoot = findMarvelRoot();
    if (marvelRoot) {
      const unarchived = guidance.slice(state.archivedGuidanceCount ?? 0);
      const archivePath = path.join(marvelRoot, 'guidance-archive.jsonl');
      for (const entry of unarchived) {
        safeAppendFile(archivePath, `${JSON.stringify(entry)}\n`, context);
      }
      if (unarchived.length > 0) {
        logDebug(`Archived ${unarchived.length} guidance entries`, context);
      }
      try {
        writeUtilityLedger({ marvelRoot });
      } catch {
        // Diagnostic aggregation must not block session teardown.
      }
    }
  } catch (error) {
    logError('session-end: failed to finalize run', error, context);
  }

  return {};
}
