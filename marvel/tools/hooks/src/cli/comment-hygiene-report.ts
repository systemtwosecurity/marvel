#!/usr/bin/env tsx
/**
 * CLI for the deterministic comment-hygiene backtest.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/cli/comment-hygiene-report.ts [range] [flags]
 *
 * range     git revision range (default: HEAD~500..HEAD)
 * --all       include non-AI commits (default: AI-authored only)
 * --by-author bucket by author instead of ISO week
 * --out <dir> where to write the retained JSON report
 *             (default: marvel/reinforcement/comment-hygiene)
 * --no-write  print the table only, don't persist JSON
 * --paths <f...> score the given files/dirs directly, no git walk
 *
 * No LLM. The JSON reports are retained so trends can be compared across runs.
 */

import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { runReport, scoreFiles, type HygieneReport } from '../lib/comment-hygiene-report';

function repoRoot(): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim();
}

export interface ReportArgs {
  range: string;
  aiOnly: boolean;
  bucketBy: 'week' | 'author';
  outDir: string | null;
  paths: string[] | null;
}

export function parseArgs(argv: string[]): ReportArgs {
  let range = 'HEAD~500..HEAD';
  let aiOnly = true;
  let bucketBy: 'week' | 'author' = 'week';
  let outDir: string | null = 'marvel/reinforcement/comment-hygiene';
  let paths: string[] | null = null; // non-null => score files instead of git history
  const dateFilter = /^--(since|after|until|before|max-count)=/;
  const unknown: string[] = [];
  // `range` is a single slot passed as one `git log` arg, so a second range- or
  // date-setting token overwrites the first. Supporting several at once (e.g.
  // --since + --until) needs range to become a token list threaded through
  // listCommits. Warn instead of silently dropping one and misreporting the
  // run's scope.
  const rangeSources: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--paths') paths = paths ?? [];
    else if (a === '--all') aiOnly = false;
    else if (a === '--by-author') bucketBy = 'author';
    else if (a === '--no-write') outDir = null;
    else if (a === '--out') outDir = argv[++i] ?? outDir;
    else if (dateFilter.test(a)) {
      range = a; // git log accepts --since=… in place of a range
      rangeSources.push(a);
    } else if (!a.startsWith('-')) {
      if (paths) paths.push(a);
      else {
        range = a;
        rangeSources.push(a);
      }
    } else unknown.push(a);
  }
  if (unknown.length > 0) {
    process.stderr.write(`comment-hygiene-report: ignoring unknown flag(s): ${unknown.join(' ')}\n`);
  }
  if (rangeSources.length > 1) {
    process.stderr.write(
      `comment-hygiene-report: multiple range/date args given; only the last (${range}) applies — ` +
        `dropped ${rangeSources.slice(0, -1).join(' ')}\n`,
    );
  }
  return { range, aiOnly, bucketBy, outDir, paths };
}

function renderTable(report: HygieneReport): string {
  const keys = Object.keys(report.buckets).sort();
  const rows = keys.map((k) => {
    const b = report.buckets[k];
    return [
      k.padEnd(14),
      String(b.commits).padStart(4),
      String(b.codeLines).padStart(6),
      String(b.commentLines).padStart(7),
      b.ratio.toFixed(3).padStart(6),
      String(b.claudismHits).padStart(5),
      String(b.arrowHits).padStart(4),
      String(b.longComments).padStart(5),
    ].join('  ');
  });
  const header = [
    'bucket'.padEnd(14),
    'cmts'.padStart(4),
    'code'.padStart(6),
    'comment'.padStart(7),
    'ratio'.padStart(6),
    'claud'.padStart(5),
    'arrw'.padStart(4),
    'long'.padStart(5),
  ].join('  ');
  const t = report.totals;
  const totalRow = [
    'TOTAL'.padEnd(14),
    String(t.commits).padStart(4),
    String(t.codeLines).padStart(6),
    String(t.commentLines).padStart(7),
    t.ratio.toFixed(3).padStart(6),
    String(t.claudismHits).padStart(5),
    String(t.arrowHits).padStart(4),
    String(t.longComments).padStart(5),
  ].join('  ');
  return [
    `comment-hygiene backtest — range=${report.range} aiOnly=${report.aiOnly} by=${report.bucketBy}`,
    header,
    ...rows,
    '-'.repeat(header.length),
    totalRow,
  ].join('\n');
}

function main(): void {
  const { range, aiOnly, bucketBy, outDir, paths } = parseArgs(process.argv.slice(2));

  // --paths: score produced files directly, no git walk — so
  // resolve the repo root only AFTER this branch, or the git-free scorer would
  // hard-fail outside a git repo (the point of --paths is to score arbitrary
  // session output that may live anywhere).
  if (paths) {
    if (paths.length === 0) {
      process.stderr.write('comment-hygiene-report --paths needs at least one file or directory\n');
      process.exit(2);
    }
    const s = scoreFiles(paths);
    process.stdout.write(
      `files ${s.files}  code ${s.codeLines}  comment ${s.commentLines}  ` +
        `ratio ${s.ratio.toFixed(3)}  claudisms ${s.claudismHits}  arrows ${s.arrowHits}  ` +
        `long ${s.longComments}\n`,
    );
    return;
  }

  const root = repoRoot();

  const generatedAt = new Date().toISOString();
  const report = runReport(root, { range, aiOnly, bucketBy, generatedAt });

  process.stdout.write(renderTable(report) + '\n');

  if (outDir) {
    const dir = path.isAbsolute(outDir) ? outDir : path.join(root, outDir);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `report-${generatedAt.replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(`\nretained: ${path.relative(root, file)}\n`);
  }
}

if (require.main === module) main();
