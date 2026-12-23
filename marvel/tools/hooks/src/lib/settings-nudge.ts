import * as path from 'path';
import type { EditContext } from '../repo/types';

const SETTINGS_PATH = /(?:^|\/)marvel\/(repo\.json|security\/.+)$/;

/** Says so when an edit changes the files that decide which commands run and which are stopped. */
export function settingsNudge({ toolInput, projectRoot, cwd }: EditContext): string | null {
  const file = toolInput.file_path;
  if (typeof file !== 'string') return null;
  const changed = SETTINGS_PATH.exec(path.resolve(cwd ?? projectRoot, file).replaceAll('\\', '/'))?.[1];
  if (changed === undefined) return null;
  return changed === 'repo.json'
    ? 'This edit changes marvel/repo.json, which holds commands that MARVEL runs (edit checks, verify) and settings of the Bash gate. Tell the user what changed and why.'
    : `This edit changes marvel/${changed}, which decides which commands run without asking and which are stopped. Tell the user what changed and why.`;
}
