import * as path from 'path';
import type { EditContext } from '../repo/types';

// Without case, as the default macOS volume reads names.
const SETTINGS_PATH = /(?:^|\/)(marvel\/(?:repo\.json|security\/.+)|\.claude\/settings\.json)$/i;

/** Says so when an edit changes the files that decide which commands run and which are stopped. */
export function settingsNudge({ toolInput, projectRoot, cwd }: EditContext): string | null {
  const file = toolInput.file_path;
  if (typeof file !== 'string') return null;
  const target = path.resolve(cwd ?? projectRoot, file);
  // Inside this repository only the top-level files are in force, not a template or a fixture below it.
  const inProject = path.relative(projectRoot, target);
  const outside = inProject.startsWith('..') || path.isAbsolute(inProject);
  const match = SETTINGS_PATH.exec((outside ? target : inProject).replaceAll('\\', '/'));
  if (!match || (!outside && match.index !== 0)) return null;
  switch (match[1].toLowerCase()) {
    case 'marvel/repo.json':
      return 'This edit changes marvel/repo.json, which holds commands that MARVEL runs (edit checks, verify) and settings of the Bash gate. Tell the user what changed and why.';
    case '.claude/settings.json':
      return 'This edit changes .claude/settings.json, which registers the hooks and lists what runs without asking. Tell the user what changed and why.';
    default:
      return `This edit changes ${match[1]}, which decides which commands run without asking and which are stopped. Tell the user what changed and why.`;
  }
}
