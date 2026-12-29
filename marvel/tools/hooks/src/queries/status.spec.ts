/**
 * Query Command Tests
 *
 * Tests for the MARVEL query commands (status, packs).
 */

import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeHookSettings } from '../lib/hook-settings.testing';
import { generateStatus, generatePacksList, handleQuery } from './status';

const projectRoot = path.resolve(__dirname, '../../../../..');
const originalClaudeProjectDir = process.env.CLAUDE_PROJECT_DIR;

beforeAll(() => {
  process.env.CLAUDE_PROJECT_DIR = projectRoot;
});

afterAll(() => {
  if (originalClaudeProjectDir === undefined) {
    delete process.env.CLAUDE_PROJECT_DIR;
  } else {
    process.env.CLAUDE_PROJECT_DIR = originalClaudeProjectDir;
  }
});

describe('Query Commands', () => {
  describe('generateStatus', () => {
    it('should return markdown status output', async () => {
      const result = await generateStatus();

      // Should be a string
      expect(typeof result).toBe('string');

      // Should contain status header (always present)
      expect(result).toContain('## MARVEL Session Status');

      // In CI without active run, it returns "No active MARVEL run detected"
      // In local dev with active run, it returns full status with sections
      // Both are valid - we just verify the output format is correct
      const hasActiveRun = result.includes('### Run Information');
      if (hasActiveRun) {
        expect(result).toContain('### Session Metrics');
      } else {
        expect(result).toMatch(/No active MARVEL run detected|Unable to read session state/);
      }
    });

    it('should handle missing run directory gracefully', async () => {
      const result = await generateStatus();

      // Should return either valid status or "no active run" message
      expect(result).toMatch(/MARVEL Session Status/);
    });

    describe('with two runs on disk', () => {
      let tmpRoot: string;

      function writeRun(runId: string, startedAt: string, mtimeSeconds: number): void {
        const runDir = path.join(tmpRoot, 'marvel', 'runs', runId);
        fs.mkdirSync(runDir, { recursive: true });
        const runJson = path.join(runDir, 'run.json');
        fs.writeFileSync(runJson, JSON.stringify({ runId, sessionId: runId, startedAt }));
        fs.utimesSync(runJson, mtimeSeconds, mtimeSeconds);
      }

      beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-status-runs-'));
        process.env.CLAUDE_PROJECT_DIR = tmpRoot;
      });

      afterEach(() => {
        process.env.CLAUDE_PROJECT_DIR = projectRoot;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      });

      // The real input: run-a starts first, run-b starts later, then run-a's SessionEnd hook
      // rewrites run-a's run.json, so run-a's file is the most recently modified.
      it('reports the later-started run, not the run.json written last', async () => {
        const now = Math.floor(Date.now() / 1000);
        writeRun('run-a', new Date((now - 7200) * 1000).toISOString(), now);
        writeRun('run-b', new Date((now - 3600) * 1000).toISOString(), now - 60);

        const result = await generateStatus();

        expect(result).toContain('| Run ID | `run-b` |');
      });
    });
  });

  describe('generatePacksList', () => {
    it('should return markdown packs output', async () => {
      const result = await generatePacksList();

      // Should be a string
      expect(typeof result).toBe('string');

      // Should contain expected sections
      expect(result).toContain('## MARVEL Packs');
      expect(result).toContain('| Pack | Lessons | Categories | Extensions |');
    });

    it('should list available packs', async () => {
      const result = await generatePacksList();

      // Should show pack count
      expect(result).toMatch(/\d+ packs/);
      expect(result).toMatch(/\d+ lessons/);
    });
  });

  describe('handleQuery', () => {
    it('should route to status query', async () => {
      const result = await handleQuery('status');

      expect(result).toContain('MARVEL Session Status');
    });

    it('should route to packs query', async () => {
      const result = await handleQuery('packs');

      expect(result).toContain('MARVEL Packs');
    });

    it('should handle unknown query gracefully', async () => {
      const result = await handleQuery('unknown-query');

      expect(result).toContain('Unknown query');
    });
  });
});

describe('CLI Query Integration', () => {
  let installedProject: string;

  beforeAll(() => {
    installedProject = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-cli-project-'));
    writeHookSettings(installedProject);
  });
  afterAll(() => fs.rmSync(installedProject, { recursive: true, force: true }));

  // These tests verify the CLI can be invoked without stdin
  // They use child_process to actually run the CLI

  const cliPath = path.join(__dirname, '..', 'cli.ts');
  it('should run status query without stdin input', () => {
    // Run CLI with NO stdin - this should work now
    const result = execSync(`pnpm exec tsx ${cliPath} query status`, {
      cwd: projectRoot,
      encoding: 'utf-8',
      timeout: 10000,
    });

    expect(result).toContain('MARVEL Session Status');
  });

  it('should run packs query without stdin input', () => {
    // Run CLI with NO stdin - this should work now
    const result = execSync(`pnpm exec tsx ${cliPath} query packs`, {
      cwd: projectRoot,
      encoding: 'utf-8',
      timeout: 10000,
    });

    expect(result).toContain('MARVEL Packs');
  });

  it('should fail gracefully for unknown query', () => {
    const result = spawnSync('pnpm', ['exec', 'tsx', cliPath, 'query', 'unknown'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      timeout: 10000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown query: unknown');
    expect(result.stderr).toContain('Usage:');
  });

  it('returns non-zero for invalid review-context arguments', () => {
    const result = spawnSync('pnpm', ['exec', 'tsx', cliPath, 'review-context', '--unknown'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      timeout: 10000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown review-context argument: --unknown');
    expect(result.stderr).toContain('Usage: cli.cjs review-context');
  });

  it('returns zero with machine-readable health for a clean run', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-cli-health-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({
        runId: 'cli-health-run',
        sessionId: 'test-codex',
        startedAt: new Date().toISOString(),
        activePacks: [],
        packVersions: {},
        toolCallCount: 0,
        correctionCount: 0,
        pendingLessons: 0,
        recentActivity: [],
        packInjectionCounts: {},
      }),
    );
    try {
      const result = spawnSync('pnpm', ['exec', 'tsx', cliPath, 'query', 'health'], {
        cwd: projectRoot,
        encoding: 'utf-8',
        timeout: 10000,
        env: {
          ...process.env,
          MARVEL_RUN_DIR: runDir,
          CLAUDE_PROJECT_DIR: installedProject,
          CLAUDE_SESSION_ID: '',
          CLAUDE_CODE_SESSION_ID: '',
          CLAUDECODE: '',
          CODEX_THREAD_ID: 'test-codex',
        },
      });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: true,
        runId: 'cli-health-run',
        hookFailures: 0,
        missingHooks: [],
        issues: [],
      });
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('returns non-zero with machine-readable health for an unhealthy run', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-cli-health-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({
        runId: 'cli-unhealthy-run',
        sessionId: 'test-codex-unhealthy',
        startedAt: new Date().toISOString(),
        activePacks: [],
        packVersions: {},
        toolCallCount: 0,
        correctionCount: 0,
        pendingLessons: 0,
        recentActivity: [],
        packInjectionCounts: {},
      }),
    );
    fs.writeFileSync(
      path.join(runDir, 'hook-health.jsonl'),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        hookType: 'pre-tool-use',
        phase: 'test failure',
        message: 'test hook failure',
        fingerprint: 'test-fingerprint',
      })}\n`,
    );
    try {
      const result = spawnSync('pnpm', ['exec', 'tsx', cliPath, 'query', 'health'], {
        cwd: projectRoot,
        encoding: 'utf-8',
        timeout: 10000,
        env: {
          ...process.env,
          MARVEL_RUN_DIR: runDir,
          CLAUDE_PROJECT_DIR: installedProject,
          CLAUDE_SESSION_ID: '',
          CLAUDE_CODE_SESSION_ID: '',
          CLAUDECODE: '',
          CODEX_THREAD_ID: 'test-codex-unhealthy',
        },
      });

      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        runId: 'cli-unhealthy-run',
        hookFailures: 1,
        issues: ['1 hook failure occurrence(s) recorded'],
      });
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("reports the calling Claude session's run, not a newer run from another session", () => {
    const marvelRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-cli-session-')), 'marvel');
    const writeRun = (runId: string, sessionId: string, startedAt: string) => {
      fs.mkdirSync(path.join(marvelRoot, 'runs', runId), { recursive: true });
      fs.writeFileSync(
        path.join(marvelRoot, 'runs', runId, 'run.json'),
        JSON.stringify({ runId, sessionId, startedAt, activePacks: [], packVersions: {}, recentActivity: [] }),
      );
    };
    fs.mkdirSync(path.join(marvelRoot, 'packs'), { recursive: true });
    writeRun('own-run', 'own-session', new Date(Date.now() - 60_000).toISOString());
    writeRun('foreign-run', 'foreign-session', new Date().toISOString());
    try {
      const result = spawnSync('pnpm', ['exec', 'tsx', cliPath, 'query', 'health'], {
        cwd: projectRoot,
        encoding: 'utf-8',
        timeout: 10000,
        env: {
          ...process.env,
          MARVEL_ROOT: marvelRoot,
          MARVEL_RUN_DIR: '',
          CLAUDE_PROJECT_DIR: path.dirname(marvelRoot),
          CLAUDE_SESSION_ID: '',
          CLAUDE_CODE_SESSION_ID: 'own-session',
          CODEX_THREAD_ID: '',
        },
      });

      expect(JSON.parse(result.stdout)).toMatchObject({ runId: 'own-run' });
    } finally {
      fs.rmSync(path.dirname(marvelRoot), { recursive: true, force: true });
    }
  });
});
