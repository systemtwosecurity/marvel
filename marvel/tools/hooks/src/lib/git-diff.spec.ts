import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { changedLineNumbers, parseHunkAddedLines } from './git-diff';

describe('parseHunkAddedLines', () => {
  it('reads a single added line from a one-line hunk (implicit count)', () => {
    const diff = ['@@ -1 +2 @@', '+// added'].join('\n');
    expect([...parseHunkAddedLines(diff)]).toEqual([2]);
  });

  it('expands a multi-line hunk to every added line', () => {
    const diff = ['@@ -0,0 +3,3 @@', '+a', '+b', '+c'].join('\n');
    expect([...parseHunkAddedLines(diff)]).toEqual([3, 4, 5]);
  });

  it('unions the added lines across multiple hunks', () => {
    const diff = ['@@ -1 +1 @@', '+x', '@@ -10,0 +11,2 @@', '+y', '+z'].join('\n');
    expect([...parseHunkAddedLines(diff)]).toEqual([1, 11, 12]);
  });

  it('ignores a pure-deletion hunk (+c,0)', () => {
    const diff = ['@@ -5,2 +4,0 @@', '-gone', '-gone2'].join('\n');
    expect([...parseHunkAddedLines(diff)]).toEqual([]);
  });

  it('returns empty for output with no hunk headers', () => {
    expect([...parseHunkAddedLines('diff --git a/x b/x\nindex 000..111\n')]).toEqual([]);
  });
});

describe('changedLineNumbers', () => {
  let dir: string;
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-gitdiff-'));
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports only the lines an edit changed against HEAD', async () => {
    const file = path.join(dir, 'a.go');
    fs.writeFileSync(file, 'package a\nvar x = 1\n');
    git(['add', 'a.go']);
    git(['commit', '-qm', 'baseline']);
    fs.writeFileSync(file, 'package a\n// note\nvar x = 1\n');
    expect([...(await changedLineNumbers(file, dir))]).toEqual([2]);
  });

  it('counts every line of a new (untracked) file when HEAD exists', async () => {
    fs.writeFileSync(path.join(dir, 'base.go'), 'package a\n');
    git(['add', 'base.go']);
    git(['commit', '-qm', 'baseline']);
    const file = path.join(dir, 'new.go');
    fs.writeFileSync(file, 'package a\n// note\n');
    expect([...(await changedLineNumbers(file, dir))]).toEqual([1, 2, 3]);
  });

  it('reports nothing for a file identical to HEAD', async () => {
    const file = path.join(dir, 'same.go');
    fs.writeFileSync(file, 'package a\n');
    git(['add', 'same.go']);
    git(['commit', '-qm', 'baseline']);
    expect([...(await changedLineNumbers(file, dir))]).toEqual([]);
  });

  it('fails safe to empty when git diff throws (unborn HEAD / not a repo)', async () => {
    // No commits yet: `git diff HEAD` errors. Fail safe to no advisory rather
    // than scoring the whole file (which nagged pre-existing comments).
    const file = path.join(dir, 'first.go');
    fs.writeFileSync(file, 'package a\n// note\n');
    expect([...(await changedLineNumbers(file, dir))]).toEqual([]);
  });

  it('stays correct when the user has color.ui = always configured', async () => {
    // A colored diff would wrap the `@@` headers in ANSI escapes and the parse
    // would silently match nothing; the helper must isolate itself from it.
    git(['config', 'color.ui', 'always']);
    const file = path.join(dir, 'colored.go');
    fs.writeFileSync(file, 'package a\nvar x = 1\n');
    git(['add', 'colored.go']);
    git(['commit', '-qm', 'baseline']);
    fs.writeFileSync(file, 'package a\n// note\nvar x = 1\n');
    expect([...(await changedLineNumbers(file, dir))]).toEqual([2]);
  });
});
