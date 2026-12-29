/**
 * Read a single scalar field from a markdown file's frontmatter. YAML allows the
 * value on the `key:` line OR on following indented continuation lines (several
 * marvel-* skills wrap the description onto the next line); both are supported.
 * Collection stops at the next top-level key, so a genuinely empty value never
 * bleeds into a sibling key.
 */
export function frontmatterField(markdown: string, field: string): string | undefined {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return undefined;
  const lines = fm[1].split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^${field}:`).test(l));
  if (start === -1) return undefined;
  const parts = [lines[start].replace(new RegExp(`^${field}:`), '')];
  // Indented lines are continuation of this value; a non-indented line is the next key.
  for (let i = start + 1; i < lines.length && /^\s/.test(lines[i]); i++) {
    parts.push(lines[i]);
  }
  return parts
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["']|["']$/g, '');
}
