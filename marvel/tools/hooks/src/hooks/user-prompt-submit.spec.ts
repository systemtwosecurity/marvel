/**
 * UserPromptSubmit Hook Tests
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handleUserPromptSubmit } from './user-prompt-submit';
import type { SyncHookJSONOutput, UserPromptSubmitHookInput } from '../sdk-types';

function additionalContextOf(result: SyncHookJSONOutput): string | undefined {
  const output = result.hookSpecificOutput;
  return output && 'additionalContext' in output ? output.additionalContext : undefined;
}

describe('UserPromptSubmit Hook', () => {
  let tempRunDir: string | undefined;
  const originalEnv = process.env.MARVEL_RUN_DIR;
  const originalRunId = process.env.MARVEL_RUN_ID;

  beforeEach(async () => {
    // Create a temp run directory for tests that need it
    tempRunDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-test-run-'));
    // Create a minimal run.json so getRunDir() finds it
    await fs.writeFile(
      path.join(tempRunDir, 'run.json'),
      JSON.stringify({
        runId: 'test-run',
        startedAt: new Date().toISOString(),
        correctionCount: 0,
        toolCallCount: 0,
        recentActivity: [],
        packInjectionCounts: {},
      }),
    );
    process.env.MARVEL_RUN_DIR = tempRunDir;
  });

  afterEach(async () => {
    // Restore original env
    if (originalEnv) {
      process.env.MARVEL_RUN_DIR = originalEnv;
    } else {
      delete process.env.MARVEL_RUN_DIR;
    }
    if (originalRunId) process.env.MARVEL_RUN_ID = originalRunId;
    else delete process.env.MARVEL_RUN_ID;
    // Clean up temp directory
    if (tempRunDir) {
      await fs.rm(tempRunDir, { recursive: true, force: true });
      tempRunDir = undefined;
    }
  });

  describe('handleUserPromptSubmit', () => {
    it('should return empty object for normal messages (no reflection prompt)', async () => {
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Please update the file',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      // New implementation returns empty object unless reflection is triggered
      // The hook captures guidance but doesn't inject context for normal messages
      expect(additionalContextOf(result)).toBeUndefined();
    });

    it('should handle empty prompts gracefully', async () => {
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: '',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      // Should return empty object for empty prompts
      expect(result).toEqual({});
    });

    it('should handle whitespace-only prompts', async () => {
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: '   ',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      expect(result).toEqual({});
    });

    it('should not block on errors', async () => {
      // Even with unusual input, should not throw
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Test message',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      // Should always succeed (fail-open) - no decision field on SyncHookJSONOutput
      expect(result).toBeDefined();
    });

    it('should return feedback when correction is detected', async () => {
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'No, use tabs instead of spaces',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      // Should return additionalContext with feedback
      // Either simple capture message or reflection prompt (if multiple corrections accumulated)
      const context = additionalContextOf(result) || '';
      expect(context).toMatch(/MARVEL (captured|noticed)/);
    });

    it('records deprecation corrections against the resolved run state', async () => {
      delete process.env.MARVEL_RUN_ID;
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt:
          'The weekly and monthly timers are not used. For recipes we only use the kitchen timer.',
      } as UserPromptSubmitHookInput;

      await handleUserPromptSubmit(input);

      const guidance = JSON.parse(
        (await fs.readFile(path.join(tempRunDir!, 'guidance.jsonl'), 'utf8')).trim(),
      ) as { runId: string; type: string; reflectionStatus: string };
      expect(guidance).toMatchObject({
        runId: 'test-run',
        type: 'correction',
        reflectionStatus: 'pending',
      });
      const runState = JSON.parse(
        await fs.readFile(path.join(tempRunDir!, 'run.json'), 'utf8'),
      ) as { correctionCount: number };
      expect(runState.correctionCount).toBe(1);
    });

    it('captures a conversational correction the anchored patterns miss', async () => {
      // Wiring test: the hook has its own classifier wrapper, and a question
      // mark routes through a second call site. A correction phrased as a
      // question must still land as one — and only reaches the conversational
      // patterns if the wrapper forwards them at BOTH call sites.
      delete process.env.MARVEL_RUN_ID;
      for (const prompt of [
        'You already have a timer in the recipe page, so why does this add another?',
        'You already have a timer in the recipe page',
      ]) {
        await handleUserPromptSubmit({
          hook_event_name: 'UserPromptSubmit',
          prompt,
        } as UserPromptSubmitHookInput);
      }

      const lines = (await fs.readFile(path.join(tempRunDir!, 'guidance.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string });
      expect(lines.map((l) => l.type)).toEqual(['correction', 'correction']);
    });

    it('emits the lesson block for a prompt the corpus has rules about', async () => {
      // The terminal check for prompt-time injection: buildPromptInjection is
      // unit-tested on its own, but nothing else proves the handler actually
      // puts its output on additionalContext where the model reads it.
      const result = await handleUserPromptSubmit({
        hook_event_name: 'UserPromptSubmit',
        prompt:
          'plan the fix for the flaky cart test — the jest mock is shared between tests and we need to reset it in the fixture',
      } as UserPromptSubmitHookInput);

      const additionalContext = (result.hookSpecificOutput as { additionalContext?: string })
        ?.additionalContext;
      expect(additionalContext).toContain('MARVEL Context for this request');
      expect(additionalContext).toContain('/marvel-explain');
      // `/marvel-why` reads `lastInjection`, which this path never writes.
      expect(additionalContext).not.toContain('/marvel-why');
    });

    it('keeps both the capture note and the lesson block when a correction also retrieves', async () => {
      // These come from unrelated branches. Returning on the first present —
      // which the handler used to do — dropped the lessons on exactly the
      // prompts most likely to need them.
      const result = await handleUserPromptSubmit({
        hook_event_name: 'UserPromptSubmit',
        prompt:
          'no, do not share one jest mock between the cart tests — reset it in the fixture before each test instead',
      } as UserPromptSubmitHookInput);

      const additionalContext =
        (result.hookSpecificOutput as { additionalContext?: string })?.additionalContext ?? '';
      expect(additionalContext).toContain('MARVEL captured this as guidance');
      expect(additionalContext).toContain('MARVEL Context for this request');
    });

    it('should not return feedback for non-correction messages', async () => {
      const input = {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Please update the config file',
      } as UserPromptSubmitHookInput;

      const result = await handleUserPromptSubmit(input);

      // Normal messages should not get feedback
      expect(additionalContextOf(result)).toBeUndefined();
    });
  });

  describe('MARVEL_SUPPRESS_CAPTURE', () => {
    // Guards the self-ingestion loop: MARVEL spawns `claude -p` to generalize a
    // lesson, that child records MARVEL's own prompt as user guidance, and the
    // next promote run harvests it.
    const CORRECTION = 'no, use tabs not spaces in this file';
    const guidanceRows = async () => {
      const raw = await fs
        .readFile(path.join(tempRunDir as string, 'guidance.jsonl'), 'utf-8')
        .catch(() => '');
      return raw.split('\n').filter(Boolean);
    };

    afterEach(() => {
      delete process.env.MARVEL_SUPPRESS_CAPTURE;
    });

    it('records guidance when the marker is absent', async () => {
      delete process.env.MARVEL_SUPPRESS_CAPTURE;

      await handleUserPromptSubmit({
        hook_event_name: 'UserPromptSubmit',
        prompt: CORRECTION,
      } as UserPromptSubmitHookInput);

      // Establishes the control: this prompt IS normally captured, so the
      // assertion below is about the marker and not about an inert fixture.
      expect(await guidanceRows()).toHaveLength(1);
    });

    it('records nothing when MARVEL_SUPPRESS_CAPTURE=1', async () => {
      process.env.MARVEL_SUPPRESS_CAPTURE = '1';

      await handleUserPromptSubmit({
        hook_event_name: 'UserPromptSubmit',
        prompt: CORRECTION,
      } as UserPromptSubmitHookInput);

      expect(await guidanceRows()).toHaveLength(0);
    });

    it('ignores values other than "1" so an unrelated export cannot silence capture', async () => {
      process.env.MARVEL_SUPPRESS_CAPTURE = 'true';

      await handleUserPromptSubmit({
        hook_event_name: 'UserPromptSubmit',
        prompt: CORRECTION,
      } as UserPromptSubmitHookInput);

      expect(await guidanceRows()).toHaveLength(1);
    });
  });
});
