/**
 * Convention auto-rewrite for style/tooling violations.
 *
 * The npm/python/pip/yarn style-denies warn at PreToolUse and fall through to
 * PermissionRequest, which denies them. The PreToolUse hook's `updatedInput` capability lets us do
 * better: rewrite the command in-flight to the tool the repository's rules name, so it runs instead of
 * being denied. Falls back to that warning (returns null) for anything non-trivial — a
 * compound command, a variable/substitution, or a verb without a safe mapping — so the rewrite is
 * only ever applied to an unambiguous single command, and only to a tool the rule's own reason names.
 */

export interface StyleRewrite {
  /** The convention-compliant command to run instead. */
  rewritten: string;
  /** A one-line, user-facing note describing the rewrite. */
  note: string;
}

const PNPM = /\bpnpm\b/i;
const UV = /\buv\b/i;

/** Leading-verb → approved-tool rewrites, each for a rule whose reason names that tool. First match wins; order so longer verbs precede prefixes. */
const RULES: { match: RegExp; replace: string; label: string; names: RegExp }[] = [
  { match: /^npm\s+install\b/, replace: 'pnpm install', label: '`npm install` → `pnpm install`', names: PNPM },
  { match: /^npm\s+ci\b/, replace: 'pnpm install --frozen-lockfile', label: '`npm ci` → `pnpm install --frozen-lockfile`', names: PNPM },
  { match: /^npm\s+add\b/, replace: 'pnpm add', label: '`npm add` → `pnpm add`', names: PNPM },
  { match: /^npm\s+i\b/, replace: 'pnpm install', label: '`npm i` → `pnpm install`', names: PNPM },
  { match: /^yarn\s+install\b/, replace: 'pnpm install', label: '`yarn install` → `pnpm install`', names: PNPM },
  { match: /^yarn\s+add\b/, replace: 'pnpm add', label: '`yarn add` → `pnpm add`', names: PNPM },
  { match: /^pip3?\s+install\b/, replace: 'uv pip install', label: '`pip install` → `uv pip install`', names: UV },
  { match: /^python3?\b/, replace: 'uv run python', label: '`python` → `uv run python`', names: UV },
];

/**
 * Returns a safe in-flight rewrite for a single style/tooling-violation command, or null when the
 * command is compound, contains shell expansion, or has no safe mapping (caller should warn instead).
 */
export function rewriteStyleCommand(command: string, reason: string): StyleRewrite | null {
  const cmd = command.trim();
  // Only rewrite a clean single command. Any shell plumbing/expansion → null (the gate warns), so we
  // never rewrite half of a `npm install && rm -rf …` or a `python $UNSAFE` we can't reason about.
  if (/[|&;<>`$\n(){}]/.test(cmd)) return null;
  for (const rule of RULES) {
    if (rule.match.test(cmd) && rule.names.test(reason)) {
      return { rewritten: cmd.replace(rule.match, rule.replace), note: `Rewrote per repo convention: ${rule.label}` };
    }
  }
  return null;
}
