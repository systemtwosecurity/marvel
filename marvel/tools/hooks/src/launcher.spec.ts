import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SOURCE = path.resolve(__dirname, '..', 'scripts', 'marvel');

describe('scripts/marvel', () => {
  let repo: string;
  let launcher: string;
  const run = (command: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(command, ['query', 'health'], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, ...env } });

  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-launcher-')));
    execFileSync('git', ['init', '--quiet', repo]);
    launcher = path.join(repo, 'marvel', 'tools', 'hooks', 'scripts', 'marvel');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.copyFileSync(SOURCE, launcher);
    const tsx = path.join(repo, 'node_modules', '.bin', 'tsx');
    fs.mkdirSync(path.dirname(tsx), { recursive: true });
    fs.mkdirSync(path.join(repo, 'marvel', 'tools', 'hooks', 'node_modules'));
    fs.writeFileSync(tsx, '#!/bin/sh\necho "$@"\n');
    for (const file of [launcher, tsx]) fs.chmodSync(file, 0o755);
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const engineFile = (...parts: string[]) => path.join(repo, 'marvel', 'tools', 'hooks', ...parts);
  const cli = () => `--tsconfig ${engineFile('tsconfig.json')} ${engineFile('src', 'cli.ts')} query health\n`;

  it("runs the source with the workspace's tsx", () => {
    expect(run(launcher).stdout).toBe(cli());
  });

  it("runs the built bundle when the engine's dependencies are not installed, whatever the workspace has", () => {
    fs.rmdirSync(engineFile('node_modules'));
    fs.mkdirSync(engineFile('dist'));
    fs.writeFileSync(engineFile('dist', 'cli.cjs'), "console.log('bundle')");

    expect(run(launcher).stdout).toBe('bundle\n');
  });

  it('finds the engine with CDPATH set, which makes `cd` print where it went', () => {
    const relative = path.relative(path.dirname(repo), launcher);
    const result = spawnSync('bash', [relative, 'query', 'health'], {
      cwd: path.dirname(repo),
      encoding: 'utf8',
      env: { ...process.env, CDPATH: path.dirname(repo) },
    });

    expect(result.stdout).toBe(cli());
  });

  it('finds the workspace inside a git hook, where GIT_DIR is set', () => {
    expect(run(launcher, { GIT_DIR: path.join(repo, '.git') }).stdout).toBe(cli());
  });

  it.each(['absolute', 'relative'])('finds the engine through an %s link', (kind) => {
    const link = path.join(repo, 'bin', 'marvel');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(kind === 'absolute' ? launcher : path.relative(path.dirname(link), launcher), link);

    expect(run(link).stdout).toBe(cli());
  });
});
