import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { git } from './tool';

/** Both sides of a rename, so a moved file still counts where it left. */
export function changedFiles(root: string, base: string, head: string): string[] {
  return git(root, ['diff', '--name-only', '--no-renames', '-z', base, head])
    .split('\0')
    .filter(Boolean);
}

/** The changed files still on disk, which leaves out the ones the change deletes. */
export function existingFiles(root: string, files: string[]): string[] {
  return files.filter((file) => {
    const path = join(root, file);
    return existsSync(path) && statSync(path).isFile();
  });
}
