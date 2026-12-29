/**
 * File-family classification shared by the injection scorer (pack-loader) and
 * the lesson validator. Lives in its own module so the validator can gate on
 * the exact families the loader recognizes without importing the loader (which
 * would be a circular import through the guardrails barrel).
 *
 * A lesson with `applies_to.extensions` only applies when the file matches one
 * of them. When applicability metadata is absent, evidence files that all
 * belong to one recognized file family prevent cross-family noise while mixed
 * or unrecognized evidence remains transferable.
 */
import * as path from 'path';

const FILE_FAMILY_BY_EXTENSION = {
  '.bash': 'shell',
  '.cjs': 'typescript',
  '.go': 'go',
  '.java': 'jvm',
  '.js': 'typescript',
  // .tsx/.jsx/.css are one family, separate from .ts: in many repos the .ts/.tsx
  // line is also the service/component line, so one shared family would let
  // server-side lessons gate open onto React files (and vice versa).
  // Stylesheets belong on the component side of that line — a lesson learned in
  // apps/site/src/theme is for the components consuming those tokens, and gating
  // it to stylesheets alone would mute it exactly where it applies. A lesson
  // with evidence in both families stays transferable.
  '.jsx': 'web-ui',
  '.css': 'web-ui',
  '.scss': 'web-ui',
  '.json': 'json',
  '.jsonl': 'json',
  '.kt': 'jvm',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.mjs': 'typescript',
  '.py': 'python',
  '.pyi': 'python',
  '.rs': 'rust',
  '.sh': 'shell',
  '.sql': 'sql',
  '.tf': 'terraform',
  '.tfvars': 'terraform',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'web-ui',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.zsh': 'shell',
} as const;

/**
 * The closed set of families an extension can map to. Derived from the map so
 * the two can't drift, and so a family name is checked rather than being any
 * string that happens to be spelled right.
 */
export type FileFamily = (typeof FILE_FAMILY_BY_EXTENSION)[keyof typeof FILE_FAMILY_BY_EXTENSION];

export function fileFamily(filePath: string): FileFamily | undefined {
  // A bare extension ('.ts', '.py') as a `files_affected` entry is no longer a
  // supported way to say "any file of this kind" — `validateLessonRow` rejects
  // it as fatal, because `matchGlob` turns it into a match on every file of that
  // language and the lesson then outranks the one scoped to the open file. Say
  // it with `applies_to.extensions` instead. This branch stays because the
  // loader is fail-open and must not be the thing that breaks on a hand-edited
  // or pre-gate row: path.extname reads a bare extension as a dotfile and
  // returns '', which would silently disarm the family gate below.
  const ext =
    filePath.startsWith('.') && !filePath.includes('/') ? filePath : path.extname(filePath);
  const key = ext.toLowerCase();
  // The one place an arbitrary string becomes a FileFamily; `in` is what makes
  // the `| undefined` above true rather than merely declared, since the project
  // does not run noUncheckedIndexedAccess.
  return key in FILE_FAMILY_BY_EXTENSION
    ? FILE_FAMILY_BY_EXTENSION[key as keyof typeof FILE_FAMILY_BY_EXTENSION]
    : undefined;
}

/**
 * Whether a `context.files_affected` entry names something the loader can
 * match a file against. Directory pointers (`apps/site/src/`) and bare names
 * (`LoginModal`) are not evidence; a path, or a bare filename of a
 * recognized family, is. Shared by the injection scorer and the scope lint so
 * "what counts as evidence" has one definition.
 */
export function isEvidencePath(pattern: string): boolean {
  return !pattern.endsWith('/') && (pattern.includes('/') || fileFamily(pattern) !== undefined);
}
