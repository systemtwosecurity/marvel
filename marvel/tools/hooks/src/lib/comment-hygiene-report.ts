/**
 * Deterministic comment-hygiene backtest.
 *
 * Walks git history and measures, per commit, the comment/code shape of the
 * lines that commit ADDED to source files — reusing the same classifier the
 * advisory hook uses (`metricsForAddedLines`). No LLM: the whole pipeline is a
 * pure function of the diffs, so a trend can be computed retroactively and a
 * before/after read off the buckets.
 *
 * Honest limits, stated rather than hidden:
 * - It measures added lines, not "comments a human would object to"; the ratio
 *   and Claudism/arrow counts are proxies, useful in aggregate, noisy per file.
 * - `aiOnly` filters to commits carrying a `Co-Authored-By: Claude` trailer;
 *   squashed or trailer-less AI commits are invisible to it. The report does not
 *   yet surface the excluded count, so treat an AI-only run as a lower bound.
 */

import { execFileSync } from 'child_process';
import { readFileSync, readdirSync, statSync, type Stats } from 'fs';
import { join } from 'path';
import {
  isCommentHygieneCandidate,
  metricsForAddedLines,
  METRIC_KEYS,
  type CommentHygieneMetrics,
} from './comment-hygiene';

export interface CommitMeta {
  sha: string;
  /** Commit author date, ISO-8601. */
  isoDate: string;
  author: string;
  /** Carries a `Co-Authored-By: …claude…` trailer. */
  aiAuthored: boolean;
}

/** The counter set is owned by comment-hygiene.ts; adding one there flows through here. */
export type Metrics = CommentHygieneMetrics;

export interface Bucket extends Metrics {
  commits: number;
  fileChanges: number;
  /** commentLines / codeLines, 0 when no code added. */
  ratio: number;
}

export interface HygieneReport {
  generatedAt: string;
  range: string;
  aiOnly: boolean;
  bucketBy: 'week' | 'author';
  buckets: Record<string, Bucket>;
  totals: Bucket;
}

function zeroBucket(): Bucket {
  const b = { commits: 0, fileChanges: 0, ratio: 0 } as Bucket;
  for (const k of METRIC_KEYS) b[k] = 0;
  return b;
}

function ratioOf(m: Metrics): number {
  return m.codeLines > 0 ? m.commentLines / m.codeLines : 0;
}

/**
 * ISO-week key ("2026-W33") for an ISO-8601 timestamp. Deterministic: derived
 * from the commit's own date, never the wall clock.
 */
export function isoWeekKey(isoDate: string): string {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  // ISO week: Thursday of the current week decides the year.
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * Parse the added-line numbers per file from `git show --unified=0` output. The
 * `@@ -a,b +c,d @@` hunk header names the new-file range [c, c+d); with zero
 * context that range is exactly the added lines, so the '+' bodies are not
 * needed. Deletions (`+++ /dev/null`) are skipped.
 */
export function parseAddedLines(showOutput: string): Map<string, number[]> {
  const byFile = new Map<string, number[]>();
  let current: string | null = null;
  for (const line of showOutput.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      current = target === '/dev/null' ? null : target.replace(/^b\//, '');
      continue;
    }
    if (current && line.startsWith('@@')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count <= 0) continue;
      const arr = byFile.get(current) ?? [];
      for (let n = start; n < start + count; n++) arr.push(n);
      byFile.set(current, arr);
    }
  }
  return byFile;
}

/**
 * Fold per-commit, per-file metrics into buckets. Pure — the git layer feeds it,
 * and tests feed it synthetic rows.
 */
export function buildReport(
  rows: Array<{ commit: CommitMeta; files: Array<{ path: string; metrics: Metrics }> }>,
  opts: { range: string; aiOnly: boolean; bucketBy: 'week' | 'author'; generatedAt: string },
): HygieneReport {
  const buckets: Record<string, Bucket> = {};
  const totals = zeroBucket();

  for (const { commit, files } of rows) {
    if (opts.aiOnly && !commit.aiAuthored) continue;
    const key = opts.bucketBy === 'author' ? commit.author : isoWeekKey(commit.isoDate);
    const b = buckets[key] ?? zeroBucket();
    b.commits += 1;
    totals.commits += 1;
    for (const f of files) {
      for (const k of METRIC_KEYS) {
        b[k] += f.metrics[k];
        totals[k] += f.metrics[k];
      }
      b.fileChanges += 1;
      totals.fileChanges += 1;
    }
    b.ratio = ratioOf(b);
    buckets[key] = b;
  }
  totals.ratio = ratioOf(totals);

  return {
    generatedAt: opts.generatedAt,
    range: opts.range,
    aiOnly: opts.aiOnly,
    bucketBy: opts.bucketBy,
    buckets,
    totals,
  };
}

// ---------------------------------------------------------------------------
// git layer (thin, side-effecting) — kept out of the pure functions above
// ---------------------------------------------------------------------------

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });
}

/** Detect an AI Co-Authored-By trailer without matching human co-authors. */
export function isAiAuthored(commitBody: string): boolean {
  return /^co-authored-by:.*\bclaude\b/im.test(commitBody);
}

export function listCommits(range: string, cwd: string): CommitMeta[] {
  // NUL between commits, unit-separator between fields; %B is the raw message.
  const out = git(['log', range, '--no-merges', '-z', '--format=%H%x1f%aI%x1f%an%x1f%B'], cwd);
  const commits: CommitMeta[] = [];
  for (const record of out.split('\0')) {
    if (!record.trim()) continue;
    const [sha, isoDate, author, body = ''] = record.split('\x1f');
    if (!sha) continue;
    commits.push({ sha, isoDate, author, aiAuthored: isAiAuthored(body) });
  }
  return commits;
}

function commitFileMetrics(sha: string, cwd: string): Array<{ path: string; metrics: Metrics }> {
  const show = git(['show', sha, '--no-color', '--unified=0', '--format='], cwd);
  const added = parseAddedLines(show);
  const files: Array<{ path: string; metrics: Metrics }> = [];
  for (const [filePath, lines] of added) {
    if (!isCommentHygieneCandidate(filePath)) continue;
    let postImage: string;
    try {
      postImage = git(['show', `${sha}:${filePath}`], cwd);
    } catch {
      continue; // file absent at that rev (rename edge) — skip
    }
    const metrics = metricsForAddedLines(filePath, postImage, lines);
    if (metrics.codeLines + metrics.commentLines > 0) files.push({ path: filePath, metrics });
  }
  return files;
}

/**
 * Run the backtest over `range` (e.g. `origin/main~500..origin/main` or
 * `--since=2026-06-01`). `generatedAt` is injected so the caller owns the clock
 * and the function stays deterministic for a fixed history.
 */
export function runReport(
  cwd: string,
  opts: { range: string; aiOnly: boolean; bucketBy: 'week' | 'author'; generatedAt: string },
): HygieneReport {
  const commits = listCommits(opts.range, cwd);
  const rows = commits.map((commit) => ({ commit, files: commitFileMetrics(commit.sha, cwd) }));
  return buildReport(rows, opts);
}

export interface FileScore extends Metrics {
  files: number;
  ratio: number;
}

function walkSourceFiles(p: string): string[] {
  let st: Stats;
  try {
    st = statSync(p);
  } catch {
    return [];
  }
  if (st.isFile()) return [p];
  if (!st.isDirectory()) return [];
  return readdirSync(p).flatMap((n) =>
    n === 'node_modules' || n.startsWith('.') ? [] : walkSourceFiles(join(p, n)),
  );
}

/**
 * Score the whole-file comment/code shape over the given files/dirs (no git) —
 * a deterministic judge for an A/B comparison: score the files a session produced
 * under each condition and compare.
 */
export function scoreFiles(roots: string[]): FileScore {
  const score = { files: 0, ratio: 0 } as FileScore;
  for (const k of METRIC_KEYS) score[k] = 0;
  for (const root of roots) {
    for (const f of walkSourceFiles(root)) {
      if (!isCommentHygieneCandidate(f)) continue;
      let content: string;
      try {
        content = readFileSync(f, 'utf-8');
      } catch {
        continue;
      }
      const lineCount = content.split('\n').length;
      const all: number[] = [];
      for (let i = 1; i <= lineCount; i++) all.push(i);
      const m = metricsForAddedLines(f, content, all);
      if (m.codeLines + m.commentLines === 0) continue;
      score.files += 1;
      for (const k of METRIC_KEYS) score[k] += m[k];
    }
  }
  score.ratio = score.codeLines > 0 ? score.commentLines / score.codeLines : 0;
  return score;
}
