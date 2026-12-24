/**
 * `sync` refreshes the snapshots of adopted skills from the head of each source
 * repository's default branch. It writes only inside a wrapper's `upstream/` folder. What it
 * fetches is untrusted text: it is stored byte for byte and never run.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

export const SYNC_USAGE = `Usage: cli.cjs sync [--check] [--json]
  --check  change nothing; exit 1 when a snapshot is behind its upstream
  --json   print the result as one JSON document on stdout and the report on stderr`;

export const SYNC_EXIT = {
  /** Every snapshot was compared, and each one matches upstream or was refreshed. */
  ok: 0,
  /** `--check` only: at least one snapshot is behind its upstream. */
  behind: 1,
  /** A skill's source could not be fetched. That skill is untouched; the others are still refreshed. */
  unavailable: 2,
  /** Bad arguments, or a manifest `sync` refuses to act on. That skill is untouched. Wins over 2. */
  invalid: 3,
} as const;

export interface FetchResponse {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchSource = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<FetchResponse>;

export interface SyncOptions {
  /** The checkout whose snapshots are compared. */
  cwd: string;
  fetchSource?: FetchSource;
  env?: Record<string, string | undefined>;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
}

export interface ChangedSkill {
  skill: string;
  source: string;
  oldCommit: string;
  newCommit: string;
  compareUrl: string;
  files: string[];
}

export interface SyncSummary {
  changed: ChangedSkill[];
  upToDate: string[];
  skipped: { skill: string; reason: string }[];
  /** Skills that could not be compared. Their snapshots are untouched. */
  failed: { skill: string; state: 'unavailable' | 'invalid'; reason: string }[];
  /** True when this run rewrote the `changed` snapshots; false under `--check`, where they are only behind. */
  written: boolean;
}

const SKILLS_MANIFEST = 'tools/agent-skills/manifest.json';
const SNAPSHOT_MANIFEST_NAME = 'manifest.json';
const NO_SNAPSHOT = 'no snapshot: not compared';
const MIRROR_COMMAND = 'marvel/tools/hooks/scripts/marvel check skills --write';
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = 'marvel-sync';
const COMMIT = /^[0-9a-f]{40}$/;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SNAPSHOT_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GITHUB_SOURCE = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/;

class UnavailableError extends Error {}
class InvalidError extends Error {}

interface SnapshotManifest {
  source?: unknown;
  commit?: unknown;
  files?: Record<string, { path?: unknown; sha256?: unknown }>;
}

interface PendingWrite {
  folder: string;
  manifest: string;
  files: { name: string; bytes: Buffer }[];
}

type Outcome =
  | { state: 'current'; skill: string }
  | { state: 'no-snapshot'; skill: string }
  | { state: 'behind'; skill: string; change: ChangedSkill; pending: PendingWrite }
  | Failure;

interface Failure {
  state: 'unavailable' | 'invalid';
  skill: string;
  reason: string;
}

const isFailure = (outcome: Outcome): outcome is Failure =>
  outcome.state === 'unavailable' || outcome.state === 'invalid';

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const short = (commit: string): string => commit.slice(0, 10);

function upstreamFolder(root: string, skill: string): string {
  return join(root, '.claude', 'skills', skill, 'upstream');
}

/** The only way a write path is built: a name that could leave `upstream/` is refused here. */
function snapshotPath(folder: string, name: string): string {
  if (
    !SNAPSHOT_FILE_NAME.test(name) ||
    name.includes('..') ||
    name === SNAPSHOT_MANIFEST_NAME ||
    name === 'SKILL.md'
  ) {
    throw new InvalidError(
      `refusing snapshot file name ${JSON.stringify(name)}: it must be a plain file name inside upstream/, and neither ${SNAPSHOT_MANIFEST_NAME} nor SKILL.md`,
    );
  }
  return join(folder, name);
}

function replaceFile(target: string, content: Buffer | string): void {
  const temporary = `${target}.tmp-${process.pid}`;
  writeFileSync(temporary, content);
  renameSync(temporary, target);
}

function adoptedSkills(root: string): string[] {
  const file = join(root, SKILLS_MANIFEST);
  if (!existsSync(file)) {
    throw new InvalidError(`${SKILLS_MANIFEST} not found: run sync from the repository root`);
  }
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    skills?: { name: string; category?: string }[];
  };
  const names = (manifest.skills ?? [])
    .filter((skill) => skill.category === 'adopted')
    .map((skill) => skill.name);
  const unsafe = names.find((name) => !SKILL_NAME.test(name));
  if (unsafe !== undefined) {
    throw new InvalidError(
      `${SKILLS_MANIFEST}: refusing skill name ${JSON.stringify(unsafe)}: it is not a plain folder name`,
    );
  }
  return names;
}

function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.name === 'TimeoutError' || error.name === 'AbortError'
    ? `timed out after ${FETCH_TIMEOUT_MS / 1000} s`
    : error.message;
}

async function get(
  fetchSource: FetchSource,
  url: string,
  headers: Record<string, string>,
): Promise<FetchResponse> {
  try {
    return await fetchSource(url, {
      headers: { 'user-agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new UnavailableError(`could not reach ${url}: ${failureReason(error)}`);
  }
}

async function body(response: FetchResponse, url: string): Promise<Buffer> {
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new UnavailableError(`could not read ${url}: ${failureReason(error)}`);
  }
}

function commitIdIn(apiResponse: string): string | undefined {
  try {
    const { sha } = JSON.parse(apiResponse) as { sha?: unknown };
    return typeof sha === 'string' && COMMIT.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function defaultBranchHead(
  fetchSource: FetchSource,
  source: string,
  token: string | undefined,
): Promise<string> {
  const [, owner, repo] = GITHUB_SOURCE.exec(source) ?? [];
  const url = `https://api.github.com/repos/${owner}/${repo}/commits/HEAD`;
  const response = await get(fetchSource, url, {
    accept: 'application/vnd.github+json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  if (response.status === 404) throw new UnavailableError(`repository ${source} was not found`);
  if (!response.ok) {
    throw new UnavailableError(
      `${source}: the commits API returned HTTP ${response.status} for the default branch head`,
    );
  }
  const sha = commitIdIn((await body(response, url)).toString('utf8'));
  if (sha === undefined) {
    throw new UnavailableError(`${source}: the commits API did not return a commit id`);
  }
  return sha;
}

/** No token here: raw content of a public repository needs none. */
async function fileAt(
  fetchSource: FetchSource,
  source: string,
  commit: string,
  path: string,
): Promise<Buffer> {
  const [, owner, repo] = GITHUB_SOURCE.exec(source) ?? [];
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${encoded}`;
  const response = await get(fetchSource, url, {});
  if (response.status === 404) {
    throw new UnavailableError(
      `upstream path ${path} no longer exists at ${short(commit)} (renamed or deleted upstream)`,
    );
  }
  if (!response.ok) throw new UnavailableError(`${url} returned HTTP ${response.status}`);
  return body(response, url);
}

async function compareSkill(
  root: string,
  skill: string,
  fetchSource: FetchSource,
  headOf: (source: string) => Promise<string>,
): Promise<Outcome> {
  const folder = upstreamFolder(root, skill);
  const manifestFile = join(folder, SNAPSHOT_MANIFEST_NAME);
  if (!existsSync(manifestFile)) return { state: 'no-snapshot', skill };

  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as SnapshotManifest;
  const { source, commit } = manifest;
  const recorded = Object.entries(manifest.files ?? {});
  if (typeof source !== 'string' || !GITHUB_SOURCE.test(source)) {
    throw new InvalidError('its manifest source is not https://github.com/<owner>/<repository>');
  }
  if (typeof commit !== 'string' || !COMMIT.test(commit) || recorded.length === 0) {
    throw new InvalidError('its manifest needs a 40-character commit and at least one file');
  }
  const targets = recorded.map(([name, entry]) => {
    const path = entry.path;
    if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('..')) {
      throw new InvalidError(`its manifest records no usable upstream path for ${name}`);
    }
    return { name, path, target: snapshotPath(folder, name), recordedSha: entry.sha256 };
  });

  const head = await headOf(source);
  const files: PendingWrite['files'] = [];
  const hashes: Record<string, { path: string; sha256: string }> = {};
  for (const { name, path, target, recordedSha } of targets) {
    const bytes = await fileAt(fetchSource, source, head, path);
    const hash = sha256(bytes);
    hashes[name] = { path, sha256: hash };
    const onDisk = existsSync(target) ? sha256(readFileSync(target)) : undefined;
    if (hash !== onDisk || hash !== recordedSha) files.push({ name, bytes });
  }
  if (files.length === 0) return { state: 'current', skill };

  return {
    state: 'behind',
    skill,
    change: {
      skill,
      source,
      oldCommit: commit,
      newCommit: head,
      compareUrl: `${source}/compare/${commit}...${head}`,
      files: files.map((file) => file.name),
    },
    pending: {
      folder,
      manifest: `${JSON.stringify({ ...manifest, commit: head, files: hashes }, null, 2)}\n`,
      files,
    },
  };
}

function applyWrite(pending: PendingWrite): void {
  for (const file of pending.files) {
    replaceFile(snapshotPath(pending.folder, file.name), file.bytes);
  }
  replaceFile(join(pending.folder, SNAPSHOT_MANIFEST_NAME), pending.manifest);
}

function memoize<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const loaded = new Map<string, Promise<T>>();
  return (key) => {
    const known = loaded.get(key) ?? load(key);
    loaded.set(key, known);
    return known;
  };
}

function report(outcome: Outcome, check: boolean): string {
  switch (outcome.state) {
    case 'current':
      return 'up to date';
    case 'no-snapshot':
      return NO_SNAPSHOT;
    case 'behind': {
      const { oldCommit, newCommit, files, compareUrl } = outcome.change;
      return `${check ? 'behind' : 'changed upstream'}: ${short(oldCommit)} -> ${short(newCommit)} (${files.join(', ')}) ${compareUrl}`;
    }
    case 'unavailable':
      return `cannot fetch: ${outcome.reason}`;
    case 'invalid':
      return `refused: ${outcome.reason}`;
  }
}

/**
 * Never rethrows: the CLI's outer handler prints `{}` and exits 0, which a scheduled caller would
 * read as "nothing changed".
 */
export async function runSync(args: string[], options: SyncOptions): Promise<number> {
  try {
    return await syncSkills(args, options);
  } catch (error) {
    const stderr = options.writeError ?? ((text: string) => process.stderr.write(text));
    stderr(`sync: stopped on an error: ${error instanceof Error ? error.message : String(error)}\n`);
    return SYNC_EXIT.invalid;
  }
}

async function syncSkills(args: string[], options: SyncOptions): Promise<number> {
  const stdout = options.write ?? ((text: string) => process.stdout.write(text));
  const stderr = options.writeError ?? ((text: string) => process.stderr.write(text));
  const unknown = args.find((arg) => arg !== '--check' && arg !== '--json');
  if (unknown !== undefined) {
    stderr(`sync: unknown argument: ${unknown}\n${SYNC_USAGE}\n`);
    return SYNC_EXIT.invalid;
  }
  const check = args.includes('--check');
  const json = args.includes('--json');
  const say = json ? stderr : stdout;
  const fetchSource = options.fetchSource ?? ((url, init) => fetch(url, init));
  const token = (options.env ?? process.env).GITHUB_TOKEN;

  let skills: string[];
  try {
    skills = adoptedSkills(options.cwd);
  } catch (error) {
    if (!(error instanceof InvalidError)) throw error;
    stderr(`sync: ${error.message}\n`);
    return SYNC_EXIT.invalid;
  }

  const headOf = memoize((source) => defaultBranchHead(fetchSource, source, token));
  const outcomes: Outcome[] = [];
  for (const skill of skills) {
    try {
      outcomes.push(await compareSkill(options.cwd, skill, fetchSource, headOf));
    } catch (error) {
      if (error instanceof UnavailableError) {
        outcomes.push({ state: 'unavailable', skill, reason: error.message });
      } else {
        // A manifest that does not parse or has the wrong shape is this skill's fault alone.
        outcomes.push({
          state: 'invalid',
          skill,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  for (const outcome of outcomes) say(`sync: ${outcome.skill}: ${report(outcome, check)}\n`);

  const behind = outcomes.filter((outcome) => outcome.state === 'behind');
  const failed = outcomes.filter(isFailure);
  const written = !check && behind.length > 0;
  if (written) for (const outcome of behind) applyWrite(outcome.pending);

  if (json) {
    const summary: SyncSummary = {
      changed: behind.map((outcome) => outcome.change),
      upToDate: outcomes.filter((o) => o.state === 'current').map((o) => o.skill),
      skipped: outcomes
        .filter((o) => o.state === 'no-snapshot')
        .map((o) => ({ skill: o.skill, reason: NO_SNAPSHOT })),
      failed: failed.map(({ skill, state, reason }) => ({ skill, state, reason })),
      written,
    };
    stdout(`${JSON.stringify(summary, null, 2)}\n`);
  }

  if (behind.length > 0) {
    say(
      check
        ? `sync: ${behind.length} snapshot(s) behind upstream; run sync without --check to refresh\n`
        : `sync: refreshed ${behind.length} snapshot(s); run \`${MIRROR_COMMAND}\` to copy them into .agents/skills\n`,
    );
  }
  if (failed.length > 0) {
    const names = (outcomes: Outcome[]): string => outcomes.map((o) => o.skill).join(', ');
    say(
      `sync: ${failed.length} skill(s) could not be compared (${names(failed)}); ${written ? `refreshed ${names(behind)}` : 'nothing was written'}\n`,
    );
    return failed.some((outcome) => outcome.state === 'invalid')
      ? SYNC_EXIT.invalid
      : SYNC_EXIT.unavailable;
  }
  return check && behind.length > 0 ? SYNC_EXIT.behind : SYNC_EXIT.ok;
}
