/**
 * Claude Code OAuth Token Resolver
 *
 * Provides a single source-of-truth for the `CLAUDE_CODE_OAUTH_TOKEN` value
 * the SDK reads to authenticate the bundled CLI binary. The token is a
 * one-year `sk-ant-oat01-…` credential issued by `claude setup-token` against
 * the user's Max/Pro/Team subscription. We persist it in
 * `marvel/security/local.json` (gitignored) so the daemon can pick it up
 * across restarts without the user having to re-export it every shell.
 *
 * Resolution order (first hit wins):
 *   1. `process.env.CLAUDE_CODE_OAUTH_TOKEN` — explicit override.
 *   2. `marvel/security/local.json` → `claudeCodeOAuth.token`.
 *   3. (interactive only) prompt the user to run `claude setup-token`,
 *      capture the resulting token from stdin, and write it to local.json.
 *
 * Why we DON'T just shell out to `claude setup-token` ourselves:
 *   The CLI's flow opens a browser to console.anthropic.com for OAuth and
 *   asks the user to paste a one-time code back. There's no headless mode.
 *   So we prompt the user to run the command in their terminal and paste
 *   the resulting token; we then validate, persist, and load it.
 *
 * Daemon-vs-interactive: this module is loaded by both the daemon (no TTY,
 * can't prompt) and CLI invocations (may have TTY). When the daemon
 * encounters a missing or expired token it logs a warning with the exact
 * commands the user needs to run; it never blocks, never prompts.
 *
 * Expiry handling: we don't decode the token (it's an opaque OAuth bearer).
 * Instead, the SDK's `query()` will surface an authentication error in the
 * result envelope; callers detect it via `isAuthError()` and call
 * `markTokenInvalid()` to clear the cached value so the next resolve()
 * attempts to re-provision.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { spawnSync } from 'child_process';
import { getLocalConfigPath, loadLocalConfig } from './paths';
import { logDebug, logWarn } from './logger';

const TOKEN_PREFIX = 'sk-ant-oat01-';

interface LocalConfigClaudeOAuth {
  token?: string;
  /** ISO 8601. Informational only; we don't enforce expiry in code. */
  obtainedAt?: string;
}

interface LocalConfigShape {
  claudeCodeOAuth?: LocalConfigClaudeOAuth;
  [k: string]: unknown;
}

/** True when the value looks like a Claude Code OAuth token. */
export function looksLikeOAuthToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(TOKEN_PREFIX) && value.length > 30;
}

/**
 * Read the token from env or persisted config. Returns `null` if neither
 * source has a value — caller decides whether to prompt or warn.
 */
export function readPersistedToken(): string | null {
  const fromEnv = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (looksLikeOAuthToken(fromEnv)) return fromEnv;

  const local: LocalConfigShape | null = loadLocalConfig();
  const stored = local?.claudeCodeOAuth?.token;
  if (looksLikeOAuthToken(stored)) return stored;

  return null;
}

/**
 * Persist the token to `marvel/security/local.json` under
 * `claudeCodeOAuth.token`. Creates the file if missing, merges into
 * existing content otherwise. File is mode 0600.
 */
export function persistToken(token: string): void {
  if (!looksLikeOAuthToken(token)) {
    throw new Error('Refusing to persist value that does not look like a Claude Code OAuth token');
  }
  const configPath = getLocalConfigPath();
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let existing: LocalConfigShape = {};
  // No `existsSync` precheck, which CodeQL reports as a file system race: just
  // try the read. Between the existsSync and
  // readFileSync, the file could be deleted by another process (TOCTOU) —
  // catching ENOENT directly is both race-free and shorter.
  try {
    existing = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as LocalConfigShape;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      // Corrupted JSON or unreadable for some other reason — overwrite.
      // ENOENT is the expected first-write case; anything else, log and
      // proceed with a fresh shape so we don't drop the new token.
      logWarn(`[oauth-token] existing config unreadable; overwriting: ${String(err)}`);
    }
  }
  existing.claudeCodeOAuth = {
    token,
    obtainedAt: new Date().toISOString(),
  };
  fs.writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
}

/**
 * Clear the cached/persisted token. Call when the SDK reports an auth
 * failure so the next resolve() round-trip can re-provision.
 */
export function markTokenInvalid(): void {
  const configPath = getLocalConfigPath();
  // No existsSync precheck either — the readFileSync below will throw ENOENT and we
  // treat that as "nothing to clear, return cleanly". Avoids the TOCTOU
  // window between existsSync and readFileSync.
  try {
    const existing = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as LocalConfigShape;
    if (existing.claudeCodeOAuth) {
      delete existing.claudeCodeOAuth;
      fs.writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });
      logWarn('[oauth-token] cleared invalid token from local.json');
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return; // nothing to clear
    const msg = err instanceof Error ? err.message : String(err);
    logWarn(`[oauth-token] failed to clear invalid token: ${msg}`);
  }
}

/**
 * Heuristic match for SDK error shapes that indicate auth failure. The
 * Agent SDK surfaces auth errors with `error: 'authentication_failed'`
 * on retry envelopes and as 401s wrapped in result text.
 */
export function isAuthError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string')
    return /401|unauthorized|authentication[_ ]failed|token.*expir/i.test(err);
  if (err instanceof Error) return isAuthError(err.message);
  if (typeof err === 'object') {
    const obj = err as { message?: unknown; status?: unknown; code?: unknown };
    if (typeof obj.message === 'string' && isAuthError(obj.message)) return true;
    if (obj.status === 401) return true;
    if (obj.code === 'authentication_failed') return true;
  }
  return false;
}

/**
 * Interactive prompt that walks the user through `claude setup-token`.
 * Only invoked when stdin/stdout are TTYs — the daemon never reaches this.
 *
 * Flow: print instructions → read token from stdin → validate prefix →
 * persist to local.json → return the token.
 *
 * Returns null on validation failure or EOF — caller decides fallback.
 */
async function promptForToken(): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;

  process.stdout.write(
    [
      '',
      '┌─────────────────────────────────────────────────────────────────────────┐',
      '│ MARVEL needs a Claude Code OAuth token for the security evaluator.      │',
      '│                                                                         │',
      '│ Step 1: in another terminal, run:  claude setup-token                   │',
      '│ Step 2: copy the sk-ant-oat01-… value and paste it below.               │',
      '│                                                                         │',
      '│ The token will be stored in marvel/security/local.json (mode 0600,      │',
      '│ gitignored) and reused across daemon restarts for ~1 year.              │',
      '└─────────────────────────────────────────────────────────────────────────┘',
      '',
    ].join('\n'),
  );

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question('Paste token: ', (line) => {
      rl.close();
      resolve(line.trim());
    });
  });

  if (!looksLikeOAuthToken(answer)) {
    process.stdout.write(
      `\n[marvel] That value doesn't look like a Claude Code OAuth token (expected prefix "${TOKEN_PREFIX}"). Aborting.\n`,
    );
    return null;
  }
  try {
    persistToken(answer);
    process.stdout.write('[marvel] Token saved to marvel/security/local.json\n');
    return answer;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`[marvel] Failed to persist token: ${msg}\n`);
    return null;
  }
}

/**
 * Mode hint for `resolveOAuthToken()`. The daemon and the interactive CLI
 * have different fallbacks when no token is found.
 */
export type ResolveMode = 'interactive' | 'daemon';

/**
 * Resolve the token for the SDK to use. Caller determines the mode:
 *
 *   - `interactive`: when stdin/stdout are TTYs (the CLI / dev shell), we
 *     can prompt the user to run `claude setup-token` and paste the result.
 *   - `daemon`:      the hook daemon has no TTY. On miss, we log a warning
 *     with the exact commands and return `null`; the SDK will then fall
 *     back to its built-in keychain credentials (the user's `claude /login`
 *     OAuth) which works fine in dev.
 *
 * Return contract: a non-null string is guaranteed to look like a Claude
 * Code OAuth token. Null means "use the SDK's default auth chain."
 */
export async function resolveOAuthToken(mode: ResolveMode): Promise<string | null> {
  const persisted = readPersistedToken();
  if (persisted) {
    logDebug('[oauth-token] using persisted token');
    return persisted;
  }

  if (mode === 'daemon') {
    logWarn(
      '[oauth-token] No CLAUDE_CODE_OAUTH_TOKEN found. The SDK will fall back ' +
        'to the keychain credential from `claude /login`. To explicitly bind a ' +
        'long-lived token (recommended for CI/headless), run `claude setup-token` ' +
        'and store the result via the marvel CLI or in marvel/security/local.json ' +
        'under `claudeCodeOAuth.token`.',
    );
    return null;
  }

  // Interactive mode: prompt the user. If they decline or paste garbage,
  // we still return null so the SDK can fall back to keychain auth.
  const fromPrompt = await promptForToken();
  return fromPrompt ?? null;
}

/**
 * Apply the resolved token to a child env object. Called by the SDK
 * client when constructing the `env` block for the SDK subprocess.
 *
 * Side effects:
 *   - Sets CLAUDE_CODE_OAUTH_TOKEN on the env if we have one.
 *   - Unsets ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN, which would
 *     otherwise win over CLAUDE_CODE_OAUTH_TOKEN per Claude Code's auth
 *     precedence and silently route requests through Console billing.
 *
 * The input env is mutated and returned for caller convenience.
 */
export function applyOAuthEnv(env: NodeJS.ProcessEnv, token: string | null): NodeJS.ProcessEnv {
  if (token) {
    env.CLAUDE_CODE_OAUTH_TOKEN = token;
  }
  // Unset competing creds so CLAUDE_CODE_OAUTH_TOKEN can be selected.
  // Setting to undefined removes it from the spawn env (Node's spawn
  // semantics; explicit undefined is dropped).
  env.ANTHROPIC_API_KEY = undefined;
  env.ANTHROPIC_AUTH_TOKEN = undefined;
  return env;
}

/**
 * Detect whether `claude setup-token` is on PATH. Used by `marvel doctor`
 * style diagnostics; not used in the hot path.
 */
export function detectClaudeCli(): { available: boolean; version?: string } {
  try {
    const result = spawnSync('claude', ['--version'], { encoding: 'utf-8', timeout: 3000 });
    if (result.status === 0) {
      return { available: true, version: result.stdout.trim() };
    }
  } catch {
    /* not on PATH */
  }
  return { available: false };
}
