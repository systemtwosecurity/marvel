/**
 * Convention auto-rewrite.
 */

import { rewriteStyleCommand } from './style-rewrite';

describe('rewriteStyleCommand', () => {
  it.each([
    ['npm install lodash --save-dev', 'pnpm install lodash --save-dev'],
    ['npm i', 'pnpm install'],
    ['npm ci', 'pnpm install --frozen-lockfile'],
    ['npm add zod', 'pnpm add zod'],
    ['yarn install', 'pnpm install'],
    ['yarn add react', 'pnpm add react'],
    ['pip install requests', 'uv pip install requests'],
    ['pip3 install requests==2.0', 'uv pip install requests==2.0'],
    ['python script.py --flag', 'uv run python script.py --flag'],
    ['python3 -m pytest', 'uv run python -m pytest'],
  ])('rewrites `%s` → `%s`', (input, expected) => {
    expect(rewriteStyleCommand(input, 'Use pnpm or uv')?.rewritten).toBe(expected);
  });

  it('preserves the args after the rewritten verb', () => {
    const out = rewriteStyleCommand('npm install @scope/pkg@1.2.3 -D', 'Use pnpm');
    expect(out?.rewritten).toBe('pnpm install @scope/pkg@1.2.3 -D');
    expect(out?.note).toMatch(/repo convention/i);
  });

  it.each([
    'npm install lodash && rm -rf /etc', // compound — don't rewrite half a chain
    'npm install $PKG', // variable expansion — can't reason about it
    'npm install `echo lodash`', // command substitution
    'echo npm install lodash', // npm not the leading command
    'pnpm install lodash', // already compliant
    'node script.js', // no rule
    'npm run build', // run is not install/add/ci/i — not a style-deny
  ])('falls back to warn (returns null) for `%s`', (cmd) => {
    expect(rewriteStyleCommand(cmd, 'Use pnpm or uv')).toBeNull();
  });

  it.each([
    ['yarn add react', 'Use npm'],
    ['npm install react', 'Use yarn'],
    ['python script.py', 'Use poetry run'],
    ['pip install requests', 'Use pnpm'],
  ])('leaves `%s` alone when the reason names another tool: %s', (cmd, reason) => {
    expect(rewriteStyleCommand(cmd, reason)).toBeNull();
  });
});
