import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { matchesAllowlist } from './external-rules';
import { runWithRequestHints } from './paths';

const ctx = { hookType: 'test' };
let project: string;

beforeAll(() => {
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-writes-')));
  fs.mkdirSync(path.join(project, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(project, 'marvel'));
  fs.writeFileSync(path.join(project, 'marvel', 'repo.json'), '{}');
  fs.symlinkSync(path.join(project, '.git', 'hooks'), path.join(project, 'linked'));
  fs.symlinkSync('marvel/repo.json', path.join(project, 'linkfile'));
  fs.symlinkSync('.git/hooks/pre-commit', path.join(project, 'dangling'));
});
afterAll(() => fs.rmSync(project, { recursive: true, force: true }));

const allowed = (command: string) =>
  runWithRequestHints({ cwd: project }, () => matchesAllowlist(command, ctx)) !== null;

describe('a redirection into a file that decides or runs something', () => {
  it.each([
    "echo '{}' > marvel/security/denylist.json",
    "echo '{}' > marvel/security/allowlist.json",
    "echo '{}' >marvel/repo.json",
    "echo '{}' >> ./marvel/repo.json",
    "echo '{}' >| marvel/repo.json",
    "echo '{}' &> marvel/repo.json",
    "echo '{}' 1> marvel/repo.json",
    "echo '{}' > MARVEL/Repo.json",
    "echo '{}' > \"marvel/repo.json\"",
    "echo '{}' > marvel/re''po.json",
    "echo '{}' > src/../marvel/repo.json",
    'cat /dev/null > marvel/repo.json',
    'cat > marvel/repo.json <<EOF\n{}\nEOF',
    'echo id > .git/hooks/pre-commit',
    'echo id > linked/pre-commit',
    'echo id > linkfile',
    'echo id > dangling',
    'echo id >! marvel/repo.json',
    'echo id >!marvel/repo.json',
    'echo id >>! marvel/repo.json',
    'echo id &>! marvel/repo.json',
    'echo id >&! marvel/repo.json',
    'echo id >! linkfile',
    'echo id > marvel/tools/hooks/scripts/marvel-hook.sh',
    'echo id > marvel/tools/hooks/dist/daemon.cjs',
    'echo id > marvel/tools/hooks/src/daemon.ts',
    'echo id > .mcp.json',
    'cd .git/hooks && echo id > pre-commit',
    'cd .git ; cd hooks ; echo id > pre-commit',
    'cd $X ; echo id > config',
    'cd - ; echo id > repo.json',
    'echo id <> marvel/repo.json',
    'echo id 1<> marvel/repo.json',
    'echo id > $TMPDIR/../../etc/hosts',
    'echo id > "$TMPDIR/.."',
    'echo id > .claude/settings.json',
    'echo id > ~/.zshrc',
    'echo id > "$HOME/.zshrc"',
    'echo id > ${HOME}/.ssh/authorized_keys',
    'cd ; echo id > .zshrc',
    'cd ~ && echo id > .zshrc',
    'aws ec2 describe-instances > ~/.zshrc',
    'ls; echo id > .git/hooks/pre-commit; ls',
    'CI=.git/hooks/pre-commit; echo id > $CI',
    'echo id > .gi?/hooks/pre-commit',
    'echo id > {.git/hooks/pre-commit,x}',
  ])('is left to the permission prompt: %s', (command) => {
    expect(allowed(command)).toBe(false);
  });

  it.each([
    'echo done > out.txt',
    'echo done >> build/log.txt 2>&1',
    'git status 2>/dev/null',
    'git diff > /tmp/change.diff',
    'echo done > "$TMPDIR/out.txt"',
    'echo done > ${TMPDIR:-/tmp}/out.txt',
    'cd src && echo done > notes.md',
    'echo "write to .git/hooks > never"',
    'cat .git/HEAD',
    'ls .claude > listing.txt',
    'echo done > .claude/worktrees/agent-1/out.txt',
    'cd src ; echo done > notes.md',
    'cd $X ; echo done > /tmp/notes.md',
    'echo done > docs/marvel/repo.jsonl',
    'echo done > .gitignore',
    'echo done >! out.txt',
    'echo done > marvel/tools/hooks/README.md',
    'echo done > x.mcp.json',
  ])('does not change the decision for %s', (command) => {
    expect(allowed(command)).toBe(true);
  });
});

describe('a program that can write a file it is given', () => {
  it.each([
    'yq -i .a=1 marvel/repo.json',
    'uniq in.txt marvel/repo.json',
    'uniq in.txt linkfile',
    'xxd -r in.hex .git/hooks/pre-commit',
    'base64 -D -i in.txt -o marvel/security/denylist.json',
    'base64 -D -i in.txt -omarvel/security/denylist.json',
    'base64 -Domarvel/security/denylist.json -i in.txt',
    'base64 -D -i in.txt --output=marvel/security/denylist.json',
    'tree -o .claude/settings.json',
    'uv venv marvel/security',
    'kubectl cluster-info dump --output-directory=marvel/security',
    'tsc --noEmit --generateTrace marvel/security',
    'cd marvel && uniq ../in.txt repo.json',
    'cd $X ; uniq a config',
    'pnpm exec esbuild a.ts --outfile=marvel/tools/hooks/dist/daemon.cjs',
  ])('is left to the permission prompt when it names a protected one: %s', (command) => {
    expect(allowed(command)).toBe(false);
  });

  it.each(['yq .a config.yaml', 'uniq in.txt', 'xxd in.bin', 'base64 -i in.txt', 'pnpm exec jest src/a.spec.ts', 'cat marvel/repo.json', 'grep -n id marvel/security/denylist.json'])(
    'is still allowed on other files, as is a program that only reads: %s',
    (command) => {
      expect(allowed(command)).toBe(true);
    },
  );
});

describe('a line judged from where it runs', () => {
  const from = (cwd: string, command: string) => runWithRequestHints({ cwd }, () => matchesAllowlist(command, ctx)) !== null;

  it.each([
    path.join(os.homedir(), '.codex', 'worktrees', 'ab', 'shop'),
    path.join(os.homedir(), '.claude', 'worktrees', 'agent-1'),
    '/work/shop/.claude/worktrees/agent-1',
  ])('treats an agent worktree as any other checkout: %s', (cwd) => {
    for (const command of ['echo x > out.txt', 'tree .', 'tree src', 'uv sync']) expect(from(cwd, command)).toBe(true);
    expect(from(cwd, 'echo x > .claude/settings.json')).toBe(false);
  });

  it("does not read a program's own name as a path", () => {
    expect(from('/work/shop/.claude/skills', 'tree')).toBe(true);
    expect(from('/work/shop/.claude/skills', 'tree -o SKILL.md')).toBe(false);
  });

  it('follows a bounded number of directories, then leaves a relative target to the prompt', () => {
    const line = 'pwd\n' + [...Array(40).keys()].map((n) => `cd ../p${n}\ngit status`).join('\n');
    const startedAt = performance.now();

    expect(from('/work/shop', line)).toBe(true);
    expect(from('/work/shop', `${line}\necho x > /tmp/out.txt`)).toBe(true);
    expect(from('/work/shop', `${line}\necho x > out.txt`)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});

describe("the engine's own command line", () => {
  const engine = path.resolve(__dirname, '../../../../..');
  const from = (cwd: string, command: string) => runWithRequestHints({ cwd }, () => matchesAllowlist(command, ctx)) !== null;
  const commands = [
    'marvel/tools/hooks/scripts/marvel query health',
    'pnpm exec tsx marvel/tools/hooks/src/cli.ts query health',
    'pnpm exec tsx marvel/tools/hooks/src/eval/runner.ts',
    'node marvel/tools/hooks/dist/cli.cjs query health',
    'node marvel/tools/hooks/dist/eval.cjs',
  ];

  it.each(commands)('is allowed only in the checkout the engine belongs to: %s', (command) => {
    expect(from(engine, command)).toBe(true);
    expect(from(project, `cd ${engine} && ${command}`)).toBe(true);
    expect(from(project, command)).toBe(false);
    expect(from(engine, `cd ${project} && ${command}`)).toBe(false);
    expect(from(project, `${command}; cd ${engine}`)).toBe(false);
    expect(from(project, `(cd ${engine}); ${command}`)).toBe(false);
  });
});
