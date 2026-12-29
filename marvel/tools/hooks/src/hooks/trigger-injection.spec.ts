/**
 * Command, content and failure triggers, driven through the two hooks that fire them, against a
 * small corpus on disk. Nothing below the hooks is replaced: only PostHog's endpoint, which is
 * the network.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { settleTelemetry, type EmitDeps } from '../events/emit';
import { fakePostHog, type DeliveredEvent } from '../events/fake-posthog.testing';
import { clearPackCache } from '../guardrails/pack-loader';
import { readInjections } from '../lib/injection-log';
import { lessonId } from '../lib/lesson-key';
import { injectTriggeredLessons } from '../lib/trigger-injection';
import type { PostToolUseFailureHookInput, PreToolUseHookInput } from '../sdk-types';
import { SESSION_CONTEXT_LIMITS } from '../types/implicit-marvel';
import { handlePostToolUseFailure } from './post-tool-use-failure';
import { clearInjectionCache, handlePreToolUse, resetInjectionState } from './pre-tool-use';
import { handleCodexHook } from '../codex-adapter';
import { runWithRequestHints } from '../lib/paths';

const SESSION = 'trigger-session';

const examples = { match: ['m one', 'm two'], near_miss: ['n one', 'n two'] };
const row = (title: string, fields: Record<string, unknown>): string =>
  JSON.stringify({
    timestamp: '2026-07-01T00:00:00Z',
    title,
    actionable: `Do this for ${title}.`,
    // A suffix no test file has, so the path trigger never shows these lessons.
    applies_to: { extensions: ['.zz'] },
    ...fields,
  });

const STACKED = 'Target main from a stacked pull request';
const BACKGROUND = 'A background job dies with its session';
const PROMISE = 'Prefer await over a then chain';
const REPRODUCE = 'Save the output of a failing run';
const PATH_RULE = 'Keep routes thin';
const BULK = [0, 1, 2, 3, 4].map((i) => `Bulk command rule ${i}`);

const LESSONS = [
  row(STACKED, {
    applies_on_command: { patterns: ['\\bgh pr create\\b.* --base (?!main\\b)'], examples },
  }),
  // This pattern rejects `& &`, so a doubled ampersand shows as a miss.
  row(BACKGROUND, { applies_on_command: { patterns: ['[^&>|\\s]\\s*&\\s*$'], examples } }),
  row(PROMISE, {
    applies_on_content: { patterns: ['\\.then\\('], extensions: ['.ts'], examples },
  }),
  row(REPRODUCE, { applies_on_failure: { patterns: ['\\bmake test\\b'], examples } }),
  row(PATH_RULE, {
    applies_to: { paths: ['src/api/**'] },
    applies_on_content: { patterns: ['router\\.use\\('], extensions: ['.ts'], examples },
  }),
  ...BULK.map((title) =>
    row(title, {
      actionable: `${title}: ${'x'.repeat(500)}`,
      applies_on_command: { patterns: ['^bulk-command\\b'], examples },
    }),
  ),
];

function bash(command: string, extra: Record<string, unknown> = {}): PreToolUseHookInput {
  return {
    session_id: SESSION,
    transcript_path: '/tmp/transcript',
    cwd: '/tmp',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'tool-use',
    ...extra,
  };
}

function edit(toolInput: Record<string, unknown>, toolName = 'Edit'): PreToolUseHookInput {
  return { ...bash(''), tool_name: toolName, tool_input: toolInput };
}

function failed(
  command: string,
  extra: Record<string, unknown> = {},
): PostToolUseFailureHookInput {
  return {
    session_id: SESSION,
    transcript_path: '/tmp/transcript',
    cwd: '/tmp',
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'tool-use',
    error: 'Command failed with exit code 1',
    ...extra,
  };
}

const contextOf = (result: { hookSpecificOutput?: unknown }): string | undefined =>
  (result.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext;

const entryFor = (title: string): string =>
  `- **${title}** _(demo, \`${lessonId('demo', title)}\`)_\n  Do this for ${title}.`;

describe('command, content and failure triggers', () => {
  const original = { root: process.env.MARVEL_ROOT, runDir: process.env.MARVEL_RUN_DIR };
  let root: string;
  let runDir: string;
  let sent: DeliveredEvent[];
  let telemetry: EmitDeps;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-triggers-'));
    const packDir = path.join(root, 'marvel', 'packs', 'demo');
    runDir = path.join(root, 'marvel', 'runs', 'run-1');
    fs.mkdirSync(packDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, 'pack.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0', owner: 'test' }),
    );
    fs.writeFileSync(path.join(packDir, 'lessons.jsonl'), `${LESSONS.join('\n')}\n`);
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'run-1', sessionId: SESSION }),
    );
    process.env.MARVEL_ROOT = path.join(root, 'marvel');
    process.env.MARVEL_RUN_DIR = runDir;
    clearPackCache();
    clearInjectionCache();
    const posthog = fakePostHog();
    sent = posthog.delivered;
    telemetry = {
      transport: posthog.transport,
      project: posthog.project,
      env: {},
      git: () => null,
      logPath: null,
    };
  });

  afterEach(async () => {
    await settleTelemetry();
    for (const [key, value] of [
      ['MARVEL_ROOT', original.root],
      ['MARVEL_RUN_DIR', original.runDir],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearPackCache();
    clearInjectionCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('a command trigger', () => {
    it('injects the lesson body before a Bash call its pattern matches', async () => {
      const result = await handlePreToolUse(bash('gh pr create --fill --base feat/parent'));

      expect(result.hookSpecificOutput).toEqual({
        hookEventName: 'PreToolUse',
        additionalContext: `## MARVEL rules for this command\n\n${entryFor(STACKED)}`,
      });
    });

    it('injects nothing before a near miss', async () => {
      expect(await handlePreToolUse(bash('gh pr create --fill --base main'))).toEqual({});
    });

    it('matches a call made with run_in_background as the command followed by an ampersand', async () => {
      const foreground = await handlePreToolUse(bash('sleep 600'));
      const background = await handlePreToolUse({
        ...bash('sleep 600'),
        tool_input: { command: 'sleep 600', run_in_background: true },
      });

      expect(contextOf(foreground)).toBeUndefined();
      expect(contextOf(background)).toContain(entryFor(BACKGROUND));
    });

    it('matches a command that already ends in an ampersand and is also run in the background', async () => {
      const background = await handlePreToolUse({
        ...bash('sleep 600 &'),
        tool_input: { command: 'sleep 600 &', run_in_background: true },
      });

      expect(contextOf(background)).toContain(entryFor(BACKGROUND));
    });

    it('injects nothing for a command the gate denies, since it will not run', async () => {
      const result = await handlePreToolUse(bash('rm -rf /etc; gh pr create --base feat/parent'));

      expect(result.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
      expect(contextOf(result) ?? '').not.toContain('MARVEL rules');
    });

    it('injects a lesson once per session, again after compaction, and separately in a subagent', async () => {
      const command = bash('gh pr create --base feat/parent');
      const inSubagent = bash('gh pr create --base feat/parent', { agent_id: 'agent-7' });

      expect(contextOf(await handlePreToolUse(command))).toContain(STACKED);
      clearInjectionCache();
      expect(await handlePreToolUse(command)).toEqual({});

      expect(contextOf(await handlePreToolUse(inSubagent))).toContain(STACKED);
      expect(await handlePreToolUse(inSubagent)).toEqual({});

      resetInjectionState(SESSION);
      expect(contextOf(await handlePreToolUse(command))).toContain(STACKED);
    });

    it('shows a few lessons a call and the rest on later calls, each output under the hook cap', async () => {
      const outputs = [
        await handlePreToolUse(bash('bulk-command one')),
        await handlePreToolUse(bash('bulk-command two')),
        await handlePreToolUse(bash('bulk-command three')),
      ].map((result) => contextOf(result) ?? '');

      const shown = outputs.map((output) => BULK.filter((title) => output.includes(`**${title}**`)));
      expect(shown).toEqual([BULK.slice(0, 3), BULK.slice(3), []]);
      for (const output of outputs) {
        expect(output.length).toBeLessThanOrEqual(SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP);
      }
    });

    it('leaves a lesson that does not fit the room it is given for a later call', async () => {
      const subject = { kind: 'command' as const, text: 'bulk-command' };
      const roomForOne = '## MARVEL rules for this command'.length + 700;

      const first = await injectTriggeredLessons(subject, { sessionId: SESSION, maxChars: roomForOne });
      const second = await injectTriggeredLessons(subject, { sessionId: SESSION, maxChars: roomForOne });

      expect(first?.length).toBeLessThanOrEqual(roomForOne);
      expect(BULK.filter((title) => first?.includes(title))).toEqual([BULK[0]]);
      expect(BULK.filter((title) => second?.includes(title))).toEqual([BULK[1]]);
    });
  });

  describe('a content trigger', () => {
    const floating = 'loadUser(id).then(setUser);';

    it("injects when an edit's new text matches, after the lessons the path brings", async () => {
      const context = contextOf(
        await handlePreToolUse(
          edit({ file_path: 'src/api/routes.ts', old_string: 'x', new_string: floating }),
        ),
      );

      expect(context).toContain(`**${PATH_RULE}**`);
      expect(context).toContain(`## MARVEL rules for what this edit adds\n\n${entryFor(PROMISE)}`);
      expect(context?.indexOf(PATH_RULE)).toBeLessThan(context?.indexOf(PROMISE) ?? -1);
    });

    it('states a lesson once when the path and the content both bring it on one edit', async () => {
      const added = 'router.use(authGuard);';

      const context =
        contextOf(
          await handlePreToolUse(
            edit({ file_path: 'src/api/routes.ts', old_string: 'x', new_string: added }),
          ),
        ) ?? '';
      const elsewhere = await handlePreToolUse(
        edit({ file_path: 'lib/server.ts', old_string: 'x', new_string: added }),
      );

      expect(context.split(`**${PATH_RULE}**`)).toHaveLength(2);
      expect(context).not.toContain('MARVEL rules for what this edit adds');
      expect(elsewhere).toEqual({});
    });

    it('injects for the lines a Codex patch adds to a file, and not for the lines it removes', async () => {
      const patch = (...lines: string[]) =>
        runWithRequestHints({ via: 'daemon' }, () =>
          handleCodexHook('pre-tool-use', {
            session_id: SESSION,
            hook_event_name: 'PreToolUse',
            tool_name: 'apply_patch',
            tool_input: { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
          }),
        );

      const removed = await patch('*** Update File: lib/user.ts', '@@', `-${floating}`, '+await loadUser(id);');
      const added = await patch(
        '*** Update File: lib/other.ts',
        '@@',
        '+const a = 1;',
        '*** Update File: lib/user.ts',
        '@@',
        `+${floating}`,
      );

      expect(removed).toEqual({});
      expect(contextOf(added)).toBe(`## MARVEL rules for what this edit adds\n\n${entryFor(PROMISE)}`);
    });

    it('injects for the content of a Write', async () => {
      const result = await handlePreToolUse(
        edit({ file_path: 'lib/user.ts', content: `export function run() {\n  ${floating}\n}\n` }, 'Write'),
      );

      expect(contextOf(result)).toBe(`## MARVEL rules for what this edit adds\n\n${entryFor(PROMISE)}`);
    });

    it.each([
      ['the match is only in the text being replaced', { file_path: 'lib/user.ts', old_string: floating, new_string: 'await loadUser(id);' }],
      ['the file is not of a type the trigger names', { file_path: 'docs/user.md', old_string: 'x', new_string: floating }],
      ['the new text is a near miss', { file_path: 'lib/user.ts', old_string: 'x', new_string: 'const then = 1;' }],
    ])('injects nothing when %s', async (_label, toolInput) => {
      expect(await handlePreToolUse(edit(toolInput))).toEqual({});
    });
  });

  describe('a failure trigger', () => {
    it('injects the lessons declared for a failed test command', async () => {
      const result = await handlePostToolUseFailure(failed('make test --jobs=1'));

      expect(result.hookSpecificOutput).toEqual({
        hookEventName: 'PostToolUseFailure',
        additionalContext: `## MARVEL rules for this failure\n\n${entryFor(REPRODUCE)}`,
      });
    });

    it.each([
      ['a failed command no trigger names', failed('make build')],
      ['a command the user interrupted', failed('make test', { is_interrupt: true })],
      ['a failed tool that is not Bash', failed('make test', { tool_name: 'Read' })],
    ])('injects nothing for %s', async (_label, input) => {
      expect(await handlePostToolUseFailure(input)).toEqual({});
    });

    it('injects once per session, and independently of the command trigger kind', async () => {
      await handlePreToolUse(bash('make test'));

      expect(contextOf(await handlePostToolUseFailure(failed('make test')))).toContain(REPRODUCE);
      expect(await handlePostToolUseFailure(failed('make test VERBOSE=1'))).toEqual({});
    });
  });

  describe('the record of an injection', () => {
    it('sends the lesson id, pack and trigger kind, and none of the text that matched', async () => {
      await handlePreToolUse(bash('gh pr create --base feat/secret-branch'), { telemetry });
      await handlePostToolUseFailure(failed('make test secret-project'), { telemetry });
      await handlePreToolUse(
        edit({ file_path: 'src/api/routes.ts', old_string: 'x', new_string: 'secretCall().then(done);' }),
        { telemetry },
      );
      await settleTelemetry();

      expect(
        sent.map(({ event, properties }) => ({ event, ...properties })).sort((a, b) =>
          JSON.stringify(a).localeCompare(JSON.stringify(b)),
        ),
      ).toEqual(
        [
          [STACKED, 'command'],
          [REPRODUCE, 'failure'],
          [PATH_RULE, 'path'],
          [PROMISE, 'content'],
        ]
          .map(([title, trigger]) => ({
            event: 'marvel_lesson_injected',
            lesson_id: lessonId('demo', title),
            pack: 'demo',
            trigger,
            author_known: false,
            agent: 'none',
            repo_commit: 'unknown',
            schema_version: 1,
            $geoip_disable: true,
          }))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      );
      expect(JSON.stringify(sent)).not.toMatch(/secret|Target main|routes\.ts/);
    });

    it('sends nothing when MARVEL_TELEMETRY is 0, and still injects', async () => {
      const silenced = { ...telemetry, env: { MARVEL_TELEMETRY: '0' } };

      const result = await handlePreToolUse(bash('gh pr create --base feat/parent'), {
        telemetry: silenced,
      });
      await settleTelemetry();

      expect(contextOf(result)).toContain(STACKED);
      expect(sent).toEqual([]);
    });

    it('logs the injection for the utility ledger under its trigger kind', async () => {
      await handlePreToolUse(bash('gh pr create --base feat/parent'));

      expect(readInjections(runDir)).toEqual([
        {
          timestamp: expect.any(String),
          file: 'trigger:command',
          packs: ['demo'],
          lessons: [{ pack: 'demo', title: STACKED }],
        },
      ]);
    });
  });
});
