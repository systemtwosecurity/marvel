import { settingsNudge } from './settings-nudge';

const edit = (file_path: string, cwd?: string) =>
  settingsNudge({ toolName: 'Write', toolInput: { file_path }, projectRoot: '/work/shop', cwd, runDir: null });

describe('settingsNudge', () => {
  it.each([
    ['marvel/repo.json', undefined, 'marvel/repo.json'],
    ['/work/shop/marvel/repo.json', undefined, 'marvel/repo.json'],
    ['../security/denylist.json', '/work/shop/marvel/tools', 'marvel/security/denylist.json'],
    ['/work/other/marvel/security/allowlist.json', undefined, 'marvel/security/allowlist.json'],
    ['marvel/Repo.json', undefined, 'marvel/repo.json'],
    ['.claude/settings.json', undefined, '.claude/settings.json'],
  ])('names the changed settings file for an edit of %s', (file, cwd, named) => {
    expect(edit(file, cwd)).toContain(`This edit changes ${named},`);
  });

  it.each(['templates/marvel/repo.json', 'templates/marvel/security/denylist.json', 'marvel/repo.jsonl', 'marvel/tools/repo.json', 'src/security/denylist.json', 'marvel/packs/security/pack.json'])(
    'says nothing for %s',
    (file) => {
      expect(edit(file)).toBeNull();
    },
  );
});
