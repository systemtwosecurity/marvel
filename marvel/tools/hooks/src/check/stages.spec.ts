import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCheck } from './command';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MANIFEST = 'tools/agent-skills/stages.json';
const skill = (name: string): string => `.claude/skills/${name}/SKILL.md`;

const ORDER = {
  orchestrator: 'marvel-run',
  stages: [
    { skill: 'marvel-make', when: 'always' },
    { skill: 'marvel-test', when: 'always' },
    { skill: 'marvel-look', when: 'the change is risky' },
    { skill: 'marvel-ship', when: 'always' },
    { skill: 'marvel-learn', when: 'after the merge' },
  ],
  entries: [{ skill: 'marvel-bug' }],
  projectFlow: [{ skill: 'marvel-spec' }, { skill: 'marvel-slice' }],
};

const closing = (step: number | string, of: number, name: string): string =>
  `\nEnd with this line: \`Step ${step} of ${of} done: ${name}. Next: <what comes next>.\`\n`;

const CLOSINGS: Record<string, string> = {
  'marvel-run': closing('<n>', 5, '<stage skill>'),
  'marvel-make': closing(1, 5, 'marvel-make'),
  'marvel-test': closing(2, 5, 'marvel-test'),
  'marvel-look': closing(3, 5, 'marvel-look'),
  'marvel-ship': closing(4, 5, 'marvel-ship'),
  'marvel-learn': closing(5, 5, 'marvel-learn'),
  'marvel-spec': closing(1, 2, 'marvel-spec'),
  'marvel-slice': closing(2, 2, 'marvel-slice'),
};

/** A checkout whose stage, entry and project-flow skills agree with its stage manifest. */
function fixture(
  changes: Record<string, string | null> = {},
  closings: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'check-stages-'));
  roots.push(root);
  const all: Record<string, string | null> = {
    [MANIFEST]: JSON.stringify(ORDER),
    [skill('marvel-run')]: '# marvel-run\n',
    [skill('marvel-make')]: '# Make\n\nDone when it builds.\nNext: `marvel-test`.\n',
    [skill('marvel-test')]: 'Next: `marvel-look` when `marvel-run` asks for it, otherwise `marvel-ship`.\n',
    [skill('marvel-look')]: 'Next: `marvel-ship`.\n',
    [skill('marvel-ship')]: 'Next: `marvel-learn`, after the merge.\n',
    [skill('marvel-learn')]: 'Next: none. This is the last stage.\n',
    [skill('marvel-bug')]: 'Next: `marvel-run`, with the ticket.\n',
    [skill('marvel-spec')]: '# Spec\n',
    [skill('marvel-slice')]: '# Slice\n',
    ...changes,
  };
  for (const [name, line] of Object.entries({ ...CLOSINGS, ...closings })) {
    if (all[skill(name)] !== null) all[skill(name)] += line;
  }
  for (const [file, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

function findings(
  changes: Record<string, string | null>,
  closings: Record<string, string> = {},
): string[] {
  const { output, ok } = runCheck(['stages'], fixture(changes, closings));
  const lines = output.split('\n').filter((line) => line.includes(MANIFEST));
  expect(ok).toBe(lines.length === 0);
  return lines;
}

describe('check stages', () => {
  it('passes a tree whose every "Next:" line agrees with the manifest, and prints nothing', () => {
    expect(runCheck(['stages'], fixture())).toEqual({ output: '', ok: true });
  });

  it('reports a stage whose "Next:" line names a different stage, at that line', () => {
    expect(findings({ [skill('marvel-make')]: '# Make\n\nNext: `marvel-look`, then `marvel-test`.\n' })).toEqual([
      `${skill('marvel-make')}:3: "Next:" names marvel-look, marvel-test; ${MANIFEST} says marvel-test comes next`,
    ]);
  });

  it('reports a stage skill that has no "Next:" line', () => {
    expect(findings({ [skill('marvel-ship')]: '# Ship\n\nThen run `marvel-learn`.\n' })).toEqual([
      `${skill('marvel-ship')}:1: no "Next:" line; ${MANIFEST} says marvel-learn comes next`,
    ]);
  });

  it('requires the stage after a conditional stage to be named too', () => {
    expect(findings({ [skill('marvel-test')]: 'Next: `marvel-look`.\n' })).toEqual([
      `${skill('marvel-test')}:1: "Next:" names marvel-look; ${MANIFEST} says marvel-look, marvel-ship comes next`,
    ]);
  });

  it('reports a last stage that hands on to another stage', () => {
    expect(findings({ [skill('marvel-learn')]: 'Next: `marvel-make`.\n' })).toEqual([
      `${skill('marvel-learn')}:1: "Next:" names marvel-make; ${MANIFEST} says no skill comes next`,
    ]);
  });

  it('reports an entry skill that does not hand to the orchestrator', () => {
    expect(findings({ [skill('marvel-bug')]: 'Next: `marvel-ship`.\n' })).toEqual([
      `${skill('marvel-bug')}:1: "Next:" names marvel-ship; ${MANIFEST} says marvel-run comes next`,
    ]);
  });

  it('follows the manifest when its order changes', () => {
    const reordered = { ...ORDER, stages: [ORDER.stages[1], ORDER.stages[0], ...ORDER.stages.slice(2)] };

    expect(findings({ [MANIFEST]: JSON.stringify(reordered) })).toEqual([
      `${skill('marvel-test')}:1: "Next:" names marvel-look, marvel-ship; ${MANIFEST} says marvel-make comes next`,
      `${skill('marvel-make')}:4: "Next:" names marvel-test; ${MANIFEST} says marvel-look, marvel-ship comes next`,
      `${skill('marvel-test')}:1: no closing line \`Step 1 of 5 done: marvel-test. Next: ...\`; ${MANIFEST} numbers it`,
      `${skill('marvel-make')}:1: no closing line \`Step 2 of 5 done: marvel-make. Next: ...\`; ${MANIFEST} numbers it`,
    ]);
  });

  it('reports a stage skill that has no closing line', () => {
    expect(findings({}, { 'marvel-ship': '' })).toEqual([
      `${skill('marvel-ship')}:1: no closing line \`Step 4 of 5 done: marvel-ship. Next: ...\`; ${MANIFEST} numbers it`,
    ]);
  });

  it('reports a project-flow skill that has no closing line', () => {
    expect(findings({}, { 'marvel-slice': closing(1, 2, 'marvel-slice') })).toEqual([
      `${skill('marvel-slice')}:1: no closing line \`Step 2 of 2 done: marvel-slice. Next: ...\`; ${MANIFEST} numbers it`,
    ]);
  });

  it('reports an orchestrator that has no closing line', () => {
    expect(findings({}, { 'marvel-run': '' })).toEqual([
      `${skill('marvel-run')}:1: no closing line \`Step <n> of 5 done: <stage skill>. Next: ...\`; ${MANIFEST} numbers it`,
    ]);
  });

  it.each(['marvel-slice', 'marvel-run'])('reports a deleted %s skill', (name) => {
    expect(findings({ [skill(name)]: null })).toEqual([`${MANIFEST}:1: skill "${name}" does not exist`]);
  });

  it('reads a closing line that the formatter wrapped', () => {
    const wrapped = '\nEnd with `Step 4 of 5\ndone: marvel-ship.\nNext: <what comes next>.`\n';

    expect(findings({}, { 'marvel-ship': wrapped })).toEqual([]);
  });

  it('reports a manifest stage whose skill does not exist', () => {
    expect(findings({ [skill('marvel-look')]: null })).toEqual([`${MANIFEST}:1: skill "marvel-look" does not exist`]);
  });

  it('fails a tree with no stage manifest', () => {
    expect(findings({ [MANIFEST]: null })).toEqual([`${MANIFEST}:1: the stage manifest does not exist`]);
  });

  it('tells the caller how many skills disagree', () => {
    const { output } = runCheck(
      ['stages'],
      fixture({ [skill('marvel-make')]: 'Next: `marvel-ship`.\n', [skill('marvel-look')]: '# Look\n' }),
    );

    expect(output).toContain('2 stage skill(s) disagree with the stage order');
  });
});
