/**
 * Reads the hook name from the front of a daemon request line, for a line that
 * is not valid JSON. scripts/marvel-hook.sh call_daemon builds the line and must
 * keep "hook" as its first key; hook-entrypoints.spec.ts pins that against the
 * real script output.
 */
export function peekHookName(requestLine: string): string | undefined {
  return /^\s*\{\s*"hook"\s*:\s*"([^"]*)"/.exec(requestLine)?.[1];
}
