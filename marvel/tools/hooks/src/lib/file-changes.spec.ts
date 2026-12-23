import { changesOf, changesOfPatch } from './file-changes';

const FILE = '/repo/apps/site/src/a.ts';

describe('changesOf', () => {
  it('reads a Write as a new file only when nothing is on disk', () => {
    const write = { file_path: FILE, content: 'new' };

    expect(changesOf('Write', write, () => null)).toEqual([{ path: FILE, created: true, added: 'new', removed: '' }]);
    expect(changesOf('Write', write, () => 'old')).toEqual([
      { path: FILE, created: false, added: 'new', removed: 'old' },
    ]);
  });

  it('reads an Edit as its two strings', () => {
    expect(changesOf('Edit', { file_path: FILE, old_string: 'a', new_string: 'b' })).toEqual([
      { path: FILE, created: false, added: 'b', removed: 'a' },
    ]);
  });

  it.each([
    ['another tool', 'Read', { file_path: FILE }],
    ['an edit with no path', 'Edit', { new_string: 'b' }],
  ])('finds no change in %s', (_label, tool, input) => {
    expect(changesOf(tool, input)).toEqual([]);
  });
});

describe('a Codex patch', () => {
  const PATCH = [
    '*** Begin Patch',
    '*** Add File: apps/site/new.ts',
    '+one',
    '+two',
    '*** Update File: apps/site/old.ts',
    '*** Move to: apps/site/moved.ts',
    '@@',
    ' kept',
    '-before',
    '+after',
    '*** Delete File: apps/site/gone.ts',
    '*** End Patch',
  ].join('\n');

  it('is read file by file, with its additions, removals, moves and deletions', () => {
    expect(changesOfPatch(PATCH)).toEqual([
      { path: 'apps/site/new.ts', created: true, added: 'one\ntwo', removed: '' },
      { path: 'apps/site/old.ts', created: false, added: 'after', removed: 'before', moveTo: 'apps/site/moved.ts' },
      { path: 'apps/site/gone.ts', created: false, added: '', removed: '', deleted: true },
    ]);
  });

  it('gives only the named file when the adapter asks about one', () => {
    const input = { command: PATCH, codex_apply_patch_paths: ['apps/site/new.ts'], file_path: 'apps/site/old.ts' };

    expect(changesOf('Edit', input).map(({ path }) => path)).toEqual(['apps/site/old.ts']);
  });
});
