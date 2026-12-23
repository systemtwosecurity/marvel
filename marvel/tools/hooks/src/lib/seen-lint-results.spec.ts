/**
 * Seen-Lint-Results Tests
 *
 * Signature stability + dedup decision logic + window expiry.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  lintSignature,
  loadSeenLint,
  reconcileLintEmission,
} from './seen-lint-results';

describe('seen-lint-results', () => {
  let runDir: string;
  const ORIGINAL_WINDOW = process.env.MARVEL_LINT_DEDUP_WINDOW_MS;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-seen-lint-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (ORIGINAL_WINDOW === undefined) {
      delete process.env.MARVEL_LINT_DEDUP_WINDOW_MS;
    } else {
      process.env.MARVEL_LINT_DEDUP_WINDOW_MS = ORIGINAL_WINDOW;
    }
  });

  describe('lintSignature', () => {
    it('returns "empty" sentinel for whitespace-only output', () => {
      expect(lintSignature('foo.ts', '')).toBe('empty');
      expect(lintSignature('foo.ts', '   \n  \n')).toBe('empty');
    });

    it('produces stable signatures for identical input', () => {
      const out = '  4:1  error  Unused variable  no-unused-vars';
      expect(lintSignature('foo.ts', out)).toBe(lintSignature('foo.ts', out));
    });

    it('produces different signatures for different content', () => {
      const a = '  4:1  error  Unused variable  no-unused-vars';
      const b = '  5:1  error  Unused variable  no-unused-vars';
      expect(lintSignature('foo.ts', a)).not.toBe(lintSignature('foo.ts', b));
    });

    it('normalizes leading absolute path noise so different worktrees collide', () => {
      const a = '/absolute/worktree-a/src/foo.ts\n  4:1  error  X  rule';
      const b = '/absolute/worktree-b/src/foo.ts\n  4:1  error  X  rule';
      expect(lintSignature('foo.ts', a)).toBe(lintSignature('foo.ts', b));
    });
  });

  describe('reconcileLintEmission', () => {
    it('emits on first sighting', () => {
      const decision = reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      expect(decision.shouldEmit).toBe(true);
      expect(decision.priorHits).toBe(0);
    });

    it('suppresses identical emission within window', () => {
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      const second = reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      expect(second.shouldEmit).toBe(false);
      expect(second.priorHits).toBeGreaterThanOrEqual(1);
    });

    it('emits when content changes', () => {
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      const second = reconcileLintEmission(runDir, '/p/foo.ts', 'err 1 plus more');
      expect(second.shouldEmit).toBe(true);
    });

    it('treats different files independently', () => {
      reconcileLintEmission(runDir, '/p/foo.ts', 'shared output');
      const other = reconcileLintEmission(runDir, '/p/bar.ts', 'shared output');
      expect(other.shouldEmit).toBe(true);
    });

    it('re-emits after the window expires (window=1ms)', async () => {
      process.env.MARVEL_LINT_DEDUP_WINDOW_MS = '1';
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      await new Promise((r) => setTimeout(r, 5));
      const second = reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      expect(second.shouldEmit).toBe(true);
    });

    it('persists state across calls', () => {
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      const state = loadSeenLint(runDir);
      expect(state.byFile['/p/foo.ts']).toBeDefined();
      expect(state.byFile['/p/foo.ts'].hits).toBe(1);
    });

    it('increments hit count on suppressed re-emits', () => {
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      reconcileLintEmission(runDir, '/p/foo.ts', 'err 1');
      const state = loadSeenLint(runDir);
      expect(state.byFile['/p/foo.ts'].hits).toBe(3);
    });
  });
});
