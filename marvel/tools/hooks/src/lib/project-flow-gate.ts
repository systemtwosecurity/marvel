/**
 * Holds back planning and building in a `marvel-project` session until the project has its design
 * record and tickets. It reads only the transcripts of the session and its subagents,
 * which the agent does not write, and allows whenever it cannot tell. Without `trackerTools` in
 * `marvel/repo.json` it cannot, so it never blocks.
 */

import * as fs from 'fs';
import * as path from 'path';
import { repoConfig, type TrackerTools } from '../repo/config';

const GATED_SKILLS = new Set(['marvel-plan', 'marvel-build', 'marvel-autonomous-work']);
// Anchored at the start so a command tag quoted inside a pasted message is not a typed command.
const CLAUDE_TYPED = /^<command-(?:message|name)>/;
const CLAUDE_COMMAND_NAME = /<command-name>\/([\w:-]+)<\/command-name>/;
const CODEX_SKILL = /\$(marvel-[a-z-]+)/g;
// Codex has no Skill tool: the model starts a stage by reading its SKILL.md in the shell.
const GATED_SKILL_FILE = /skills\/(marvel-(?:plan|build|autonomous-work))\/SKILL\.md/;
const NEW_SESSION_HINT = 'For work outside this project, start a new session.';

type Event = { at: string } & (
  | { kind: 'skill'; name: string; typed: boolean }
  | { kind: 'save'; record: SavedRecord; args: Record<string, unknown> }
);

type SavedRecord = 'project' | 'ticket' | 'document';

interface PendingWrite {
  record: SavedRecord;
  args: Record<string, unknown>;
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

interface TranscriptLine {
  type?: string;
  timestamp?: string;
  message?: { content?: string | ContentBlock[] };
  payload?: {
    type?: string;
    item?: {
      type?: string;
      content?: { text?: string }[];
      server?: string;
      tool?: string;
      status?: string;
      arguments?: Record<string, unknown>;
      result?: { isError?: boolean } | null;
    };
  };
}

export function skillName(input: Record<string, unknown> | undefined): string {
  return typeof input?.skill === 'string' ? input.skill : '';
}

/** What a tool of the tracker saves. Codex may prefix the tool's name with the server's (`<server>.save_issue`). */
function savedRecord(tracker: TrackerTools, server: string, tool: string): SavedRecord | undefined {
  // `linear.save_issue` names the server before its first separator; the pattern may be anchored to the name alone.
  const [prefix, ...rest] = tool.split(/[._]/);
  const isTracker = new RegExp(tracker.server, 'i');
  if (![server, tool, prefix].some((candidate) => isTracker.test(candidate))) return undefined;
  const named = tool.replace(new RegExp(`^(?:${tracker.server})[._]`, 'i'), '');
  const name = named === tool && rest.length > 0 && isTracker.test(prefix) ? tool.slice(prefix.length + 1) : named;
  return (['project', 'ticket', 'document'] as const).find((record) => tracker[record] === name);
}

function parseLine(line: string): TranscriptLine | undefined {
  try {
    return JSON.parse(line) as TranscriptLine;
  } catch {
    return undefined;
  }
}

/**
 * A save counts only once its result comes back without an error. Claude Code repeats
 * earlier tool calls in later lines (`api-request-blob` among them), so each id counts once.
 */
function readEvents(tracker: TrackerTools, transcript: string, seen: Set<string>): Event[] {
  const events: Event[] = [];
  const pending = new Map<string, PendingWrite>();

  for (const line of transcript.split('\n')) {
    const entry = line ? parseLine(line) : undefined;
    if (!entry) continue;
    const at = entry.timestamp ?? '';

    const item = entry.payload?.item;
    if (item?.type === 'UserMessage') {
      const prompt = (item.content ?? []).map((part) => part.text ?? '').join('\n');
      for (const [, name] of prompt.matchAll(CODEX_SKILL)) {
        events.push({ at, kind: 'skill', name, typed: true });
      }
    } else if (item?.type === 'McpToolCall') {
      const record = savedRecord(tracker, item.server ?? '', item.tool ?? '');
      if (record && item.status === 'completed' && !item.result?.isError) {
        events.push({ at, kind: 'save', record, args: item.arguments ?? {} });
      }
    }

    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    const content = entry.message?.content;
    if (typeof content === 'string') {
      const name = CLAUDE_TYPED.test(content) ? CLAUDE_COMMAND_NAME.exec(content)?.[1] : undefined;
      if (entry.type === 'user' && name) events.push({ at, kind: 'skill', name, typed: true });
      continue;
    }

    for (const block of content ?? []) {
      if (block.type === 'tool_use' && block.id && !seen.has(block.id)) {
        seen.add(block.id);
        if (block.name === 'Skill') {
          events.push({ at, kind: 'skill', name: skillName(block.input), typed: false });
          continue;
        }
        const [, server, toolName] = /^mcp__(.+?)__(.+)$/.exec(block.name ?? '') ?? [];
        const record = savedRecord(tracker, server ?? '', toolName ?? '');
        if (record) pending.set(block.id, { record, args: block.input ?? {} });
      } else if (block.type === 'tool_result' && block.tool_use_id) {
        const write = pending.get(block.tool_use_id);
        if (write && !block.is_error) events.push({ at, kind: 'save', ...write });
        pending.delete(block.tool_use_id);
      }
    }
  }

  return events;
}

/** Claude Code keeps each subagent's calls beside the session transcript, never in it. */
function subagentTranscripts(tracker: TrackerTools, transcriptPath: string): string[] {
  const dir = path.join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.jsonl'))
    .map((file) => fs.readFileSync(path.join(dir, file), 'utf8'))
    .filter((text) => [tracker.project, tracker.ticket, tracker.document].some((tool) => text.includes(tool)));
}

function sessionEvents(tracker: TrackerTools, transcriptPath: string, transcript: string): Event[] {
  const seen = new Set<string>();
  const events = readEvents(tracker, transcript, seen);
  for (const text of subagentTranscripts(tracker, transcriptPath)) {
    // A subagent's prompt is the agent's own text, so only its saves count.
    events.push(...readEvents(tracker, text, seen).filter((event) => event.kind === 'save'));
  }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

interface ProjectState {
  invoked: boolean;
  saved: boolean;
  recorded: boolean;
  ticketed: boolean;
  skippedDesign: boolean;
  recordTickets: Set<string>;
}

function freshProject() {
  return {
    recorded: false,
    ticketed: false,
    skippedDesign: false,
    recordTickets: new Set<string>(),
  };
}

function projectState(events: Event[]): ProjectState {
  const state: ProjectState = { invoked: false, saved: false, ...freshProject() };
  const { ticketIdPattern } = repoConfig();
  const ticketId = ticketIdPattern === null ? null : new RegExp(ticketIdPattern, 'g');

  for (const event of events) {
    if (event.kind === 'skill') {
      if (event.name === 'marvel-project') state.invoked = true;
      if (event.name === 'marvel-to-tickets' && event.typed) state.skippedDesign = state.saved;
    } else if (!state.invoked) {
      continue;
    } else if (event.record === 'project') {
      // Only a save without an id creates a project. An update may be to one finished long ago.
      if (!event.args.id) Object.assign(state, freshProject(), { saved: true });
    } else if (!state.saved) {
      continue;
    } else if (event.record === 'ticket') {
      if (!event.args.id) state.ticketed = true;
    } else {
      // A project whose slices all have tickets links them into the record instead of creating any.
      // The record often cites the originating ticket, so only an id new to it is a written-back link.
      const ids = ticketId ? (JSON.stringify(event.args).match(ticketId) ?? []) : [];
      // Without a pattern no link can be seen, so a record saved again may hold some.
      if (state.recorded && (ticketId === null || ids.some((id) => !state.recordTickets.has(id)))) state.ticketed = true;
      for (const id of ids) state.recordTickets.add(id);
      state.recorded = true;
    }
  }

  return state;
}

export function projectFlowBlockReason(
  transcriptPath: string | null | undefined,
  skill: string,
): string | undefined {
  const { trackerTools } = repoConfig();
  if (trackerTools === null || !GATED_SKILLS.has(skill) || !transcriptPath) return undefined;

  let state: ProjectState;
  try {
    const transcript = fs.readFileSync(transcriptPath, 'utf8');
    if (!transcript.includes('marvel-project')) return undefined;
    state = projectState(sessionEvents(trackerTools, transcriptPath, transcript));
  } catch {
    return undefined;
  }

  if (!state.saved) return undefined;
  if (!state.recorded && !state.skippedDesign) {
    return `This marvel-project has no design record yet. Ask the user to run /marvel-adr before ${skill}. ${NEW_SESSION_HINT}`;
  }
  if (!state.ticketed) {
    return `This marvel-project has no published tickets yet. Ask the user to approve the ticket breakdown before ${skill}. ${NEW_SESSION_HINT}`;
  }
  return undefined;
}

export function skillReadBlockReason(
  transcriptPath: string | null | undefined,
  command: unknown,
): string | undefined {
  const skill = typeof command === 'string' ? GATED_SKILL_FILE.exec(command)?.[1] : undefined;
  return skill ? projectFlowBlockReason(transcriptPath, skill) : undefined;
}
