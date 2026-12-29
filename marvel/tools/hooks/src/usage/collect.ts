import { createReadStream, readdirSync, statSync } from 'fs';
import { basename, dirname, join } from 'path';
import { createInterface } from 'readline';

export type SkillSource = 'skillTool' | 'slash' | 'codexRead';

export interface SkillUse {
  name: string;
  source: SkillSource;
  session: string;
  at: number;
}

export interface ToolCall {
  name: string;
  session: string;
}

export interface Harvest {
  skillUses: SkillUse[];
  toolCalls: ToolCall[];
  claudeSessions: number;
  codexSessions: number;
  malformedLines: number;
  unreadableFiles: number;
}

const NAME = /^[A-Za-z0-9_.:-]{1,100}$/;
const COMMAND_NAME = /<command-name>\/?([^<\s]+)<\/command-name>/g;
const TOP_TIMESTAMP = /"timestamp":"(\d{4}-\d{2}-\d{2}T[^"]+)"/;
// Codex keeps no record of a skill being chosen; the agent shell-reads the skill's SKILL.md instead.
// A Codex `arguments` value is a JSON string, where a newline is the two characters `\` `n`, so a backslash
// also ends the reader's command.
const SKILL_FILE_READ =
  /\b(?:cat|sed|head|tail|nl|less|bat)\b[^\n|;&\\]*?skills\/([A-Za-z0-9_.:-]+)\/SKILL\.md/g;
// SKILL_FILE_READ rescans to the end of the line from every reader word, so a long one-line input is
// quadratic; a shell command that reads a skill file fits well inside this.
const MAX_SCANNED_INPUT_CHARS = 4096;

interface Record {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonlFiles(dir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) jsonlFiles(path, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path);
  }
  return out;
}

export function toolLabel(name: string): string {
  if (!name.startsWith('mcp__')) return name;
  const server = name.slice('mcp__'.length).split('__')[0];
  return `mcp:${server}`;
}

class Harvester {
  readonly skillUses: SkillUse[] = [];
  readonly toolCalls: ToolCall[] = [];
  readonly claudeSessions = new Set<string>();
  readonly codexSessions = new Set<string>();
  malformedLines = 0;
  unreadableFiles = 0;
  private readonly seen = new Set<string>();

  constructor(
    private readonly start: number,
    private readonly end: number,
  ) {}

  inWindow(timestamp: unknown): number | null {
    if (typeof timestamp !== 'string') return null;
    const at = Date.parse(timestamp);
    return Number.isNaN(at) || at < this.start || at > this.end ? null : at;
  }

  firstTime(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  skill(name: string, source: SkillSource, session: string, at: number): void {
    if (NAME.test(name)) this.skillUses.push({ name, source, session, at });
  }

  tool(name: string, session: string): void {
    if (NAME.test(name)) this.toolCalls.push({ name: toolLabel(name), session });
  }

  parse(line: string): Record | null {
    try {
      const value: unknown = JSON.parse(line);
      return isRecord(value) ? value : null;
    } catch {
      this.malformedLines += 1;
      return null;
    }
  }

  async lines(file: string, onLine: (line: string) => void): Promise<void> {
    try {
      if (statSync(file).mtimeMs < this.start) return;
      const reader = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      for await (const line of reader) onLine(line);
    } catch {
      this.unreadableFiles += 1;
    }
  }
}

function claudeSession(file: string): string {
  const parent = dirname(file);
  return basename(parent) === 'subagents' ? basename(dirname(parent)) : basename(file, '.jsonl');
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is Record => isRecord(block) && block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

async function readClaude(harvester: Harvester, file: string): Promise<void> {
  const session = claudeSession(file);
  await harvester.lines(file, (line) => {
    const candidate = line.includes('"tool_use"') || line.includes('<command-name>');
    if (!candidate) {
      const stamp = TOP_TIMESTAMP.exec(line);
      if (stamp && harvester.inWindow(stamp[1]) !== null) harvester.claudeSessions.add(session);
      return;
    }
    const record = harvester.parse(line);
    if (!record) return;
    const at = harvester.inWindow(record.timestamp);
    if (at === null) return;
    harvester.claudeSessions.add(session);
    const message = isRecord(record.message) ? record.message : {};
    if (record.type === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== 'tool_use' || typeof block.name !== 'string') continue;
        if (typeof block.id === 'string' && !harvester.firstTime(`claude:${block.id}`)) continue;
        harvester.tool(block.name, session);
        const input = isRecord(block.input) ? block.input : {};
        if (block.name === 'Skill' && typeof input.skill === 'string') {
          harvester.skill(input.skill.replace(/^\//, ''), 'skillTool', session, at);
        }
      }
    }
    if (record.type === 'user' && record.isMeta !== true) {
      const uuid = typeof record.uuid === 'string' ? record.uuid : null;
      for (const match of messageText(message.content).matchAll(COMMAND_NAME)) {
        if (uuid && !harvester.firstTime(`slash:${uuid}:${match[1]}`)) continue;
        harvester.skill(match[1], 'slash', session, at);
      }
    }
  });
}

function codexCallInput(payload: Record): string {
  if (typeof payload.input === 'string') return payload.input;
  return typeof payload.arguments === 'string' ? payload.arguments : '';
}

async function readCodex(harvester: Harvester, file: string): Promise<void> {
  let session = file;
  await harvester.lines(file, (line) => {
    const candidate =
      line.includes('"session_meta"') ||
      line.includes('"custom_tool_call"') ||
      line.includes('"function_call"') ||
      line.includes('McpToolCall');
    if (!candidate) {
      const stamp = TOP_TIMESTAMP.exec(line);
      if (stamp && harvester.inWindow(stamp[1]) !== null) harvester.codexSessions.add(session);
      return;
    }
    const record = harvester.parse(line);
    if (!record) return;
    const payload = isRecord(record.payload) ? record.payload : {};
    if (record.type === 'session_meta' && session === file) {
      const root = payload.parent_thread_id ?? payload.id;
      if (typeof root === 'string' && root !== '') session = root;
    }
    const at = harvester.inWindow(record.timestamp);
    if (at === null) return;
    harvester.codexSessions.add(session);
    if (record.type === 'response_item' && typeof payload.name === 'string') {
      if (payload.type !== 'custom_tool_call' && payload.type !== 'function_call') return;
      if (typeof payload.call_id === 'string' && !harvester.firstTime(`codex:${payload.call_id}`)) return;
      harvester.tool(payload.name, session);
      const scanned = codexCallInput(payload).slice(0, MAX_SCANNED_INPUT_CHARS);
      const skills = new Set([...scanned.matchAll(SKILL_FILE_READ)].map((m) => m[1]));
      for (const skill of skills) harvester.skill(skill, 'codexRead', session, at);
    }
    const item = isRecord(payload.item) ? payload.item : null;
    if (payload.type === 'item_completed' && item?.type === 'McpToolCall' && typeof item.server === 'string') {
      if (typeof item.id === 'string' && !harvester.firstTime(`codex-mcp:${item.id}`)) return;
      harvester.tool(`mcp__${item.server}`, session);
    }
  });
}

/** Read-only: walks `<home>/.claude/projects` and `<home>/.codex/sessions`; returns names and counts only. */
export async function harvest(home: string, start: number, end: number): Promise<Harvest> {
  const harvester = new Harvester(start, end);
  for (const file of jsonlFiles(join(home, '.claude', 'projects'))) await readClaude(harvester, file);
  for (const file of jsonlFiles(join(home, '.codex', 'sessions'))) await readCodex(harvester, file);
  return {
    skillUses: harvester.skillUses,
    toolCalls: harvester.toolCalls,
    claudeSessions: harvester.claudeSessions.size,
    codexSessions: harvester.codexSessions.size,
    malformedLines: harvester.malformedLines,
    unreadableFiles: harvester.unreadableFiles,
  };
}
