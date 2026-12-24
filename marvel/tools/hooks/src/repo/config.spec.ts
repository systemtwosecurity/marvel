import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_REPO_CONFIG, loadRepoConfig, parseRepoConfig } from './config';
import { findEngineMarvelDir } from './engine-dir';

/** The defaults with one setting, named by its dotted path, replaced; `undefined` removes it. */
function withSetting(setting: string, value: unknown, from: object = DEFAULT_REPO_CONFIG): object {
  const [key, ...rest] = setting.split('.');
  const entries = new Map<string, unknown>(Object.entries(from));
  if (rest.length > 0) entries.set(key, withSetting(rest.join('.'), value, entries.get(key) as object));
  else if (value === undefined) entries.delete(key);
  else entries.set(key, value);
  return Object.fromEntries(entries);
}

function parse(raw: unknown) {
  const warnings: string[] = [];
  const config = parseRepoConfig(raw, (message) => warnings.push(message));
  return { config, warnings };
}

describe('parseRepoConfig', () => {
  it('returns a complete, valid file as it is, with no warning', () => {
    const raw = {
      ...DEFAULT_REPO_CONFIG,
      baseBranch: 'trunk',
      ticketIdPattern: '\\bABC-\\d+\\b',
      commandWarnings: [{ pattern: '^make\\b', message: 'Use the task runner' }],
      editChecks: { '.ts': { format: 'fmt', typecheck: 'check', typecheckRequires: 'tools/check', description: 'TS' } },
      verify: { commands: [{ name: 'lint', command: ['lint'], files: ['**/*.ts'], appendFiles: true }] },
      verificationCommands: [{ kind: 'test', pattern: '^make test$' }],
      lessonSearch: {
        usage: 'you are planning a page',
        surfacePattern: { pattern: '^P-\\d+$', description: 'The pattern' },
        job: { pattern: '^J-\\d+$', description: 'The job' },
      },
      telemetry: { key: 'phc_x', host: 'https://in.example', queryHost: 'https://q.example', projectId: 1 },
    };

    expect(parse(raw)).toEqual({ config: raw, warnings: [] });
  });

  it('uses the default of each missing setting and names it, keeping the rest', () => {
    const raw = withSetting(
      'telemetry',
      undefined,
      withSetting('packs.agentPacks', undefined, withSetting('baseBranch', 'trunk')),
    );

    const { config, warnings } = parse(raw);

    expect(config).toEqual({ ...DEFAULT_REPO_CONFIG, baseBranch: 'trunk' });
    expect(warnings).toEqual([
      'packs.agentPacks is missing; using its default',
      'telemetry is missing; using its default',
    ]);
  });

  it.each<[string, unknown]>([
    ['baseBranch', 7],
    ['ticketIdPattern', '('],
    ['commandWarnings', 'npm'],
    ['securityNotes.deny', 'npm'],
    ['editChecks', []],
    ['trackerTools', { server: 'tracker' }],
    ['reviewBot', { summaryMarker: 'a b' }],
    ['ci.workflowFile', '../ci.yml'],
    ['worktreeScripts.install', '../setup.sh'],
    ['worktreeScripts.install', '/setup.sh'],
    ['bugfixAgentVariable', 'a-b'],
    ['worktreeScripts.installFlag', '/tmp/other'],
    ['ci.ignorablePending', '.'],
    ['ci.ignorablePending', 'x*'],
    ['skillNames.prefixes', {}],
    ['review.skillRoots', []],
    ['telemetry', { key: 'phc_x' }],
  ])('replaces an invalid %s with its default and warns once', (name, value) => {
    expect(parse(withSetting(name, value))).toEqual({
      config: DEFAULT_REPO_CONFIG,
      warnings: [`${name} is not valid; using its default`],
    });
  });

  it.each<[string, unknown, unknown, string]>([
    ['commandWarnings', [{ pattern: '[', message: 'x' }, { pattern: '^a', message: 'y' }], [{ pattern: '^a', message: 'y' }], '[0]'],
    ['verify.commands', [{ name: 'lint', command: ['x'] }, { name: 'unit tests', command: ['x'] }], [{ name: 'lint', command: ['x'] }], '[1]'],
    ['verificationCommands', [{ kind: 'deploy', pattern: 'x' }], [], '[0]'],
    ['allowRules', [{ id: 'a', pattern: 'x'.repeat(501), reason: 'r' }], [], '[0]'],
    ['trustedMcpServers', ['a|.*', 'tracker'], ['tracker'], '[0]'],
    ['benignVariables', ['PATH=x', 'WORKERS'], ['WORKERS'], '[0]'],
    ...[
      'PATH', 'NODE_PATH', 'PYTHONPATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'GIT_EXTERNAL_DIFF', 'BASH_ENV',
      'KUBECONFIG', 'XDG_CONFIG_HOME', 'DOCKER_HOST', 'ZDOTDIR', 'RUBYOPT', 'LESSOPEN', 'SSH_ASKPASS', 'GH_HOST',
      'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_SCRIPT_SHELL', 'UV_INDEX_URL', 'SSL_CERT_FILE', 'NODE_TLS_REJECT_UNAUTHORIZED',
      'ENV', 'IFS', 'PAGER', 'MANPAGER', 'EDITOR', 'HTTPS_PROXY', 'AWS_CONFIG_FILE', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3',
    ].map((name): [string, unknown, unknown, string] => ['benignVariables', [name, 'WORKERS'], ['WORKERS'], '[0]']),
    ...['.', '^', '^.*', '^a?', 'deploy', '^(?:a|b)', '^deploy$|.', '^\\s*deploy', '^.', '^a?.', '^a*b*.+', '^-*[^x]', '^-x', '^d', '^d.*', '^d\\w+ ', '^r[a-y]+ -'].map((pattern): [string, unknown, unknown, string] => [
      'allowRules',
      [{ id: 'a', pattern, reason: 'r' }, { id: 'b', pattern: '^deploy (?:--dry-run|[|])$', reason: 'r' }],
      [{ id: 'b', pattern: '^deploy (?:--dry-run|[|])$', reason: 'r' }],
      '[0]',
    ]),
    ['editChecks', { '.R': { description: 'R' }, '.py': { description: 'Py' } }, { '.py': { description: 'Py' } }, '..R'],
    ['editChecks', { ts: { description: 'TS' }, '.py': { description: 'Py' } }, { '.py': { description: 'Py' } }, '.ts'],
        ['promptPathRoots', ['a/b', '.github', 'my.app'], ['.github', 'my.app'], '[0]'],
    ['editChecks', { '.ts': { fromat: 'x', description: 'TS' }, '.py': { description: 'Py' } }, { '.py': { description: 'Py' } }, '..ts'],
    ['packs.categoryKeywords', { testing: 'jest', security: ['xss'] }, { security: ['xss'] }, '.testing'],
  ])('leaves out the entry of %s that is not valid and keeps the rest', (name, value, kept, at) => {
    expect(parse(withSetting(name, value))).toEqual({
      config: withSetting(name, kept),
      warnings: [`${name}${at} is not valid; leaving it out`],
    });
  });

  it('warns about a setting it does not know, at any level', () => {
    const raw = withSetting('review.skils', [], withSetting('basebranch', 'trunk'));

    expect(parse(raw).warnings).toEqual([
      'basebranch is not a setting; ignoring it',
      'review.skils is not a setting; ignoring it',
    ]);
  });

  it.each([[null], ['text'], [[]]])('falls back to every default when the file holds %p', (raw) => {
    const { config, warnings } = parse(raw);

    expect(config).toEqual(DEFAULT_REPO_CONFIG);
    expect(warnings).toContain('the file is not an object; using its defaults');
  });
});

describe('loadRepoConfig', () => {
  let dir: string;
  let file: string;
  let warnings: string[];
  const load = () => loadRepoConfig(file, (message) => warnings.push(message));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-config-'));
    file = path.join(dir, 'repo.json');
    warnings = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (baseBranch: string, mtime: number): void => {
    fs.writeFileSync(file, JSON.stringify(withSetting('baseBranch', baseBranch)));
    fs.utimesSync(file, mtime, mtime);
  };

  it('reads the file once, and again after it changes', () => {
    write('trunk', 1_000);
    const first = load();
    expect(first.baseBranch).toBe('trunk');
    expect(load()).toBe(first);

    write('develop', 2_000);
    expect(load().baseBranch).toBe('develop');
    expect(warnings).toEqual([]);
  });

  it('keeps the settings it had when the file breaks, and reads them again once it is whole', () => {
    write('trunk', 1_000);
    load();
    fs.writeFileSync(file, '<<<<<<< HEAD');
    fs.utimesSync(file, 2_000, 2_000);

    expect(load().baseBranch).toBe('trunk');
    expect(warnings).toEqual([expect.stringContaining('could not be read, keeping the settings read before')]);

    write('develop', 3_000);
    expect(load().baseBranch).toBe('develop');
  });

  it('reads again, with the same mtime, a file it was once refused', () => {
    write('trunk', 1_000);
    fs.chmodSync(file, 0o000);
    expect(load().baseBranch).toBe('main');
    expect(load().baseBranch).toBe('main');
    expect(warnings).toHaveLength(1);
    fs.chmodSync(file, 0o600);

    expect(load().baseBranch).toBe('trunk');
  });

  it.each<[string, () => void, string]>([
    ['is missing', () => undefined, 'does not exist'],
    ['is not JSON', () => fs.writeFileSync(file, '{'), 'could not be read'],
    ['is a link to itself', () => fs.symlinkSync(file, file), 'could not be read'],
  ])('uses the defaults and warns once when the file %s', (_label, prepare, message) => {
    prepare();

    expect(load()).toEqual(DEFAULT_REPO_CONFIG);
    load();

    expect(warnings).toEqual([expect.stringContaining(message)]);
    expect(warnings[0]).toContain(file);
  });
});

describe('findEngineMarvelDir', () => {
  let root: string;
  let engine: string;
  const make = (...parts: string[]) => fs.mkdirSync(path.join(root, ...parts), { recursive: true });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-dir-'));
    engine = path.join(root, 'marvel', 'tools', 'hooks', 'src', 'repo');
    fs.mkdirSync(engine, { recursive: true });
    make('marvel', 'packs');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each<[string, () => void]>([
    ['nothing planted', () => undefined],
    ['a repo.json in tools/hooks', () => fs.writeFileSync(path.join(root, 'marvel', 'tools', 'hooks', 'repo.json'), '{}')],
    ['a repo.json in tools', () => fs.writeFileSync(path.join(root, 'marvel', 'tools', 'repo.json'), '{}')],
    ['a packs directory in src', () => make('marvel', 'tools', 'hooks', 'src', 'packs')],
    ['a packs directory above marvel', () => make('packs')],
  ])('is the marvel directory the engine sits in, with %s', (_label, plant) => {
    plant();

    expect(findEngineMarvelDir(engine)).toBe(path.join(root, 'marvel'));
  });

  it('does not depend on the packs being there', () => {
    fs.rmdirSync(path.join(root, 'marvel', 'packs'));

    expect(findEngineMarvelDir(engine)).toBe(path.join(root, 'marvel'));
  });

  it('is null for an engine outside a tools/hooks directory', () => {
    expect(findEngineMarvelDir(path.join(root, 'marvel', 'dist'))).toBeNull();
  });
});
