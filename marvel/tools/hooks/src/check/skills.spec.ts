import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCheck, type CheckResult } from './command';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MANIFEST = 'tools/agent-skills/manifest.json';

const skillMd = (name: string, extraFrontmatter = '', body = `# ${name}\n\nBody text.\n`): string =>
  `---\nname: ${name}\ndescription: Does ${name} things.\n${extraFrontmatter}---\n\n${body}`;

interface Manifest {
  skills: Array<{ name: string; runtimeSpecificFiles?: unknown[] }>;
}

/** A Claude skill root, a manifest, and a Codex root holding only the hand-kept files. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'check-skills-'));
  roots.push(root);
  const file = (path: string): string => join(root, path);
  const write = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), content);
  };
  const read = (path: string): string => readFileSync(file(path), 'utf8');
  const run = (...args: string[]): CheckResult => runCheck(['skills', ...args], root) as CheckResult;

  write(
    MANIFEST,
    JSON.stringify({
      version: 1,
      roots: { claude: '.claude/skills', codex: '.agents/skills' },
      skills: [
        {
          name: 'alpha',
          kind: 'supporting-skill',
          runtimeSpecificFiles: ['agents/openai.yaml', 'references/claude-only.md'],
        },
        { name: 'cmd', kind: 'converted-command' },
        {
          name: 'hand-kept',
          kind: 'supporting-skill',
          runtimeSpecificFiles: [{ path: 'SKILL.md', reason: 'Codex has no hooks.' }],
        },
        { name: 'plugin', kind: 'external-plugin' },
      ],
    }),
  );
  write(
    '.claude/skills/alpha/SKILL.md',
    skillMd('alpha', 'allowed-tools:\n  - Bash(git:*)\n  - Read\npaths:\n  - "**/*.ts"\ndisable-model-invocation: true\n'),
  );
  write('.claude/skills/alpha/references/guide.md', 'Use \'single\' and "double" quotes.\n');
  write('.claude/skills/alpha/references/claude-only.md', 'Claude only.\n');
  write('.agents/skills/alpha/agents/openai.yaml', 'interface:\n  display_name: Alpha\n');
  write(
    '.claude/skills/cmd/SKILL.md',
    skillMd(
      'cmd',
      '',
      '# cmd\n\n## Runtime notes\n\n- Use `/cmd` as before; this skill replaces the removed `.claude/commands/cmd.md` command file.\n',
    ),
  );
  write('.claude/skills/cmd/references/workflow.md', '# cmd\n\nThis is the converted Claude command workflow.\n\nRun `/cmd`.\n');
  write('.claude/skills/hand-kept/SKILL.md', skillMd('hand-kept'));
  write('.agents/skills/hand-kept/SKILL.md', skillMd('hand-kept', '', '# Codex wording\n'));
  write('.agents/skills/plugin/SKILL.md', skillMd('plugin'));
  write('.agents/skills/plugin/notes.md', 'Vendored.\n');

  return {
    write,
    read,
    run,
    remove: (path: string): void => rmSync(file(path), { recursive: true }),
    bytes: (path: string): Buffer => readFileSync(file(path)),
    exists: (path: string): boolean => existsSync(file(path)),
  };
}

describe('check skills with no Codex mirror', () => {
  const claudeOnly = (exhaustive?: boolean) => {
    const project = fixture();
    project.write(
      MANIFEST,
      JSON.stringify({
        version: 1,
        roots: { claude: '.claude/skills', codex: null },
        ...(exhaustive === undefined ? {} : { exhaustive }),
        skills: [
          { name: 'alpha', kind: 'supporting-skill' },
          { name: 'cmd', kind: 'converted-command' },
          { name: 'hand-kept', kind: 'supporting-skill' },
        ],
      }),
    );
    return project;
  };

  it('passes, and the write flag creates no mirror', () => {
    const project = claudeOnly();
    project.remove('.agents');

    expect(project.run().ok).toBe(true);
    expect(project.run('--write').ok).toBe(true);
    expect(project.exists('.agents')).toBe(false);
  });

  it.each([
    [undefined, false],
    [true, false],
    [false, true],
  ])('with exhaustive %p, the host skills and commands the manifest does not name pass: %p', (exhaustive, ok) => {
    const project = claudeOnly(exhaustive);
    project.write('.claude/skills/host-skill/SKILL.md', skillMd('host-skill'));
    project.write('.claude/commands/host-command.md', '# Host command\n');

    const result = project.run();

    expect(result.ok).toBe(ok);
    if (!ok) expect(result.output).toContain('host-skill');
  });

  it('still fails a listed skill whose folder is missing when the manifest is not exhaustive', () => {
    const project = claudeOnly(false);
    project.remove('.claude/skills/alpha');

    const result = project.run();

    expect(result.ok).toBe(false);
    expect(result.output).toContain('alpha');
  });
});

describe('check skills', () => {
  it('fails a missing mirror, and passes once the write flag generates it', () => {
    const { read, run } = fixture();

    expect(run().ok).toBe(false);
    const written = run('--write');
    expect(written).toEqual(expect.objectContaining({ ok: true }));

    expect(read('.agents/skills/alpha/references/guide.md')).toBe(read('.claude/skills/alpha/references/guide.md'));
    expect(run()).toEqual({ output: 'Agent skill reconciliation passed for 4 skills.\n', ok: true });
  });

  it('copies an upstream snapshot byte for byte, Claude-only frontmatter included', () => {
    const { write, run, bytes } = fixture();
    const snapshot = Buffer.concat([
      Buffer.from(skillMd('outside', 'disable-model-invocation: true\n'), 'utf8'),
      Buffer.from([0x0d, 0x0a, 0xff]),
    ]);
    write('.claude/skills/alpha/upstream/outside.md', snapshot);

    expect(run('--write').ok).toBe(true);

    expect(bytes('.agents/skills/alpha/upstream/outside.md').equals(snapshot)).toBe(true);
  });

  it('strips Claude-only frontmatter keys and keeps the rest of SKILL.md', () => {
    const { read, run } = fixture();
    run('--write');

    expect(read('.agents/skills/alpha/SKILL.md')).toBe(
      '---\nname: alpha\ndescription: Does alpha things.\npaths:\n  - "**/*.ts"\n---\n\n# alpha\n\nBody text.\n',
    );
  });

  it('swaps the converted-command notes for their Codex wording', () => {
    const { read, run } = fixture();
    run('--write');

    const skill = read('.agents/skills/cmd/SKILL.md');
    expect(skill).toMatch(/- Invoke this skill by naming `cmd` or `\$cmd` in Codex\.\n- Use `apply_patch`/);
    expect(skill).not.toMatch(/as before/);
    const workflow = read('.agents/skills/cmd/references/workflow.md');
    expect(workflow).toMatch(/Codex-specific runtime adaptations live in `\.\.\/SKILL\.md`/);
    expect(workflow).not.toMatch(/This is the converted Claude command workflow/);
    expect(workflow).toMatch(/Run `\/cmd`\./);
  });

  it('leaves runtime-specific files and external-plugin skills alone', () => {
    const { read, run, exists } = fixture();

    expect(run('--write').ok).toBe(true);

    expect(read('.agents/skills/alpha/agents/openai.yaml')).toBe('interface:\n  display_name: Alpha\n');
    expect(exists('.agents/skills/alpha/references/claude-only.md')).toBe(false);
    expect(read('.agents/skills/hand-kept/SKILL.md')).toMatch(/# Codex wording/);
    expect(read('.agents/skills/plugin/notes.md')).toBe('Vendored.\n');
  });

  it('removes a mirror file whose Claude source is gone, and the folder it leaves empty', () => {
    const { write, run, exists } = fixture();
    write('.agents/skills/alpha/references/old/retired.md', 'Retired.\n');

    expect(run('--write').ok).toBe(true);

    expect(exists('.agents/skills/alpha/references/old')).toBe(false);
    expect(exists('.agents/skills/alpha/references/guide.md')).toBe(true);
  });

  it('keeps the mirror of a manifest skill whose Claude directory is missing', () => {
    const { write, read, run, remove } = fixture();
    write('.agents/skills/alpha/SKILL.md', skillMd('alpha'));
    remove('.claude/skills/alpha');

    const written = run('--write');

    expect(written.ok).toBe(false);
    expect(written.output).toMatch(/Claude skill root is missing manifest skills: alpha/);
    expect(read('.agents/skills/alpha/SKILL.md')).toBe(skillMd('alpha'));
  });

  it('keeps the mirror of a manifest skill whose Claude directory has no SKILL.md', () => {
    const { write, read, run, remove } = fixture();
    write('.agents/skills/alpha/SKILL.md', skillMd('alpha'));
    remove('.claude/skills/alpha');
    write('.claude/skills/alpha/references/leftover.md', 'Leftover.\n');

    const written = run('--write');

    expect(written.ok).toBe(false);
    expect(written.output).toMatch(/claude skill alpha is missing \.claude\/skills\/alpha\/SKILL\.md/);
    expect(read('.agents/skills/alpha/SKILL.md')).toBe(skillMd('alpha'));
  });

  it('names a mirror file that was edited by hand', () => {
    const { write, read, run } = fixture();
    run('--write');
    write(
      '.agents/skills/alpha/references/guide.md',
      read('.agents/skills/alpha/references/guide.md').replace('single', 'singles'),
    );

    const checked = run();

    expect(checked.ok).toBe(false);
    expect(checked.output).toMatch(/\.agents\/skills\/alpha\/references\/guide\.md differs/);
    expect(checked.output).not.toMatch(/SKILL\.md differs/);
  });

  it('names the mirror file when only the Claude copy changed', () => {
    const { write, read, run } = fixture();
    run('--write');
    write('.claude/skills/cmd/SKILL.md', read('.claude/skills/cmd/SKILL.md').replace('# cmd', '# cmd!'));

    const checked = run();

    expect(checked.ok).toBe(false);
    expect(checked.output).toMatch(/\.agents\/skills\/cmd\/SKILL\.md differs/);
  });

  it('rejects a runtime-specific entry without a reason', () => {
    const { write, read, run } = fixture();
    const manifest = JSON.parse(read(MANIFEST)) as Manifest;
    manifest.skills[2].runtimeSpecificFiles = [{ path: 'SKILL.md' }];
    write(MANIFEST, JSON.stringify(manifest));

    const checked = run();

    expect(checked.ok).toBe(false);
    expect(checked.output).toMatch(/hand-kept runtimeSpecificFiles entries must be/);
  });

  it('rejects an argument other than the write flag', () => {
    expect(() => runCheck(['skills', '--fix'], tmpdir())).toThrow('Unknown check: skills --fix');
  });
});
