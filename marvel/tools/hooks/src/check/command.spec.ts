import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { runCheck } from './command';

jest.mock('../repo/config', () => {
  const actual = jest.requireActual<typeof import('../repo/config')>('../repo/config');
  const skillNames = {
    prefixes: { 'marvel-': 'building the shop', 'shop-': 'running it' },
    fix: 'Rename each folder.',
  };
  return { ...actual, repoConfig: () => ({ ...actual.repoConfig(), skillNames }) };
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const REPO_CONFIG = 'marvel/repo.json';
const repoConfigWith = (agents: string[]): string =>
  JSON.stringify(
    {
      packs: {
        categoryKeywords: { 'not-an-agent': ['x'] },
        agentPacks: Object.fromEntries(agents.map((agent) => [agent, ['testing']])),
      },
    },
    null,
    2,
  );

/** A checkout with one skill, one agent, one repo MCP server, one source file and an allow-list. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'check-refs-'));
  roots.push(root);
  const all: Record<string, string> = {
    '.gitignore': 'dist/\n',
    '.claude/skills/marvel-alpha/SKILL.md': '# marvel-alpha\n',
    '.claude/skills/marvel-alpha/scripts/run.py': '',
    '.claude/agents/review-thing.md': '# review-thing\n',
    '.mcp.json': JSON.stringify({ mcpServers: { local: {} } }),
    'apps/site/src/a.ts': '',
    'apps/site/src/app/(main)/gallery/page.tsx': '',
    'services/api/tools/run.ts': '',
    'services/api/tools/report/build.ts': '',
    'services/api/scripts/bench/report.py': '',
    'services/api/tools/bench/report.py': '',
    'packages/core/tools/bench/report.py': '',
    [REPO_CONFIG]: repoConfigWith(['review-thing']),
    'tools/agent-skills/manifest.json': JSON.stringify({
      roots: { removedClaudeCommands: '.claude/commands' },
      knownExternal: {
        slashCommands: [{ name: 'goal', reason: 'built-in' }],
        agentTypes: [{ name: 'general-purpose', reason: 'built-in' }],
        mcpServers: [{ name: 'team_server', reason: 'user level' }],
        notReferences: [{ name: '/tmp', reason: 'filesystem' }],
      },
    }),
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

function findingsIn(root: string): string[] {
  const { output, ok } = runCheck(['refs'], root);
  const findings = output.split('\n').filter((line) => line.includes(' does not exist'));
  expect(ok).toBe(findings.length === 0);
  return findings;
}

function check(files: Record<string, string>): string[] {
  return findingsIn(fixture(files));
}

const DOC = '.claude/skills/marvel-alpha/references/guide.md';

describe('check refs', () => {
  it('passes a tree whose every reference resolves, and prints nothing', () => {
    const root = fixture({
      [DOC]: [
        'Call Skill(marvel-alpha), run `/marvel-alpha`, or name the `marvel-alpha` skill. In Codex run `$marvel-alpha`.',
        'Read `.claude/skills/marvel-alpha/SKILL.md` and `apps/site/src/`.',
        'Spawn `subagent_type: "review-thing"` or the `review-thing` reviewer; `general-purpose` agent works too.',
        'Tools: `mcp__local__search`, `mcp__team_server__read`.',
        'The user types `/goal <condition>`.',
      ].join('\n'),
    });

    expect(runCheck(['refs'], root)).toEqual({ output: '', ok: true });
  });

  it.each([
    ['a Skill() call', 'Then Skill(ghost) runs.', 'skill "ghost"'],
    ['a backticked name before the word skill', 'Load the `ghost` skill.', 'skill "ghost"'],
    ['a backticked name after the word skill', 'Load the skill `ghost`.', 'skill "ghost"'],
    ['a $name at a command position', 'In Codex, run $ghost first.', 'skill "ghost"'],
    ['a skills/<name>/ path', 'See skills/ghost/references/x.md.', 'skill "ghost"'],
    ['a slash command that starts a code span', 'Then `/ghost --fast`.', 'command "ghost"'],
    ['a slash command after a command word', 'Next: /ghost', 'command "ghost"'],
    ['a subagent_type value', 'Agent({ subagent_type: "ghost-agent" })', 'agent "ghost-agent"'],
    ['a backticked name before reviewer', 'Ask the `ghost-critic` reviewer.', 'agent "ghost-critic"'],
    ['a backticked name after subagent', 'Spawn subagent `ghost-agent`.', 'agent "ghost-agent"'],
    ['an MCP tool prefix', 'Call `mcp__ghost_server__list_issues`.', 'MCP server "ghost_server"'],
    ['a backticked repo path', 'Read `apps/site/src/gone.ts`.', 'path "apps/site/src/gone.ts"'],
    ['a backticked ./ path', 'Look in `./bug/`.', 'path "./bug/"'],
  ])('reports %s that names nothing, with its file and line', (_label, text, finding) => {
    expect(check({ [DOC]: `# Guide\n\n${text}\n` })).toEqual([`${DOC}:3: ${finding} does not exist`]);
  });

  it('reports an MCP server once per line, not once per tool', () => {
    expect(check({ [DOC]: 'Use `mcp__ghost__get`, `mcp__ghost__list` and `mcp__ghost__save`.' })).toEqual([
      `${DOC}:1: MCP server "ghost" does not exist`,
    ]);
  });

  it('does not treat a bare kebab-case word in prose as a reference', () => {
    expect(check({ [DOC]: 'The ghost-skill idea, a ghost-agent plan and ghost/paths are prose.' })).toEqual([]);
  });

  it('does not treat a single-word backticked name beside "agent" as an agent', () => {
    expect(check({ [DOC]: 'Requests carry the user agent `node`.' })).toEqual([]);
  });

  it.each([
    ['a placeholder', '`apps/site/src/<name>.ts`'],
    ['a glob', '`apps/site/src/**/*.ts`'],
    ['a brace set', '`apps/site/src/{a,b}.ts`'],
    ['a shell variable', '`apps/site/$DIR/a.ts`'],
    ['an ellipsis', '`apps/site/…/a.ts`'],
    ['a space', '`apps/site/src/a.ts apps/site/src/gone.ts`'],
    ['a first segment that is no top-level directory', '`origin/main`'],
  ])('does not treat a token with %s as a path', (_label, token) => {
    expect(check({ [DOC]: `See ${token}.` })).toEqual([]);
  });

  it.each(['apps/site/src/a.ts:12', 'apps/site/src/a.ts:12-30', 'apps/site/src/a.ts:exportedName'])(
    'resolves `%s` on the file before the anchor',
    (token) => {
      expect(check({ [DOC]: `See \`${token}\`.` })).toEqual([]);
    },
  );

  it('still reports a missing file that carries a line anchor', () => {
    expect(check({ [DOC]: 'See `apps/site/src/gone.ts:12`.' })).toEqual([
      `${DOC}:1: path "apps/site/src/gone.ts" does not exist`,
    ]);
  });

  it('resolves a path from the skill directory and from the file that names it', () => {
    expect(check({ [DOC]: 'Run `scripts/run.py`, then read `./../SKILL.md`.' })).toEqual([]);
  });

  it('accepts a path named from its package only when it is three segments long and names one place', () => {
    const findings = check({
      [DOC]: [
        'The builder is `tools/report/build.ts`.',
        'The runner is `tools/run.ts`.',
        'The report is `tools/bench/report.py`.',
      ].join('\n'),
    });

    expect(findings).toEqual([
      `${DOC}:2: path "tools/run.ts" does not exist`,
      `${DOC}:3: path "tools/bench/report.py" does not exist`,
    ]);
  });

  it('reports a ./ token that climbs out of the checkout, since nothing there can resolve', () => {
    expect(check({ 'CLAUDE.md': 'Sibling checkout: `./../other-repo/README.md`.' })).toEqual([
      'CLAUDE.md:1: path "./../other-repo/README.md" does not exist',
    ]);
    expect(check({ [DOC]: 'Read `./../../../../../foo`.' })).toEqual([
      `${DOC}:1: path "./../../../../../foo" does not exist`,
    ]);
  });

  it('reports a code fence that is never closed, at the line that opens it', () => {
    const { output, ok } = runCheck(
      ['refs'],
      fixture({ [DOC]: ['# Guide', '', '```bash', 'node apps/site/src/a.ts', 'Load the `ghost` skill.'].join('\n') }),
    );

    expect(ok).toBe(false);
    expect(output).toContain(`${DOC}:3: code fence is never closed`);
  });

  it('accepts an ignored path named from the package directory a nested .gitignore covers', () => {
    expect(
      check({
        'services/api/.gitignore': '.cache/\n',
        [DOC]: 'Results land in `tools/bench/.cache`.',
      }),
    ).toEqual([]);
  });

  it('accepts an ignored file named from the package directory when the root .gitignore covers it', () => {
    expect(
      check({
        '.gitignore': '.cache/\n',
        [DOC]: 'The run writes `api/tools/.cache/out.json`.',
      }),
    ).toEqual([]);
  });

  it('reports a ./ token that climbs to a missing file inside the checkout', () => {
    expect(check({ [DOC]: 'Read `./../gone.md`.' })).toEqual([
      `${DOC}:1: path "./../gone.md" does not exist`,
    ]);
  });

  it('reports a tracked file that is deleted in the working tree', () => {
    const root = fixture({ [DOC]: 'Read `apps/site/src/a.ts`.' });
    execFileSync('git', ['add', '--all'], { cwd: root });
    rmSync(join(root, 'apps/site/src/a.ts'));

    expect(findingsIn(root)).toEqual([`${DOC}:1: path "apps/site/src/a.ts" does not exist`]);
  });

  it('resolves the program of a shell line from the directory the line changes into', () => {
    const findings = check({
      [DOC]: [
        '```bash',
        'cd services/api && python scripts/bench/report.py --strict',
        'cd services/api && python scripts/bench/gone.py',
        '```',
      ].join('\n'),
    });

    expect(findings).toEqual([`${DOC}:3: path "services/api/scripts/bench/gone.py" does not exist`]);
  });

  it('keeps a block open across a nested fence that carries an info string', () => {
    const findings = check({
      [DOC]: [
        '````markdown',
        '```bash',
        'node apps/site/src/sample-in-example.mjs',
        '```',
        'Load the `ghost` skill.',
        '````',
        'Load the `phantom` skill.',
      ].join('\n'),
    });

    expect(findings).toEqual([`${DOC}:7: skill "phantom" does not exist`]);
  });

  it('does not close a block on a fence line that carries an info string', () => {
    const findings = check({
      [DOC]: ['```text', '```ts', 'Load the `ghost` skill.', '```', 'Load the `phantom` skill.'].join('\n'),
    });

    expect(findings).toEqual([`${DOC}:5: skill "phantom" does not exist`]);
  });

  it('runs the check when arbitrary text is piped to the CLI, and prints no usage for a finding', () => {
    const root = fixture({ [DOC]: 'Run `/ghost`.' });

    const run = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(require.resolve('tsx')).href, join(__dirname, '..', 'cli.ts'), 'check', 'refs'],
      { cwd: root, input: 'not json', encoding: 'utf8' },
    );

    expect(run.stdout).toContain(`${DOC}:1: command "ghost" does not exist`);
    expect(run.stderr).not.toContain('Usage');
    expect(run.status).toBe(1);
  });

  it('skips a path git ignores, and a path under a directory recorded as removed', () => {
    expect(
      check({ [DOC]: 'Built to `apps/site/dist/out.js`. Replaces `.claude/commands/marvel-alpha.md`.' }),
    ).toEqual([]);
  });

  it('checks the program a fenced shell line runs, not its arguments or sample code', () => {
    const findings = check({
      [DOC]: [
        '```bash',
        'node apps/site/src/gone.mjs --out apps/site/src/created.json',
        'apps/site/src/missing.sh \\',
        '  apps/site/src/continued-argument.json',
        '/ghost now',
        '```',
        '```ts',
        '// apps/site/src/sample.ts',
        '```',
        '```text',
        'node apps/site/src/sample.mjs',
        '```',
      ].join('\n'),
    });

    expect(findings).toEqual([
      `${DOC}:2: path "apps/site/src/gone.mjs" does not exist`,
      `${DOC}:3: path "apps/site/src/missing.sh" does not exist`,
      `${DOC}:5: command "ghost" does not exist`,
    ]);
  });

  it('accepts an allow-listed command, a page route and a listed non-reference, and rejects the rest', () => {
    expect(check({ [DOC]: 'Type `/goal`.\nOpen `/gallery`.\nWrite under `/tmp`.\nType `/compact`.' })).toEqual([
      `${DOC}:4: command "compact" does not exist`,
    ]);
  });

  it('suppresses only the line that carries the ignore marker', () => {
    const findings = check({
      [DOC]: [
        'The old `/ghost` command was removed. <!-- ref-check: ignore -->',
        'Run `/ghost` next.',
      ].join('\n'),
    });

    expect(findings).toEqual([`${DOC}:2: command "ghost" does not exist`]);
  });

  it('scans each kind of instruction file and no historical folder', () => {
    const dangling = 'Load the `ghost` skill.';
    const scanned = [
      '.claude/agents/review-thing.md',
      '.claude/rules/nested/rule.md',
      '.claude/output-styles/style.md',
      'marvel/packs/testing/guardrails.md',
      'marvel/packs/testing/README.md',
      'CLAUDE.md',
      'AGENTS.md',
      'marvel/README.md',
      'marvel/docs/deep/design.md',
      'marvel/reinforcement/TOP.md',
      'marvel/tools/hooks/README.md',
    ];
    const unscanned = [
      '.agents/skills/marvel-alpha/SKILL.md',
      'marvel/specs/active/spec.md',
      'marvel/plans/plan.md',
      'marvel/runs/run.md',
      'marvel/reinforcement/retro/2026-01-01/retro.md',
      'marvel/reinforcement/spec-learnings/learning.md',
      'docs/plans/plan.md',
      'docs/drafts/note.md',
      'docs/old-audit/audit.md',
      'marvel/packs/testing/nested/deep.md',
    ];
    const files = Object.fromEntries([...scanned, ...unscanned].map((file) => [file, dangling]));

    expect(check(files)).toEqual(
      [...scanned].sort().map((file) => `${file}:1: skill "ghost" does not exist`),
    );
  });

  it('checks Skill() entries in settings files', () => {
    const settings = JSON.stringify(
      { permissions: { allow: ['Skill(marvel-alpha)', 'Skill(ghost)', 'Bash(ls:*)'] } },
      null,
      2,
    );

    expect(
      check({ '.claude/settings.json': settings }),
    ).toEqual(['.claude/settings.json:5: skill "ghost" does not exist']);
  });

  it('checks each key of the agent-to-pack map, and no other map in that file', () => {
    expect(check({ [REPO_CONFIG]: repoConfigWith(['review-thing', 'ghost-agent', 'general-purpose']) })).toEqual([
      `${REPO_CONFIG}:12: agent "ghost-agent" does not exist`,
    ]);
  });

  it('tells the caller how many references dangle', () => {
    const { output } = runCheck(['refs'], fixture({ [DOC]: 'Run `/ghost` and `/phantom`.' }));

    expect(output).toContain('2 dangling reference(s)');
  });

  it('fails a skill folder that starts with no configured prefix, and passes ones that do', () => {
    const { output, ok } = runCheck(
      ['refs'],
      fixture({
        '.claude/skills/beta/SKILL.md': '# beta\n',
        '.claude/skills/beta/references/guide.md': '',
        '.claude/skills/marvel-gamma/SKILL.md': '# marvel-gamma\n',
        '.claude/skills/shop-delta/SKILL.md': '# shop-delta\n',
        '.claude/skills/shopping-epsilon/SKILL.md': '# shopping-epsilon\n',
        '.claude/skills/notes.toml': '',
      }),
    );

    expect(ok).toBe(false);
    expect(output).toBe(
      '.claude/skills/beta/SKILL.md:1: skill "beta" does not start with marvel- or shop-\n' +
        '.claude/skills/shopping-epsilon/SKILL.md:1: skill "shopping-epsilon" does not start with marvel- or shop-\n\n' +
        '2 skill(s) named without a prefix: marvel- for building the shop, shop- for running it. Rename each folder.\n',
    );
  });

  it.each([
    [[], 'check needs a subcommand'],
    [['links'], 'Unknown check: links'],
    [['refs', '--fix'], 'Unknown check: refs --fix'],
  ])('rejects the arguments %j', (args, message) => {
    expect(() => runCheck(args, tmpdir())).toThrow(message);
  });
});

describe('check refs in a repository that keeps its own commands', () => {
  const manifest = JSON.stringify({ exhaustive: false, roots: { removedClaudeCommands: '.claude/commands' } });

  it("finds the repository's own command, and reports one that is gone", () => {
    const files = {
      'tools/agent-skills/manifest.json': manifest,
      '.claude/commands/deploy.md': 'Deploy.\n',
      'CLAUDE.md': 'Run `/deploy`, or read `.claude/commands/release.md`.\n',
    };

    expect(check(files)).toEqual(['CLAUDE.md:1: path ".claude/commands/release.md" does not exist']);
  });
});

describe('check refs on the settings file', () => {
  it('still reports the other references when the file is not JSON', () => {
    for (const text of ['{"packs":{},}', 'null']) {
      expect(check({ [REPO_CONFIG]: text, 'CLAUDE.md': 'Read `apps/site/src/gone.ts`.\n' })).toEqual([
        'CLAUDE.md:1: path "apps/site/src/gone.ts" does not exist',
      ]);
    }
  });

  it('names the line of an agent however its key is spaced', () => {
    const text = '{\n  "packs": {\n    "agentPacks": {\n      "review-gone" : ["testing"]\n    }\n  }\n}\n';

    expect(check({ [REPO_CONFIG]: text })).toEqual([`${REPO_CONFIG}:4: agent "review-gone" does not exist`]);
  });
});
