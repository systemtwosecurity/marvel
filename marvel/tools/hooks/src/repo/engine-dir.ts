import * as path from 'path';

/**
 * The `marvel` directory this engine belongs to: the one whose `tools/hooks` holds `from` (`src/repo` or a bundle's
 * directory). Read from the path alone, so nothing planted beside or below the engine can stand in for it.
 */
export function findEngineMarvelDir(from: string): string | null {
  for (let dir = from; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const tools = path.dirname(dir);
    if (path.basename(dir) === 'hooks' && path.basename(tools) === 'tools') return path.dirname(tools);
  }
  return null;
}

let marvelDir: string | null | undefined;

/** Null when the engine runs outside a `marvel` directory. */
export function engineMarvelDir(): string | null {
  marvelDir ??= findEngineMarvelDir(__dirname);
  return marvelDir;
}
