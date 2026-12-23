import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { findGitDirs, readHead, type GitDirs } from '../lib/git-files';
import { getCwdHint, getRequestHints } from '../lib/paths';
import { ANONYMOUS_DISTINCT_ID, UNKNOWN_COMMIT, isGithubLogin, type Agent } from './contract';
import { repoConfig } from '../repo/config';

/** Runs one git query and returns its trimmed output, or null when git fails or prints nothing. */
export type GitReader = (args: string[]) => string | null;

/** Runs one command within a time limit; null when it is missing, fails, times out or prints nothing. */
export type CommandRunner = (command: string, args: string[], timeoutMs: number) => string | null;

export type IdentityStep =
  | 'ci-actor'
  | 'cache'
  | 'git-config'
  | 'noreply-email'
  | 'gh'
  | 'email-hash'
  | 'none';

export interface Identity {
  /** A GitHub login, or `anon-` and a one-way hash of the git email. Never an email address. */
  distinctId: string;
  author?: string;
  step: IdentityStep;
}

const GIT_TIMEOUT_MS = 1000;
const GH_TIMEOUT_MS = 2000;
const LOGIN_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const NO_LOGIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NO_LOGIN_MARKER_SUFFIX = '.none';
const SHORT_SHA_LENGTH = 12;
const EMAIL_HASH_LENGTH = 12;
const NOREPLY_ADDRESS = /^(?:\d+\+)?([^@+]+)@users\.noreply\.github\.com$/i;

export const runCommand: CommandRunner = (command, args, timeoutMs) => runIn(undefined, command, args, timeoutMs);

function runIn(cwd: string | undefined, command: string, args: string[], timeoutMs: number): string | null {
  try {
    const output = execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return output === '' ? null : output;
  } catch {
    return null;
  }
}

const configByGitDir = new Map<string, string | null>();

/**
 * Answers git queries for the request's own worktree: one daemon serves every session and subagent in a project, and
 * a subagent can sit in another worktree. The queries telemetry makes on every event are read from the repository's
 * files, and `git config` is asked once per git directory, so a hook runs no `git` process in the steady state.
 */
export const readGit: GitReader = (args) => {
  const cwd = getCwdHint() || process.cwd();
  const dirs = findGitDirs(cwd);
  if (dirs) {
    const fromFiles = answerFromFiles(dirs, args);
    if (fromFiles !== undefined) return fromFiles;
    if (args[0] === 'config' && args[1] === '--get') {
      const key = `${dirs.gitDir}\0${args.slice(2).join(' ')}`;
      if (!configByGitDir.has(key)) configByGitDir.set(key, runIn(cwd, 'git', args, GIT_TIMEOUT_MS));
      return configByGitDir.get(key) ?? null;
    }
  }
  return runIn(cwd, 'git', args, GIT_TIMEOUT_MS);
};

/** undefined: not a query the files answer, so git must. */
function answerFromFiles(dirs: GitDirs, args: string[]): string | null | undefined {
  switch (args.join(' ')) {
    case 'rev-parse --absolute-git-dir':
      return dirs.gitDir;
    case 'rev-parse --path-format=absolute --git-common-dir':
      return dirs.commonDir;
    case 'rev-parse HEAD': {
      const head = readHead(dirs);
      return head ? head.sha : undefined;
    }
    default:
      return undefined;
  }
}

function loginOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && isGithubLogin(trimmed) ? trimmed : null;
}

// The common directory, not the per-worktree one, so every worktree of a clone shares one lookup.
function loginCachePath(git: GitReader): string | null {
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return commonDir ? `${commonDir}/marvel/github-login` : null;
}

function isYoungerThan(path: string, maxAgeMs: number): boolean {
  const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  return modified !== undefined && Date.now() - modified < maxAgeMs;
}

function readCachedLogin(cachePath: string | null): string | null {
  if (!cachePath) return null;
  try {
    if (!isYoungerThan(cachePath, LOGIN_CACHE_MAX_AGE_MS)) return null;
    return loginOrNull(readFileSync(cachePath, 'utf8').split('\n')[0]);
  } catch {
    return null;
  }
}

function ghFailedRecently(cachePath: string | null): boolean {
  if (!cachePath) return false;
  try {
    return isYoungerThan(`${cachePath}${NO_LOGIN_MARKER_SUFFIX}`, NO_LOGIN_MAX_AGE_MS);
  } catch {
    return false;
  }
}

/** Records the gh answer: the login, or with null a marker that stops gh being asked again for a day. */
function recordGhAnswer(cachePath: string | null, login: string | null): void {
  if (!cachePath) return;
  const markerPath = `${cachePath}${NO_LOGIN_MARKER_SUFFIX}`;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    if (login) {
      writeFileSync(cachePath, `${login}\n`);
      rmSync(markerPath, { force: true });
    } else {
      writeFileSync(markerPath, '');
    }
  } catch {
    // Without the record the next emit asks gh again; the identity itself is unaffected.
  }
}

function named(login: string, step: IdentityStep): Identity {
  return { distinctId: login, author: login, step };
}

/**
 * Who an event came from. `run` is the only step that reaches the network (`gh api user`), so a
 * caller that must stay offline leaves it out.
 */
export function resolveIdentity(
  env: NodeJS.ProcessEnv,
  git: GitReader,
  run?: CommandRunner,
): Identity {
  if (env.GITHUB_ACTIONS === 'true') {
    // GITHUB_ACTOR is whoever triggered the run (a re-run names the person who re-ran it), and Actions will not let a
    // workflow overwrite it, so a job that reports for someone else names them in MARVEL_AUTHOR.
    const actor = loginOrNull(env.MARVEL_AUTHOR) ?? loginOrNull(env.GITHUB_ACTOR);
    if (actor) return named(actor, 'ci-actor');
  }

  const configured = loginOrNull(git(['config', '--get', 'github.user']));
  if (configured) return named(configured, 'git-config');

  const cachePath = loginCachePath(git);
  const cached = readCachedLogin(cachePath);
  if (cached) return named(cached, 'cache');

  const email = git(['config', '--get', 'user.email'])?.trim().toLowerCase() ?? '';
  const fromNoreply = loginOrNull(NOREPLY_ADDRESS.exec(email)?.[1]);
  if (fromNoreply) return named(fromNoreply, 'noreply-email');

  if (run && env.GITHUB_ACTIONS !== 'true' && !ghFailedRecently(cachePath)) {
    const fromGh = loginOrNull(run('gh', ['api', 'user', '--jq', '.login'], GH_TIMEOUT_MS));
    recordGhAnswer(cachePath, fromGh);
    if (fromGh) return named(fromGh, 'gh');
  }

  if (email === '') return { distinctId: ANONYMOUS_DISTINCT_ID, step: 'none' };
  const hash = createHash('sha256').update(email).digest('hex').slice(0, EMAIL_HASH_LENGTH);
  return { distinctId: `anon-${hash}`, step: 'email-hash' };
}

/** An unattended bug-fix agent is itself a Claude Code process, so it is tested before Claude Code. */
export function resolveAgent(env: NodeJS.ProcessEnv): Agent {
  const runtime = getRequestHints().runtime;
  if (runtime === 'codex') return 'codex';
  const { bugfixAgentVariable } = repoConfig();
  if (bugfixAgentVariable !== null && env[bugfixAgentVariable]) return 'bugfix-agent';
  if (runtime === 'claude' || env.CLAUDECODE) return 'claude-code';
  // Codex starts an MCP server without CODEX_THREAD_ID, so .codex/config.toml names it.
  if (env.CODEX_THREAD_ID || env.MARVEL_MCP_CLIENT === 'codex') return 'codex';
  return 'none';
}

export function resolveCommit(given: string | undefined, git: GitReader): string {
  const sha = given ?? git(['rev-parse', 'HEAD']);
  return sha ? sha.slice(0, SHORT_SHA_LENGTH) : UNKNOWN_COMMIT;
}

export function resolveLogPath(git: GitReader): string | null {
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  return gitDir ? `${gitDir}/marvel/emit.log` : null;
}
