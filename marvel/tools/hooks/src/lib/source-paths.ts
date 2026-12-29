/**
 * Classification of paths that are not hand-written source.
 *
 * One home for two questions several hooks ask independently: "is this file
 * dependency/build output?" (`shouldSkipPath`) and "is this file generated?"
 * (`isGeneratedPath`). The format/lint handler, the comment-hygiene scan, and
 * the branch-size measurement all need the same answer, and a per-consumer
 * copy of these lists silently diverges the moment one of them grows an entry.
 */

/**
 * Dependency trees, build output, and machine-maintained files. Matched as
 * substrings of the POSIX-normalized path, so directory entries carry their
 * surrounding slashes and only a genuine path segment matches.
 */
const SKIP_PATH_PATTERNS: readonly string[] = [
  '/node_modules/',
  '/dist/',
  '/.nx/',
  '/coverage/',
  '/__pycache__/',
  '/.venv/',
  '/build/',
  '/.next/',
  '/out/',
  '.d.ts',
  'pnpm-lock.yaml',
  'uv.lock',
  'package-lock.json',
  'yarn.lock',
];

/** Path shapes that mark a file as code-generated rather than authored. */
const GENERATED_PATH_FRAGMENTS: readonly string[] = [
  '/generated/',
  '/__generated__/',
  '.generated.',
  '.gen.',
  '_pb2.py',
  '.pb.go',
];

function normalize(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

/** True when the path is dependency, build-output, or lockfile territory. */
export function shouldSkipPath(filePath: string): boolean {
  const normalized = normalize(filePath);
  return SKIP_PATH_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** True when the path names a generated file. */
export function isGeneratedPath(filePath: string): boolean {
  const normalized = normalize(filePath);
  return GENERATED_PATH_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/**
 * True when the path is authored source a reviewer would actually read —
 * neither build output nor generated. The union both branch-size measurement
 * and any future scope heuristic should ask for, so "what counts as real
 * code" has one answer. Extension-less files count: `Dockerfile`, `Makefile`,
 * and `Caddyfile` are hand-written and reviewed like any other source.
 */
export function isAuthoredSource(filePath: string): boolean {
  return !shouldSkipPath(filePath) && !isGeneratedPath(filePath);
}
