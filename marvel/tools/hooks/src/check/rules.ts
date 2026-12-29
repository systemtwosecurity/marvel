/**
 * Every rule of `check refs` lives here: which files are instruction text, and what in a line
 * counts as a reference. A new rule over the same lines (a naming rule, say) goes beside these.
 */

import { repoConfig } from '../repo/config';

export type RefKind = 'skill' | 'command' | 'agent' | 'MCP server' | 'path' | 'target';

export interface Reference {
  kind: RefKind;
  name: string;
  /** For a task target: the project that must have it, or any project when absent. */
  nx?: NxTarget;
}

export interface NxTarget {
  project?: string;
  target: string;
  /** `nx run <project>:<target>:<configuration>` may end in a configuration name. */
  configurable: boolean;
}

export interface SourceLine {
  text: string;
  /** The info string of the fenced code block the line sits in, or null in prose. */
  fence: string | null;
  /** True when the line before ends in a backslash, so this line starts no new command. */
  continues?: boolean;
}

const INSTRUCTION_FILES: readonly RegExp[] = [
  /^\.claude\/skills\/.+\.md$/,
  /^\.claude\/agents\/[^/]+\.md$/,
  /^\.claude\/rules\/.+\.md$/,
  /^\.claude\/output-styles\/[^/]+\.md$/,
  /^marvel\/packs\/[^/]+\/[^/]+\.md$/,
  /^(?:CLAUDE|AGENTS)\.md$/,
  /^marvel\/(?:README|MARVEL|TERMINOLOGY)\.md$/,
  /^marvel\/docs\/.+\.md$/,
  /^marvel\/reinforcement\/[^/]+\.md$/,
  /^marvel\/tools\/hooks\/README\.md$/,
  /^\.codex\/agents\/[^/]+\.toml$/,
];

const SETTINGS_FILES: readonly RegExp[] = [/^\.claude\/settings\.json$/];

export const IGNORE_MARKER = '<!-- ref-check: ignore -->';

// An adopted skill's snapshot is upstream's text, unmodified. It names upstream's own skills and
// paths, and the wrapper beside it says which of ours stand in for them.
const UPSTREAM_SNAPSHOT = /^\.claude\/skills\/[^/]+\/upstream\//;

function isListed(file: string, builtIn: readonly RegExp[], added: readonly string[]): boolean {
  return builtIn.some((pattern) => pattern.test(file)) || added.some((pattern) => new RegExp(pattern).test(file));
}

export function isInstructionFile(file: string): boolean {
  if (UPSTREAM_SNAPSHOT.test(file)) return false;
  return isListed(file, INSTRUCTION_FILES, repoConfig().refs.instructionFiles);
}

export function isSettingsFile(file: string): boolean {
  return isListed(file, SETTINGS_FILES, repoConfig().refs.settingsFiles);
}

const SKILL_FOLDER = /^\.claude\/skills\/([^/]+)\//;

/** The skill folders named without one of the prefixes in `skillNames`, which every skill of the repository carries. */
export function misnamedSkills(files: Iterable<string>): string[] {
  const prefixes = Object.keys(repoConfig().skillNames.prefixes);
  const names = new Set<string>();
  for (const file of files) {
    const name = SKILL_FOLDER.exec(file)?.[1];
    if (name !== undefined && !prefixes.some((prefix) => name.startsWith(prefix))) names.add(name);
  }
  return [...names].sort();
}

const NAME = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const AGENT_NAME = '[A-Za-z][A-Za-z0-9]*(?:-[a-z0-9]+)*';
const COMMAND_WORD =
  '(?:[Rr]un|[Rr]uns|[Rr]unning|[Rr]erun|[Ii]nvoke|[Ii]nvokes|[Ii]nvoking|[Uu]se|[Uu]ses|[Uu]sing|[Tt]ype|[Cc]all|[Vv]ia|Next:|then)';
const HYPHENATED = '[a-z][a-z0-9]*(?:-[a-z0-9]+)+';
const AGENT_WORD = '(?:agent|subagent|critic|reviewer)s?';

const CODE_SPAN = /`([^`]+)`/g;
const SKILL_CALL = new RegExp(`\\bSkill\\((${NAME}(?::${NAME})?)\\)`, 'g');
const SPAN_COMMAND = new RegExp(`^(/)(${NAME})(?=$|\\s)`);
const PROSE_COMMAND = new RegExp(
  `(?:^|\\s)${COMMAND_WORD}\\s+\`?([/$])(${NAME})(?![\\w/.:-]|\\s*=)`,
  'g',
);
const FENCED_COMMAND = new RegExp(`^\\s*(/)(${NAME})(?=$|\\s)`);
const SKILL_BEFORE_WORD = new RegExp(`\`(${NAME})\`\\s+skills?\\b`, 'g');
const SKILL_AFTER_WORD = new RegExp(`\\bskills?\\s+\`(${NAME})\``, 'g');
const SKILL_PATH = new RegExp(`(?:^|[^\\w/.-])(?:\\.claude/|\\.agents/)?skills/(${NAME})/`, 'g');
const SUBAGENT_TYPE = new RegExp(`subagent_type["'\`]?\\s*[:=]\\s*["'\`]?(${AGENT_NAME})`, 'g');
const AGENT_BEFORE_WORD = new RegExp(`\`(${HYPHENATED})\`\\s+${AGENT_WORD}\\b`, 'g');
const AGENT_AFTER_WORD = new RegExp(`\\b${AGENT_WORD}\\s+\`(${HYPHENATED})\``, 'g');
const MCP_TOOL = /\bmcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__/g;

const PATH_PLACEHOLDER = /[<>*{}$…\s]|\.\.\./;
const PATH_SUFFIX = /(?::[^/]*|#[^/]*|'s)$/;
const APP_ROUTE = /(?:^|\/)app\/(?:\([^/]+\)\/)*([a-z0-9-]+)$/;
// In a fenced block only the program a shell line runs is a reference. Its arguments are often
// files the command creates, and a block in another language is sample code or sample output
// where a path is an illustration (`// apps/api/src/x/x.controller.ts`).
const SHELL_FENCES = new Set(['bash', 'sh', 'shell', 'zsh', 'console']);
const INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3', 'bash', 'sh', 'zsh', 'source']);

function captures(pattern: RegExp, text: string, group = 1): string[] {
  return [...text.matchAll(pattern)].map((match) => match[group]);
}

function commandRef(sigil: string, name: string): Reference {
  return { kind: sigil === '/' ? 'command' : 'skill', name };
}

function pathRef(token: string, topLevel: ReadonlySet<string>): Reference | null {
  const name = token.replace(PATH_SUFFIX, '');
  if (!name.includes('/') || PATH_PLACEHOLDER.test(name)) return null;
  if (!name.startsWith('./') && !topLevel.has(name.slice(0, name.indexOf('/')))) return null;
  return { kind: 'path', name };
}

const CHANGES_DIRECTORY = /^cd\s+(\S+)\s*&&\s*(.*)$/;

/** The programs a shell line runs, each written from the repo root when the line starts with `cd`. */
function programsRunBy(shellLine: string): string[] {
  const line = shellLine.trim().replace(/^\(?\s*\$?\s*/, '');
  const [, directory, command] = CHANGES_DIRECTORY.exec(line) ?? [undefined, undefined, line];
  const words = command
    .split(/\s+/)
    .map((word) => word.replace(/^["'(]+/, '').replace(/["'),;]+$/, ''));
  while (words.length > 0 && /^\w+=/.test(words[0])) words.shift();
  return words
    .filter((_word, index) => index === 0 || INTERPRETERS.has(words[index - 1]))
    .map((program) =>
      directory !== undefined && program.includes('/') && !program.startsWith('/')
        ? `${directory.replace(/\/+$/, '')}/${program}`
        : program,
    );
}

// Nx's own commands, which take no target in the first position.
const NX_COMMANDS = new Set([
  'add',
  'complete-ci-run',
  'configure-ai-agents',
  'connect',
  'daemon',
  'exec',
  'fix-ci',
  'format',
  'format:check',
  'format:write',
  'g',
  'generate',
  'graph',
  'import',
  'init',
  'list',
  'login',
  'logout',
  'mcp',
  'migrate',
  'record',
  'register',
  'release',
  'repair',
  'report',
  'reset',
  'show',
  'start-agent',
  'start-ci-run',
  'sync',
  'sync:check',
  'view-logs',
  'watch',
]);
const NX_TOKEN = /^@?[A-Za-z0-9][\w@/.:-]*$/;
// A project list may hold patterns (`tag:scope:x`, `app-*`, `!web`); those match any project.
const NX_PROJECT = /^@?[A-Za-z0-9][\w@/.-]*$/;
const SHELL_SEPARATOR = /^(?:&&|\|\||\||;)$/;
const TARGET_FLAGS = new Set(['-t', '--target', '--targets']);
const PROJECT_FLAGS = new Set(['-p', '--projects']);

/** The values of a list flag: `-t a,b`, `-t a b`, `--targets=a,b`. Null for a word that is no such flag. */
function flagValues(words: readonly string[], index: number, flags: ReadonlySet<string>): string[] | null {
  const word = words[index];
  const equals = word.indexOf('=');
  if (equals !== -1) return flags.has(word.slice(0, equals)) ? word.slice(equals + 1).split(',') : null;
  if (!flags.has(word)) return null;
  const values: string[] = [];
  for (let next = index + 1; next < words.length && !words[next].startsWith('-'); next += 1) {
    values.push(...words[next].split(','));
  }
  return values;
}

function nxTarget(target: string, project: string | undefined, configurable: boolean): Reference[] {
  if (!NX_TOKEN.test(target)) return [];
  const known = project !== undefined && NX_PROJECT.test(project) ? project : undefined;
  return [
    {
      kind: 'target',
      name: known === undefined ? target : `${known}:${target}`,
      nx: { project: known, target, configurable },
    },
  ];
}

/** One `nx` invocation's task targets; `args` are the words after `nx`, up to a shell separator. */
function nxInvocationTargets(args: readonly string[]): Reference[] {
  const [first, ...rest] = args;
  if (first === undefined || first.startsWith('-')) return [];
  const positional = rest.filter((word) => !word.startsWith('-'));
  if (first === 'run') {
    const spec = positional[0] ?? '';
    const colon = spec.indexOf(':');
    return colon > 0 ? nxTarget(spec.slice(colon + 1), spec.slice(0, colon), true) : [];
  }
  if (first === 'run-many' || first === 'affected') {
    let targets: string[] = [];
    let projects: string[] = [];
    rest.forEach((_word, index) => {
      targets = flagValues(rest, index, TARGET_FLAGS) ?? targets;
      if (first === 'run-many') projects = flagValues(rest, index, PROJECT_FLAGS) ?? projects;
    });
    const named = projects.filter((project) => NX_PROJECT.test(project));
    return targets.flatMap((target) =>
      named.length === 0 || named.length !== projects.length
        ? nxTarget(target, undefined, false)
        : named.flatMap((project) => nxTarget(target, project, false)),
    );
  }
  if (first.startsWith('affected:')) return nxTarget(first.slice('affected:'.length), undefined, false);
  if (NX_COMMANDS.has(first)) return [];
  const project = positional[0];
  if (project === undefined) {
    const colon = first.indexOf(':');
    return colon > 0 ? nxTarget(first.slice(colon + 1), first.slice(0, colon), true) : [];
  }
  return nxTarget(first, project, false);
}

/** The task targets the `nx` commands in a command line run. A placeholder project means any project. */
export function nxTargetsIn(command: string): Reference[] {
  const words = command
    .replace(/(?:^|\s)#.*$/, '')
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^["'(`]+/, '').replace(/["'),;`]+$/, ''));
  const refs: Reference[] = [];
  words.forEach((word, index) => {
    if (word !== 'nx') return;
    const end = words.findIndex(
      (next, at) => at > index && (SHELL_SEPARATOR.test(next) || next === '--' || next.startsWith('#')),
    );
    refs.push(...nxInvocationTargets(words.slice(index + 1, end === -1 ? undefined : end)));
  });
  return refs;
}

/**
 * The references one line of instruction text makes. `topLevel` holds the repo's top-level
 * directory names: a path reference has to start with one of them or with `./`.
 */
export function referencesIn(line: SourceLine, topLevel: ReadonlySet<string>): Reference[] {
  const { text, fence } = line;
  const refs: Reference[] = [];
  const add = (kind: RefKind, names: string[]): void => {
    for (const name of names) refs.push({ kind, name });
  };

  add('skill', captures(SKILL_CALL, text));
  add('skill', captures(SKILL_PATH, text));
  add('agent', captures(SUBAGENT_TYPE, text));
  add('MCP server', captures(MCP_TOOL, text));

  if (fence === null) {
    for (const span of captures(CODE_SPAN, text)) {
      const command = SPAN_COMMAND.exec(span);
      if (command) refs.push(commandRef(command[1], command[2]));
      const path = pathRef(span, topLevel);
      if (path) refs.push(path);
      refs.push(...nxTargetsIn(span));
    }
    for (const match of text.matchAll(PROSE_COMMAND)) refs.push(commandRef(match[1], match[2]));
    add('skill', captures(SKILL_BEFORE_WORD, text));
    add('skill', captures(SKILL_AFTER_WORD, text));
    add('agent', captures(AGENT_BEFORE_WORD, text));
    add('agent', captures(AGENT_AFTER_WORD, text));
  } else {
    const command = FENCED_COMMAND.exec(text);
    if (command) refs.push(commandRef(command[1], command[2]));
    if (SHELL_FENCES.has(fence) && !line.continues) {
      for (const token of programsRunBy(text)) {
        const path = pathRef(token, topLevel);
        if (path) refs.push(path);
      }
      refs.push(...nxTargetsIn(text));
    }
  }

  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.kind}\0${ref.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function settingsReferencesIn(text: string): Reference[] {
  return captures(SKILL_CALL, text).map((name) => ({ kind: 'skill', name }));
}

/** The first URL segment a Next.js app directory serves, which reads like a slash command. */
export function appRouteOf(directory: string): string | null {
  return APP_ROUTE.exec(directory)?.[1] ?? null;
}

/** The agent names `packs.agentPacks` keys in the text of `marvel/repo.json`, with the line each sits on. */
export function agentPackKeys(source: string): Array<{ line: number; name: string }> {
  let config: { packs?: { agentPacks?: Record<string, unknown> } } | null;
  try {
    config = JSON.parse(source) as typeof config;
  } catch {
    // The settings loader reports a file it cannot read; the other references are still worth checking.
    return [];
  }
  const lines = source.split('\n');
  const start = Math.max(0, lines.findIndex((line) => line.includes('"agentPacks"')));
  return Object.keys(config?.packs?.agentPacks ?? {}).map((name) => {
    const key = lines.findIndex((line, index) => index >= start && line.includes(JSON.stringify(name)));
    return { line: Math.max(key, start) + 1, name };
  });
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)(.*)$/;

export interface ScannedMarkdown {
  lines: SourceLine[];
  /** The 1-based line of a fence that opens a block no later fence closes, or null. */
  unclosedFenceLine: number | null;
}

export function sourceLines(markdown: string): SourceLine[] {
  return scanMarkdown(markdown).lines;
}

export function scanMarkdown(markdown: string): ScannedMarkdown {
  let open: { marker: string; info: string } | null = null;
  let openedAt: number | null = null;
  let continues = false;
  const lines = markdown.split('\n').map((text, index): SourceLine => {
    const continuesPrevious = continues;
    continues = /\\\s*$/.test(text);
    const fence = FENCE.exec(text);
    if (open === null) {
      if (fence) {
        open = { marker: fence[1], info: fence[2].toLowerCase() };
        openedAt = index + 1;
      }
      return { text, fence: null };
    }
    // A fence line with an info string inside an open block is an example of a nested block.
    const closes =
      fence !== null &&
      fence[1][0] === open.marker[0] &&
      fence[1].length >= open.marker.length &&
      `${fence[2]}${fence[3]}`.trim() === '';
    if (closes) {
      open = null;
      openedAt = null;
      return { text, fence: null };
    }
    return { text, fence: open.info, continues: continuesPrevious };
  });
  return { lines, unclosedFenceLine: openedAt };
}
