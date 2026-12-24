import { compileGlob, matchesWholePath } from './relevance';

describe('compileGlob', () => {
  it.each([
    // `**/` spans zero or more directories.
    ['src/**/x.ts', 'src/x.ts', true],
    ['src/**/x.ts', 'src/a/b/x.ts', true],
    ['**/package.json', 'package.json', true],
    ['**/package.json', 'apps/site/package.json', true],
    ['src/**/**/x.ts', 'src/x.ts', true],
    // ... at a directory boundary only.
    ['src/**/x.ts', 'src/ax.ts', false],
    ['**/migrations/**', 'services/api/data_migrations/0001.sql', false],
    ['**/migrations/**', 'data_migrations/0001.sql', false],
    ['src/a**/x.ts', 'src/ax.ts', false],
    // A leading `**/` is still not anchored to the path start.
    ['**/infrastructure/**', '/home/dev/repo/infrastructure/main.tf', true],
    // The pattern stays unanchored.
    ['src/**/x.ts', 'apps/site/src/x.ts', true],
    ['src/**/x.ts', 'mysrc/x.tsx', true],
    // `?` is one character other than `/`.
    ['v?/routes.py', 'api/v1/routes.py', true],
    ['v?/routes.py', 'api/v/routes.py', false],
    ['v?/routes.py', 'api/v12/routes.py', false],
    ['api?v1', 'api/v1', false],
    ['src/**/x?.ts', 'src/x1.ts', true],
    ['src/**/x?.ts', 'src/x.ts', false],
  ])('%s against %s is %s', (pattern, file, expected) => {
    expect(compileGlob(pattern)(file)).toBe(expected);
  });

  it('keeps a failed leading `**/` match linear in the path length', () => {
    const match = compileGlob('**/*.test.mjs');
    const deepPath = 'a/'.repeat(20_000);

    const startedAt = performance.now();
    expect(match(deepPath)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe('matchesWholePath', () => {
  it.each([
    ['**/*.ts', 'a.ts', true],
    ['**/*.ts', 'src/.config/a.ts', true],
    ['**/*.ts', 'a.tsx', false],
    ['**/*.js', 'package.json', false],
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'apps/x/src/a.ts', false],
    ['*.md', 'README.md', true],
    ['*.md', 'docs/README.md', false],
    ['**/*.{ts,tsx}', 'src/a.tsx', true],
    ['{src,test}/**/*.{c,h{,pp}}', 'test/x/a.hpp', true],
    ['{src,test}/**/*.{c,h{,pp}}', 'lib/x/a.hpp', false],
    ['src/{id}.ts', 'src/{id}.ts', true],
    ['src/[id]/?.ts', 'src/[id]/a.ts', true],
  ])('%s against %s is %s', (pattern, file, expected) => {
    expect(matchesWholePath(pattern, file)).toBe(expected);
  });
});
