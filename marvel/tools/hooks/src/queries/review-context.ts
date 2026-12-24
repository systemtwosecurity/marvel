/**
 * Review Context Generator
 *
 * Pre-computes all context needed for /marvel-review command:
 * - Base branch detection (supports stacked PRs)
 * - Changed files list
 * - Matched MARVEL packs with guardrails + lessons
 * - Matched skills (file-pattern based)
 * - Matched CI review context files
 * - The reviewer roster, from the review agents' own frontmatter
 *
 * Called via: pnpm exec tsx marvel/tools/hooks/src/cli.ts review-context
 *   [<git-range> | --range <git-range> | --base <ref> | --staged | --delta <sha> | --verify PR <n>] [--deep]
 * Output: structured markdown the review skill reads as its first step
 */

import { execFileSync, execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { loadAllPacks, calculatePackRelevance, sortLessonsByRelevance, findProjectRoot, type LoadedPack } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import { matchGlob } from '../lib/relevance';
import { repoConfig, type PatternRule } from '../repo/config';
import {
  loadReviewRoster,
  selectReviewers,
  type ChangedFile,
  type ReviewerSelection,
} from '../lib/review-roster';

// ============================================================================
// Types
// ============================================================================

type ReviewMode =
  | { type: 'default' }
  | { type: 'staged' }
  | { type: 'base'; base: string }
  | { type: 'range'; range: string }
  | { type: 'verify'; prNumber?: number };

interface MatchedPack {
  pack: LoadedPack;
  score: number;
  reasons: string[];
  guardrailsContent: string;
  topLessons: Lesson[];
}

interface ReviewContext {
  baseBranch: string;
  changedFiles: string[];
  matchedPacks: MatchedPack[];
  matchedSkills: string[];
  ciContextFiles: string[];
  externalDocs: string[];
  reviewers: ReviewerSelection;
}

// ============================================================================
// Core Logic
// ============================================================================

const GIT_STATUS: Record<string, string> = { A: 'added', D: 'removed', R: 'renamed' };

/**
 * The flags the review skill passes on. One of them chooses the diff; `--deep` changes how the
 * findings are verified and leaves the context alone, so it is accepted beside any of them.
 */
function parseMode(args: string[]): ReviewMode {
  const rest = args.filter((arg) => arg !== '--deep');
  if (rest.length === 0) return { type: 'default' };

  const [flag, value] = rest;
  if (flag === '--verify') {
    const pr = rest.slice(1).find((arg) => /^\d+$/.test(arg));
    return { type: 'verify', ...(pr ? { prNumber: parseInt(pr, 10) } : {}) };
  }
  if (rest.length === 1 && flag === '--staged') return { type: 'staged' };
  // One dash too: git reads `-O<file>` as an option.
  if (rest.length === 1 && !flag.startsWith('-')) return { type: 'range', range: flag };
  if (rest.length === 2 && !value.startsWith('-')) {
    if (flag === '--base') return { type: 'base', base: value };
    if (flag === '--range') return { type: 'range', range: value };
    if (flag === '--delta') return { type: 'range', range: `${value}..HEAD` };
  }

  throw new Error(`Unknown review-context argument: ${rest.find((arg) => arg.startsWith('-')) ?? rest[1]}`);
}

function detectBaseBranch(): string {
  try {
    const base = execSync('gh pr view --json baseRefName --jq ".baseRefName"', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return base || repoConfig().baseBranch;
  } catch {
    return repoConfig().baseBranch;
  }
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function parseNameStatus(output: string): ChangedFile[] {
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [code = '', ...paths] = line.split('\t');
      return { filename: paths[paths.length - 1] ?? '', status: GIT_STATUS[code[0] ?? ''] ?? 'modified' };
    })
    .filter((file) => file.filename !== '');
}

/**
 * The default diff is everything the branch adds to its base, committed or not: the review stage
 * runs before the commit stage, when the change is still in the working tree.
 */
function getChangedFiles(mode: ReviewMode, baseBranch: string): ChangedFile[] {
  try {
    switch (mode.type) {
      case 'staged':
        return parseNameStatus(git(['diff', '--cached', '--name-status']));
      case 'range':
        return parseNameStatus(git(['diff', mode.range, '--name-status']));
      case 'base':
        return parseNameStatus(git(['diff', `${mode.base}...HEAD`, '--name-status']));
      default: {
        const mergeBase = git(['merge-base', `origin/${baseBranch}`, 'HEAD']);
        const tracked = parseNameStatus(git(['diff', mergeBase, '--name-status']));
        const untracked = git(['ls-files', '--others', '--exclude-standard'])
          .split('\n')
          .filter(Boolean)
          .map((filename) => ({ filename, status: 'added' }));
        return [...tracked, ...untracked];
      }
    }
  } catch {
    return [];
  }
}

/**
 * Match changed files against pattern rules using the same matchGlob
 * function used by the MARVEL hook injection system.
 */
function matchFilesToPatterns(files: string[], rules: PatternRule[]): string[] {
  const matched = new Set<string>();

  for (const file of files) {
    for (const rule of rules) {
      for (const pattern of rule.patterns) {
        if (matchGlob(pattern, file)) {
          for (const item of rule.items) {
            matched.add(item);
          }
          break;
        }
      }
    }
  }

  return [...matched];
}

/**
 * Match changed files to MARVEL packs using the production scoring system.
 *
 * For each changed file, scores all packs and takes the max score per pack.
 * Then selects packs above a threshold (lower than the hook's threshold since
 * review benefits from broader coverage). Always includes `review.alwaysPacks`,
 * and `testing` when test files are present.
 */
async function matchPacks(files: string[]): Promise<MatchedPack[]> {
  const { packs } = await loadAllPacks();
  const projectRoot = findProjectRoot();

  // Score each pack against all changed files, take max score per pack
  const packScores = new Map<string, { score: number; reasons: string[] }>();

  for (const file of files) {
    for (const pack of packs) {
      const relevance = calculatePackRelevance(file, pack, []);
      const existing = packScores.get(pack.name);
      if (!existing || relevance.score > existing.score) {
        packScores.set(pack.name, { score: relevance.score, reasons: relevance.reasons });
      }
    }
  }

  const alwaysInclude = new Set(repoConfig().review.alwaysPacks);
  const hasTestFiles = files.some(
    (f) => f.includes('.spec.') || f.includes('.test.') || f.includes('__tests__'),
  );
  if (hasTestFiles) alwaysInclude.add('testing');

  // Lower threshold than hooks — review benefits from broader coverage
  const MIN_REVIEW_SCORE = 5;

  const matched: MatchedPack[] = [];

  for (const pack of packs) {
    const scoreInfo = packScores.get(pack.name);
    const score = scoreInfo?.score || 0;
    const reasons = scoreInfo?.reasons || [];

    if (score >= MIN_REVIEW_SCORE || alwaysInclude.has(pack.name)) {
      // Read guardrails.md content (the human-readable rules, not the parsed Guardrails type)
      const guardrailsPath = path.join(
        projectRoot,
        'marvel',
        'packs',
        pack.name,
        'guardrails.md',
      );
      let guardrailsContent = '';
      try {
        guardrailsContent = fsSync.readFileSync(guardrailsPath, 'utf-8');
      } catch {
        // No guardrails.md for this pack
      }

      // Get top lessons sorted by relevance
      const sortedLessons = sortLessonsByRelevance(pack.lessons, [], pack.name);
      const topLessons = sortedLessons.slice(0, 5);

      matched.push({
        pack,
        score,
        reasons: score >= MIN_REVIEW_SCORE ? reasons : ['always loaded'],
        guardrailsContent,
        topLessons,
      });
    }
  }

  // Sort by score descending
  matched.sort((a, b) => b.score - a.score);

  return matched;
}

/** Resolve a skill name to its SKILL.md path, in the first skill root that holds it. */
function resolveSkillPath(projectRoot: string, skillName: string): string {
  const candidates = repoConfig().review.skillRoots.map((skills) =>
    path.join(skills, skillName, 'SKILL.md'),
  );
  return (
    candidates.find((file) => fsSync.existsSync(path.join(projectRoot, file))) ??
    `${candidates[0]} (not found)`
  );
}

/**
 * Filter to only files that exist on disk.
 */
function filterExisting(projectRoot: string, files: string[]): string[] {
  return files.filter((f) => fsSync.existsSync(path.join(projectRoot, f)));
}

// ============================================================================
// Output Formatting
// ============================================================================

function formatOutput(ctx: ReviewContext): string {
  const lines: string[] = [];
  const projectRoot = findProjectRoot();

  // Base branch
  lines.push('## Base Branch');
  lines.push(ctx.baseBranch);
  lines.push('');

  // Changed files
  lines.push(`## Changed Files (${ctx.changedFiles.length})`);
  for (const file of ctx.changedFiles) {
    lines.push(file);
  }
  lines.push('');

  // Matched packs with inline guardrails + lessons
  lines.push(`## Matched MARVEL Packs (${ctx.matchedPacks.length})`);
  lines.push('');

  for (const mp of ctx.matchedPacks) {
    const reasonStr = mp.reasons.join(', ');
    lines.push(`### ${mp.pack.name} (${reasonStr})`);
    lines.push('');

    if (mp.guardrailsContent) {
      lines.push('**Guardrails:**');
      lines.push(mp.guardrailsContent.trim());
      lines.push('');
    }

    if (mp.topLessons.length > 0) {
      lines.push(`**Top Lessons (${mp.topLessons.length}):**`);
      for (const lesson of mp.topLessons) {
        lines.push(`- **${lesson.title}**: ${lesson.actionable}`);
      }
      lines.push('');
    }
  }

  // Skills to read
  if (ctx.matchedSkills.length > 0) {
    lines.push('## Skills to Read');
    for (const skill of ctx.matchedSkills) {
      lines.push(`- ${resolveSkillPath(projectRoot, skill)}`);
    }
    lines.push('');
  }

  // CI review context
  const { contextAlways } = repoConfig().review;
  if (contextAlways.length > 0 || ctx.ciContextFiles.length > 0) {
    lines.push('## CI Review Context to Read');
    if (contextAlways.length > 0) {
      lines.push('**Always loaded:**');
      for (const file of contextAlways) {
        lines.push(`- ${file}`);
      }
    }
    if (ctx.ciContextFiles.length > 0) {
      lines.push('**Matched by changed files:**');
      for (const file of ctx.ciContextFiles) {
        lines.push(`- ${file}`);
      }
    }
    lines.push('');
  }

  // External docs
  if (ctx.externalDocs.length > 0) {
    lines.push('## External Docs to Read');
    for (const doc of ctx.externalDocs) {
      lines.push(`- ${doc}`);
    }
    lines.push('');
  }

  lines.push('## Review Agents');
  lines.push(
    'From the `tier` and `select_when` frontmatter of `.claude/agents/review-*.md`, selected by the changed files.',
  );
  lines.push(`**Always:** ${ctx.reviewers.always.map((reviewer) => reviewer.name).join(', ')}`);
  if (ctx.reviewers.conditional.length > 0) {
    lines.push('**Conditional (spawn when its `select_when` matches the diff):**');
    for (const reviewer of ctx.reviewers.conditional) {
      lines.push(`- ${reviewer.name}: ${reviewer.selectWhen ?? reviewer.description}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

// ============================================================================
// Main Entry Point
// ============================================================================

export async function generateReviewContext(args: string[]): Promise<string> {
  const mode = parseMode(args);

  // Verify mode has its own flow — can't pre-compute external findings
  if (mode.type === 'verify') {
    return [
      '## Mode: Verify',
      `PR: ${mode.prNumber || 'not specified'}`,
      '',
      'Verify mode requires fetching PR review comments. Use `gh pr view` to retrieve them.',
    ].join('\n');
  }

  const baseBranch =
    mode.type === 'range' ? mode.range : mode.type === 'base' ? mode.base : detectBaseBranch();
  const changes = getChangedFiles(mode, baseBranch);
  const changedFiles = changes.map((file) => file.filename);

  if (changedFiles.length === 0) {
    return '## No Changes Detected\n\nNo changed files found for this mode.';
  }

  const projectRoot = findProjectRoot();

  const matchedPacks = await matchPacks(changedFiles);
  const { skillRules, contextRules, externalDocs: externalDocRules } = repoConfig().review;
  const matchedSkills = matchFilesToPatterns(changedFiles, skillRules);
  const ciContextFiles = filterExisting(
    projectRoot,
    matchFilesToPatterns(changedFiles, contextRules),
  );
  const externalDocs = filterExisting(
    projectRoot,
    matchFilesToPatterns(changedFiles, externalDocRules),
  );
  const reviewers = selectReviewers(
    loadReviewRoster(path.join(projectRoot, '.claude', 'agents')),
    changes,
  );

  return formatOutput({
    baseBranch,
    changedFiles,
    matchedPacks,
    matchedSkills,
    ciContextFiles,
    externalDocs,
    reviewers,
  });
}
