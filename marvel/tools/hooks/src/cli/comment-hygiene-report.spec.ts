import { parseArgs } from './comment-hygiene-report';

describe('comment-hygiene-report parseArgs', () => {
  it('defaults to the AI-only weekly git-history report', () => {
    expect(parseArgs([])).toEqual({
      range: 'HEAD~500..HEAD',
      aiOnly: true,
      bucketBy: 'week',
      outDir: 'marvel/reinforcement/comment-hygiene',
      paths: null,
    });
  });

  it('takes a positional revision range', () => {
    expect(parseArgs(['origin/main~120..origin/main']).range).toBe('origin/main~120..origin/main');
  });

  it.each(['--since=2026-06-01', '--after=2026-06-01', '--max-count=50'])(
    'accepts %s as the range instead of swallowing it as unknown',
    (flag) => {
      const parsed = parseArgs([flag]);
      expect(parsed.range).toBe(flag);
    },
  );

  it('keeps the last of multiple range/date args (documented single-slot behavior)', () => {
    expect(parseArgs(['--since=2026-01-01', '--until=2026-06-01']).range).toBe('--until=2026-06-01');
  });

  it('honors --all, --by-author, and --no-write', () => {
    const parsed = parseArgs(['--all', '--by-author', '--no-write']);
    expect(parsed.aiOnly).toBe(false);
    expect(parsed.bucketBy).toBe('author');
    expect(parsed.outDir).toBeNull();
  });

  it('reads the directory after --out', () => {
    expect(parseArgs(['--out', '/tmp/reports']).outDir).toBe('/tmp/reports');
  });

  it('collects positional args as paths once --paths is seen', () => {
    const parsed = parseArgs(['--paths', 'a.ts', 'b.ts']);
    expect(parsed.paths).toEqual(['a.ts', 'b.ts']);
  });

  it('leaves paths null when --paths is absent', () => {
    expect(parseArgs(['x.ts']).paths).toBeNull();
  });
});
