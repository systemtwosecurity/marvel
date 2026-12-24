import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BUILD_REASONS, LAUNCH_FAILURES } from '../events/contract';

// The launcher locates the repository from its own path, so it runs from a copy placed at the same depth in a
// throwaway git repository: one with no dependencies installed, like a worktree made before `pnpm install`.
const launcherSource = path.resolve(__dirname, '..', '..', 'scripts', 'marvel-mcp.sh');

describe('marvel-mcp.sh', () => {
  let repo: string;
  let launcher: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-launcher-'));
    execFileSync('git', ['init', '--quiet', repo]);
    const scripts = path.join(repo, 'marvel', 'tools', 'hooks', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    launcher = path.join(scripts, 'marvel-mcp.sh');
    fs.copyFileSync(launcherSource, launcher);
    fs.chmodSync(launcher, 0o755);
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('names the fix and records the failure when dependencies are not installed', () => {
    const before = Math.floor(Date.now() / 1000);

    const run = spawnSync(launcher, [], { cwd: os.tmpdir(), encoding: 'utf8', input: '' });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('run `pnpm install`');
    expect(run.stderr).toContain(path.join(path.basename(repo), 'marvel', 'tools', 'hooks'));
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    const [reason, at] = fs
      .readFileSync(path.join(gitDir, 'marvel', 'mcp-launch-failure'), 'utf8')
      .trim()
      .split(' ');
    expect(reason).toBe('dependencies_missing');
    expect(Number(at)).toBeGreaterThanOrEqual(before);
  });
});

describe('marvel-mcp.sh reasons', () => {
  const script = fs.readFileSync(launcherSource, 'utf8');

  it('records only launch failures the event contract accepts, and every one it accepts', () => {
    const recorded = [...script.matchAll(/^\s*fail_launch\s+([a-z_]+)/gm)].map((match) => match[1]);

    expect(new Set(recorded)).toEqual(new Set(LAUNCH_FAILURES));
  });

  it('reports only build reasons the event contract accepts, and every one it accepts', () => {
    const body = /^build_reason\(\) \{\n([\s\S]*?)^\}/m.exec(script)?.[1] ?? '';
    const reasons = [...body.matchAll(/\becho\s+([a-z_]+)/g)].map((match) => match[1]);

    expect(new Set(reasons)).toEqual(new Set(BUILD_REASONS));
  });
});
