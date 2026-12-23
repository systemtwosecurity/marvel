import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearPackCache } from '../guardrails/pack-loader';
import { lessonId } from '../lib/lesson-key';
import type { ReconcileCandidate, ReconcileClassifier, ReconcileVerdict } from '../lib/reconcile';
import { CONFLICT_RESOLUTIONS, runConflicts } from './command';

const INDENT_WITH_TABS = {
  title: 'Indent code with tabs',
  actionable: 'Indent every line with one tab per level, never with spaces.',
};
const INDENT_WITH_SPACES = {
  title: 'Indent code with two spaces',
  actionable: 'Indent every line with two spaces per level, never with tabs.',
};
const SORTED_IMPORTS = {
  title: 'Sort the imports of a file',
  actionable: 'Sort the imports of a file by module name, never by line length.',
};

const row = (lesson: { title: string; actionable: string }): string =>
  JSON.stringify({ timestamp: '2026-12-01T00:00:00Z', category: 'c', description: 'd', ...lesson });

describe('cli conflicts', () => {
  const originalMarvelRoot = process.env.MARVEL_ROOT;
  let root: string;
  let candidateFile: string;

  function writePack(name: string, lessons: { title: string; actionable: string }[]): void {
    const dir = join(root, 'marvel', 'packs', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pack.json'), JSON.stringify({ name, version: '1.0.0', owner: 'test' }));
    writeFileSync(join(dir, 'lessons.jsonl'), `${lessons.map(row).join('\n')}\n`);
    clearPackCache();
  }

  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

  function commitAll(): string {
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'packs');
    return git('rev-parse', 'HEAD').trim();
  }

  /** A fake classifier that answers `verdict` and records every candidate it was asked about. */
  function answering(verdict: (similarTitles: string[]) => ReconcileVerdict | null): {
    classify: ReconcileClassifier;
    asked: ReconcileCandidate[];
  } {
    const asked: ReconcileCandidate[] = [];
    return {
      asked,
      classify: (candidate, similar) => {
        asked.push(candidate);
        return verdict(similar.map((l) => l.title));
      },
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cli-conflicts-'));
    writePack('lang-typescript', [INDENT_WITH_SPACES]);
    writePack('site-react', [SORTED_IMPORTS]);
    candidateFile = join(root, 'candidate.json');
    writeFileSync(candidateFile, row(INDENT_WITH_TABS));
    process.env.MARVEL_ROOT = join(root, 'marvel');
  });

  afterEach(() => {
    if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
    else delete process.env.MARVEL_ROOT;
    clearPackCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('exits 1 and names the contradicted lesson in another pack, with the four resolutions', async () => {
    const { classify } = answering(() => ({
      op: 'DELETE',
      target: INDENT_WITH_SPACES.title,
      reasoning: 'One asks for tabs, the other forbids them.',
    }));

    const { exitCode, output } = await runConflicts(['--file', candidateFile], { classify });

    expect(exitCode).toBe(1);
    expect(output).toContain(`"${INDENT_WITH_TABS.title}"`);
    expect(output).toContain(
      `lang-typescript: "${INDENT_WITH_SPACES.title}" (id ${lessonId('lang-typescript', INDENT_WITH_SPACES.title)})`,
    );
    expect(output).toContain('DELETE: One asks for tabs, the other forbids them.');
    expect(output).toContain(CONFLICT_RESOLUTIONS);
    for (const resolution of ['Scope both lessons', 'Update the old lesson', 'Retire the old lesson', 'Drop the new lesson']) {
      expect(CONFLICT_RESOLUTIONS).toContain(resolution);
    }
  });

  it('exits 0 when the classifier calls the candidate new, and reads it from stdin', async () => {
    const { classify, asked } = answering(() => ({ op: 'ADD', reasoning: 'new' }));

    const { exitCode, output } = await runConflicts([], { classify, readStdin: async () => row(INDENT_WITH_TABS) });

    expect(exitCode).toBe(0);
    expect(asked.map((c) => c.title)).toEqual([INDENT_WITH_TABS.title]);
    expect(output).not.toContain(CONFLICT_RESOLUTIONS);
  });

  it('exits 2, never 0, when the classifier gives no verdict', async () => {
    const { classify } = answering(() => null);

    const { exitCode, output } = await runConflicts(['--file', candidateFile], { classify });

    expect(exitCode).toBe(2);
    expect(output).toContain('NOT CHECKED');
    expect(output).toContain(INDENT_WITH_TABS.title);
  });

  it('exits 2 when a conflict verdict names a lesson the classifier was not offered', async () => {
    const { classify } = answering(() => ({ op: 'DELETE', reasoning: 'contradicts something' }));

    expect((await runConflicts(['--file', candidateFile], { classify })).exitCode).toBe(2);
  });

  it('ignores a corpus row identical to the candidate, so a re-run after appending still finds the conflict', async () => {
    writePack('site-react', [SORTED_IMPORTS, INDENT_WITH_TABS]);
    const { classify } = answering((titles) =>
      titles.includes(INDENT_WITH_TABS.title)
        ? { op: 'NOOP', target: INDENT_WITH_TABS.title, reasoning: 'itself' }
        : { op: 'DELETE', target: INDENT_WITH_SPACES.title, reasoning: 'contradicts' },
    );

    expect((await runConflicts(['--file', candidateFile], { classify })).exitCode).toBe(1);
  });

  describe('--since <ref>', () => {
    beforeEach(() => {
      git('init', '-q');
    });

    it('checks only the lessons added or changed since the ref, each against the rest of the corpus', async () => {
      const base = commitAll();
      const edited = { title: SORTED_IMPORTS.title, actionable: 'Sort the imports of every file by module name.' };
      writePack('site-react', [edited, INDENT_WITH_TABS]);
      const { classify, asked } = answering((titles) =>
        titles.includes(INDENT_WITH_SPACES.title)
          ? { op: 'DELETE', target: INDENT_WITH_SPACES.title, reasoning: 'contradicts' }
          : { op: 'ADD', reasoning: 'new' },
      );

      const { exitCode, output } = await runConflicts(['--since', base], { classify });

      expect(asked.map((c) => c.title).sort()).toEqual([INDENT_WITH_TABS.title, SORTED_IMPORTS.title].sort());
      expect(asked.find((c) => c.title === SORTED_IMPORTS.title)?.actionable).toBe(edited.actionable);
      expect(exitCode).toBe(1);
      expect(output).toContain('Checked 2 lessons');
    });

    it.each([['diff.noprefix'], ['diff.mnemonicPrefix']])(
      'reads the changed rows whatever %s the user set',
      async (option) => {
        git('config', option, 'true');
        const base = commitAll();
        writePack('site-react', [SORTED_IMPORTS, INDENT_WITH_TABS]);
        const { classify, asked } = answering(() => ({ op: 'ADD', reasoning: 'new' }));

        const { exitCode } = await runConflicts(['--since', base], { classify });

        expect(asked.map((c) => c.title)).toEqual([INDENT_WITH_TABS.title]);
        expect(exitCode).toBe(0);
      },
    );

    it('exits 2, not 0, when the diff adds rows under a file header it cannot read', async () => {
      const base = commitAll();
      // git quotes a non-ASCII path in the header (core.quotePath), so the pack name cannot be read from it.
      writePack('café', [INDENT_WITH_TABS]);
      git('add', '-A');
      const { classify } = answering(() => ({ op: 'ADD', reasoning: 'new' }));

      expect((await runConflicts(['--since', base], { classify })).exitCode).toBe(2);
    });

    it('exits 0 and checks nothing when a change only removed lesson rows', async () => {
      const base = commitAll();
      writePack('site-react', []);
      const { classify, asked } = answering(() => null);

      expect((await runConflicts(['--since', base], { classify })).exitCode).toBe(0);
      expect(asked).toEqual([]);
    });

    it('refuses a ref git would read as an option, which can write a file', async () => {
      commitAll();
      const written = join(root, 'written.txt');

      const { exitCode, output } = await runConflicts(['--since', `--output=${written}`], { classify: () => null });

      expect(exitCode).toBe(2);
      expect(output).toContain('is not a git ref');
      expect(existsSync(written)).toBe(false);
    });

    it('exits 0 and checks nothing when no lesson changed since the ref', async () => {
      const base = commitAll();
      const { classify, asked } = answering(() => null);

      const { exitCode } = await runConflicts(['--since', base], { classify });

      expect(exitCode).toBe(0);
      expect(asked).toEqual([]);
    });

    it('exits 2 when the ref does not resolve', async () => {
      commitAll();
      const { classify } = answering(() => null);

      expect((await runConflicts(['--since', 'no-such-ref'], { classify })).exitCode).toBe(2);
    });
  });

  it('exits 2 on a candidate without a title or rule', async () => {
    writeFileSync(candidateFile, JSON.stringify({ title: 'only a title' }));
    const { classify } = answering(() => ({ op: 'ADD', reasoning: 'new' }));

    expect((await runConflicts(['--file', candidateFile], { classify })).exitCode).toBe(2);
  });
});
