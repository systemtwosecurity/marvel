/**
 * Guardrail Validator Tests
 */

import { resolve } from 'node:path';

import {
  isToolAllowed,
  isForbiddenPath,
  isSensitivePath,
  validateToolCall,
  suggestAlternatives,
} from './validator';
import { Guardrails, GuardrailViolation } from './types';
import { runWithCwdHint } from '../lib/paths';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const editableCoveragePaths = [
    '^services\\/orders\\/src\\/coverage(?:\\/(.*))?$',
    '^apps\\/site\\/src\\/pages\\/stores\\/[^/]+\\/coverage(?:\\/(.*))?$',
    '^packages\\/maps\\/coverage\\/build_(?:north|south)_tiles\\.py$',
  ];
  return { ...actual, repoConfig: () => ({ ...actual.DEFAULT_REPO_CONFIG, editableCoveragePaths }) };
});

describe('Guardrail Validator', () => {
  describe('isToolAllowed', () => {
    it('should allow all tools when no allowlist specified', () => {
      const guardrails: Guardrails = {};
      expect(isToolAllowed('Read', guardrails)).toBe(true);
      expect(isToolAllowed('Write', guardrails)).toBe(true);
    });

    it('should allow tools in allowlist', () => {
      const guardrails: Guardrails = {
        allowedTools: ['Read', 'Write'],
      };
      expect(isToolAllowed('Read', guardrails)).toBe(true);
      expect(isToolAllowed('Write', guardrails)).toBe(true);
    });

    it('should deny tools not in allowlist', () => {
      const guardrails: Guardrails = {
        allowedTools: ['Read'],
      };
      expect(isToolAllowed('Write', guardrails)).toBe(false);
    });
  });

  describe('isForbiddenPath', () => {
    it('should detect default forbidden paths', () => {
      const guardrails: Guardrails = {};
      expect(isForbiddenPath('node_modules/package/index.js', guardrails)).toBe(true);
      expect(isForbiddenPath('dist/bundle.js', guardrails)).toBe(true);
      expect(isForbiddenPath('coverage/report.json', guardrails)).toBe(true);
      expect(isForbiddenPath('Coverage/report.json', guardrails)).toBe(true);
      expect(isForbiddenPath('coverage/../src/app.ts', guardrails)).toBe(false);
      expect(isForbiddenPath('services\\orders\\src\\coverage\\delivery-zones.service.ts', guardrails)).toBe(
        false,
      );
      expect(isForbiddenPath('services\\orders\\src\\coverage\\coverage\\report.json', guardrails)).toBe(
        true,
      );
      expect(
        isForbiddenPath(
          'coverage/lcov-report/services/orders/src/coverage/delivery-zones.service.ts.html',
          guardrails,
        ),
      ).toBe(true);
      expect(
        isForbiddenPath('coverage/packages/maps/coverage/build_north_tiles.py', guardrails),
      ).toBe(true);
      expect(isForbiddenPath('docs/reports/coverage/report.json', guardrails)).toBe(true);
      expect(isForbiddenPath('services/orders/src/coverage/coverage/report.json', guardrails)).toBe(true);
      expect(
        isForbiddenPath(
          'htmlcov/services/orders/src/coverage/delivery-zones.service.ts.html',
          guardrails,
        ),
      ).toBe(true);
      expect(
        isForbiddenPath('services/api/scripts/nightly/coverage/report.json', guardrails),
      ).toBe(true);
      expect(isForbiddenPath('pnpm-lock.yaml', guardrails)).toBe(true);
    });

    it('should allow non-forbidden paths', () => {
      const guardrails: Guardrails = {};
      const repoRoot = resolve(process.cwd(), '../../..');
      expect(isForbiddenPath('src/app.ts', guardrails)).toBe(false);
      expect(
        isForbiddenPath('packages/ui/src/zone-coverage/zone-coverage.styles.ts', guardrails),
      ).toBe(false);
      expect(
        isForbiddenPath('services/orders/src/coverage/delivery-zones.service.ts', guardrails),
      ).toBe(false);
      runWithCwdHint(repoRoot, () => {
        expect(
          isForbiddenPath(
            resolve(repoRoot, 'services/orders/src/coverage/delivery-zones.service.ts'),
            guardrails,
          ),
        ).toBe(false);
      });
      expect(
        isForbiddenPath(
          resolve(repoRoot, '..', 'another-repo/services/orders/src/coverage/delivery-zones.service.ts'),
          guardrails,
          repoRoot,
        ),
      ).toBe(true);
      expect(
        isForbiddenPath('apps/site/src/pages/stores/[id]/coverage/ZoneLegend.tsx', guardrails),
      ).toBe(false);
      expect(isForbiddenPath('packages/maps/coverage/build_north_tiles.py', guardrails)).toBe(
        false,
      );
      expect(isForbiddenPath('packages/maps/coverage/build_south_tiles.py', guardrails)).toBe(
        false,
      );
    });

    it('should detect custom forbidden paths', () => {
      const guardrails: Guardrails = {
        forbiddenPaths: [/secrets\//],
      };
      expect(isForbiddenPath('secrets/api-key.txt', guardrails)).toBe(true);
    });
  });

  describe('isSensitivePath', () => {
    it('should detect default sensitive paths', () => {
      const guardrails: Guardrails = {};
      expect(isSensitivePath('infrastructure/terraform/main.tf', guardrails)).toBe(true);
      expect(isSensitivePath('auth/middleware.ts', guardrails)).toBe(true);
      expect(isSensitivePath('nx.json', guardrails)).toBe(true);
    });

    it('should allow non-sensitive paths', () => {
      const guardrails: Guardrails = {};
      expect(isSensitivePath('src/app.ts', guardrails)).toBe(false);
    });
  });

  describe('validateToolCall', () => {
    it('should pass validation for allowed operations', () => {
      const guardrails: Guardrails = {
        allowedTools: ['Read'],
      };

      expect(() => {
        validateToolCall('Read', { file_path: 'src/app.ts' }, guardrails);
      }).not.toThrow();
    });

    it('should throw for disallowed tools', () => {
      const guardrails: Guardrails = {
        allowedTools: ['Read'],
      };

      expect(() => {
        validateToolCall('Write', { file_path: 'src/app.ts' }, guardrails);
      }).toThrow(GuardrailViolation);
    });

    it('should throw for forbidden paths', () => {
      const guardrails: Guardrails = {};

      expect(() => {
        validateToolCall('Write', { file_path: 'pnpm-lock.yaml' }, guardrails);
      }).toThrow(GuardrailViolation);
    });
  });

  describe('suggestAlternatives', () => {
    it('should suggest alternatives for forbidden lock files', () => {
      const violation = new GuardrailViolation(
        'Cannot modify pnpm-lock.yaml',
        'forbidden_path',
        'error',
        { path: 'pnpm-lock.yaml' },
      );

      const alternatives = suggestAlternatives(violation);
      expect(alternatives).toContain('Use: pnpm install <package>');
    });

    it('should suggest alternatives for module boundaries', () => {
      const violation = new GuardrailViolation(
        'Module boundary violation',
        'module_boundary',
        'error',
      );

      const alternatives = suggestAlternatives(violation);
      expect(alternatives).toContain('Move shared code to a package');
    });
  });
});
