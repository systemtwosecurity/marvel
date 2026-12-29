import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCheck, type CheckResult } from './command';
import type { ProjectTargets } from './repo';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DOC = '.claude/rules/tasks.md';
const PROJECTS: ProjectTargets = new Map([
  ['@acme/site', new Set(['lint', 'test', 'typecheck'])],
  ['@acme/worker', new Set(['unit', 'unit:filter', 'style', 'style:check'])],
  ['marvel-hooks', new Set(['lint', 'test', 'typecheck'])],
]);

function checkDoc(text: string): CheckResult {
  const root = mkdtempSync(join(tmpdir(), 'check-targets-'));
  roots.push(root);
  mkdirSync(dirname(join(root, DOC)), { recursive: true });
  writeFileSync(join(root, DOC), text);
  writeFileSync(join(root, 'nx.json'), '{}');
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return runCheck(['refs'], root, { readTargets: () => PROJECTS });
}

const findings = (text: string): string[] =>
  checkDoc(text)
    .output.split('\n')
    .filter((line) => line.includes(' does not exist'));

describe('check refs on Nx task targets', () => {
  it.each([
    ['nx <target> <project>', '`pnpm nx lint site`'],
    ['a scoped project name', '`pnpm nx test @acme/site`'],
    ['nx run <project>:<target>', '`nx run site:typecheck`'],
    ['nx run with a configuration', '`nx run site:lint:ci`'],
    ['run-many with projects', '`pnpm nx run-many -t lint,typecheck,test -p marvel-hooks --parallel=1`'],
    ['a placeholder project', '`pnpm nx style:check <project>`'],
    ['affected', '`pnpm nx affected -t unit`'],
    ['an nx command', '`pnpm nx show project site --json`'],
    ['a project pattern', '`nx run-many -t lint --projects=tag:scope:site`'],
  ])('accepts %s that exists', (_label, text) => {
    expect(findings(`Run ${text}.\n`)).toEqual([]);
  });

  it.each([
    ['a target no project has', 'Run `pnpm nx style:verify <project>`.', 'target "style:verify" does not'],
    ['a target the project lacks', 'Run `pnpm nx bundle worker`.', 'target "worker:bundle"'],
    ['a project that does not exist', 'Run `nx run orders:docs:export`.', 'target "orders:docs:export"'],
    ['one target of a run-many list', 'Run `nx run-many -t lint,ghost -p site`.', 'target "site:ghost"'],
    ['a target in a shell block', '```bash\npnpm nx e2e site\n```', 'target "site:e2e"'],
  ])('fails %s, with the file and line', (_label, text, finding) => {
    const [line, ...rest] = findings(`# Tasks\n${text}\n`);
    expect(rest).toEqual([]);
    expect(line).toMatch(new RegExp(`^${DOC}:\\d+: `));
    expect(line).toContain(finding);
  });

  it('reads no target from a shell comment or after the command ends', () => {
    expect(findings('```bash\n# Run nx for everything\npnpm nx lint site # then ghost things\n```\n')).toEqual([]);
  });

  it('checks no target in a repository without Nx', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-targets-'));
    roots.push(root);
    mkdirSync(dirname(join(root, DOC)), { recursive: true });
    writeFileSync(join(root, DOC), 'Run `nx run ghost:build`.\n');
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const readTargets = jest.fn(() => PROJECTS);

    expect(runCheck(['refs'], root, { readTargets })).toEqual({ output: '', ok: true });
    expect(readTargets).not.toHaveBeenCalled();
  });

  it('does not build the project graph when no line names a target', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-targets-'));
    roots.push(root);
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const readTargets = jest.fn(() => PROJECTS);

    runCheck(['refs'], root, { readTargets });

    expect(readTargets).not.toHaveBeenCalled();
  });
});
