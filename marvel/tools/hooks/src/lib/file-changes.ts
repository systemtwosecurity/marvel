/** Reads what an edit changes, file by file, from any of the three tool inputs that carry one. */

import { readFileSync } from 'fs';
import * as path from 'path';

/** One file an edit touches, in the shape all three tool inputs reduce to. */
export interface FileChange {
  path: string;
  created: boolean;
  added: string;
  removed: string;
  /** Set by a Codex `*** Delete File:`. */
  deleted?: boolean;
  /** The target of a Codex `*** Move to:`. */
  moveTo?: string;
}

/**
 * The files a Claude `Edit` or `Write`, or a Codex `apply_patch`, changes.
 *
 * The Codex adapter hands a patch over as an `Edit` with the patch text in `command` and every
 * path in `codex_apply_patch_paths`, so the patch is read here rather than `new_string`. At
 * PreToolUse it calls the handler once per patched file with that file in `file_path`, so only
 * that file's change is returned.
 */
export function changesOf(
  toolName: string,
  toolInput: Record<string, unknown>,
  readCurrent: (filePath: string) => string | null = readIfExists,
): FileChange[] {
  const filePath = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
  if (typeof toolInput.command === 'string' && Array.isArray(toolInput.codex_apply_patch_paths)) {
    const changes = changesOfPatch(toolInput.command);
    return filePath ? changes.filter((change) => change.path === filePath) : changes;
  }
  if (!filePath) return [];
  if (toolName === 'Write') {
    const current = readCurrent(filePath);
    return [
      {
        path: filePath,
        created: current === null,
        added: stringOf(toolInput.content),
        removed: current ?? '',
      },
    ];
  }
  if (toolName === 'Edit') {
    return [
      {
        path: filePath,
        created: false,
        added: stringOf(toolInput.new_string),
        removed: stringOf(toolInput.old_string),
      },
    ];
  }
  return [];
}

/** Per-file added and removed lines of a Codex patch (`*** Add File:` / `*** Update File:`). */
export function changesOfPatch(patch: string): FileChange[] {
  const changes: FileChange[] = [];
  let current: FileChange | null = null;
  const added: string[] = [];
  const removed: string[] = [];
  const flush = () => {
    if (current) {
      changes.push({ ...current, added: added.join('\n'), removed: removed.join('\n') });
    }
    added.length = 0;
    removed.length = 0;
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      flush();
      current = {
        path: header[2].trim(),
        created: header[1] === 'Add',
        added: '',
        removed: '',
        ...(header[1] === 'Delete' ? { deleted: true } : {}),
      };
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && current) {
      current.moveTo = move[1].trim();
      continue;
    }
    if (!current || line.startsWith('***')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  flush();
  return changes;
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function absolute(filePath: string, projectRoot: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(projectRoot, filePath);
}

export function readIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}
