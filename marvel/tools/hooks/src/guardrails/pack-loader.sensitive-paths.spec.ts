/**
 * A pack's sensitive_paths globs match exactly what `matchGlob` matches.
 *
 * applies_to paths and lesson claims already go through `matchGlob`, where `*`
 * stays inside one path segment. A sensitive_paths match overrides the
 * extension and path gates and carries the top weight, so a looser reading of
 * `*` there would inject a pack on files outside its scope.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setCwdHint } from '../lib/paths';
import { matchGlob } from '../lib/relevance';
import {
  calculatePackRelevance,
  clearPackCache,
  determineRelevantPacks,
  loadPack,
  type LoadedPack,
} from './pack-loader';

const PACK_NAME = 'sensitive-fixture';

describe('pack sensitive_paths follow matchGlob', () => {
  let tmpRoot: string | undefined;

  async function loadFixturePack(
    sensitivePaths: string[],
    appliesTo?: Record<string, unknown>,
  ): Promise<LoadedPack> {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-sensitive-'));
    const packDir = path.join(tmpRoot, 'marvel', 'packs', PACK_NAME);
    await fs.mkdir(packDir, { recursive: true });
    await fs.writeFile(
      path.join(packDir, 'pack.json'),
      JSON.stringify({
        name: PACK_NAME,
        description: 'fixture',
        sensitive_paths: sensitivePaths,
        ...(appliesTo ? { applies_to: appliesTo } : {}),
      }),
      'utf-8',
    );
    setCwdHint(tmpRoot);
    clearPackCache();
    const pack = await loadPack(PACK_NAME);
    if (!pack) throw new Error('fixture pack did not load');
    return pack;
  }

  const isSensitive = (pack: LoadedPack, filePath: string): boolean =>
    (pack.guardrails.sensitivePaths ?? []).some((matcher) => matcher.test(filePath));

  afterEach(async () => {
    setCwdHint(undefined);
    clearPackCache();
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = undefined;
  });

  it('does not claim an api directory nested deeper than services/*/api/**/*.py allows', async () => {
    // `*` has to stand for one directory under services/, and
    // parser/src/report_builder is three. The extension gate is there because a
    // false claim would override it and score the pack on a file outside its scope.
    const pack = await loadFixturePack(['services/*/api/**/*.py'], { extensions: ['.ts'] });
    const file = 'services/parser/src/report_builder/api/clients/orders_client.py';

    for (const filePath of [file, `/home/dev/shop/${file}`]) {
      expect(isSensitive(pack, filePath)).toBe(false);
      const relevance = calculatePackRelevance(filePath, pack);
      expect(relevance.reasons).not.toContain('File in sensitive path');
      expect(relevance.score).toBe(0);
      expect(determineRelevantPacks(filePath, [pack])).toEqual([]);
    }
  });

  it('keeps `*` inside one path segment', async () => {
    const pack = await loadFixturePack(['apps/*/e2e/**']);

    expect(isSensitive(pack, 'apps/site/e2e/login.spec.ts')).toBe(true);
    expect(isSensitive(pack, 'apps/site/src/e2e/login.spec.ts')).toBe(false);
    expect(calculatePackRelevance('apps/site/src/e2e/login.spec.ts', pack).reasons).not.toContain(
      'File in sensitive path',
    );
  });

  it('lets `**/` span zero or more directories', async () => {
    const pack = await loadFixturePack(['services/*/api/**/*.py']);

    expect(isSensitive(pack, 'services/worker/api/routes.py')).toBe(true);
    expect(isSensitive(pack, 'services/worker/api/v1/routes.py')).toBe(true);
    expect(isSensitive(pack, 'services/worker/api/v1/internal/routes.py')).toBe(true);
  });

  it('claims a file outside the extension gate', async () => {
    const pack = await loadFixturePack(['apps/gateway/**', 'nx.json'], { extensions: ['.py'] });

    for (const file of ['apps/gateway/src/routes/orders.controller.ts', 'nx.json']) {
      expect(isSensitive(pack, file)).toBe(true);
      const relevance = calculatePackRelevance(file, pack);
      expect(relevance.reasons).toContain('File in sensitive path');
      expect(relevance.score).toBeGreaterThan(0);
      expect(determineRelevantPacks(file, [pack])).toEqual([pack]);
    }
  });

  it.each([
    ['services/*/src/**/controller*.ts', 'services/api/src/orders/controller.ts', true],
    ['services/*/src/**/controller*.ts', 'services/api/src/orders/controllers/orders.controller.spec.ts', false],
    ['services/*/api/**/*.py', 'services/worker/api/v1/routes.py', true],
    ['services/*/api/**/*.py', 'services/worker/api/routes.py', true],
    ['apps/*/e2e/**', 'apps/site/src/e2e/login.spec.ts', false],
    ['**/migrations/**', 'services/api/migrations/0001_init.sql', true],
    ['**/migrations/**', 'services/api/data_migrations/0001.sql', false],
    ['marvel/specs/**/*.md', 'marvel/specs/README.md', true],
    ['node_modules/', 'apps/site/node_modules/react/index.js', true],
  ])('matches %s against %s as %s, the same as matchGlob', async (pattern, file, expected) => {
    const pack = await loadFixturePack([pattern]);

    expect(isSensitive(pack, file)).toBe(expected);
    expect(matchGlob(pattern, file)).toBe(expected);
  });
});
