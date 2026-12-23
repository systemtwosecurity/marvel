/**
 * What this repository tells the engine about itself, read from `marvel/repo.json`.
 *
 * The file is found from the engine's own location, never from the session's directory, so a `cd` out of the checkout
 * or a fixture directory cannot change which settings the hooks run with. Validation is by hand rather than with zod,
 * because every hook loads this module.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logWarn } from '../lib/logger';
import { engineMarvelDir } from './engine-dir';
import type { VerificationKind } from '../lib/verification-outcome';

/** Items to select when a changed file matches any of the patterns (`matchGlob` syntax). */
export interface PatternRule {
  patterns: string[];
  items: string[];
}

/** Commands run on one edited file, split on spaces, with the file appended. */
export interface EditCheck {
  format?: string;
  lint?: string;
  typecheck?: string;
  /** A repo-relative file the typecheck needs; without it, as on an older branch, the typecheck is skipped. */
  typecheckRequires?: string;
  description: string;
}

export interface VerifyCommand {
  /** What `verify <name>` takes: letters, digits and `_ @ . / -`. */
  name: string;
  command: string[];
  /**
   * Globs of the files the command covers. Without them it runs on every verify. A glob matches the whole path from the
   * repository root: `*` and `?` stay within one directory, `**` crosses directories, `{a,b}` is either.
   */
  files?: string[];
  /** Append the changed files that match `files` to the command. */
  appendFiles?: boolean;
}

export interface ParamSpec {
  pattern: string;
  description: string;
}

/** A command the Bash gate allows without asking. */
export interface AllowRuleConfig {
  id: string;
  pattern: string;
  reason: string;
}

/** The tracker whose saves show how far a `marvel-project` session has come. */
export interface TrackerTools {
  /** Matched without case against the MCP server's and the tool's name. */
  server: string;
  /** The tool that saves each record. A save without an `id` creates one. */
  project: string;
  ticket: string;
  document: string;
}

/** What identifies the output of the bot that reviews pull requests. A marker is the name in `<!-- name -->`. */
export interface ReviewBotConfig {
  /** Posts the bot's comments and its verdict check. Without it, GitHub Actions does (`github-actions[bot]`). */
  login?: string;
  /** Opens the comment that holds the findings, the verdict and the advisories. */
  summaryMarker: string;
  /** Comments, beside the summary, that carry findings. */
  findingsMarkers: string[];
  /** Comments that never carry one. */
  noticeMarkers: string[];
  /** Marks the comment that also holds `<!-- lessonsMarker: pack#1, pack#2 -->`, the lessons a review was given. */
  sessionMarker: string;
  lessonsMarker: string;
  /** `<!-- reviewedShaMarker: <commit> ... -->` in the summary. */
  reviewedShaMarker: string;
  /** The bold labels of the summary: `**verdict**: 2 blocking`, `**reviewed**: <commit>`, `**advisory**` and its list. */
  labels: { verdict: string; reviewed: string; advisory: string };
  /** Matches a verdict with nothing blocking, and one with some, whose first group is their number. */
  verdictClear: string;
  verdictCount: string;
  /** Bold labels, beside `Severity` and `Confidence`, of a finding's lines that are never its title. */
  findingFields: string[];
  /** Matches the line that counts advisories the summary leaves out. */
  overflow: string;
  /** Section headings of a report, which are never a finding's title. */
  headings: string[];
  /** The name of the check run that publishes the verdict, and the key that marks its JSON summary. */
  verdictCheck: string;
  verdictKey: string;
}

export const reviewBotLogin = (bot: ReviewBotConfig | null): string => bot?.login ?? 'github-actions[bot]';

export interface CiConfig {
  workflowFile: string;
  /** The job a pull request must pass. */
  requiredCheck: string;
  /** The workflow that checks pull request descriptions, by file and by `name:`. */
  descriptionCheck: { workflowFile: string; name: string } | null;
  /** Checks that may stay pending after the rest settle. */
  ignorablePending: string | null;
}

/** Scripts of the repository that the agent worktree hook runs, by repo-relative path. */
export interface WorktreeScripts {
  /** Installs dependencies in a new worktree: `<script> <worktree>`, with `installFlag` before the path if set. */
  install: string | null;
  installFlag: string | null;
  /** Create and remove a worktree in a managed layout. Both must exist beside its `worktrees/` directory. */
  create: string | null;
  remove: string | null;
}

/** How the repository's own skills are named; `check refs` enforces it when the skill manifest is exhaustive. */
export interface SkillNames {
  /** What each allowed prefix stands for. */
  prefixes: Record<string, string>;
  /** What to do about a skill named without one. */
  fix: string;
}

export interface TelemetryConfig {
  /** A PostHog project key, which can only write events. */
  key: string;
  host: string;
  queryHost?: string;
  projectId?: number;
}

export interface RepoConfig {
  baseBranch: string;
  ticketIdPattern: string | null;
  trackerTools: TrackerTools | null;
  /** Added to the built-in rules and to `marvel/security/allowlist.json`. */
  allowRules: AllowRuleConfig[];
  /**
   * Variables a command may set without asking, beside the built-in ones. A name that can pick what runs or where
   * traffic goes is refused.
   */
  benignVariables: string[];
  /** MCP servers whose read tools and sign-in run without asking. */
  trustedMcpServers: string[];
  /** A warning for each pattern that matches a trimmed Bash command. */
  commandWarnings: { pattern: string; message: string }[];
  /** Added to the LLM security evaluator's deny rule and to its worked DENY examples. */
  securityNotes: { deny: string[]; examples: string[] };
  /** Keyed by file extension, dot included. */
  editChecks: Record<string, EditCheck>;
  /**
   * Source paths that hold a `coverage` directory and may be edited all the same. A first capture group is the path
   * below that directory, which must not hold another one. Only Codex edits are held back from such a directory.
   */
  editableCoveragePaths: string[];
  /** Path prefixes whose files must not import from other prefixes, for a caller that gives the check the new text. */
  importBoundaries: { from: string; cannotImportFrom: string[] }[];
  /** Top-level directories recognised when a Codex prompt names a file. */
  promptPathRoots: string[];
  verify: { commands: VerifyCommand[] };
  /** Matched against a Bash command the built-in detection does not recognise as a verification. */
  verificationCommands: { kind: VerificationKind; pattern: string }[];
  packs: {
    /** Where a promoted correction with no category goes. */
    defaultPack: string | null;
    /**
     * General terms ('async', 'import') match across languages, so list only words specific to the category, each
     * under one category. Ties go to the category listed first.
     */
    categoryKeywords: Record<string, string[]>;
    /** The pack directory of each category whose name differs from its pack's. */
    categoryAlias: Record<string, string>;
    /** Categories known to have no pack yet. */
    categoriesWithoutPack: string[];
    /** Pack directories by file extension; a compound one (`.spec.ts`) adds to the plain one. */
    extensionPacks: Record<string, string[]>;
    /** The packs each subagent type starts with, in the order the lesson budget is shared out. */
    agentPacks: Record<string, string[]>;
  };
  review: {
    /** Packs in every review, whatever their relevance score. */
    alwaysPacks: string[];
    skillRoots: string[];
    contextAlways: string[];
    skillRules: PatternRule[];
    contextRules: PatternRule[];
    externalDocs: PatternRule[];
    /** Paths, beside the built-in ones, that make a change structural or security-relevant to the review roster. */
    structuralPaths: string[];
    securityPaths: string[];
    /** Paths, beside the built-in ones, whose change calls for the gate-safety reviewer. */
    gatePaths: string[];
    /** Directories whose children are projects; `*` stands for one directory. */
    projectRoots: string[];
  };
  /** Files `check refs` reads beside the built-in ones. */
  refs: { instructionFiles: string[]; settingsFiles: string[] };
  reviewBot: ReviewBotConfig | null;
  ci: CiConfig;
  /** Pull request comments and pull requests the comment export leaves out, matched without case. */
  prComments: { ignoreAuthors: string[]; ignoreBodies: string[]; skipTitles: string[] };
  worktreeScripts: WorktreeScripts;
  /** An environment variable that is set when an unattended bug-fix agent runs the session. */
  bugfixAgentVariable: string | null;
  skillNames: SkillNames;
  /** Lesson fields the repository's packs carry beside the ones in the schema; the engine ignores them. */
  lessonMetadataKeys: string[];
  /** What lesson search says about filtering by interface pattern and user job; null leaves both parameters out. */
  lessonSearch: { usage: string; surfacePattern: ParamSpec; job: ParamSpec } | null;
  /** Null sends nothing. */
  telemetry: TelemetryConfig | null;
}

/** The longest pattern the gate reads from a file. It bounds the size of a pattern, not how much one can backtrack. */
export const MAX_FILE_PATTERN_CHARS = 500;

export const REPO_CONFIG_FILE = 'marvel/repo.json';
const CONFIG_NAME = path.basename(REPO_CONFIG_FILE);

const CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py'];
const TEST_EXTENSIONS = ['.spec.ts', '.spec.tsx', '.test.ts', '.test.tsx', '.test.js', '.test.jsx'];

export const DEFAULT_REPO_CONFIG: RepoConfig = {
  baseBranch: 'main',
  ticketIdPattern: null,
  trackerTools: null,
  allowRules: [],
  benignVariables: [],
  trustedMcpServers: [],
  commandWarnings: [],
  securityNotes: { deny: [], examples: [] },
  editChecks: {},
  editableCoveragePaths: [],
  importBoundaries: [],
  promptPathRoots: ['src', 'lib', 'test', 'apps', 'packages', 'services', 'docs', 'scripts', 'tools', 'marvel'],
  verify: { commands: [] },
  verificationCommands: [],
  packs: {
    defaultPack: 'code-quality',
    categoryKeywords: {
      'code-quality': ['refactor', 'duplication', 'dead code', 'naming', 'overkill', 'out of scope'],
      'git-workflow': ['commit', 'rebase', 'merge conflict', 'worktree', 'pull request'],
      security: ['csrf', 'xss', 'cors', 'sanitize', 'injection', 'secret'],
      testing: ['jest', 'vitest', 'pytest', 'fixture', 'assertion'],
    },
    categoryAlias: {},
    categoriesWithoutPack: [],
    extensionPacks: {
      ...Object.fromEntries(CODE_EXTENSIONS.map((extension) => [extension, ['code-quality']])),
      ...Object.fromEntries(TEST_EXTENSIONS.map((extension) => [extension, ['testing', 'code-quality']])),
    },
    agentPacks: { 'review-testing': ['testing'], 'review-security': ['security'] },
  },
  review: {
    alwaysPacks: ['code-quality'],
    skillRoots: ['.claude/skills'],
    contextAlways: [],
    skillRules: [],
    contextRules: [],
    externalDocs: [],
    structuralPaths: [],
    securityPaths: [],
    gatePaths: [],
    projectRoots: ['apps', 'libs', 'packages', 'services', 'tools'],
  },
  refs: { instructionFiles: [], settingsFiles: [] },
  reviewBot: null,
  ci: { workflowFile: 'ci.yml', requiredCheck: 'CI', descriptionCheck: null, ignorablePending: null },
  prComments: { ignoreAuthors: [], ignoreBodies: [], skipTitles: [] },
  worktreeScripts: { install: null, installFlag: null, create: null, remove: null },
  skillNames: {
    prefixes: { 'marvel-': 'any skill the manifest lists' },
    fix: 'Rename each folder and what names it, and record the old name in tools/agent-skills/renames.json.',
  },
  lessonMetadataKeys: [],
  bugfixAgentVariable: null,
  lessonSearch: null,
  telemetry: null,
};

type Check = (value: unknown) => boolean;
/** A list or a map whose entries stand alone: one that is not valid is dropped and the rest are kept. */
interface EntryCheck {
  entries: 'list' | 'map';
  check: Check;
  /** For a map whose keys are looked up in one form. */
  key?: RegExp;
}
interface CheckGroup {
  [key: string]: Check | EntryCheck | CheckGroup;
}
const isEntryCheck = (check: EntryCheck | CheckGroup): check is EntryCheck => typeof check.entries === 'string';

/** Whether the text compiles as a pattern. */
export function isPattern(source: string): boolean {
  try {
    return Boolean(new RegExp(source));
  } catch {
    return false;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text: Check = (value) => typeof value === 'string' && value !== '';
const pattern: Check = (value) => text(value) && isPattern(value as string);
const commandName: Check = (value) => typeof value === 'string' && /^[@\w][\w@./-]*$/.test(value);
/** Whether a `|` outside every group and class gives the pattern a second branch, which its `^` does not anchor. */
function hasTopLevelAlternative(source: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') i += 1;
    else if (inClass) inClass = ch !== ']';
    else if (ch === '[') inClass = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) return true;
  }
  return false;
}
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const recordOf =
  (check: Check): Check =>
  (value) =>
    isObject(value) && Object.values(value).every(check);
const eachOf = (check: Check): EntryCheck => ({ entries: 'list', check });
const eachIn = (check: Check, key?: RegExp): EntryCheck => ({ entries: 'map', check, key });
const shape =
  (fields: Record<string, Check>): Check =>
  (value) =>
    isObject(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries(fields).every(([key, check]) => check(value[key]));

const patternRules = eachOf(shape({ patterns: listOf(text), items: listOf(text) }));
const named =
  (allowed: RegExp): Check =>
  (value) =>
    typeof value === 'string' && allowed.test(value);
const marker = named(/^[\w-]+$/);
/** Used inside a pattern, so it holds no character a pattern reads as an operator. */
const label = named(/^[\w -]+$/);
const workflowFile = named(/^[\w.-]+\.ya?ml$/);
const variable = named(/^[A-Z_][A-Z0-9_]*$/);
/**
 * Names that can pick a program, a library, a start-up or settings file, an endpoint, a proxy or a credential for the
 * command after them. The list cannot be complete, so it goes by shape and refuses some harmless names too.
 */
const STEERS_A_COMMAND =
  /PATH$|LIB$|CONFIG|OPT|EDITOR$|PAGER$|SHELL|PROXY|COMMAND|STARTUP|REGISTRY|ASKPASS|FLAGS|TOKEN|SECRET|PASSWORD|KEY|(?:HOST|HOME|DIR|FILE|URL|URI|ENDPOINT|BUNDLE|SOCK|CMD|EXEC|WRAPPER|INIT)$|^(?:LD_|DYLD_|GIT_|LESS|SSL_|NODE_TLS_|AWS_ENDPOINT|BASH|ENV$|IFS$|VISUAL$|BROWSER$|PS4$|PROMPT)/;
const benignVariable: Check = (value) => variable(value) && !STEERS_A_COMMAND.test(value as string);
/** A flag, so a value cannot pass as the worktree path. */
const flag = named(/^--?[A-Za-z][\w-]*$/);
const repoPath = named(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w@./-]+$/);
/** `^` and then a character that stands for itself, once: a word character, `/`, `~` or an escaped dot. */
const LITERAL_START = /^\^(?:[\w/~]|\\\.)(?![*+?{])/;
/** Commands no allow rule has a reason to cover, for a pattern that dodges the made-up ones. */
const NEVER_ALLOWED = ['rm -rf probe', 'sudo probe', 'dd if=probe of=probe', 'sh -c probe', 'bash -c probe', 'zsh -c probe', 'eval probe'];
/** Whether the pattern takes commands that share only their first character with what it was written for. */
function matchesUnrelated(source: string): boolean {
  const first = source.replace(/^\^\\?/, '')[0];
  return ['', `${first}`, `${first}zq7`, `${first}zq7 --probe x`, 'zq7 --probe x', ...NEVER_ALLOWED].some((text) => new RegExp(source).test(text));
}
/** A longer pattern from a file is ignored by the gate, so it is refused here where the log names it. */
const gatePattern: Check = (value) =>
  pattern(value) &&
  (value as string).length <= MAX_FILE_PATTERN_CHARS &&
  LITERAL_START.test(value as string) &&
  !hasTopLevelAlternative(value as string) &&
  !matchesUnrelated(value as string);
/** Refuses a pattern that any text satisfies, such as `.` or `x*`. */
const tellingPattern: Check = (value) =>
  pattern(value) && ['', '\u0001'].every((text) => !new RegExp(value as string).test(text));
const paramSpec = shape({ pattern, description: text });
const VERIFICATION_KINDS: Record<VerificationKind, true> = {
  lint: true,
  test: true,
  build: true,
  typecheck: true,
  format: true,
};

const skillPrefixes: Check = (value) =>
  recordOf(text)(value) && Object.keys(value as object).length > 0 && Object.keys(value as object).every(marker);

const CHECKS = {
  baseBranch: text,
  ticketIdPattern: nullable(pattern),
  trackerTools: nullable(shape({ server: pattern, project: text, ticket: text, document: text })),
  allowRules: eachOf(shape({ id: text, pattern: gatePattern, reason: text })),
  benignVariables: eachOf(benignVariable),
  trustedMcpServers: eachOf(marker),
  commandWarnings: eachOf(shape({ pattern, message: text })),
  securityNotes: { deny: eachOf(text), examples: eachOf(text) },
  editChecks: eachIn(
    shape({
      format: optional(text),
      lint: optional(text),
      typecheck: optional(text),
      typecheckRequires: optional(text),
      description: text,
    }),
    /^\.[^./A-Z]+$/,
  ),
  editableCoveragePaths: eachOf(pattern),
  importBoundaries: eachOf(shape({ from: text, cannotImportFrom: listOf(text) })),
  promptPathRoots: eachOf(named(/^[\w.-]*\w[\w.-]*$/)),
  verify: {
    commands: eachOf(
      shape({
        name: commandName,
        command: (value) => listOf(text)(value) && (value as string[]).length > 0,
        files: optional(listOf(text)),
        appendFiles: optional((value) => typeof value === 'boolean'),
      }),
    ),
  },
  verificationCommands: eachOf(
    shape({ kind: (value) => typeof value === 'string' && Object.hasOwn(VERIFICATION_KINDS, value), pattern }),
  ),
  packs: {
    defaultPack: nullable(text),
    categoryKeywords: eachIn(listOf(text)),
    categoryAlias: eachIn(text),
    categoriesWithoutPack: eachOf(text),
    extensionPacks: eachIn(listOf(text)),
    agentPacks: eachIn(listOf(text)),
  },
  review: {
    alwaysPacks: eachOf(text),
    skillRoots: (value) => listOf(text)(value) && (value as string[]).length > 0,
    contextAlways: eachOf(text),
    skillRules: patternRules,
    contextRules: patternRules,
    externalDocs: patternRules,
    structuralPaths: eachOf(pattern),
    securityPaths: eachOf(pattern),
    gatePaths: eachOf(pattern),
    projectRoots: eachOf(text),
  },
  refs: { instructionFiles: eachOf(pattern), settingsFiles: eachOf(pattern) },
  reviewBot: nullable(
    shape({
      login: optional(text),
      summaryMarker: marker,
      findingsMarkers: listOf(marker),
      noticeMarkers: listOf(marker),
      sessionMarker: marker,
      lessonsMarker: marker,
      reviewedShaMarker: marker,
      labels: shape({ verdict: label, reviewed: label, advisory: label }),
      verdictClear: tellingPattern,
      verdictCount: tellingPattern,
      findingFields: listOf(label),
      overflow: tellingPattern,
      headings: listOf(text),
      verdictCheck: text,
      verdictKey: text,
    }),
  ),
  ci: {
    workflowFile: workflowFile,
    requiredCheck: text,
    descriptionCheck: nullable(shape({ workflowFile: workflowFile, name: text })),
    ignorablePending: nullable(tellingPattern),
  },
  prComments: { ignoreAuthors: eachOf(text), ignoreBodies: eachOf(text), skipTitles: eachOf(text) },
  worktreeScripts: {
    install: nullable(repoPath),
    installFlag: nullable(flag),
    create: nullable(repoPath),
    remove: nullable(repoPath),
  },
  bugfixAgentVariable: nullable(variable),
  skillNames: { prefixes: skillPrefixes, fix: text },
  lessonMetadataKeys: eachOf(marker),
  lessonSearch: nullable(shape({ usage: text, surfacePattern: paramSpec, job: paramSpec })),
  telemetry: nullable(
    shape({
      key: text,
      host: text,
      queryHost: optional(text),
      projectId: optional((value) => Number.isInteger(value)),
    }),
  ),
} satisfies Record<keyof RepoConfig, Check | EntryCheck | CheckGroup>;

type Warn = (message: string) => void;

function readEntries(raw: unknown, { entries, check, key: allowedKey }: EntryCheck, fallback: unknown, name: string, warn: Warn): unknown {
  if (entries === 'list' ? !Array.isArray(raw) : !isObject(raw)) {
    warn(`${name} is not valid; using its default`);
    return fallback;
  }
  const given: [string, unknown][] = Object.entries(raw as object);
  const kept = given.filter(([key, value]) => {
    if (check(value) && (allowedKey === undefined || allowedKey.test(key))) return true;
    warn(`${name}${entries === 'list' ? `[${key}]` : `.${key}`} is not valid; leaving it out`);
    return false;
  });
  return entries === 'list' ? kept.map(([, value]) => value) : Object.fromEntries(kept);
}

function readGroup(
  raw: unknown,
  checks: CheckGroup,
  defaults: Record<string, unknown>,
  prefix: string,
  warn: Warn,
  warnMissing: Warn,
): Record<string, unknown> {
  const given = isObject(raw) ? raw : {};
  if (!isObject(raw)) warn(`${prefix.slice(0, -1) || 'the file'} is not an object; using its defaults`);
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(checks, key)) warn(`${prefix}${key} is not a setting; ignoring it`);
  }
  return Object.fromEntries(
    Object.entries(checks).map(([key, check]) => {
      const name = `${prefix}${key}`;
      if (!Object.hasOwn(given, key)) {
        if (isObject(raw)) warnMissing(`${name} is missing; using its default`);
        return [key, defaults[key]];
      }
      if (typeof check !== 'function' && isEntryCheck(check)) {
        return [key, readEntries(given[key], check, defaults[key], name, warn)];
      }
      if (typeof check !== 'function') {
        return [key, readGroup(given[key], check, defaults[key] as Record<string, unknown>, `${name}.`, warn, warnMissing)];
      }
      if (check(given[key])) return [key, given[key]];
      warn(`${name} is not valid; using its default`);
      return [key, defaults[key]];
    }),
  );
}

/**
 * Every setting, with the default in place of each one that is missing or not valid. `warnMissing` hears of the missing
 * ones, which a file written for an older engine has.
 */
export function parseRepoConfig(raw: unknown, warn: Warn, warnMissing: Warn = warn): RepoConfig {
  const defaults = { ...DEFAULT_REPO_CONFIG };
  // CHECKS decides each value's shape at run time, which the compiler cannot follow.
  return readGroup(raw, CHECKS, defaults, '', warn, warnMissing) as unknown as RepoConfig;
}

const MISSING = -1;
const UNREADABLE = -2;
/** Something in the file the engine could not use. */
interface Problem {
  text: string;
  /** Whether it can leave a check of `verify.commands` out. */
  verify: boolean;
}
const loaded = new Map<string, { mtimeMs: number; config: RepoConfig; problems: Problem[] }>();

const warnInLog: Warn = (message) => logWarn(message, { hookType: 'repo-config' });

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? MISSING;
  } catch {
    // A symlink loop throws whatever `throwIfNoEntry` says. The read below then names the reason in the log.
    return UNREADABLE;
  }
}

/**
 * Read again only when the file's mtime changes, so a daemon picks up an edit. A file that breaks while a daemon runs
 * (merge conflict markers, half an edit) keeps the settings read before; a new process has only the defaults.
 */
export function loadRepoConfig(file: string, warn: Warn = warnInLog): RepoConfig {
  const mtimeMs = mtimeOf(file);
  const known = loaded.get(file);
  if (known?.mtimeMs === mtimeMs) return known.config;

  const problems: Problem[] = [];
  const report = (text: string, verify: boolean): void => {
    problems.push({ text, verify });
    if (!known?.problems.some((problem) => problem.text === text)) warn(text);
  };
  let config = DEFAULT_REPO_CONFIG;
  let readAt = mtimeMs;
  if (mtimeMs === MISSING) {
    report(`${file} does not exist; using the defaults`, true);
  } else {
    try {
      config = parseRepoConfig(
        JSON.parse(fs.readFileSync(file, 'utf8')),
        (message) => report(`${file}: ${message}`, /^(?:verify|the file)\b/.test(message)),
        (message) => warn(`${file}: ${message}`),
      );
    } catch (error) {
      const kept = known && known.config !== DEFAULT_REPO_CONFIG;
      if (kept) config = known.config;
      const reason = error instanceof Error ? error.message : String(error);
      report(`${file} could not be read, ${kept ? 'keeping the settings read before' : 'using the defaults'}: ${reason}`, true);
      // A read that failed (too many open files, say) can succeed the next time with the same mtime.
      if (mtimeMs !== UNREADABLE && !(error instanceof SyntaxError)) readAt = NaN;
    }
  }
  loaded.set(file, { mtimeMs: readAt, config, problems });
  return config;
}

const engineConfigFile = (): string | null => {
  const dir = engineMarvelDir();
  return dir === null ? null : path.join(dir, CONFIG_NAME);
};

function engineConfigProblems(): Problem[] {
  const file = engineConfigFile();
  if (file === null) return [];
  loadRepoConfig(file);
  return loaded.get(file)?.problems ?? [];
}

/** What the engine could not use in its settings file, for the places a person reads. */
export const repoConfigProblems = (): string[] => engineConfigProblems().map(({ text }) => text);

/** The first of them that can leave a check of `verify.commands` out, or null. */
export const verifyConfigProblem = (): string | null => engineConfigProblems().find(({ verify }) => verify)?.text ?? null;

/** The settings of the checkout this engine belongs to. */
export function repoConfig(): RepoConfig {
  const file = engineConfigFile();
  return file === null ? DEFAULT_REPO_CONFIG : loadRepoConfig(file);
}
