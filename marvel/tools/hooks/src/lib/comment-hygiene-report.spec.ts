import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { classifyLines, metricsForAddedLines, scanCommentHygieneAdded } from './comment-hygiene';
import {
  buildReport,
  isAiAuthored,
  isoWeekKey,
  parseAddedLines,
  scoreFiles,
  type CommitMeta,
  type Metrics,
} from './comment-hygiene-report';

describe('classifyLines', () => {
  it('classifies slash-family comments, code, blanks, and fences', () => {
    const src = ['// a comment', 'const x = 1;', '', '/* block', ' still block */', 'foo();'].join(
      '\n',
    );
    expect(classifyLines(src, 'a.ts')).toEqual([
      'comment',
      'code',
      'blank',
      'comment',
      'comment',
      'code',
    ]);
  });

  it('exempts a fenced sample inside a docstring, then resumes as code', () => {
    const src = [
      '"""doc',
      'body',
      '```',
      'for now inside a sample',
      '```',
      '"""',
      'x = 1',
      '# note',
    ].join('\n');
    expect(classifyLines(src, 'a.py')).toEqual([
      'comment',
      'comment',
      'fence',
      'fence',
      'fence',
      'comment',
      'code',
      'comment',
    ]);
  });

  it('treats an assigned triple-quoted string as code, not a docstring', () => {
    const src = ['sql = """', 'SELECT 1', 'FROM t', '"""', 'x = 2'].join('\n');
    expect(classifyLines(src, 'a.py')).toEqual(['code', 'code', 'code', 'code', 'code']);
  });

  it('recognises a fence written inside a // line comment', () => {
    const src = ['// example:', '// ```ts', '// for now, skip the retry', '// ```', 'const x = 1;'].join(
      '\n',
    );
    expect(classifyLines(src, 'a.ts')).toEqual(['comment', 'fence', 'fence', 'fence', 'code']);
  });

  it('does not let a stray fence in code swallow the rest of the file', () => {
    const src = ['const x = 1;', 'const y = "```";', 'const z = 2;', 'const w = 3;'].join('\n');
    expect(classifyLines(src, 'a.ts').every((k) => k === 'code')).toBe(true);
  });

  it('does not open a string on a triple-quote inside a normal string', () => {
    const src = ["s = \"has ''' inside\"", '# a real comment', 'x = 1'].join('\n');
    expect(classifyLines(src, 'a.py')).toEqual(['code', 'comment', 'code']);
  });

  it('keeps a // line-comment fence open across a blank line', () => {
    const src = ['// ```ts', '// for now', '', '// ```', 'const x = 1;'].join('\n');
    expect(classifyLines(src, 'a.ts')).toEqual(['fence', 'fence', 'blank', 'fence', 'code']);
  });
});

describe('metricsForAddedLines', () => {
  const src = [
    'const a = 1;', // 1 code
    '// short', // 2 comment
    '// references INTERNAL_NOTES.md here', // 3 claudism
    `// ${'x'.repeat(130)}`, // 4 long comment
    '// arrow → here', // 5 arrow
    'const b = 2;', // 6 code
  ].join('\n');

  it('counts only the added lines, classified with the shared rules', () => {
    const m = metricsForAddedLines('a.ts', src, [1, 2, 3, 4, 5, 6]);
    expect(m).toEqual({
      codeLines: 2,
      commentLines: 4,
      longComments: 1,
      claudismHits: 1,
      arrowHits: 1,
    } satisfies Metrics);
  });

  it('ignores lines outside the added set', () => {
    const m = metricsForAddedLines('a.ts', src, [1, 6]);
    expect(m.codeLines).toBe(2);
    expect(m.commentLines).toBe(0);
  });

  it('is empty for non-source and generated files', () => {
    expect(metricsForAddedLines('a.txt', src, [1, 2])).toEqual({
      codeLines: 0,
      commentLines: 0,
      longComments: 0,
      claudismHits: 0,
      arrowHits: 0,
    });
    expect(metricsForAddedLines('a.ts', '// @generated\n' + src, [2, 3])).toEqual({
      codeLines: 0,
      commentLines: 0,
      longComments: 0,
      claudismHits: 0,
      arrowHits: 0,
    });
  });
});

describe('parseAddedLines', () => {
  it('reads added-line ranges from unified=0 hunk headers, skipping deletions', () => {
    const show = [
      'diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      '@@ -0,0 +1,2 @@',
      '+line one',
      '+line two',
      '@@ -10 +12 @@',
      '+changed line',
      'diff --git a/old.ts b/dev/null',
      '--- a/old.ts',
      '+++ /dev/null',
      '@@ -1,3 +0,0 @@',
    ].join('\n');
    const map = parseAddedLines(show);
    expect(map.get('src/x.ts')).toEqual([1, 2, 12]);
    expect(map.has('/dev/null')).toBe(false);
    expect(map.size).toBe(1);
  });
});

describe('isoWeekKey', () => {
  it('derives a stable ISO week from the commit date', () => {
    expect(isoWeekKey('2026-08-18T10:00:00Z')).toBe('2026-W34');
    expect(isoWeekKey('2026-01-01T00:00:00Z')).toBe('2026-W01');
    expect(isoWeekKey('not-a-date')).toBe('unknown');
  });
});

describe('isAiAuthored', () => {
  it('matches a Claude co-author trailer, not a human co-author', () => {
    expect(isAiAuthored('subject\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')).toBe(
      true,
    );
    expect(isAiAuthored('subject\n\nCo-authored-by: claude <x>')).toBe(true);
    expect(isAiAuthored('subject\n\nCo-Authored-By: Jane Dev <jane@x.com>')).toBe(false);
    expect(isAiAuthored('just a subject')).toBe(false);
  });
});

describe('buildReport', () => {
  const meta = (sha: string, isoDate: string, author: string, ai: boolean): CommitMeta => ({
    sha,
    isoDate,
    author,
    aiAuthored: ai,
  });
  const M = (code: number, comment: number): Metrics => ({
    codeLines: code,
    commentLines: comment,
    longComments: 0,
    claudismHits: 0,
    arrowHits: 0,
  });

  const rows = [
    {
      commit: meta('a', '2026-08-10T00:00:00Z', 'claude', true),
      files: [{ path: 'x.ts', metrics: M(10, 6) }],
    },
    {
      commit: meta('b', '2026-08-11T00:00:00Z', 'claude', true),
      files: [{ path: 'y.ts', metrics: M(30, 6) }],
    },
    {
      commit: meta('c', '2026-08-18T00:00:00Z', 'jane', false),
      files: [{ path: 'z.ts', metrics: M(10, 1) }],
    },
  ];

  it('buckets AI-authored commits by week and computes ratio', () => {
    const r = buildReport(rows, {
      range: 'x..y',
      aiOnly: true,
      bucketBy: 'week',
      generatedAt: '2026-08-18T00:00:00Z',
    });
    // Both AI commits fall in the same ISO week; the human commit is filtered out.
    expect(Object.keys(r.buckets)).toEqual(['2026-W33']);
    const b = r.buckets['2026-W33'];
    expect(b.commits).toBe(2);
    expect(b.codeLines).toBe(40);
    expect(b.commentLines).toBe(12);
    expect(b.ratio).toBeCloseTo(0.3, 5);
    expect(r.totals.commits).toBe(2);
    expect(r.totals.ratio).toBeCloseTo(0.3, 5);
  });

  it('includes human commits under --all and can bucket by author', () => {
    const r = buildReport(rows, {
      range: 'x..y',
      aiOnly: false,
      bucketBy: 'author',
      generatedAt: '2026-08-18T00:00:00Z',
    });
    expect(Object.keys(r.buckets).sort()).toEqual(['claude', 'jane']);
    expect(r.buckets['claude'].commits).toBe(2);
    expect(r.buckets['jane'].commits).toBe(1);
    expect(r.totals.commits).toBe(3);
  });
});

describe('scanCommentHygieneAdded', () => {
  // A file whose line 2 carries a pre-existing Claudism — the positive control:
  // scanning it (whole-file or with line 2 in the added set) DOES emit, so the
  // []-expecting tests below fail if scoping or the kill switch ever breaks.
  const dense = [
    '// pre-existing narration one',
    '// for now, pre-existing hack', // <- flaggable Claudism (line 2)
    '// pre-existing narration three',
    'const a = 1;',
    'const b = 2;',
    'const c = 3;',
    'const d = 4;', // <- the only added line (line 7)
  ].join('\n');

  it('flags only added lines, never pre-existing comments', () => {
    // Positive control: line 2's Claudism IS flaggable when it's in the added set.
    expect(scanCommentHygieneAdded('a.ts', dense, [2]).some((f) => f.kind === 'phrase')).toBe(true);
    // But editing only the code on line 7 leaves line 2 out of the added set, so
    // nothing about the pre-existing narration fires.
    expect(scanCommentHygieneAdded('a.ts', dense, [7])).toEqual([]);
  });

  it('reports file-accurate line numbers for an added Claudism', () => {
    const content = ['const a = 1;', '// for now, hack', 'const b = 2;'].join('\n');
    const findings = scanCommentHygieneAdded('a.ts', content, [2]);
    expect(findings.some((f) => f.kind === 'phrase' && f.line === 2)).toBe(true);
  });

  it('returns [] when disabled via MARVEL_COMMENT_HYGIENE (kill switch)', () => {
    const allLines = [1, 2, 3, 4, 5, 6, 7];
    // Positive control: enabled, this fixture emits the line-2 Claudism.
    expect(scanCommentHygieneAdded('a.ts', dense, allLines).length).toBeGreaterThan(0);
    process.env.MARVEL_COMMENT_HYGIENE = '0';
    try {
      expect(scanCommentHygieneAdded('a.ts', dense, allLines)).toEqual([]);
    } finally {
      delete process.env.MARVEL_COMMENT_HYGIENE;
    }
  });

  it('returns [] for an empty added set', () => {
    expect(scanCommentHygieneAdded('a.ts', dense, [])).toEqual([]);
  });
});

describe('scoreFiles', () => {
  it('aggregates whole-file metrics over candidate files, skipping non-source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chy-score-'));
    try {
      writeFileSync(join(dir, 'a.ts'), ['// for now, hack', 'const x = 1;', 'const y = 2;'].join('\n'));
      writeFileSync(join(dir, 'notes.txt'), 'prose // for now not scored');
      const s = scoreFiles([dir]);
      expect(s.files).toBe(1); // only a.ts
      expect(s.codeLines).toBe(2);
      expect(s.commentLines).toBe(1);
      expect(s.claudismHits).toBe(1);
      expect(s.ratio).toBeCloseTo(0.5, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scores zero for a missing path', () => {
    expect(scoreFiles([join(tmpdir(), 'chy-does-not-exist-xyz')])).toMatchObject({
      files: 0,
      codeLines: 0,
      ratio: 0,
    });
  });
});
