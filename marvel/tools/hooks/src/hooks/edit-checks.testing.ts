import type { RepoConfig } from '../repo/config';

const format = 'pnpm exec oxfmt --no-error-on-unmatched-pattern';
const lint = 'pnpm exec node scripts/lint-fix.mjs --fix --no-error-on-unmatched-pattern';

/** Edit checks with every step a repository can configure, for the format-lint specs. */
export const EDIT_CHECKS: RepoConfig['editChecks'] = {
  '.ts': { format, lint, description: 'TypeScript' },
  '.tsx': { format, lint, description: 'TypeScript React' },
  '.js': { format, lint, description: 'JavaScript' },
  '.md': { format, description: 'Markdown' },
  '.json': { format, description: 'JSON' },
  '.py': {
    format: 'uv run ruff format',
    lint: 'uv run ruff check --fix --select=E',
    typecheck: 'uv run python tools/scripts/typecheck_file.py',
    typecheckRequires: 'tools/scripts/typecheck_file.py',
    description: 'Python',
  },
};
