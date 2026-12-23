import { readFileSync } from 'fs';
import * as path from 'path';
import { editJoinKey } from './injection-log';
import { filterNewReasons } from './nudge-dedup';

/**
 * Per-extension soft ceilings. Exported so the invariant spec can assert every
 * extension listed here actually reaches the check — the guidance rides the
 * format/lint handler, which early-returns for a file that has neither a
 * formatter nor comment-hygiene candidacy, so adding an extension here alone
 * is not enough to make it warn.
 */
export const SOFT_CEILINGS: Record<string, number> = {
  '.ts': 500,
  '.tsx': 500,
  '.py': 750,
};

export function fileLengthGuidance(filePath: string, runDir: string | null): string | null {
  if (!runDir) return null;
  const ceiling = SOFT_CEILINGS[path.extname(filePath).toLowerCase()];
  if (!ceiling) return null;

  const content = readFileSync(filePath, 'utf8');
  const lineCount = content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
  const reason = `loc:${editJoinKey(filePath)}`;
  if (lineCount <= ceiling || filterNewReasons(runDir, [reason]).newReasons.length === 0) return null;

  return `## File Length Guidance for \`${path.basename(filePath)}\`

This file is now **${lineCount} lines**, above the **${ceiling}-line soft ceiling**. Raw LOC is not a demand to split a cohesive module. Before adding more, invoke **\`/marvel-codebase-design\`** and assess whether a deep module can hide more behind a smaller interface, unrelated concerns can move to a sibling, or duplicated logic can be consolidated/DRYed. Prefer moving or deleting code over adding wrappers or compatibility re-exports.`;
}
