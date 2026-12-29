import {
  scanCommentHygieneAdded,
  formatCommentHygieneFindings,
  isCommentHygieneCandidate,
  isCommentHygieneEnabled,
  type CommentHygieneFinding,
} from './comment-hygiene';

const FLAG = 'MARVEL_COMMENT_HYGIENE';

// The hook only ever calls scanCommentHygieneAdded (added-line scan). Drive the
// classifier tests through it over every line, so they exercise the production
// entry point rather than a whole-file convenience wrapper that nothing calls.
const scan = (filePath: string, content: string): CommentHygieneFinding[] =>
  scanCommentHygieneAdded(filePath, content, everyLine(content));

function everyLine(content: string): Set<number> {
  if (typeof content !== 'string') return new Set();
  return new Set(Array.from({ length: content.split('\n').length }, (_, i) => i + 1));
}

describe('scanCommentHygiene classifier (via scanCommentHygieneAdded)', () => {
  const originalFlag = process.env[FLAG];

  afterEach(() => {
    if (originalFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = originalFlag;
  });

  it('(a) flags a file over the comment/code ratio with a single ratio finding', () => {
    const code = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const comments = Array.from({ length: 12 }, (_, i) => `// note ${i}`).join('\n');
    const content = `${comments}\n${code}\n`;

    const findings = scan('/repo/src/foo.ts', content);

    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe('ratio');
    expect(findings[0].message).toContain('0.60');
    expect(findings[0].message).toContain('threshold 0.50');
  });

  it('does not flag ratio when comments stay at or below threshold', () => {
    const code = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const comments = Array.from({ length: 8 }, (_, i) => `// note ${i}`).join('\n');
    const content = `${comments}\n${code}\n`;

    expect(scan('/repo/src/foo.ts', content)).toEqual([]);
  });

  it('(b) flags an over-long comment line', () => {
    const longComment = `// ${'x'.repeat(140)}`;
    const content = `${longComment}\nconst a = 1;\n`;

    const findings = scan('/repo/src/foo.ts', content);

    expect(findings.some((f) => f.kind === 'length')).toBe(true);
    const length = findings.find((f) => f.kind === 'length') as CommentHygieneFinding;
    expect(length.line).toBe(1);
    expect(length.message).toContain('max 120');
  });

  it('(c) flags a Claudism phrase in a comment', () => {
    const content = ['// for now we skip this branch', 'const a = 1;'].join('\n');

    const findings = scan('/repo/src/foo.ts', content);

    expect(findings.some((f) => f.kind === 'phrase')).toBe(true);
    expect(findings.find((f) => f.kind === 'phrase')?.message).toContain('for now');
  });

  it('flags a scratch-notes doc reference (case-insensitive substring)', () => {
    const content = ['// see DESIGN_NOTES.md for the rationale', 'const a = 1;'].join('\n');

    const findings = scan('/repo/src/foo.ts', content);

    expect(findings.some((f) => f.kind === 'phrase' && f.message.includes('_NOTES.md'))).toBe(true);
  });

  it('flags a unicode arrow glyph used in a comment', () => {
    const content = ['// input → output', 'const a = 1;'].join('\n');

    const findings = scan('/repo/src/foo.ts', content);

    expect(findings.some((f) => f.kind === 'phrase' && f.message.includes('unicode arrow'))).toBe(
      true,
    );
  });

  it('(d) returns no findings for a clean file', () => {
    const content = [
      'const a = 1;',
      '// WHY: guard against re-entrancy on the shared cursor',
      'function step() {',
      '  return a + 1;',
      '}',
    ].join('\n');

    expect(scan('/repo/src/foo.ts', content)).toEqual([]);
  });

  it('(e) exempts phrases inside a fenced code block', () => {
    const content = [
      '"""',
      'Example usage:',
      '```',
      '# for now do the thing',
      '```',
      '"""',
      'x = 1',
    ].join('\n');

    // The phrase sits inside the ``` fence, so it must not be flagged.
    expect(scan('/repo/src/thing.py', content)).toEqual([]);
  });

  it('(e) exempts fenced phrases inside a JSDoc block comment', () => {
    const content = [
      '/**',
      ' * Example:',
      ' * ```',
      ' * // for now this is fine',
      ' * ```',
      ' */',
      'const a = 1;',
    ].join('\n');

    expect(scan('/repo/src/foo.ts', content)).toEqual([]);
  });

  it('(e) exempts ANTLR-suffixed generated files', () => {
    const content = ['// for now do the thing', 'x = 1'].join('\n');

    expect(scan('/repo/gen/GrammarParser.py', content)).toEqual([]);
    expect(scan('/repo/gen/GrammarLexer.py', content)).toEqual([]);
    expect(isCommentHygieneCandidate('/repo/gen/GrammarVisitor.py')).toBe(false);
  });

  it('(e) exempts non-source extensions and lockfiles', () => {
    const content = '# for now this is fine\nkey: value\n';
    expect(scan('/repo/config.md', '`for now` prose')).toEqual([]);
    expect(scan('/repo/pnpm-lock.yaml', content)).toEqual([]);
    expect(isCommentHygieneCandidate('/repo/notes.txt')).toBe(false);
  });

  it('(e) exempts a tiny file from the ratio heuristic', () => {
    // 5 code + 5 short clean comments = ratio 1.0, but under the changed-region floor.
    const code = Array.from({ length: 5 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const comments = Array.from({ length: 5 }, (_, i) => `// note ${i}`).join('\n');

    expect(scan('/repo/src/tiny.ts', `${comments}\n${code}\n`)).toEqual([]);
  });

  it('(e) exempts files carrying a generated-content marker', () => {
    const content = ['// @generated by protoc', '// for now this is fine', 'const a = 1;'].join(
      '\n',
    );

    expect(scan('/repo/src/foo.ts', content)).toEqual([]);
  });

  it('(f) short-circuits to no findings when the feature flag is off', () => {
    const content = ['// for now we skip this branch', 'const a = 1;'].join('\n');

    for (const off of ['0', 'off', 'OFF', 'false', 'no']) {
      process.env[FLAG] = off;
      expect(isCommentHygieneEnabled()).toBe(false);
      expect(scan('/repo/src/foo.ts', content)).toEqual([]);
    }

    process.env[FLAG] = '1';
    expect(isCommentHygieneEnabled()).toBe(true);
    expect(scan('/repo/src/foo.ts', content).length).toBeGreaterThan(0);
  });

  it('(g) fails open on malformed input', () => {
    // @ts-expect-error malformed hook input must fail open
    expect(scan('/repo/src/foo.ts', null)).toEqual([]);
    // @ts-expect-error malformed hook input must fail open
    expect(scan('/repo/src/foo.ts', undefined)).toEqual([]);
    // @ts-expect-error malformed hook input must fail open
    expect(scan('/repo/src/foo.ts', 123)).toEqual([]);
    // @ts-expect-error malformed hook input must fail open
    expect(scan(undefined, '// for now\nconst a = 1;')).toEqual(
      [],
    );
  });

  it('is idempotent — repeated scans of the same content match', () => {
    const content = `// for now\n${'x'.repeat(0)}const a = 1;\n`;
    const first = scan('/repo/src/foo.ts', content);
    const second = scan('/repo/src/foo.ts', content);
    expect(second).toEqual(first);
  });
});

describe('scanCommentHygieneAdded — added-line scoping and caps', () => {
  it('flags a Claudism only on an added line, never on unchanged context', () => {
    const content = ['// for now, line 1', 'const a = 1;', '// for now, line 3'].join('\n');

    // Only line 3 is in the added set; line 1 carries the same phrase but is context.
    const findings = scanCommentHygieneAdded('/repo/src/foo.ts', content, new Set([3]));

    expect(findings.filter((f) => f.kind === 'phrase')).toHaveLength(1);
    expect(findings.find((f) => f.kind === 'phrase')?.line).toBe(3);
  });

  it('emits nothing when the added set is empty', () => {
    const content = ['// for now', 'const a = 1;'].join('\n');
    expect(scanCommentHygieneAdded('/repo/src/foo.ts', content, new Set())).toEqual([]);
  });

  it('counts the ratio over added code lines, not the whole file', () => {
    // 20 code lines exist, but only 4 are added — under the 8-line floor, so no ratio.
    const code = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const comments = Array.from({ length: 12 }, (_, i) => `// note ${i}`).join('\n');
    const content = `${comments}\n${code}\n`;
    const added = new Set([13, 14, 15, 16]); // four code lines only

    expect(scanCommentHygieneAdded('/repo/src/foo.ts', content, added)).toEqual([]);
  });

  it('caps length findings at five even when more added lines qualify', () => {
    const long = Array.from({ length: 8 }, () => `// ${'x'.repeat(140)}`).join('\n');
    const content = `${long}\nconst a = 1;\n`;
    const added = new Set([1, 2, 3, 4, 5, 6, 7, 8]);

    const findings = scanCommentHygieneAdded('/repo/src/foo.ts', content, added);

    expect(findings.filter((f) => f.kind === 'length')).toHaveLength(5);
  });
});

describe('formatCommentHygieneFindings', () => {
  it('renders a markdown block with file-level and line-level locators', () => {
    const findings: CommentHygieneFinding[] = [
      { kind: 'ratio', line: 0, message: 'comment/code ratio 0.70 (threshold 0.50); trim' },
      { kind: 'length', line: 42, message: 'comment line 137 chars (max 120); wrap or tighten' },
    ];

    const md = formatCommentHygieneFindings('foo.ts', findings);

    expect(md).toContain('## Comment hygiene (advisory)');
    expect(md).toContain('`foo.ts` — comment/code ratio 0.70');
    expect(md).toContain('`foo.ts:42` — comment line 137 chars');
    expect(md).toContain('Advisory only, never blocking');
  });
});
