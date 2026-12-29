/**
 * What a correction sends off the machine, driven through the UserPromptSubmit hook. Nothing below
 * the hook is replaced: only PostHog's endpoint, which is the network.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CORRECTION_TEXT_MAX_LENGTH } from '../events/contract';
import { settleTelemetry, type EmitDeps } from '../events/emit';
import { fakePostHog, type DeliveredEvent } from '../events/fake-posthog.testing';
import type { UserPromptSubmitHookInput } from '../sdk-types';
import { handleUserPromptSubmit } from './user-prompt-submit';

const FAKE_GITHUB_TOKEN = ['ghp', '_', 'a1B2c3D4'.repeat(5)].join('');
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const NOW = new Date('2026-12-09T10:00:00.000Z');
const CORRECTION = 'No, use jest fixtures instead of live data';

const ENVELOPE = {
  author: 'octo-cat',
  author_known: true,
  agent: 'claude-code',
  repo_commit: HEAD_SHA.slice(0, 12),
  schema_version: 1,
  $geoip_disable: true,
};

function promptInput(prompt: string): UserPromptSubmitHookInput {
  return { hook_event_name: 'UserPromptSubmit', prompt } as UserPromptSubmitHookInput;
}

describe('a correction typed at the prompt', () => {
  const original = { runDir: process.env.MARVEL_RUN_DIR };
  let runDir: string;
  let sent: DeliveredEvent[];
  let gitLookups: number;
  let telemetry: EmitDeps;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-correction-'));
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({
        runId: 'test-run',
        startedAt: NOW.toISOString(),
        correctionCount: 0,
        toolCallCount: 0,
        recentActivity: [],
        packInjectionCounts: {},
      }),
    );
    process.env.MARVEL_RUN_DIR = runDir;
    const posthog = fakePostHog();
    sent = posthog.delivered;
    gitLookups = 0;
    telemetry = {
      transport: posthog.transport,
      project: posthog.project,
      env: { CLAUDECODE: '1' },
      git: (args) => {
        gitLookups += 1;
        const query = args.join(' ');
        if (query === 'config --get github.user') return 'octo-cat';
        return query === 'rev-parse HEAD' ? HEAD_SHA : null;
      },
      logPath: null,
      now: () => NOW,
    };
  });

  afterEach(async () => {
    await settleTelemetry();
    if (original.runDir === undefined) delete process.env.MARVEL_RUN_DIR;
    else process.env.MARVEL_RUN_DIR = original.runDir;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  async function submit(prompt: string, deps: EmitDeps = telemetry): Promise<void> {
    await handleUserPromptSubmit(promptInput(prompt), { telemetry: deps });
    await settleTelemetry();
  }

  function guidanceRows(): { type: string; content: string }[] {
    return fs
      .readFileSync(path.join(runDir, 'guidance.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; content: string });
  }

  it('sends one event with the text, the category and who sent it, and still writes the local line', async () => {
    await submit(CORRECTION);

    expect(sent).toEqual([
      {
        event: 'marvel_correction',
        distinct_id: 'octo-cat',
        timestamp: NOW.toISOString(),
        properties: { text: CORRECTION, category: 'testing', ...ENVELOPE },
      },
    ]);
    expect(guidanceRows()).toMatchObject([{ type: 'correction', content: CORRECTION }]);
  });

  describe('what the correction was said to', () => {
    const originalRoot = process.env.MARVEL_ROOT;
    let repo: string;
    let transcriptPath: string;

    beforeEach(() => {
      repo = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-repo-'));
      fs.mkdirSync(path.join(repo, 'marvel', 'packs'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'tools', 'agent-skills'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'tools', 'agent-skills', 'stages.json'),
        JSON.stringify({ stages: [{ name: 'build', skill: 'marvel-build' }, { name: 'plan', skill: 'marvel-plan' }] }),
      );
      process.env.MARVEL_ROOT = path.join(repo, 'marvel');
      transcriptPath = path.join(repo, 'session.jsonl');
    });

    afterEach(() => {
      if (originalRoot === undefined) delete process.env.MARVEL_ROOT;
      else process.env.MARVEL_ROOT = originalRoot;
      fs.rmSync(repo, { recursive: true, force: true });
    });

    // The shape Claude Code writes: each answer names its model, and the skill it ran under when there was one.
    const answer = (model: string, attributionSkill?: string, extra: object = {}) =>
      JSON.stringify({ type: 'assistant', message: { model, content: [] }, ...(attributionSkill ? { attributionSkill } : {}), ...extra });

    async function submitAfter(lines: string[]): Promise<void> {
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
      await handleUserPromptSubmit(
        { ...promptInput(CORRECTION), transcript_path: transcriptPath },
        { telemetry },
      );
      await settleTelemetry();
    }

    it('sends the model and skill of the last answer, and the stage that skill is', async () => {
      await submitAfter([
        answer('claude-fable-5-2', 'marvel-plan'),
        answer('claude-opus-5-5', 'marvel-build'),
        answer('<synthetic>'),
        answer('claude-haiku-5', 'marvel-review', { isSidechain: true }),
        JSON.stringify({ type: 'user', message: { content: 'go on' } }),
      ]);

      expect(sent.map(({ properties }) => properties)).toEqual([
        {
          text: CORRECTION,
          category: 'testing',
          skill: 'marvel-build',
          stage: 'build',
          model: 'claude-opus-5-5',
          ...ENVELOPE,
        },
      ]);
    });

    it('sends a skill that is not a stage without a stage, and a plugin skill by its full name', async () => {
      await submitAfter([answer('claude-opus-5-5', 'nx:nx-workspace')]);

      expect(sent.map(({ properties }) => properties)).toEqual([
        { text: CORRECTION, category: 'testing', skill: 'nx:nx-workspace', model: 'claude-opus-5-5', ...ENVELOPE },
      ]);
    });

    it('sends the model alone when the last answer ran under no skill', async () => {
      await submitAfter([answer('claude-opus-5-5', 'marvel-build'), answer('claude-opus-5-5')]);

      expect(sent.map(({ properties }) => properties)).toEqual([
        { text: CORRECTION, category: 'testing', model: 'claude-opus-5-5', ...ENVELOPE },
      ]);
    });

    it('still sends the correction when the transcript is missing', async () => {
      await handleUserPromptSubmit(
        { ...promptInput(CORRECTION), transcript_path: path.join(repo, 'missing.jsonl') },
        { telemetry },
      );
      await settleTelemetry();

      expect(sent.map(({ properties }) => properties)).toEqual([
        { text: CORRECTION, category: 'testing', ...ENVELOPE },
      ]);
    });
  });

  it('sends the text without a planted secret, and a second event that counts it', async () => {
    await submit(`No, do not export GH_PAT, pass ${FAKE_GITHUB_TOKEN} through the keychain`);

    expect(sent.map(({ event, properties }) => ({ event, ...properties }))).toEqual([
      {
        event: 'marvel_correction',
        text: 'No, do not export GH_PAT, pass [REDACTED_GH_TOKEN] through the keychain',
        ...ENVELOPE,
      },
      {
        event: 'marvel_scrub',
        source: 'correction',
        replacements: 1,
        kinds: { gh_token: 1 },
        ...ENVELOPE,
      },
    ]);
    expect(JSON.stringify(sent)).not.toContain(FAKE_GITHUB_TOKEN);
    expect(JSON.stringify(guidanceRows())).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it('cuts a long correction after scrubbing it, so a secret at the limit leaves no fragment', async () => {
    const lead = `No, that is wrong. ${'x'.repeat(CORRECTION_TEXT_MAX_LENGTH)}`.slice(
      0,
      CORRECTION_TEXT_MAX_LENGTH - 10,
    );

    await submit(`${lead} ${FAKE_GITHUB_TOKEN} and more`);

    const [correction] = sent;
    expect(correction.properties).toMatchObject({ text_truncated: true });
    const { text } = correction.properties as { text: string };
    expect(text).toHaveLength(CORRECTION_TEXT_MAX_LENGTH);
    expect(text.endsWith(' [REDACTED')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('ghp_');
  });

  it('sends nothing for a prompt that is not a correction', async () => {
    await submit('Please update the config file');

    expect(sent).toEqual([]);
    expect(guidanceRows()).toMatchObject([{ type: 'task_start' }]);
  });

  it.each(['0', 'off'])('sends nothing when MARVEL_TELEMETRY is %s, and still writes the local line', async (setting) => {
    await submit(CORRECTION, { ...telemetry, env: { MARVEL_TELEMETRY: setting } });

    expect(sent).toEqual([]);
    expect(guidanceRows()).toMatchObject([{ type: 'correction', content: CORRECTION }]);
  });

  it('answers before the record starts its lookups, and sends the correction afterwards', async () => {
    let sendStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });
    const posthog = fakePostHog();
    const watched: EmitDeps = {
      ...telemetry,
      transport: (url, options) => {
        sendStarted();
        return posthog.transport(url, options);
      },
    };

    const result = await handleUserPromptSubmit(promptInput(CORRECTION), { telemetry: watched });

    expect(result.hookSpecificOutput).toMatchObject({ hookEventName: 'UserPromptSubmit' });
    expect(gitLookups).toBe(0);
    await Promise.all([started, settleTelemetry()]);
    expect(posthog.delivered.map(({ event }) => event)).toEqual(['marvel_correction']);
  });
});
