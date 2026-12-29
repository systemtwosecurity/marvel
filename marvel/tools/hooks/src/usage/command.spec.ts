import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runUsage, UsageArgumentError } from './command';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const RECENT = '2026-12-08T09:00:00.000Z';
const OLDER = '2026-12-01T09:00:00.000Z';
const STALE = '2026-10-01T09:00:00.000Z';
const SECRET = 'sk-live-HUNTER2-do-not-print';
const PROJECT_DIR = '-Users-someone-code-acme-secret-project';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(prefix: string, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

function repo(): string {
  return tree('usage-repo-', {
    '.claude/skills/marvel-grill/SKILL.md': '# grill\n',
    '.claude/skills/marvel-plan/SKILL.md': '# plan\n',
    '.claude/skills/marvel-never-used/SKILL.md': '# never\n',
    'tools/agent-skills/renames.json': JSON.stringify({ grilling: 'marvel-grill' }),
  });
}

function jsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

let toolId = 0;

function skillCall(sessionId: string, skill: string, timestamp = RECENT): unknown {
  return toolCall(sessionId, 'Skill', { skill, args: SECRET }, timestamp);
}

function toolCall(
  sessionId: string,
  name: string,
  input: Record<string, unknown>,
  timestamp = RECENT,
): unknown {
  toolId += 1;
  return {
    type: 'assistant',
    sessionId,
    timestamp,
    cwd: `/home/someone/code/acme-secret-project`,
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: `thinking about ${SECRET}` },
        { type: 'tool_use', id: `toolu_${toolId}`, name, input },
      ],
    },
  };
}

function slash(sessionId: string, command: string, timestamp = RECENT): unknown {
  toolId += 1;
  return {
    type: 'user',
    uuid: `u-${toolId}`,
    sessionId,
    timestamp,
    message: {
      role: 'user',
      content: `<command-message>x</command-message>\n<command-name>/${command}</command-name>\n<command-args>${SECRET}</command-args>`,
    },
  };
}

async function report(home: string, args: string[] = []): Promise<string> {
  return runUsage(['skills', ...args], { home, repoRoot: repo(), now: NOW });
}

function row(markdown: string, name: string): string[] {
  const line = markdown.split('\n').find((candidate) => candidate.startsWith(`| ${name} |`));
  if (!line) throw new Error(`no row for ${name}`);
  return line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

describe('usage skills', () => {
  it('counts Skill tool calls and typed slash commands per skill, with distinct sessions', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/session-a.jsonl`]: jsonl([
        skillCall('session-a', 'marvel-plan'),
        slash('session-a', 'marvel-plan'),
        toolCall('session-a', 'Bash', { command: `echo ${SECRET}` }),
        toolCall('session-a', 'mcp__linear__get_issue', { id: 'ABC-1' }),
      ]),
      [`.claude/projects/${PROJECT_DIR}/session-b.jsonl`]: jsonl([
        slash('session-b', 'marvel-plan', OLDER),
        skillCall('session-b', 'nx:nx-workspace'),
      ]),
      [`.claude/projects/${PROJECT_DIR}/session-b/subagents/agent-1.jsonl`]: jsonl([
        toolCall('session-b', 'Bash', { command: 'ls' }),
      ]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-plan')).toEqual(['marvel-plan', '3', '2', '2026-12-08', '1', '2', '0']);
    expect(row(markdown, 'nx:nx-workspace')).toEqual(['nx:nx-workspace', '1', '1', '2026-12-08', '1', '0', '0']);
    expect(row(markdown, 'Bash')).toEqual(['Bash', '2', '2']);
    expect(row(markdown, 'mcp:linear')).toEqual(['mcp:linear', '1', '1']);
    expect(markdown).toContain('Sessions read: 2 (Claude Code 2, Codex 0)');
  });

  it('counts a pre-rename skill name under its new marvel- name', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([
        skillCall('s', 'grilling'),
        slash('s', 'grilling'),
        skillCall('s', 'marvel-grill'),
      ]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-grill')).toEqual(['marvel-grill', '3', '1', '2026-12-08', '2', '1', '0']);
    expect(markdown).not.toMatch(/\| grilling \|/);
  });

  it('lists a repo skill nobody used with zero', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([skillCall('s', 'marvel-plan')]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-never-used')).toEqual(['marvel-never-used', '0', '0', '-', '0', '0', '0']);
  });

  it('prints no message text, paths, project names, session ids or skill arguments', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/session-secret-id.jsonl`]: jsonl([
        skillCall('session-secret-id', 'marvel-plan'),
        slash('session-secret-id', 'marvel-grill'),
        toolCall('session-secret-id', 'Read', { file_path: `/home/someone/${SECRET}` }),
        { type: 'user', sessionId: 'session-secret-id', timestamp: RECENT, message: { role: 'user', content: SECRET } },
      ]),
      '.codex/sessions/2026/12/08/rollout-codex-secret-id.jsonl': jsonl([
        {
          timestamp: RECENT,
          type: 'session_meta',
          payload: { id: 'codex-secret-id', cwd: '/home/someone/code/acme-secret-project' },
        },
        {
          timestamp: RECENT,
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call-1',
            name: 'exec',
            input: `sed -n '1,80p' /home/someone/code/acme-secret-project/.claude/skills/marvel-plan/SKILL.md # ${SECRET}`,
          },
        },
      ]),
    });

    for (const output of [await report(home), await report(home, ['--json'])]) {
      expect(output).toContain('marvel-plan');
      for (const forbidden of [SECRET, 'acme', 'secret-project', 'secret-id', '/Users', PROJECT_DIR, home]) {
        expect(output).not.toContain(forbidden);
      }
    }
  });

  it('counts a Codex read of a repo skill file, never prints one of another repo, and counts its tool calls', async () => {
    const home = tree('usage-home-', {
      '.codex/sessions/2026/12/08/rollout-a.jsonl': jsonl([
        { timestamp: RECENT, type: 'session_meta', payload: { id: 'thread-a' } },
        {
          timestamp: RECENT,
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call-1',
            name: 'exec',
            input: "cat .agents/skills/grilling/SKILL.md",
          },
        },
        {
          timestamp: RECENT,
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call-3',
            name: 'exec',
            input: 'sed -n 1,40p ../other-repo/.agents/skills/other-repo-helper/SKILL.md',
          },
        },
        {
          timestamp: RECENT,
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'call-2', name: 'wait', arguments: '{}' },
        },
        {
          timestamp: RECENT,
          type: 'event_msg',
          payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'mcp-1', server: 'linear' } },
        },
      ]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-grill')).toEqual(['marvel-grill', '1', '1', '2026-12-08', '0', '0', '1']);
    expect(markdown).not.toContain('other-repo-helper');
    expect(row(markdown, 'exec')).toEqual(['exec', '2', '1']);
    expect(row(markdown, 'mcp:linear')).toEqual(['mcp:linear', '1', '1']);
    expect(markdown).toContain('Sessions read: 1 (Claude Code 0, Codex 1)');
  });

  it('does not join a reader on one line of a Codex arguments string to a skill path on a later line', async () => {
    const exec = (callId: string, cmd: string): unknown => ({
      timestamp: RECENT,
      type: 'response_item',
      payload: { type: 'function_call', call_id: callId, name: 'exec_command', arguments: JSON.stringify({ cmd }) },
    });
    const home = tree('usage-home-', {
      '.codex/sessions/2026/12/08/rollout-a.jsonl': jsonl([
        { timestamp: RECENT, type: 'session_meta', payload: { id: 'thread-a' } },
        exec('call-1', 'cat notes.txt\nrg -n foo skills/marvel-grill/SKILL.md'),
        exec('call-2', "sed -n '1,80p' .claude/skills/marvel-plan/SKILL.md"),
      ]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-grill')).toEqual(['marvel-grill', '0', '0', '-', '0', '0', '0']);
    expect(row(markdown, 'marvel-plan')).toEqual(['marvel-plan', '1', '1', '2026-12-08', '0', '0', '1']);
  });

  it('leaves out records older than the day window', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([
        skillCall('s', 'marvel-plan', RECENT),
        skillCall('s', 'marvel-plan', OLDER),
        skillCall('s', 'marvel-plan', STALE),
      ]),
    });

    expect(row(await report(home), 'marvel-plan')).toEqual(['marvel-plan', '2', '1', '2026-12-08', '2', '0', '0']);
    expect(row(await report(home, ['--days', '5']), 'marvel-plan')).toEqual([
      'marvel-plan',
      '1',
      '1',
      '2026-12-08',
      '1',
      '0',
      '0',
    ]);
  });

  it('skips malformed lines and reports how many', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: `{"type":"assistant","tool_use" broken\n${jsonl([skillCall('s', 'marvel-plan')])}`,
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-plan')[1]).toBe('1');
    expect(markdown).toContain('Malformed lines skipped: 1');
  });

  it('counts a record copied into two session files once', async () => {
    const claudeRecords = [skillCall('s1', 'marvel-plan'), slash('s1', 'marvel-grill')];
    const codexRecords = [
      {
        timestamp: RECENT,
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'call-1', name: 'exec', input: 'cat skills/marvel-tdd/SKILL.md' },
      },
      {
        timestamp: RECENT,
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'mcp-1', server: 'linear' } },
      },
    ];
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s1.jsonl`]: jsonl(claudeRecords),
      [`.claude/projects/${PROJECT_DIR}/s2.jsonl`]: jsonl(claudeRecords),
      '.codex/sessions/2026/12/08/rollout-a.jsonl': jsonl(codexRecords),
      '.codex/sessions/2026/12/08/rollout-b.jsonl': jsonl(codexRecords),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-plan')[1]).toBe('1');
    expect(row(markdown, 'marvel-grill')[1]).toBe('1');
    expect(markdown).toContain('\n| Skill | 1 | 1 |\n');
    expect(row(markdown, 'exec')).toEqual(['exec', '1', '1']);
    expect(row(markdown, 'mcp:linear')).toEqual(['mcp:linear', '1', '1']);
  });

  it('counts Codex subagent threads under their parent thread as one session', async () => {
    const thread = (id: string, callId: string): string =>
      jsonl([
        { timestamp: RECENT, type: 'session_meta', payload: { id, parent_thread_id: 'root-thread' } },
        {
          timestamp: RECENT,
          type: 'response_item',
          payload: { type: 'function_call', call_id: callId, name: 'wait', arguments: '{}' },
        },
      ]);
    const home = tree('usage-home-', {
      '.codex/sessions/2026/12/08/rollout-a.jsonl': thread('thread-1', 'call-1'),
      '.codex/sessions/2026/12/08/rollout-b.jsonl': thread('thread-2', 'call-2'),
    });

    const markdown = await report(home);

    expect(markdown).toContain('Sessions read: 1 (Claude Code 0, Codex 1)');
    expect(row(markdown, 'wait')).toEqual(['wait', '2', '1']);
  });

  it('leaves out meta user records and records timestamped after now', async () => {
    const meta = slash('s', 'marvel-grill') as Record<string, unknown>;
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([
        { ...meta, isMeta: true },
        skillCall('s', 'marvel-plan', '2026-12-11T09:00:00.000Z'),
      ]),
    });

    const markdown = await report(home);

    expect(row(markdown, 'marvel-grill')[1]).toBe('0');
    expect(row(markdown, 'marvel-plan')[1]).toBe('0');
  });

  it('puts a built-in slash command under other slash commands and a namespaced one under outside skills', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([slash('s', 'clear'), slash('s', 'nx:foo')]),
    });

    const markdown = await report(home);
    const outside = markdown.slice(markdown.indexOf('### Skills from outside'), markdown.indexOf('### Other slash'));
    const other = markdown.slice(markdown.indexOf('### Other slash'), markdown.indexOf('### Tool calls'));

    expect(outside).toContain('| nx:foo | 1 | 1 | 2026-12-08 | 0 | 1 | 0 |');
    expect(outside).not.toContain('| clear |');
    expect(other).toContain('| clear | 1 | 1 | 2026-12-08 |');
    expect(other).not.toContain('| nx:foo |');
  });

  it('prints JSON with the report sections when asked', async () => {
    const home = tree('usage-home-', {
      [`.claude/projects/${PROJECT_DIR}/s.jsonl`]: jsonl([skillCall('s', 'marvel-plan')]),
    });

    const parsed = JSON.parse(await report(home, ['--json'])) as Record<string, unknown>;

    expect(Object.keys(parsed).sort()).toEqual([
      'malformedLinesSkipped',
      'otherSlashCommands',
      'outsideSkills',
      'repoSkills',
      'sessionsRead',
      'toolCalls',
      'unreadableFilesSkipped',
      'window',
    ]);
    expect(parsed.window).toEqual({ days: 30, from: '2026-11-10', to: '2026-12-10' });
    expect(parsed.sessionsRead).toEqual({ claudeCode: 1, codex: 0 });
  });

  it('rejects bad arguments as argument errors', async () => {
    const home = tree('usage-home-', {});
    for (const args of [['skills', '--days', '0'], ['skills', '--days', '366'], ['skills', '--bogus'], ['tools']]) {
      await expect(runUsage(args, { home, repoRoot: repo(), now: NOW })).rejects.toBeInstanceOf(UsageArgumentError);
    }
  });

  it('fails a malformed renames file with an error that is not an argument error', async () => {
    const home = tree('usage-home-', {});
    const repoRoot = tree('usage-repo-', { 'tools/agent-skills/renames.json': '{ not json' });

    const failure = runUsage(['skills'], { home, repoRoot, now: NOW });

    await expect(failure).rejects.toThrow(SyntaxError);
    await expect(failure).rejects.not.toBeInstanceOf(UsageArgumentError);
  });
});
