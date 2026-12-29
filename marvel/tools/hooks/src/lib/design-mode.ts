import { existsSync } from 'fs';
import * as path from 'path';

const DESIGN_MODE_MARKER = path.join('.claude', 'design-mode');

/**
 * Whether the edited file's checkout holds the `.claude/design-mode` marker, which turns off the
 * per-edit format and lint checks while pages are edited live.
 *
 * The marker is looked up in the edited file's own checkout, because a worktree session writes it
 * in the worktree rather than in the repository the hook started from.
 */
export function isDesignModeEdit(filePath: string): boolean {
  for (let dir = path.dirname(path.resolve(filePath)); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return existsSync(path.join(dir, DESIGN_MODE_MARKER));
    if (path.dirname(dir) === dir) return false;
  }
}
