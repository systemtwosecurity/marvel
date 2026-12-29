import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { SYNC_EXIT, runSync, type FetchSource, type SyncSummary } from './command';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SOURCE = 'https://github.com/outside/skills';
const API_HEAD = 'https://api.github.com/repos/outside/skills/commits/HEAD';
const OLD = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TOKEN = 'ghs_secret-token-value';
const WRAP = '.claude/skills/marvel-wrap';
const OTHER = '.claude/skills/marvel-other';
const FORKED = '.claude/skills/marvel-forked';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const snapshotManifest = (files: Record<string, { path: string; text: string }>): string =>
  `${JSON.stringify(
    {
      source: SOURCE,
      commit: OLD,
      license: 'MIT',
      files: Object.fromEntries(
        Object.entries(files).map(([name, { path, text }]) => [
          name,
          { path, sha256: sha256(text) },
        ]),
      ),
    },
    null,
    2,
  )}\n`;

/** What upstream serves at its default branch head, keyed by upstream path. */
const UPSTREAM_UNCHANGED: Record<string, string> = {
  'skills/outside/SKILL.md': 'Water the plants.\n',
  'skills/outside/FORMAT.md': 'One line per plant.\n',
  'skills/other/SKILL.md': 'Sweep the floor.\n',
  LICENSE: 'MIT License\n',
};

/**
 * Two wrappers with snapshots that match UPSTREAM_UNCHANGED, and one adopted skill that has only a
 * fork record.
 */
function repo(overrides: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sync-'));
  roots.push(root);
  const files: Record<string, string> = {
    'tools/agent-skills/manifest.json': JSON.stringify({
      skills: [
        { name: 'marvel-wrap', category: 'adopted' },
        { name: 'marvel-other', category: 'adopted' },
        { name: 'marvel-forked', category: 'adopted', fork: { source: SOURCE, commit: OLD } },
        { name: 'marvel-own', category: 'ours' },
      ],
    }),
    [`${WRAP}/SKILL.md`]: '# marvel-wrap\n\nOur wrapper text.\n',
    [`${WRAP}/upstream/outside.md`]: UPSTREAM_UNCHANGED['skills/outside/SKILL.md'],
    [`${WRAP}/upstream/FORMAT.md`]: UPSTREAM_UNCHANGED['skills/outside/FORMAT.md'],
    [`${WRAP}/upstream/LICENSE`]: UPSTREAM_UNCHANGED.LICENSE,
    [`${WRAP}/upstream/manifest.json`]: snapshotManifest({
      'outside.md': {
        path: 'skills/outside/SKILL.md',
        text: UPSTREAM_UNCHANGED['skills/outside/SKILL.md'],
      },
      'FORMAT.md': {
        path: 'skills/outside/FORMAT.md',
        text: UPSTREAM_UNCHANGED['skills/outside/FORMAT.md'],
      },
      LICENSE: { path: 'LICENSE', text: UPSTREAM_UNCHANGED.LICENSE },
    }),
    [`${OTHER}/SKILL.md`]: '# marvel-other\n',
    [`${OTHER}/upstream/other.md`]: UPSTREAM_UNCHANGED['skills/other/SKILL.md'],
    [`${OTHER}/upstream/manifest.json`]: snapshotManifest({
      'other.md': {
        path: 'skills/other/SKILL.md',
        text: UPSTREAM_UNCHANGED['skills/other/SKILL.md'],
      },
    }),
    [`${FORKED}/SKILL.md`]: '# marvel-forked\n\nOur edits mixed into a copy.\n',
    ...overrides,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

function tree(root: string): Record<string, string> {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [relative(root, file), readFileSync(file, 'utf8')]),
  );
}

interface Upstream {
  head?: string;
  files?: Record<string, string>;
  /** Fail a URL: a number is an HTTP status, an Error is thrown as a network failure. */
  failures?: Record<string, number | Error>;
}

/** Stands in for the network, the one thing sync does not own. Records every request. */
function fakeUpstream(upstream: Upstream): {
  fetchSource: FetchSource;
  requests: { url: string; headers: Record<string, string> }[];
} {
  const head = upstream.head ?? HEAD;
  const files = { ...UPSTREAM_UNCHANGED, ...upstream.files };
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const respond = (status: number, text: string) => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(text).buffer),
  });
  const fetchSource: FetchSource = (url, init) => {
    requests.push({ url, headers: init.headers });
    const failure = upstream.failures?.[url];
    if (failure instanceof Error) return Promise.reject(failure);
    if (failure !== undefined) return Promise.resolve(respond(failure, 'failed'));
    if (url === API_HEAD) return Promise.resolve(respond(200, JSON.stringify({ sha: head })));
    const prefix = `https://raw.githubusercontent.com/outside/skills/${head}/`;
    const text = url.startsWith(prefix) ? files[url.slice(prefix.length)] : undefined;
    return Promise.resolve(text === undefined ? respond(404, 'Not Found') : respond(200, text));
  };
  return { fetchSource, requests };
}

const rawUrl = (path: string): string =>
  `https://raw.githubusercontent.com/outside/skills/${HEAD}/${path}`;

async function sync(
  root: string,
  upstream: Upstream,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{
  code: number;
  out: string;
  err: string;
  requests: { url: string; headers: Record<string, string> }[];
}> {
  const { fetchSource, requests } = fakeUpstream(upstream);
  let out = '';
  let err = '';
  const code = await runSync(args, {
    cwd: root,
    fetchSource,
    env,
    write: (text) => (out += text),
    writeError: (text) => (err += text),
  });
  return { code, out, err, requests };
}

const CHANGED_SKILL = 'Water the plants, one pot at a time.\n';
const CHANGED_UPSTREAM: Upstream = { files: { 'skills/outside/SKILL.md': CHANGED_SKILL } };
const CHANGED_OTHER = 'Sweep the stairs.\n';
const OTHER_BEHIND_WRAP_UNAVAILABLE: Upstream = {
  files: { 'skills/other/SKILL.md': CHANGED_OTHER },
  failures: { [rawUrl('skills/outside/FORMAT.md')]: 500 },
};
const UNPARSABLE_MANIFEST = '{"source": "https://github.com/outside/skills", "commit"';

const changedFiles = (before: Record<string, string>, after: Record<string, string>): string[] =>
  Object.keys(after).filter((file) => after[file] !== before[file]);

describe('sync', () => {
  it('exits 0 and writes nothing when every snapshot matches upstream', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out } = await sync(root, {});

    expect(code).toBe(SYNC_EXIT.ok);
    expect(tree(root)).toEqual(before);
    expect(out).toContain('sync: marvel-wrap: up to date\n');
    expect(out).toContain('sync: marvel-other: up to date\n');
  });

  it('rewrites the changed snapshot and its manifest, and nothing outside that upstream folder', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out } = await sync(root, CHANGED_UPSTREAM, ['--json']);

    expect(code).toBe(SYNC_EXIT.ok);
    const after = tree(root);
    expect(changedFiles(before, after)).toEqual([`${WRAP}/upstream/manifest.json`, `${WRAP}/upstream/outside.md`]);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(after[`${WRAP}/upstream/outside.md`]).toBe(CHANGED_SKILL);

    const manifest = JSON.parse(after[`${WRAP}/upstream/manifest.json`]) as {
      commit: string;
      license: string;
      files: Record<string, { path: string; sha256: string }>;
    };
    expect(manifest.commit).toBe(HEAD);
    expect(manifest.license).toBe('MIT');
    expect(manifest.files).toEqual({
      'outside.md': { path: 'skills/outside/SKILL.md', sha256: sha256(CHANGED_SKILL) },
      'FORMAT.md': {
        path: 'skills/outside/FORMAT.md',
        sha256: sha256(after[`${WRAP}/upstream/FORMAT.md`]),
      },
      LICENSE: { path: 'LICENSE', sha256: sha256(after[`${WRAP}/upstream/LICENSE`]) },
    });

    expect(JSON.parse(out) as SyncSummary).toEqual({
      changed: [
        {
          skill: 'marvel-wrap',
          source: SOURCE,
          oldCommit: OLD,
          newCommit: HEAD,
          compareUrl: `${SOURCE}/compare/${OLD}...${HEAD}`,
          files: ['outside.md'],
        },
      ],
      upToDate: ['marvel-other'],
      skipped: [{ skill: 'marvel-forked', reason: 'no snapshot: not compared' }],
      failed: [],
      written: true,
    });
  });

  it('refreshes a changed LICENSE like any other snapshot file', async () => {
    const root = repo();

    const { code } = await sync(root, { files: { LICENSE: 'MIT License, 2027\n' } });

    expect(code).toBe(SYNC_EXIT.ok);
    expect(tree(root)[`${WRAP}/upstream/LICENSE`]).toBe('MIT License, 2027\n');
  });

  it('with --check exits 1, names the skill that is behind and writes nothing', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out } = await sync(root, CHANGED_UPSTREAM, ['--check']);

    expect(code).toBe(SYNC_EXIT.behind);
    expect(tree(root)).toEqual(before);
    expect(out).toContain(
      `sync: marvel-wrap: behind: ${OLD.slice(0, 10)} -> ${HEAD.slice(0, 10)} (outside.md) ${SOURCE}/compare/${OLD}...${HEAD}\n`,
    );
    expect(out).toContain('sync: marvel-other: up to date\n');
  });

  it('exits 2 and writes nothing when the source cannot be reached', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out } = await sync(root, {
      ...CHANGED_UPSTREAM,
      failures: { [API_HEAD]: new Error('getaddrinfo ENOTFOUND api.github.com') },
    });

    expect(code).toBe(SYNC_EXIT.unavailable);
    expect(tree(root)).toEqual(before);
    expect(out).toContain(
      `sync: marvel-wrap: cannot fetch: could not reach ${API_HEAD}: getaddrinfo ENOTFOUND api.github.com\n`,
    );
    expect(out).not.toContain('up to date');
  });

  it('exits 2 when the repository is gone', async () => {
    const root = repo();

    const { code, out } = await sync(root, { failures: { [API_HEAD]: 404 } });

    expect(code).toBe(SYNC_EXIT.unavailable);
    expect(out).toContain(`sync: marvel-wrap: cannot fetch: repository ${SOURCE} was not found\n`);
  });

  it('refreshes the skill that is behind, leaves the unavailable one untouched and exits 2', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out, err } = await sync(root, OTHER_BEHIND_WRAP_UNAVAILABLE, ['--json']);

    expect(code).toBe(SYNC_EXIT.unavailable);
    const after = tree(root);
    expect(changedFiles(before, after)).toEqual([
      `${OTHER}/upstream/manifest.json`,
      `${OTHER}/upstream/other.md`,
    ]);
    expect(after[`${OTHER}/upstream/other.md`]).toBe(CHANGED_OTHER);
    const manifest = JSON.parse(after[`${OTHER}/upstream/manifest.json`]) as {
      commit: string;
      files: Record<string, { path: string; sha256: string }>;
    };
    expect(manifest.commit).toBe(HEAD);
    expect(manifest.files).toEqual({
      'other.md': { path: 'skills/other/SKILL.md', sha256: sha256(CHANGED_OTHER) },
    });

    expect(JSON.parse(out) as SyncSummary).toEqual({
      changed: [
        {
          skill: 'marvel-other',
          source: SOURCE,
          oldCommit: OLD,
          newCommit: HEAD,
          compareUrl: `${SOURCE}/compare/${OLD}...${HEAD}`,
          files: ['other.md'],
        },
      ],
      upToDate: [],
      skipped: [{ skill: 'marvel-forked', reason: 'no snapshot: not compared' }],
      failed: [
        {
          skill: 'marvel-wrap',
          state: 'unavailable',
          reason: `${rawUrl('skills/outside/FORMAT.md')} returned HTTP 500`,
        },
      ],
      written: true,
    });
    expect(err).toContain(
      'sync: 1 skill(s) could not be compared (marvel-wrap); refreshed marvel-other\n',
    );
  });

  it('refreshes the skill that is behind and exits 3 when another has a manifest it refuses', async () => {
    const root = repo({ [`${WRAP}/upstream/manifest.json`]: UNPARSABLE_MANIFEST });
    const before = tree(root);

    const { code, out } = await sync(root, { files: { 'skills/other/SKILL.md': CHANGED_OTHER } }, [
      '--json',
    ]);

    expect(code).toBe(SYNC_EXIT.invalid);
    const after = tree(root);
    expect(changedFiles(before, after)).toEqual([
      `${OTHER}/upstream/manifest.json`,
      `${OTHER}/upstream/other.md`,
    ]);
    const summary = JSON.parse(out) as SyncSummary;
    expect(summary.changed.map((change) => change.skill)).toEqual(['marvel-other']);
    expect(summary.failed.map(({ skill, state }) => ({ skill, state }))).toEqual([
      { skill: 'marvel-wrap', state: 'invalid' },
    ]);
    expect(summary.written).toBe(true);
  });

  it('with --check writes nothing when one skill is behind and another is unavailable', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out, err } = await sync(root, OTHER_BEHIND_WRAP_UNAVAILABLE, [
      '--check',
      '--json',
    ]);

    expect(code).toBe(SYNC_EXIT.unavailable);
    expect(tree(root)).toEqual(before);
    const summary = JSON.parse(out) as SyncSummary;
    expect(summary.changed.map((change) => change.skill)).toEqual(['marvel-other']);
    expect(summary.written).toBe(false);
    expect(err).toContain(
      'sync: 1 skill(s) could not be compared (marvel-wrap); nothing was written\n',
    );
  });

  it('writes no partial snapshot for a skill whose later file fails, while another skill is refreshed', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out, requests } = await sync(root, {
      files: { 'skills/outside/SKILL.md': CHANGED_SKILL, 'skills/other/SKILL.md': CHANGED_OTHER },
      failures: { [rawUrl('skills/outside/FORMAT.md')]: 500 },
    });

    expect(requests.map((request) => request.url)).toContain(rawUrl('skills/outside/SKILL.md'));
    expect(code).toBe(SYNC_EXIT.unavailable);
    const after = tree(root);
    expect(changedFiles(before, after).filter((file) => file.startsWith(WRAP))).toEqual([]);
    expect(after[`${OTHER}/upstream/other.md`]).toBe(CHANGED_OTHER);
    expect(out).toContain(
      `sync: marvel-wrap: cannot fetch: ${rawUrl('skills/outside/FORMAT.md')} returned HTTP 500\n`,
    );
  });

  it('exits 3, not 2, when one skill is refused and another is unavailable', async () => {
    const root = repo({ [`${OTHER}/upstream/manifest.json`]: UNPARSABLE_MANIFEST });

    const { code, out } = await sync(
      root,
      { failures: { [rawUrl('skills/outside/FORMAT.md')]: 500 } },
      ['--json'],
    );

    expect(code).toBe(SYNC_EXIT.invalid);
    expect(
      (JSON.parse(out) as SyncSummary).failed.map(({ skill, state }) => ({ skill, state })),
    ).toEqual([
      { skill: 'marvel-wrap', state: 'unavailable' },
      { skill: 'marvel-other', state: 'invalid' },
    ]);
  });

  it('reports a locally edited snapshot as behind when upstream has not changed, and restores it', async () => {
    const root = repo({ [`${OTHER}/upstream/other.md`]: 'Edited in place.\n' });

    const checked = await sync(root, {}, ['--check']);

    expect(checked.code).toBe(SYNC_EXIT.behind);
    expect(checked.out).toContain('sync: marvel-other: behind: ');
    expect(checked.out).toContain('(other.md)');

    const { code } = await sync(root, {});

    expect(code).toBe(SYNC_EXIT.ok);
    expect(tree(root)[`${OTHER}/upstream/other.md`]).toBe(UPSTREAM_UNCHANGED['skills/other/SKILL.md']);
  });

  it('exits 2 and names the path when a recorded file no longer exists upstream', async () => {
    const root = repo();
    const before = tree(root);

    const { code, out } = await sync(root, {
      failures: { [rawUrl('skills/outside/SKILL.md')]: 404 },
    });

    expect(code).toBe(SYNC_EXIT.unavailable);
    expect(tree(root)).toEqual(before);
    expect(out).toContain(
      `sync: marvel-wrap: cannot fetch: upstream path skills/outside/SKILL.md no longer exists at ${HEAD.slice(0, 10)} (renamed or deleted upstream)\n`,
    );
  });

  it.each(['../SKILL.md', 'nested/outside.md', '..', 'SKILL.md', 'manifest.json'])(
    'refuses a manifest whose local file name is %s and writes nothing',
    async (name) => {
      const root = repo({
        [`${WRAP}/upstream/manifest.json`]: snapshotManifest({
          [name]: { path: 'skills/outside/SKILL.md', text: 'stale\n' },
        }),
      });
      const before = tree(root);

      const { code, out } = await sync(root, CHANGED_UPSTREAM);

      expect(code).toBe(SYNC_EXIT.invalid);
      expect(tree(root)).toEqual(before);
      expect(out).toContain(
        `sync: marvel-wrap: refused: refusing snapshot file name ${JSON.stringify(name)}`,
      );
    },
  );

  it('exits 3 and writes nothing when a snapshot manifest does not parse or has an empty file entry', async () => {
    const broken = [
      UNPARSABLE_MANIFEST,
      JSON.stringify({ source: SOURCE, commit: OLD, license: 'MIT', files: { 'outside.md': null } }),
    ];
    for (const manifest of broken) {
      const root = repo({ [`${WRAP}/upstream/manifest.json`]: manifest });
      const before = tree(root);

      const { code, err, out } = await sync(root, CHANGED_UPSTREAM, ['--json']);

      expect(code).toBe(SYNC_EXIT.invalid);
      expect(`${out}${err}`).toContain('marvel-wrap');
      expect(tree(root)).toEqual(before);
    }
  });

  it('exits 3 when the skills manifest does not parse', async () => {
    const root = repo({ 'tools/agent-skills/manifest.json': '{"skills": [' });

    const { code, err } = await sync(root, CHANGED_UPSTREAM, ['--check']);

    expect(code).toBe(SYNC_EXIT.invalid);
    expect(err).toContain('sync:');
  });

  it('refuses a source that is not a GitHub repository URL', async () => {
    const root = repo({
      [`${WRAP}/upstream/manifest.json`]: snapshotManifest({
        'outside.md': { path: 'skills/outside/SKILL.md', text: 'stale\n' },
      }).replace(SOURCE, 'https://example.com/outside/skills'),
    });

    const { code, requests } = await sync(root, CHANGED_UPSTREAM);

    expect(code).toBe(SYNC_EXIT.invalid);
    expect(requests.filter((request) => !request.url.includes('outside/skills'))).toEqual([]);
  });

  it('skips an adopted skill that has a fork record and no snapshot, and says so', async () => {
    const root = repo();

    const { code, out } = await sync(root, {}, ['--check']);

    expect(code).toBe(SYNC_EXIT.ok);
    expect(out).toContain('sync: marvel-forked: no snapshot: not compared\n');
    expect(out).not.toContain('marvel-own');
  });

  it('sends GITHUB_TOKEN to the commits API only and never prints it', async () => {
    const root = repo();

    const { out, err, requests } = await sync(
      root,
      { failures: { [rawUrl('LICENSE')]: 500 } },
      ['--json'],
      { GITHUB_TOKEN: TOKEN },
    );

    const withToken = requests.filter((request) => JSON.stringify(request.headers).includes(TOKEN));
    expect(withToken.map((request) => request.url)).toEqual([API_HEAD]);
    expect(withToken[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(out + err).not.toContain(TOKEN);
  });

  it('sends no authorization header when no token is set', async () => {
    const root = repo();

    const { requests } = await sync(root, {});

    expect(requests.map((request) => request.url)).toContain(API_HEAD);
    expect(requests.filter((request) => 'authorization' in request.headers)).toEqual([]);
  });

  it('resolves the default branch head once for skills that share a source', async () => {
    const root = repo();

    const { requests } = await sync(root, {});

    expect(requests.filter((request) => request.url === API_HEAD)).toHaveLength(1);
  });

  it('exits 3 with the usage on an unknown argument', async () => {
    const root = repo();

    const { code, err, requests } = await sync(root, {}, ['--write']);

    expect(code).toBe(SYNC_EXIT.invalid);
    expect(err).toContain('sync: unknown argument: --write');
    expect(err).toContain('Usage: cli.cjs sync');
    expect(requests).toEqual([]);
  });
});
