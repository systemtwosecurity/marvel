/**
 * Setup Hook Tests
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { INIT_FAILURE_CONTEXT, PACK_VALIDATION_CONTEXT } from './session-start';
import { initMarvel, maintenance, handleSetup } from './setup';
import type { SetupHookInput } from '../types/claude-code-2.1';

describe('Setup Hook', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalMarvelRoot = process.env.MARVEL_ROOT;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  const originalRunId = process.env.MARVEL_RUN_ID;
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-setup-'));
    fs.mkdirSync(path.join(projectDir, 'marvel', 'packs'), { recursive: true });
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_ROOT = path.join(projectDir, 'marvel');
    delete process.env.MARVEL_RUN_DIR;
    delete process.env.MARVEL_RUN_ID;
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
    else delete process.env.MARVEL_ROOT;
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    if (originalRunId) process.env.MARVEL_RUN_ID = originalRunId;
    else delete process.env.MARVEL_RUN_ID;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  describe('initMarvel', () => {
    it('should return additionalContext with MARVEL status', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'init',
      };

      const result = await initMarvel(input);

      expect(result.hookSpecificOutput).toBeDefined();
      expect(result.hookSpecificOutput?.hookEventName).toBe('Setup');
      expect(result.hookSpecificOutput?.additionalContext).toContain('MARVEL');
      expect(fs.readdirSync(path.join(projectDir, 'marvel', 'runs'))).toHaveLength(1);
    });

    it('should include run ID in context', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'init',
      };

      const result = await initMarvel(input);

      // Assert the run ID itself, not the label around it: the contract is that
      // the context names the run that was just initialized, so downstream
      // /marvel-* commands can take it. How the label is formatted is not.
      const runId = process.env.MARVEL_RUN_ID;
      expect(runId).toBeTruthy();
      expect(result.hookSpecificOutput?.additionalContext).toContain(runId);
    });

    it('should handle missing trigger gracefully', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
      };

      const result = await initMarvel(input);

      // Should still return valid result
      expect(result.hookSpecificOutput).toBeDefined();
    });

    it('gives the model a fixed sentence for a pack validation issue and the user the issue', async () => {
      const packDir = path.join(projectDir, 'marvel', 'packs', 'alpha');
      fs.mkdirSync(packDir, { recursive: true });
      fs.writeFileSync(
        path.join(packDir, 'pack.json'),
        JSON.stringify({ name: 'QUOTED-FROM-FILE', version: '1.0.0', owner: 'team' }),
      );
      fs.writeFileSync(path.join(packDir, 'README.md'), '');
      fs.writeFileSync(path.join(packDir, 'guardrails.md'), '');

      const result = await initMarvel({ hook_event_name: 'Setup', trigger: 'init' });

      expect(result.systemMessage).toContain('QUOTED-FROM-FILE');
      expect(result.hookSpecificOutput?.additionalContext).toBe(
        `## MARVEL Active (init) — run \`${process.env.MARVEL_RUN_ID}\`\n\n${PACK_VALIDATION_CONTEXT}`,
      );
    });

    it('gives the model a fixed sentence when initialization fails and the user the error', async () => {
      fs.writeFileSync(path.join(projectDir, 'marvel', 'runs'), 'a file where the runs directory goes');

      const result = await initMarvel({ hook_event_name: 'Setup', trigger: 'init' });

      expect(result.systemMessage).toContain('Failed to fully initialize:');
      expect(result.hookSpecificOutput?.additionalContext).toBe(INIT_FAILURE_CONTEXT);
    });
  });

  describe('maintenance', () => {
    it('should return maintenance report', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'maintenance',
      };

      const result = await maintenance(input);

      expect(result.hookSpecificOutput).toBeDefined();
      expect(result.hookSpecificOutput?.additionalContext).toContain('Maintenance');
    });

    it('should include pack count in report', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'maintenance',
      };

      const result = await maintenance(input);

      expect(result.hookSpecificOutput?.additionalContext).toContain('Packs');
    });
  });

  describe('handleSetup', () => {
    it('should route to initMarvel for init-marvel hook', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'init',
      };

      const result = await handleSetup('init-marvel', input);

      // New format uses "MARVEL Active" instead of "MARVEL Initialized"
      expect(result.hookSpecificOutput?.additionalContext).toContain('MARVEL Active');
    });

    it('should route to maintenance for maintenance hook', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
        trigger: 'maintenance',
      };

      const result = await handleSetup('maintenance', input);

      expect(result.hookSpecificOutput?.additionalContext).toContain('Maintenance');
    });

    it('should handle unknown hook names gracefully', async () => {
      const input: SetupHookInput = {
        hook_event_name: 'Setup',
      };

      const result = await handleSetup('unknown-hook', input);

      // Should return empty object and not throw
      expect(result).toEqual({});
    });
  });
});
