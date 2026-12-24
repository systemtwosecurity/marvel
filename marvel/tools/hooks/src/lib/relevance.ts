/**
 * Glob matching for sensitive-path rules. Packs are scored in
 * guardrails/pack-loader.ts (calculatePackRelevance), not here.
 */

// A run of `**/` that starts a segment is tried before a bare `**`, and `**` before `*`.
const GLOB_TOKEN = /(?<=^|\/)(?:\*\*\/)+|\*\*|[*?.+^${}()|[\]\\]/g;

function tokenToRegex(token: string, offset: number): string {
  if (token.endsWith("/")) return offset === 0 ? "(?:^|/)" : "(?:.*/)?";
  if (token === "**") return ".*";
  if (token === "*") return "[^/]*";
  if (token === "?") return "[^/]";
  return `\\${token}`;
}

/**
 * Compile a glob pattern once into a predicate. Supports:
 *   - `**` for any characters, `/` included
 *   - `**` followed by `/`, at the start of a segment, for zero or more whole
 *     directories: `src/** /x.ts` (no space in a real pattern) matches `src/x.ts`
 *   - `*` for any characters within a path segment
 *   - `?` for one character other than `/`
 *   - Literal strings (substring match)
 *
 * The pattern matches anywhere in the path, even with a leading `/`, and is
 * anchored at neither end nor at directory boundaries: `*.py` also matches
 * `x.pyc`. Use this over `matchGlob` when one pattern is tested against many
 * paths: the linter checks every lesson glob against every tracked file, and
 * pack-loader compiles each pack's sensitive_paths once.
 */
export function compileGlob(pattern: string): (filePath: string) => boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/");
  const normalize = (filePath: string): string => filePath.replace(/\\/g, "/");

  if (!/[*?]/.test(normalizedPattern)) {
    return (filePath) => normalize(filePath).includes(normalizedPattern);
  }

  const regexStr = normalizedPattern
    .replace(GLOB_TOKEN, tokenToRegex)
    // `test` searches the whole path already, so a leading `.*` matches nothing
    // more, and it makes every failed match quadratic in the path length.
    .replace(/^(?:\.\*)+/, "");

  try {
    const regex = new RegExp(regexStr);
    return (filePath) => regex.test(normalize(filePath));
  } catch {
    return (filePath) => normalize(filePath).includes(normalizedPattern);
  }
}

/** Each reading of a pattern's `{a,b}` groups, nested ones included. A group with no comma is literal text. */
function braceReadings(pattern: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!group) return [pattern];
  const [before, after] = [pattern.slice(0, group.index), pattern.slice(group.index + group[0].length)];
  return group[1].split(",").flatMap((choice) => braceReadings(before + choice + after));
}

/**
 * Whether a glob names the path from its first character to its last, for a setting that decides which files a tool is
 * given. `*` and `?` stay within one directory, `**` crosses directories, and `{a,b}` is either.
 */
export function matchesWholePath(pattern: string, filePath: string): boolean {
  return braceReadings(pattern).some((reading) => {
    const source = reading.replace(GLOB_TOKEN, (token) => (token.endsWith("/") ? "(?:.*/)?" : tokenToRegex(token, 1)));
    return new RegExp(`^${source}$`).test(filePath);
  });
}

/**
 * @param pattern - Glob pattern like "src/app/** /page.tsx"
 * @param filePath - File path to test
 * @returns true if the pattern matches the file path
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  let compiled = compiledGlobs.get(pattern);
  if (!compiled) {
    compiled = compileGlob(pattern);
    compiledGlobs.set(pattern, compiled);
  }
  return compiled(filePath);
}

// Patterns come from pack files, a small fixed set, while one edit tests each against a path and
// `check lessons` tests each against every file in the repository.
const compiledGlobs = new Map<string, (filePath: string) => boolean>();
