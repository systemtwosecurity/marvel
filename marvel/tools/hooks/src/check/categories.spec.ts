import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCheck } from './command';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MANIFEST = 'tools/agent-skills/manifest.json';
const UPSTREAM = '.claude/skills/marvel-wrap/upstream';
const SNAPSHOT_TEXT = 'Ask the whole frontier. Then run the `outside-setup` skill.\n';
const COMMIT = 'a'.repeat(40);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

interface Skill {
  name: string;
  kind: string;
  source: string | null;
  category?: string;
  calls?: string[];
  calledFrom?: string;
  fork?: { commit: string };
}

const WRAP: Skill = { name: 'marvel-wrap', kind: 'supporting-skill', source: null, category: 'adopted' };
const CALLER: Skill = {
  name: 'marvel-caller',
  kind: 'supporting-skill',
  source: null,
  category: 'ours',
  calls: ['simplify', 'plug-make'],
};
const PLUG_MAKE: Skill = { name: 'plug-make', kind: 'external-plugin', source: 'plug-market', category: 'called' };
const PLUG_LIST: Skill = { name: 'plug-list', kind: 'external-plugin', source: 'plug-market', category: 'called' };

const skillsManifest = (skills: Skill[]): string =>
  JSON.stringify({
    knownExternal: {
      slashCommands: [
        { name: 'simplify', reason: 'built-in' },
        { name: 'plug-make', reason: 'skill of the plug plugin' },
      ],
    },
    skills,
  });

const snapshotManifest = (files: Record<string, string>): string =>
  JSON.stringify({
    source: 'https://example.com/outside/skills',
    commit: COMMIT,
    license: 'MIT',
    files: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, { path: `skills/${name}`, sha256: sha256(text) }]),
    ),
  });

/** A checkout with one wrapper, one skill that calls a built-in and a plugin skill, and the plugin. */
function fixture(files: Record<string, string | null> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'check-categories-'));
  roots.push(root);
  const all: Record<string, string | null> = {
    '.claude/skills/marvel-wrap/SKILL.md': '# marvel-wrap\n\nRead `upstream/method.md` first.\n',
    [`${UPSTREAM}/method.md`]: SNAPSHOT_TEXT,
    [`${UPSTREAM}/manifest.json`]: snapshotManifest({ 'method.md': SNAPSHOT_TEXT }),
    '.claude/skills/marvel-caller/SKILL.md': '# marvel-caller\n',
    '.claude/settings.json': JSON.stringify({ enabledPlugins: { 'plug@plug-market': true } }),
    [MANIFEST]: skillsManifest([WRAP, CALLER, PLUG_MAKE, PLUG_LIST]),
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

function problems(files: Record<string, string | null>): string[] {
  const { output, ok } = runCheck(['refs'], fixture(files));
  const lines = output.split('\n').filter((line) => line !== '' && !line.includes('problem(s) with outside skills'));
  expect(ok).toBe(lines.length === 0);
  return lines;
}

describe('check refs on outside skills', () => {
  it('passes a wrapper whose snapshot matches its hash and callers whose called names exist', () => {
    expect(runCheck(['refs'], fixture())).toEqual({ output: '', ok: true });
  });

  it('does not read a snapshot as our instruction text', () => {
    const { output } = runCheck(
      ['refs'],
      fixture({ '.claude/skills/marvel-caller/notes.md': 'Run the `outside-setup` skill.\n' }),
    );

    expect(output).toBe(
      '.claude/skills/marvel-caller/notes.md:1: skill "outside-setup" does not exist\n\n1 dangling reference(s). Point each at what exists now, or delete the sentence.\n',
    );
  });

  it('fails a snapshot whose content no longer matches its recorded hash', () => {
    const tampered = SNAPSHOT_TEXT.replace('whole', 'Whole');

    expect(problems({ [`${UPSTREAM}/method.md`]: tampered })).toEqual([
      `${UPSTREAM}/method.md: content does not match the sha256 recorded in manifest.json (recorded ${sha256(SNAPSHOT_TEXT)}, found ${sha256(tampered)})`,
    ]);
  });

  it('names the count of problems and the decision record', () => {
    const { output } = runCheck(['refs'], fixture({ [`${UPSTREAM}/method.md`]: 'edited\n' }));

    expect(output).toContain('\n1 problem(s) with outside skills.');
    expect(output).toContain('A snapshot changes only by replacing it from upstream');
  });

  it.each<[string, Record<string, string | null>, string]>([
    [
      'a manifest that names a snapshot file that is missing',
      { [`${UPSTREAM}/method.md`]: null },
      `${UPSTREAM}/manifest.json: snapshot file "method.md" is missing`,
    ],
    [
      'a file in the snapshot folder that the manifest does not record',
      { [`${UPSTREAM}/extra.md`]: 'ours\n' },
      `${UPSTREAM}/extra.md: is in a snapshot folder and manifest.json does not record it`,
    ],
    [
      'a snapshot named SKILL.md',
      {
        [`${UPSTREAM}/method.md`]: null,
        [`${UPSTREAM}/SKILL.md`]: SNAPSHOT_TEXT,
        [`${UPSTREAM}/manifest.json`]: snapshotManifest({ 'SKILL.md': SNAPSHOT_TEXT }),
      },
      `${UPSTREAM}/SKILL.md: a snapshot is never named SKILL.md, because Codex would load it as a skill under its outside name`,
    ],
    [
      'a snapshot manifest with no commit',
      {
        [`${UPSTREAM}/manifest.json`]: JSON.stringify({
          source: 'https://example.com/outside/skills',
          license: 'MIT',
          files: { 'method.md': { path: 'skills/method.md', sha256: sha256(SNAPSHOT_TEXT) } },
        }),
      },
      `${UPSTREAM}/manifest.json: must name a source, a license and a 40-character commit`,
    ],
  ])('fails %s', (_name, files, expected) => {
    expect(problems(files)).toEqual([expected]);
  });

  it.each<[string, Skill[], Record<string, string>, string]>([
    [
      'a called name that is no built-in and no plugin skill',
      [WRAP, { ...CALLER, calls: ['ghost'] }, { ...PLUG_MAKE, calledFrom: 'CLAUDE.md' }],
      { 'CLAUDE.md': 'Invoke the `plug-make` skill.\n' },
      'marvel-caller calls "ghost", which does not exist: it is no knownExternal.slashCommands entry and no skill of a plugin enabled in .claude/settings.json',
    ],
    [
      'a repo skill with no category',
      [WRAP, { ...CALLER, category: undefined }, PLUG_MAKE, PLUG_LIST],
      {},
      'marvel-caller needs a category: ours or adopted',
    ],
    [
      'a plugin skill recorded as ours',
      [WRAP, CALLER, PLUG_MAKE, { ...PLUG_LIST, category: 'ours' }],
      {},
      'plug-list needs a category: called or installed-only',
    ],
    [
      'an adopted skill with neither a snapshot nor a fork',
      [WRAP, CALLER, PLUG_MAKE, PLUG_LIST, { ...CALLER, name: 'marvel-copied', category: 'adopted', calls: [] }],
      {},
      `marvel-copied is adopted and has neither .claude/skills/marvel-copied/upstream/manifest.json nor a fork with its upstream commit`,
    ],
    [
      'a snapshot under a skill recorded as ours',
      [{ ...WRAP, category: 'ours' }, CALLER, PLUG_MAKE, PLUG_LIST],
      {},
      'marvel-wrap has an upstream snapshot and is not recorded as adopted',
    ],
    [
      'a plugin skill recorded as called when nothing calls its plugin',
      [WRAP, { ...CALLER, calls: ['simplify'] }, PLUG_LIST],
      {},
      'plug-list is recorded as called and nothing calls a skill of its plugin: record it as installed-only',
    ],
    [
      'a plugin skill called from a file that does not name it',
      [WRAP, CALLER, { ...PLUG_MAKE, calledFrom: 'CLAUDE.md' }, PLUG_LIST],
      { 'CLAUDE.md': 'Scaffold by hand.\n' },
      'plug-make is recorded as called from CLAUDE.md, which does not name it',
    ],
  ])('fails %s', (_name, skills, files, expected) => {
    expect(problems({ ...files, [MANIFEST]: skillsManifest(skills) })).toEqual([`${MANIFEST}: ${expected}`]);
  });

  it('fails a call to a plugin skill, and the skill itself, when its plugin is not enabled', () => {
    expect(
      problems({ '.claude/settings.json': JSON.stringify({ enabledPlugins: { 'plug@plug-market': false } }) }),
    ).toEqual([
      `${MANIFEST}: marvel-caller calls "plug-make", which does not exist: it is no knownExternal.slashCommands entry and no skill of a plugin enabled in .claude/settings.json`,
      `${MANIFEST}: plug-make is recorded as called and no plugin from "plug-market" is enabled in .claude/settings.json`,
      `${MANIFEST}: plug-list is recorded as called and no plugin from "plug-market" is enabled in .claude/settings.json`,
    ]);
  });

  it.each<[string, Skill[], Record<string, string>]>([
    [
      'an adopted skill recorded as a fork with its upstream commit',
      [WRAP, CALLER, PLUG_MAKE, PLUG_LIST, { ...CALLER, name: 'marvel-copied', category: 'adopted', calls: [], fork: { commit: COMMIT } }],
      {},
    ],
    [
      'a plugin whose only caller is an instruction file that names one of its skills',
      [WRAP, { ...CALLER, calls: [] }, { ...PLUG_MAKE, calledFrom: 'CLAUDE.md' }, PLUG_LIST],
      { 'CLAUDE.md': 'Invoke the `plug-make` skill.\n' },
    ],
    [
      'a plugin skill recorded as installed-only that nothing calls',
      [WRAP, { ...CALLER, calls: [] }, { ...PLUG_MAKE, category: 'installed-only' }],
      {},
    ],
  ])('passes %s', (_name, skills, files) => {
    expect(problems({ ...files, [MANIFEST]: skillsManifest(skills) })).toEqual([]);
  });
});
