import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { harvest, type Harvest, type SkillSource } from './collect';

export const USAGE_USAGE = 'Usage: cli.cjs usage skills [--days N] [--json]';

export class UsageArgumentError extends Error {}

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const DAY_MS = 86_400_000;
const RENAMES = 'tools/agent-skills/renames.json';
const SKILLS_DIR = '.claude/skills';

export interface UsageOptions {
  home: string;
  repoRoot: string;
  now?: number;
}

interface UsageArgs {
  days: number;
  json: boolean;
}

interface SkillRow {
  name: string;
  uses: number;
  sessions: number;
  lastUsed: string | null;
  skillTool: number;
  slash: number;
  codexRead: number;
}

interface ToolRow {
  name: string;
  calls: number;
  sessions: number;
}

interface UsageReport {
  window: { days: number; from: string; to: string };
  sessionsRead: { claudeCode: number; codex: number };
  malformedLinesSkipped: number;
  unreadableFilesSkipped: number;
  repoSkills: SkillRow[];
  outsideSkills: SkillRow[];
  otherSlashCommands: SkillRow[];
  toolCalls: ToolRow[];
}

function parseArgs(args: string[]): UsageArgs {
  const [subject, ...flags] = args;
  if (subject !== 'skills') throw new UsageArgumentError('usage needs a subject: skills');
  let days = DEFAULT_DAYS;
  let json = false;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === '--json') {
      json = true;
    } else if (flag === '--days') {
      const value = flags[(index += 1)] ?? '';
      if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_DAYS) {
        throw new UsageArgumentError(`--days needs a whole number from 1 to ${MAX_DAYS}`);
      }
      days = Number(value);
    } else {
      throw new UsageArgumentError(`Unknown argument: ${flag}`);
    }
  }
  return { days, json };
}

function repoSkills(repoRoot: string): string[] {
  const dir = join(repoRoot, SKILLS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function renames(repoRoot: string): Map<string, string> {
  const file = join(repoRoot, RENAMES);
  if (!existsSync(file)) return new Map();
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) return new Map();
  return new Map(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

class SkillTally {
  uses = 0;
  last = 0;
  readonly sessions = new Set<string>();
  readonly bySource: Record<SkillSource, number> = { skillTool: 0, slash: 0, codexRead: 0 };

  row(name: string): SkillRow {
    return {
      name,
      uses: this.uses,
      sessions: this.sessions.size,
      lastUsed: this.last ? new Date(this.last).toISOString().slice(0, 10) : null,
      skillTool: this.bySource.skillTool,
      slash: this.bySource.slash,
      codexRead: this.bySource.codexRead,
    };
  }
}

function byUse(a: SkillRow, b: SkillRow): number {
  return b.uses - a.uses || a.name.localeCompare(b.name);
}

function buildReport(
  harvested: Harvest,
  skills: string[],
  renamed: Map<string, string>,
  window: UsageReport['window'],
): UsageReport {
  const repo = new Map(skills.map((name) => [name, new SkillTally()]));
  const outside = new Map<string, SkillTally>();
  const slashOnly = new Map<string, SkillTally>();
  for (const use of harvested.skillUses) {
    const name = renamed.get(use.name) ?? use.name;
    if (use.source === 'codexRead' && !repo.has(name)) continue;
    const isSkill = use.source !== 'slash' || name.includes(':');
    const table = repo.has(name) ? repo : isSkill ? outside : slashOnly;
    const tally = table.get(name) ?? new SkillTally();
    table.set(name, tally);
    tally.uses += 1;
    tally.last = Math.max(tally.last, use.at);
    tally.sessions.add(use.session);
    tally.bySource[use.source] += 1;
  }
  const rows = (table: Map<string, SkillTally>): SkillRow[] =>
    [...table].map(([name, tally]) => tally.row(name)).sort(byUse);

  const tools = new Map<string, { calls: number; sessions: Set<string> }>();
  for (const call of harvested.toolCalls) {
    const tally = tools.get(call.name) ?? { calls: 0, sessions: new Set<string>() };
    tools.set(call.name, tally);
    tally.calls += 1;
    tally.sessions.add(call.session);
  }
  const toolCalls = [...tools]
    .map(([name, tally]) => ({ name, calls: tally.calls, sessions: tally.sessions.size }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

  return {
    window,
    sessionsRead: { claudeCode: harvested.claudeSessions, codex: harvested.codexSessions },
    malformedLinesSkipped: harvested.malformedLines,
    unreadableFilesSkipped: harvested.unreadableFiles,
    repoSkills: rows(repo),
    outsideSkills: rows(outside),
    otherSlashCommands: rows(slashOnly),
    toolCalls,
  };
}

const SKILL_HEADER = [
  '| Skill | Uses | Sessions | Last used | Skill tool | Slash command | Codex read |',
  '| --- | ---: | ---: | --- | ---: | ---: | ---: |',
];

function skillLines(rows: SkillRow[]): string[] {
  if (rows.length === 0) return ['None.'];
  return [
    ...SKILL_HEADER,
    ...rows.map(
      (row) =>
        `| ${row.name} | ${row.uses} | ${row.sessions} | ${row.lastUsed ?? '-'} | ${row.skillTool} | ${row.slash} | ${row.codexRead} |`,
    ),
  ];
}

function renderMarkdown(report: UsageReport): string {
  const { window, sessionsRead } = report;
  const total = sessionsRead.claudeCode + sessionsRead.codex;
  const commands = report.otherSlashCommands;
  return [
    `## Skill use, last ${window.days} days`,
    '',
    `Window: ${window.from} to ${window.to}. Sessions read: ${total} (Claude Code ${sessionsRead.claudeCode}, Codex ${sessionsRead.codex}). Malformed lines skipped: ${report.malformedLinesSkipped}. Unreadable files skipped: ${report.unreadableFilesSkipped}.`,
    '',
    'Old skill names listed in tools/agent-skills/renames.json count under their current names; a name dropped from that file is no longer counted. Codex records no skill invocation, so "Codex read" counts Codex commands that read a repo skill\'s SKILL.md: a close signal, not an exact one. A skill outside this repo is listed only when Claude Code ran it through the Skill tool or a slash command; a Codex read of one is left out, because a file read can name another project\'s skill.',
    '',
    `### Repo skills (${report.repoSkills.length})`,
    '',
    ...skillLines(report.repoSkills),
    '',
    '### Skills from outside this repo',
    '',
    ...skillLines(report.outsideSkills),
    '',
    '### Other slash commands',
    '',
    ...(commands.length === 0
      ? ['None.']
      : [
          '| Command | Uses | Sessions | Last used |',
          '| --- | ---: | ---: | --- |',
          ...commands.map((row) => `| ${row.name} | ${row.uses} | ${row.sessions} | ${row.lastUsed ?? '-'} |`),
        ]),
    '',
    '### Tool calls',
    '',
    ...(report.toolCalls.length === 0
      ? ['None.']
      : [
          '| Tool | Calls | Sessions |',
          '| --- | ---: | ---: |',
          ...report.toolCalls.map((row) => `| ${row.name} | ${row.calls} | ${row.sessions} |`),
        ]),
    '',
  ].join('\n');
}

/** Read-only and offline: reads local Claude Code and Codex transcripts, prints counts and names only. */
export async function runUsage(args: string[], options: UsageOptions): Promise<string> {
  const { days, json } = parseArgs(args);
  const end = options.now ?? Date.now();
  const start = end - days * DAY_MS;
  const window = {
    days,
    from: new Date(start).toISOString().slice(0, 10),
    to: new Date(end).toISOString().slice(0, 10),
  };
  const harvested = await harvest(options.home, start, end);
  const report = buildReport(harvested, repoSkills(options.repoRoot), renames(options.repoRoot), window);
  return json ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
}
