import * as fs from 'fs';
import * as path from 'path';

/**
 * The `marvel` directory this engine belongs to, up from `from` (`src/repo` or a bundle's directory). Only a
 * directory with both `packs/` and `tools/hooks/` counts, so a `repo.json` or a `packs` planted deeper is not read.
 */
export function findEngineMarvelDir(from: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'packs')) && fs.existsSync(path.join(dir, 'tools', 'hooks'))) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

let marvelDir: string | null | undefined;

/** Null when the engine runs outside a `marvel` directory. */
export function engineMarvelDir(): string | null {
  marvelDir ??= findEngineMarvelDir(__dirname);
  return marvelDir;
}
