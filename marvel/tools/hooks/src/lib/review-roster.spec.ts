import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadReviewRoster, selectReviewers, type ChangedFile } from './review-roster';

const AGENTS_DIR = path.join(__dirname, '..', '..', '..', '..', '..', '.claude', 'agents');
const FIXTURE = path.join(__dirname, '..', '..', '..', 'review', 'roster-agreement.json');

interface SampleDiff {
  name: string;
  files: ChangedFile[];
  always: string[];
  notOffered: string[];
}

const { diffs } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as { diffs: SampleDiff[] };
const names = (entries: { name: string }[]): string[] => entries.map((entry) => entry.name);

describe('the local review selects the reviewers the shared fixture names', () => {
  const roster = loadReviewRoster(AGENTS_DIR);

  it.each(diffs.map((diff) => [diff.name, diff.always.join(', '), diff] as const))(
    'for %s: %s',
    (_name, _always, diff) => {
      const { always, conditional } = selectReviewers(roster, diff.files);

      expect(names(always)).toEqual(diff.always);
      expect([...names(always), ...names(conditional)].sort()).toEqual(
        names(roster).filter((name) => !diff.notOffered.includes(name)),
      );
      for (const reviewer of conditional) expect(reviewer.selectWhen).toBeTruthy();
    },
  );
});

describe('loadReviewRoster', () => {
  function agentsDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-roster-'));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return dir;
  }
  const agent = (lines: string[]): string => ['---', ...lines, '---', '', 'Body.'].join('\n');

  it('reads every review agent on disk, and nothing that is not one', () => {
    const onDisk = fs
      .readdirSync(AGENTS_DIR)
      .filter((file) => file.startsWith('review-') && file.endsWith('.md'))
      .map((file) => file.slice(0, -'.md'.length))
      .sort();

    expect(names(loadReviewRoster(AGENTS_DIR))).toEqual(onDisk);
    expect(onDisk).not.toContain('brief-critic');
  });

  it('reads tier and an unquoted select_when, and ignores keys it does not use', () => {
    const dir = agentsDir({
      'review-a.md': agent(['name: review-a', 'description: "A"', 'tier: always', 'tools: Read, Grep']),
      'review-b.md': agent(['name: review-b', "description: 'B'", 'tier: conditional', "select_when: 'Diff touches b'"]),
      'review-c.md': agent(['name: review-c', 'description: C', "select_when: 'Diff touches c'"]),
      'builder.md': agent(['name: builder', 'description: D']),
    });

    expect(loadReviewRoster(dir)).toEqual([
      { name: 'review-a', description: 'A', tier: 'always' },
      { name: 'review-b', description: 'B', tier: 'conditional', selectWhen: 'Diff touches b' },
      { name: 'review-c', description: 'C', tier: 'conditional', selectWhen: 'Diff touches c' },
    ]);
  });

  it.each([
    [['description: A', 'tier: always'], 'frontmatter missing name'],
    [['name: review-a', 'tier: always'], 'frontmatter missing description'],
    [['name: review-a', 'description: A', 'tier: sometimes'], 'tier must be always|conditional'],
    [['name: review-a', 'description: A', 'tier: conditional'], 'conditional tier requires select_when'],
  ])('rejects an agent file with %j', (lines, message) => {
    expect(() => loadReviewRoster(agentsDir({ 'review-a.md': agent(lines) }))).toThrow(message);
  });

  it('is empty when the agents directory does not exist', () => {
    expect(loadReviewRoster(path.join(os.tmpdir(), 'no-such-agents-dir'))).toEqual([]);
  });
});
