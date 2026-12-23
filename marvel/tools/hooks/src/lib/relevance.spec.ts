import { compileGlob } from './relevance';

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
