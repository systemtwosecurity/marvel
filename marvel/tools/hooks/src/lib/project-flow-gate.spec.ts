import { fromPartial } from './mock-boundary.testing';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handleCodexHook } from '../codex-adapter';
import { handlePreToolUse } from '../hooks/pre-tool-use';
import { handleUserPromptExpansion } from '../hooks/user-prompt-expansion';
import type { PreToolUseHookInput, UserPromptExpansionHookInput } from '../sdk-types';
import { projectFlowBlockReason } from './project-flow-gate';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  return { ...actual, repoConfig: () => ({ ...actual.repoConfig(), ticketIdPattern: '\\bABC-\\d+\\b', trackerTools: { server: 'tracker', project: 'save_project', ticket: 'save_issue', document: 'save_document' } }) };
});

let tmp: string;
let nextId = 0;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-flow-gate-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Entry = Record<string, unknown>;

const typed = (command: string): Entry[] => [
  {
    type: 'user',
    message: {
      role: 'user',
      content: `<command-message>${command}</command-message>\n<command-name>/${command}</command-name>`,
    },
  },
];

const called = (name: string, input: Entry = {}, isError = false): Entry[] => {
  const id = `toolu_${++nextId}`;
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
    },
  ];
};

const savedProject = (input: Entry = {}) => called('mcp__acme-tracker__save_project', input);
const savedRecord = (content = 'design') =>
  called('mcp__acme-tracker__save_document', { content });
const newIssue = () => called('mcp__acme-tracker__save_issue', { title: 'slice' });

function transcript(...groups: Entry[][]): string {
  const file = path.join(tmp, `t${++nextId}.jsonl`);
  fs.writeFileSync(
    file,
    groups
      .flat()
      .map((entry) => JSON.stringify(entry))
      .join('\n'),
  );
  return file;
}

const said = (text: string): Entry[] => [
  {
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } },
  },
];

const reason = (file: string, skill = 'marvel-plan') => projectFlowBlockReason(file, skill);

describe('projectFlowBlockReason: work outside a project', () => {
  it('allows a single ticket or a bug fix, where marvel-project never ran', () => {
    expect(reason(transcript(newIssue()))).toBeUndefined();
    expect(reason(transcript(typed('marvel-fixbug')), 'marvel-build')).toBeUndefined();
  });

  it('allows marvel-project used for one standalone ticket', () => {
    expect(reason(transcript(typed('marvel-project'), newIssue()))).toBeUndefined();
  });

  it('allows when the tracker project save failed', () => {
    const failed = called('mcp__acme-tracker__save_project', {}, true);
    expect(reason(transcript(typed('marvel-project'), failed))).toBeUndefined();
  });

  it('ignores a command tag quoted inside a pasted message', () => {
    const quoted = {
      type: 'user',
      message: { content: 'see <command-name>/marvel-project</command-name>' },
    };
    expect(reason(transcript([quoted], savedProject()))).toBeUndefined();
  });

  it('allows a skill the gate does not cover', () => {
    const file = transcript(typed('marvel-project'), savedProject());
    expect(reason(file, 'marvel-adr')).toBeUndefined();
  });

  it('allows when the transcript cannot be read', () => {
    expect(reason(path.join(tmp, 'missing.jsonl'))).toBeUndefined();
  });
});

describe('projectFlowBlockReason: an unfinished project', () => {
  it.each(['marvel-plan', 'marvel-build', 'marvel-autonomous-work'])(
    'blocks %s before the design record',
    (skill) => {
      const file = transcript(typed('marvel-project'), savedProject());
      expect(reason(file, skill)).toContain('/marvel-adr');
    },
  );

  it('counts marvel-project the model started with the Skill tool', () => {
    const file = transcript(called('Skill', { skill: 'marvel-project' }), savedProject());
    expect(reason(file)).toContain('/marvel-adr');
  });

  it('blocks tickets that skipped the design record', () => {
    const file = transcript(typed('marvel-project'), savedProject(), newIssue());
    expect(reason(file)).toContain('/marvel-adr');
  });

  it('blocks a design record with no tickets', () => {
    const file = transcript(typed('marvel-project'), savedProject(), savedRecord());
    expect(reason(file)).toContain('ticket breakdown');
  });

  it('does not count an issue update as a published ticket', () => {
    const update = called('mcp__acme-tracker__save_issue', { id: 'ABC-1', title: 'x' });
    const file = transcript(typed('marvel-project'), savedProject(), savedRecord(), update);
    expect(reason(file)).toContain('ticket breakdown');
  });

  it('leaves a session that only updates an existing project alone', () => {
    const file = transcript(typed('marvel-project'), savedProject({ id: 'p-1' }));
    expect(reason(file)).toBeUndefined();
  });

  it('keeps a finished project open after the project is updated', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      savedRecord(),
      newIssue(),
      savedProject({ id: 'p-1' }),
    );
    expect(reason(file)).toBeUndefined();
  });

  it('does not take a re-saved record citing the same ticket as published tickets', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      savedRecord('design for ABC-1'),
      savedRecord('design v2 for ABC-1'),
    );
    expect(reason(file)).toContain('ticket breakdown');
  });

  it('takes ticket links written back into the record as published tickets', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      savedRecord('design for ABC-1'),
      savedRecord('design for ABC-1, slices ABC-2'),
    );
    expect(reason(file)).toBeUndefined();
  });

  it('starts over when a second project is created in the same session', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      savedRecord(),
      newIssue(),
      savedProject({ name: 'second' }),
    );
    expect(reason(file)).toContain('/marvel-adr');
  });
});

describe('projectFlowBlockReason: a finished project', () => {
  it('allows a design record with published tickets', () => {
    const file = transcript(typed('marvel-project'), savedProject(), savedRecord(), newIssue());
    expect(reason(file)).toBeUndefined();
  });

  it('allows existing tickets linked into the record by a later save', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      savedRecord(),
      savedRecord('slice 1: ABC-12'),
    );
    expect(reason(file)).toBeUndefined();
  });

  it('allows the no-design path: typed /marvel-to-tickets and published tickets', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      typed('marvel-to-tickets'),
      newIssue(),
    );
    expect(reason(file)).toBeUndefined();
  });

  it('blocks the no-design path before the tickets are published', () => {
    const file = transcript(typed('marvel-project'), savedProject(), typed('marvel-to-tickets'));
    expect(reason(file)).toContain('ticket breakdown');
  });

  it('does not accept /marvel-to-tickets that only the model invoked', () => {
    const file = transcript(
      typed('marvel-project'),
      savedProject(),
      called('Skill', { skill: 'marvel-to-tickets' }),
      newIssue(),
    );
    expect(reason(file)).toContain('/marvel-adr');
  });
});

describe('projectFlowBlockReason: Codex rollout', () => {
  const mcp = (server: string, tool: string, status = 'completed', args: Entry = {}): Entry[] => [
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'McpToolCall', server, tool, status, arguments: args, result: {} },
      },
    },
  ];

  it('blocks an unfinished project and allows a finished one', () => {
    const open = [said('$marvel-project add x'), mcp('acme-tracker', 'save_project')];
    expect(reason(transcript(...open))).toContain('/marvel-adr');

    const done = transcript(
      ...open,
      mcp('codex_apps', 'tracker.save_document'),
      mcp('codex_apps', 'tracker.save_issue'),
    );
    expect(reason(done)).toBeUndefined();
  });

  it('allows when the project save failed', () => {
    const file = transcript(
      said('$marvel-project add x'),
      mcp('acme-tracker', 'save_project', 'failed'),
    );
    expect(reason(file)).toBeUndefined();
  });
});

describe('projectFlowBlockReason: transcript copies and subagents', () => {
  const finished = () => [
    typed('marvel-project'),
    savedProject(),
    savedRecord(),
    newIssue(),
  ];

  it('ignores a later request-blob copy of the project save', () => {
    const project = savedProject();
    const copies = project.map((entry) => ({ ...entry, type: 'api-request-blob' }));
    const file = transcript(typed('marvel-project'), project, savedRecord(), newIssue(), copies);
    expect(reason(file)).toBeUndefined();
  });

  it('counts a tool call written twice only once', () => {
    const project = savedProject();
    const file = transcript(
      typed('marvel-project'),
      project,
      savedRecord(),
      newIssue(),
      project,
    );
    expect(reason(file)).toBeUndefined();
    expect(reason(transcript(...finished()))).toBeUndefined();
  });

  const withSubagent = (main: Entry[][], sub: Entry[][]): string => {
    const file = transcript(...main);
    const dir = path.join(file.slice(0, -'.jsonl'.length), 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(transcript(...sub), path.join(dir, 'agent-a.jsonl'));
    return file;
  };

  it('counts a record and tickets that a subagent published', () => {
    const file = withSubagent(
      [typed('marvel-project'), savedProject()],
      [savedRecord(), newIssue()],
    );
    expect(reason(file)).toBeUndefined();
  });

  it('reads tool calls from user and assistant lines only', () => {
    const copies = savedProject().map((entry) => ({ ...entry, type: 'api-request-blob' }));
    expect(reason(transcript(...finished(), copies))).toBeUndefined();
  });

  it('does not take a typed command from a subagent prompt', () => {
    const file = withSubagent(
      [typed('marvel-project'), savedProject()],
      [typed('marvel-to-tickets'), newIssue()],
    );
    expect(reason(file)).toContain('/marvel-adr');
  });

  it('counts a call that a subagent file repeats only once', () => {
    const project = savedProject();
    const file = withSubagent(
      [typed('marvel-project'), project, savedRecord(), newIssue()],
      [project],
    );
    expect(reason(file)).toBeUndefined();
  });

  it('orders subagent writes by their timestamps', () => {
    const at = (timestamp: string, entries: Entry[]) =>
      entries.map((entry) => ({ ...entry, timestamp }));
    const file = withSubagent(
      [
        typed('marvel-project'),
        at('2026-12-10T10:00:00.000Z', savedProject()),
        at('2026-12-10T12:00:00.000Z', savedProject()),
      ],
      [at('2026-12-10T11:00:00.000Z', [...savedRecord(), ...newIssue()])],
    );
    expect(reason(file)).toContain('/marvel-adr');
  });
});

describe('hook entries', () => {
  const open = () => transcript(typed('marvel-project'), savedProject());

  it('denies the Skill tool call for a gated skill', async () => {
    const output = await handlePreToolUse(
      fromPartial<PreToolUseHookInput>({
      hook_event_name: 'PreToolUse',
      session_id: 's',
      transcript_path: open(),
      cwd: tmp,
      tool_name: 'Skill',
      tool_input: { skill: 'marvel-build' },
    }),
    );

    expect(output.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  });

  it('blocks a typed gated command', () => {
    const output = handleUserPromptExpansion(
      fromPartial<UserPromptExpansionHookInput>({
      hook_event_name: 'UserPromptExpansion',
      session_id: 's',
      transcript_path: open(),
      cwd: tmp,
      expansion_type: 'slash_command',
      command_name: 'marvel-plan',
      command_args: '',
      prompt: '/marvel-plan',
    }),
    );

    expect(output).toMatchObject({ decision: 'block' });
  });

  it('blocks a Codex prompt that invokes a gated skill', async () => {
    const file = transcript(said('$marvel-project add x'), [
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'McpToolCall', server: 'acme-tracker', tool: 'save_project', status: 'completed', arguments: {}, result: {} },
        },
      },
    ]);
    const output = await handleCodexHook('user-prompt-submit', {
      session_id: 's',
      transcript_path: file,
      cwd: tmp,
      prompt: '$marvel-grill the plan, then $marvel-build ABC-1',
    });

    expect(output).toMatchObject({ decision: 'block' });
  });

  const codexShell = (file: string, command: string) =>
    handleCodexHook('pre-tool-use', {
      session_id: 's',
      transcript_path: file,
      cwd: tmp,
      tool_name: 'Bash',
      tool_input: { command },
    });

  const codexOpen = () =>
    transcript(said('$marvel-project add x'), [
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'McpToolCall',
            server: 'acme-tracker',
            tool: 'save_project',
            status: 'completed',
            arguments: {},
            result: {},
          },
        },
      },
    ]);

  it('refuses a Codex read of a gated skill file', async () => {
    const output = await codexShell(codexOpen(), 'cat .agents/skills/marvel-build/SKILL.md');
    expect(output.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  });

  it('allows a Codex read of another skill file', async () => {
    const output = await codexShell(codexOpen(), 'cat .agents/skills/marvel-adr/SKILL.md');
    expect(JSON.stringify(output)).not.toContain('"deny"');
  });
});
