/**
 * SDK Type Contract Tests
 *
 * Validates that MARVEL's assumptions about the Claude Agent SDK remain correct.
 * If these tests fail after an SDK upgrade, review sdk-types.ts and handler signatures.
 *
 * Three levels of validation:
 * 1. SDK runtime constants (HOOK_EVENTS) match our handler coverage
 * 2. Handler functions accept SDK-shaped inputs and return SyncHookJSONOutput
 * 3. Daemon handler map and CLI switch cover the same set of hooks
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
  PreToolUseHookInput,
  PostToolUseHookInput,
  PostToolUseFailureHookInput,
  UserPromptSubmitHookInput,
  SessionStartHookInput,
  StopHookInput,
  PermissionRequestHookInput,
  SyncHookJSONOutput,
} from './sdk-types';
import { handlePreToolUse } from './hooks/pre-tool-use';
import { handlePostToolUse } from './hooks/post-tool-use';
import { handlePostToolUseFailure } from './hooks/post-tool-use-failure';
import { handleUserPromptSubmit } from './hooks/user-prompt-submit';
import { handleSessionStart } from './hooks/session-start';
import { handleStop } from './hooks/stop';
import { handlePermissionRequest } from './hooks/permission-request';
import { HOOK_HANDLERS } from './hooks/registry';
import { VALID_HOOK_EVENTS } from './schema/settings-types';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Convert PascalCase to kebab-case (e.g. "PreToolUse" → "pre-tool-use") */
function kebabCase(s: string): string {
  return s.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * Parse the HOOK_EVENTS tuple out of an sdk.d.ts source string.
 *
 * Split from the file-reading half so the failure branches are reachable
 * without an SDK on disk.
 */
function parseHookEvents(dts: string): string[] {
  const match = dts.match(
    /export declare const HOOK_EVENTS: readonly \[([^\]]+)\]/,
  );
  if (!match) {
    throw new Error(
      'Could not find HOOK_EVENTS in SDK type declarations — SDK structure may have changed',
    );
  }
  // SDK releases differ in quote style, so accept either, and name the SDK when neither is found.
  const events = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (events.length === 0) {
    throw new Error(
      'Parsed HOOK_EVENTS as empty — the SDK declaration format may have changed',
    );
  }
  return events;
}

/**
 * Extract HOOK_EVENTS from the SDK's type declarations.
 *
 * The SDK is ESM-only (sdk.mjs), which Jest CJS can't dynamically import.
 * Instead we parse the authoritative readonly tuple from sdk.d.ts:
 *   export declare const HOOK_EVENTS: readonly ["PreToolUse", "PostToolUse", ...];
 */
function loadHookEventsFromSdk(): string[] {
  // The SDK ships exports-only manifests that block require.resolve from
  // finding package.json. Resolve the dts entry point and walk up instead.
  let sdkDir: string;
  try {
    const dtsPath = require.resolve('@anthropic-ai/claude-agent-sdk');
    sdkDir = path.dirname(dtsPath);
  } catch {
    // Fallback: locate the installed copy under .pnpm.
    const root = path.resolve(__dirname, '../../../..');
    const pnpm = path.join(root, 'node_modules/.pnpm');
    const match = fs
      .readdirSync(pnpm)
      .find((d) => d.startsWith('@anthropic-ai+claude-agent-sdk@'));
    if (!match) {
      throw new Error('Could not locate installed @anthropic-ai/claude-agent-sdk');
    }
    sdkDir = path.join(pnpm, match, 'node_modules/@anthropic-ai/claude-agent-sdk');
  }
  return parseHookEvents(fs.readFileSync(path.join(sdkDir, 'sdk.d.ts'), 'utf-8'));
}

/** Base fields every hook input must include */
const BASE_INPUT = {
  session_id: 'test-session',
  transcript_path: '/tmp/test-transcript',
  cwd: '/tmp',
} as const;

// ── HOOK_EVENTS extraction ──────────────────────────────────────────────────

describe('parseHookEvents', () => {
  const tuple = (body: string) =>
    `export declare const HOOK_EVENTS: readonly [${body}];\n`;

  it.each([
    ['double quotes', '"PreToolUse", "PostToolUse"'],
    ['single quotes', "'PreToolUse', 'PostToolUse'"],
  ])('extracts the tuple written with %s', (_label, body) => {
    expect(parseHookEvents(tuple(body))).toEqual(['PreToolUse', 'PostToolUse']);
  });

  // An empty result would pass for "no hook events", so a format the parser cannot read must throw.
  it('throws rather than returning [] when the tuple holds no quoted token', () => {
    expect(() => parseHookEvents(tuple('`PreToolUse`'))).toThrow(
      /Parsed HOOK_EVENTS as empty/,
    );
  });

  it('throws when the declaration is absent entirely', () => {
    expect(() => parseHookEvents('export declare const OTHER = 1;\n')).toThrow(
      /Could not find HOOK_EVENTS/,
    );
  });
});

// ── SDK HOOK_EVENTS Coverage ────────────────────────────────────────────────

describe('SDK Type Contract', () => {
  // Parsed from the SDK's sdk.d.ts at test time
  const HOOK_EVENTS = loadHookEventsFromSdk();

  describe('HOOK_EVENTS coverage', () => {
    it('should export HOOK_EVENTS as a non-empty array', () => {
      expect(Array.isArray(HOOK_EVENTS)).toBe(true);
      expect(HOOK_EVENTS.length).toBeGreaterThan(0);
    });

    it('CANARY: SDK hook events have not changed unexpectedly', () => {
      // Pin the set we know about — if SDK adds/removes events, this flags it.
      // Update this list when upgrading @anthropic-ai/claude-agent-sdk.
      // Last verified against @anthropic-ai/claude-agent-sdk 0.3.354.
      const expectedEvents = [
        'ConfigChange',
        'CwdChanged',
        'DirectoryAdded',
        'Elicitation',
        'ElicitationResult',
        'FileChanged',
        'InstructionsLoaded',
        'Interrupt',
        'MessageDisplay',
        'Notification',
        'PermissionDenied',
        'PermissionRequest',
        'PostCompact',
        'PostModelSwitch',
        'PostToolBatch',
        'PostToolUse',
        'PostToolUseFailure',
        'PreCompact',
        'PreModelSwitch',
        'PreSkillShellCommand',
        'PreToolUse',
        'SessionEnd',
        'SessionStart',
        'Setup',
        'Stop',
        'StopFailure',
        'SubagentStart',
        'SubagentStop',
        'TaskCompleted',
        'TaskCreated',
        'TeammateIdle',
        'UserPromptExpansion',
        'UserPromptSubmit',
        'WorktreeCreate',
        'WorktreeRemove',
      ];
      expect([...HOOK_EVENTS].sort()).toEqual(expectedEvents);
    });

    it('VALID_HOOK_EVENTS covers every SDK hook event', () => {
      // The runtime allow-list used to validate settings files must not lag the
      // SDK: HookEventType aliases the SDK union, so omitting a new event is not
      // a type error — it silently rejects a valid settings file and skews the
      // /marvel-status denominator. settings-types.ts claims this test guards
      // that; this is the assertion that makes the claim true.
      expect([...VALID_HOOK_EVENTS].sort()).toEqual([...HOOK_EVENTS].sort());
    });

    it('all daemon-handled hooks map to valid SDK events or MARVEL extensions', () => {
      // State-bearing handlers that compose externally and are NOT in
      // the shared HOOK_HANDLERS registry. Keep this list tight — anything
      // additionalcomposed in daemon.ts/cli.ts but not in the registry
      // belongs here.
      const stateBearingHooks = ['session-start', 'session-end', 'pre-compact'];

      // Real source of truth — derived from the registry that both daemon.ts
      // and cli.ts mount, so a handler only one of them knows fails here.
      const allDaemonHooks = [
        ...Object.keys(HOOK_HANDLERS),
        ...stateBearingHooks,
      ];

      // MARVEL-only hooks that are NOT in the SDK (internal extensions)
      const marvelOnlyHooks = new Set(['format-lint', 'promote']);

      const sdkEventSet = new Set(HOOK_EVENTS.map((e) => kebabCase(e)));

      for (const hook of allDaemonHooks) {
        if (marvelOnlyHooks.has(hook)) continue;
        expect(sdkEventSet).toContain(hook);
      }
    });

    it('CLI and daemon mount the same handler registry', () => {
      // The CLI (cli.ts) and daemon (daemon.ts) both import HOOK_HANDLERS
      // from registry.ts. As long as that registry is the single source of
      // truth, parity is structural — the only way they can diverge is if
      // one entry point adds an inline handler outside the registry. This
      // assertion just pins that contract.
      expect(typeof HOOK_HANDLERS).toBe('object');
      expect(Object.keys(HOOK_HANDLERS).length).toBeGreaterThan(0);
      // Every value is a function (handler).
      for (const [key, handler] of Object.entries(HOOK_HANDLERS)) {
        expect(typeof handler).toBe('function');
        expect(key).toMatch(/^[a-z][a-z0-9-]*$/);
      }
    });

    it('no SDK events are unhandled (excluding intentional opt-outs)', () => {
      // MARVEL subscribes to every SDK hook event — even observe-only ones.
      // Active handlers shape Claude Code behavior; observe-only handlers
      // log the event and return {} so we can study usage before deciding
      // what to do with it.
      const activeHandlers = new Set([
        'session-start',
        'user-prompt-submit',
        'pre-tool-use',
        'post-tool-use',
        'stop',
        'permission-request',
        'session-end',
        'pre-compact',
        'post-tool-use-failure',
        'subagent-start',
        'subagent-stop',
        'notification',
        'teammate-idle',
        'task-completed',
      ]);
      const observeOnlyHandlers = new Set([
        'post-tool-batch',
        'config-change',
        'cwd-changed',
        'elicitation',
        'elicitation-result',
        'file-changed',
        'instructions-loaded',
        'permission-denied',
        'post-compact',
        'stop-failure',
        'task-created',
        'user-prompt-expansion',
      ]);
      // Setup has its own entry point (init/maintenance) and isn't
      // currently routed through marvel-hook.sh.
      //
      // message-display is acknowledged here and not yet subscribed.
      //
      // worktree-create / worktree-remove ARE handled by marvel-hook.sh, but
      // by its dedicated shell path (scripts/agent-worktree.sh), NOT this JSON
      // daemon/CLI registry: WorktreeCreate's stdout must be a bare worktree
      // path, and an observe-only `{}` makes Claude Code treat `{}` as the path
      // and abort. So they are unsubscribed from the daemon on purpose.
      const intentionallyUnsubscribed = new Set([
        'setup',
        'message-display',
        'worktree-create',
        'worktree-remove',
        // Added by claude-agent-sdk 0.3.220. Fires when a directory joins the
        // session workspace (e.g. /add-dir) — workspace topology, the same
        // class as worktree-create/worktree-remove above, and not a learning
        // signal MARVEL acts on (no lesson to inject, no correction to
        // capture, no run state to advance). Opted out deliberately, not
        // because the canary complained.
        'directory-added',
        // Added by claude-agent-sdk 0.3.280. A model change mid-session is
        // session metadata, not a learning signal: nothing to inject, correct,
        // or advance. Also opted out in INTENTIONALLY_UNSUBSCRIBED_EVENTS
        // (settings-types.ts) so /marvel-status doesn't count them as missing.
        'pre-model-switch',
        'post-model-switch',
        // Added by claude-agent-sdk 0.3.335 and 0.3.332. MARVEL has no handler for
        // either; both are in INTENTIONALLY_UNSUBSCRIBED_EVENTS too.
        'interrupt',
        'pre-skill-shell-command',
      ]);

      const sdkKebab = HOOK_EVENTS.map((e) => kebabCase(e));
      const unhandled = sdkKebab.filter(
        (e) =>
          !activeHandlers.has(e) &&
          !observeOnlyHandlers.has(e) &&
          !intentionallyUnsubscribed.has(e),
      );

      expect(unhandled).toEqual([]);
    });
  });

  // ── Handler Input/Output Contracts ──────────────────────────────────────

  describe('Handler input/output contracts', () => {
    const originalRunDir = process.env.MARVEL_RUN_DIR;
    const originalMarvelRoot = process.env.MARVEL_ROOT;
    const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
    let isolatedRoot: string;

    beforeEach(() => {
      isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-sdk-contract-'));
      fs.mkdirSync(path.join(isolatedRoot, 'marvel', 'packs'), { recursive: true });
      delete process.env.MARVEL_RUN_DIR;
      process.env.MARVEL_ROOT = path.join(isolatedRoot, 'marvel');
      process.env.CLAUDE_PROJECT_DIR = isolatedRoot;
    });

    afterEach(() => {
      if (originalRunDir) {
        process.env.MARVEL_RUN_DIR = originalRunDir;
      } else {
        delete process.env.MARVEL_RUN_DIR;
      }
      if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
      else delete process.env.MARVEL_ROOT;
      if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
      else delete process.env.CLAUDE_PROJECT_DIR;
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    });

    it('handlePreToolUse accepts PreToolUseHookInput shape', async () => {
      const input: PreToolUseHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/test.txt' },
        tool_use_id: 'test-tool-use-1',
      };

      const result = await handlePreToolUse(input);
      expectValidOutput(result);
    });

    it('handlePostToolUse accepts PostToolUseHookInput shape', () => {
      const input: PostToolUseHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/test.txt' },
        tool_response: 'file contents',
        tool_use_id: 'test-tool-use-2',
      };

      const result = handlePostToolUse(input);
      expectValidOutput(result);
    });

    it('handlePostToolUseFailure accepts PostToolUseFailureHookInput shape', async () => {
      const input: PostToolUseFailureHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'exit 1' },
        tool_use_id: 'test-tool-use-3',
        error: 'Command failed with exit code 1',
      };

      const result = await handlePostToolUseFailure(input);
      expectValidOutput(result);
    });

    it('handleUserPromptSubmit accepts UserPromptSubmitHookInput shape', async () => {
      const input: UserPromptSubmitHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'test prompt for contract validation',
      };

      const result = await handleUserPromptSubmit(input);
      expectValidOutput(result);
    });

    it('handleSessionStart accepts SessionStartHookInput shape', async () => {
      const input: SessionStartHookInput = {
        ...BASE_INPUT,
        cwd: isolatedRoot,
        hook_event_name: 'SessionStart',
        source: 'startup',
      };

      const result = await handleSessionStart(input);
      expectValidOutput(result);
      expect(fs.readdirSync(path.join(isolatedRoot, 'marvel', 'runs'))).toHaveLength(1);
    }, 15_000);

    it('handleStop accepts StopHookInput shape', async () => {
      const input: StopHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'Stop',
        stop_hook_active: true,
      };

      const result = await handleStop(input);
      expectValidOutput(result);
    });

    it('handlePermissionRequest accepts PermissionRequestHookInput shape', async () => {
      const input: PermissionRequestHookInput = {
        ...BASE_INPUT,
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'echo hello' },
      };

      const result = await handlePermissionRequest(input);
      expectValidOutput(result);
    });
  });

  // ── SyncHookJSONOutput Shape Validation ─────────────────────────────────

  describe('SyncHookJSONOutput shape validation', () => {
    it('empty object is valid SyncHookJSONOutput', () => {
      const output: SyncHookJSONOutput = {};
      expect(output).toEqual({});
    });

    it('output with systemMessage is valid', () => {
      const output: SyncHookJSONOutput = { systemMessage: 'test context' };
      expect(output).toHaveProperty('systemMessage', 'test context');
    });

    it('output with continue flag is valid', () => {
      const output: SyncHookJSONOutput = { continue: true };
      expect(output).toHaveProperty('continue', true);
    });

    it('output with decision is valid', () => {
      const output: SyncHookJSONOutput = { decision: 'approve' };
      expect(output).toHaveProperty('decision', 'approve');
    });

    it('output with hookSpecificOutput for PreToolUse is valid', () => {
      const output: SyncHookJSONOutput = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      };
      expect(output.hookSpecificOutput).toHaveProperty(
        'hookEventName',
        'PreToolUse',
      );
    });

    it('output with hookSpecificOutput for UserPromptSubmit is valid', () => {
      const output: SyncHookJSONOutput = {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: 'injected context',
        },
      };
      expect(output.hookSpecificOutput).toHaveProperty(
        'hookEventName',
        'UserPromptSubmit',
      );
    });

    it('output with hookSpecificOutput for PermissionRequest is valid', () => {
      const output: SyncHookJSONOutput = {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow' },
        },
      };
      expect(output.hookSpecificOutput).toHaveProperty(
        'hookEventName',
        'PermissionRequest',
      );
    });
  });
});

// ── Assertion Helpers ─────────────────────────────────────────────────────

/**
 * Validates that a handler result conforms to SyncHookJSONOutput shape.
 * Handlers must return an object (possibly empty) with only known keys.
 */
function expectValidOutput(result: SyncHookJSONOutput): void {
  expect(result).toBeDefined();
  expect(typeof result).toBe('object');
  expect(result).not.toBeNull();

  // All known top-level keys of SyncHookJSONOutput
  const validKeys = new Set([
    'continue',
    'suppressOutput',
    'stopReason',
    'decision',
    'systemMessage',
    'reason',
    'hookSpecificOutput',
  ]);

  for (const key of Object.keys(result)) {
    expect(validKeys).toContain(key);
  }

  // If hookSpecificOutput is present, it must have hookEventName
  if (result.hookSpecificOutput) {
    expect(result.hookSpecificOutput).toHaveProperty('hookEventName');
  }
}
