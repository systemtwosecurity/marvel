/**
 * Pack Loader
 *
 * Loads guardrails and lessons from MARVEL pack files.
 * Provides relevance scoring for intelligent pack selection.
 * Falls back to defaults if pack loading fails.
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Guardrails, PathMatcher } from './types';
import { decayInfo, decayMultiplier } from '../lib/decay';
import { findMarvelRoot, getCwdHint } from '../lib/paths';
import { lessonId, lessonKey as lessonKeyFor } from '../lib/lesson-key';
import { getUtilityDownWeightLookup, getUtilitySalienceLookup } from '../lib/utility-ledger';
import { compileGlob, matchGlob } from '../lib/relevance';
import { contentKeywords, isContentRelevant } from '../lib/edit-content-match';
import { validateLessonRow } from './lesson-validator';
import {
  CONTROL_CHARS_RE,
  LESSON_DOMAINS,
  normalizeLesson,
  sanitizeLessonText,
  type LegacyLesson,
  type Lesson,
} from './lesson';
import { fileFamily, isEvidencePath, type FileFamily } from '../lib/file-family';
import { repoConfig } from '../repo/config';
import {
  Guidance,
  PackRelevance,
  RELEVANCE_WEIGHTS,
  INJECTION_LIMITS,
  PER_EDIT_LIMITS,
  REINJECTION_LIMITS,
  SESSION_CONTEXT_LIMITS,
  resolveCategoryToPack,
  getCategoryKeywordsForPack,
  formatTimeAgo,
  truncate,
} from '../types/implicit-marvel';

/**
 * Pack metadata from pack.json
 *
 * Packs are knowledge domains, not file collections. The matching system
 * uses semantic signals (extensions, categories) rather than file ownership.
 */
export interface PackMetadata {
  name: string;
  version: string;
  owner: string;
  description?: string;
  /** Knowledge domains this pack covers (e.g., 'testing', 'typescript', 'api') */
  categories?: string[];
  /** When this pack's lessons should be injected */
  applies_to?: {
    /** File extensions that trigger this pack (e.g., '.spec.ts', '.py') */
    extensions?: string[];
    /** Repository paths this pack is allowed to match. */
    code_paths?: string[];
    paths?: string[];
    path_globs?: string[];
  };
  /**
   * When this pack should be injected:
   * - 'relevance' (default): per-edit, scored by file relevance.
   * - 'planning': injected during /marvel-plan only.
   * - 'always': per-edit, unconditionally included alongside relevance picks.
   * - 'session': returned once as SessionStart `additionalContext`; skipped on
   *   per-edit injection so the same lessons don't re-stream on every Edit
   *   (and don't fragment the prompt cache prefix).
   */
  inject_policy?: 'relevance' | 'planning' | 'always' | 'session';
  /** File path patterns to exclude from this pack's matching */
  excludes_paths?: string[];
  depends_on?: string[];
  sensitive_paths?: string[];
  allowed_tools?: string[];
  references?: {
    code_paths?: string[];
    doc_links?: string[];
  };
}

/**
 * `Date.parse` with a finite result, or 0.
 *
 * Not normalized at construction like the two above: `timestamp` is read for
 * identity and provenance across the codebase, not only for ranking, so dropping
 * an unparseable one here would change far more than the sort. The comparator's
 * requirement is narrower — that it stay a total order — and `decayInfo` already
 * handles its own anchor parse the same way.
 */
function parsedTime(value: string | undefined): number {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Loaded pack with metadata, guardrails, and lessons
 */
export interface LoadedPack {
  name: string;
  metadata: PackMetadata;
  guardrails: Guardrails;
  lessons: Lesson[];
}

/**
 * Cache entry with modification time tracking for auto-invalidation
 */
interface PackCacheEntry {
  pack: LoadedPack;
  loadedAt: number;
  packJsonMtime: number;
  lessonsJsonlMtime: number;
}

/**
 * Cache for loaded packs with mtime tracking for auto-invalidation
 */
const packCache = new Map<string, PackCacheEntry>();

/**
 * Get file mtime or 0 if file doesn't exist
 */
async function getFileMtime(filePath: string): Promise<number> {
  try {
    const stat = await fs.stat(filePath);
    return stat.mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Find the project root by walking up the directory tree looking for marvel/packs.
 * Delegates to lib/paths.findMarvelRoot() so the per-hook cwd hint set by
 * daemon.ts/cli.ts is honored — Claude Code's input.cwd is the most reliable
 * signal when the user has `cd`'d mid-session. Falls back to env then cwd.
 *
 * Exported for tests that need to find the packs directory directly.
 */
export function findProjectRoot(): string {
  const marvelRoot = findMarvelRoot();
  if (marvelRoot) {
    // marvel/ is a child of the project root.
    return path.dirname(marvelRoot);
  }
  // findMarvelRoot honors cwdHint -> CLAUDE_PROJECT_DIR -> process.cwd. If
  // none of those match a marvel/packs dir, mirror the original fallback
  // chain so callers always get a path.
  return getCwdHint() || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * Get the MARVEL packs directory
 */
function getPacksDir(): string {
  return path.join(findProjectRoot(), 'marvel', 'packs');
}

/**
 * Check if a file exists
 */
async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Load a single pack by name
 *
 * Uses mtime-based cache invalidation: if pack.json or lessons.jsonl
 * have been modified since the pack was cached, the cache is invalidated
 * and the pack is reloaded from disk.
 */
export async function loadPack(packName: string): Promise<LoadedPack | null> {
  const packsDir = getPacksDir();
  const packDir = path.join(packsDir, packName);
  const packJsonPath = path.join(packDir, 'pack.json');
  const lessonsPath = path.join(packDir, 'lessons.jsonl');

  // Check cache with mtime validation
  if (packCache.has(packName)) {
    const cached = packCache.get(packName)!;
    const currentPackJsonMtime = await getFileMtime(packJsonPath);
    const currentLessonsJsonlMtime = await getFileMtime(lessonsPath);

    // Return cached if files haven't changed
    if (
      currentPackJsonMtime === cached.packJsonMtime &&
      currentLessonsJsonlMtime === cached.lessonsJsonlMtime
    ) {
      return cached.pack;
    }

    // Files changed - invalidate cache entry
    packCache.delete(packName);
  }

  try {
    // Check pack.json exists
    if (!(await exists(packJsonPath))) {
      return null;
    }

    const packJson = await fs.readFile(packJsonPath, 'utf-8');
    const metadata = JSON.parse(packJson) as PackMetadata;

    // compileGlob is matchGlob's compiler, the one applies_to paths and lesson
    // claims use. A sensitive-path match overrides those gates, so it must not
    // match a file they would not: here too `*` stays inside one path segment.
    const sensitivePaths: PathMatcher[] = (metadata.sensitive_paths || []).map((glob) => ({
      test: compileGlob(glob),
    }));

    // Build guardrails from metadata
    const guardrails: Guardrails = {
      allowedTools: metadata.allowed_tools,
      sensitivePaths,
    };

    // Load lessons
    const lessons = await loadLessons(packDir);

    const loadedPack: LoadedPack = {
      name: packName,
      metadata,
      guardrails,
      lessons,
    };

    // Cache the result with mtime for auto-invalidation
    const packJsonMtime = await getFileMtime(packJsonPath);
    const lessonsJsonlMtime = await getFileMtime(lessonsPath);
    packCache.set(packName, {
      pack: loadedPack,
      loadedAt: Date.now(),
      packJsonMtime,
      lessonsJsonlMtime,
    });

    return loadedPack;
  } catch (error) {
    // Log error but return null to allow fallback
    console.error(
      `Failed to load pack ${packName}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * One lessons.jsonl line as the loader keeps it, or null for a line it skips:
 * unparseable, or missing the title or actionable. Parsed per line so one
 * malformed row does not lose the rest.
 */
function lessonFromLine(line: string, onRow?: (row: LegacyLesson) => void): Lesson | null {
  try {
    const parsed = JSON.parse(line) as LegacyLesson;
    onRow?.(parsed);
    if (!parsed.title?.trim() || !parsed.actionable?.trim()) {
      return null;
    }
    return normalizeLesson(parsed);
  } catch {
    return null;
  }
}

/** The 1-based file line of each lesson a pack loads from `content`, in load order. */
export function loadedLessonLines(content: string): number[] {
  const kept: number[] = [];
  content.split('\n').forEach((line, index) => {
    if (line.trim() && lessonFromLine(line)) kept.push(index + 1);
  });
  return kept;
}

/**
 * Load lessons from a pack's lessons.jsonl file
 */
async function loadLessons(packDir: string): Promise<Lesson[]> {
  const lessonsPath = path.join(packDir, 'lessons.jsonl');

  if (!(await exists(lessonsPath))) {
    return [];
  }

  try {
    const content = await fs.readFile(lessonsPath, 'utf-8');
    const lines = content.split('\n').filter((line) => line.trim());

    // Run the structural validator warn-only — surface typos like "valid_untill"
    // and unknown fields without dropping otherwise-valid lessons.
    // Strip newlines and control chars from validator output before logging
    // (log injection). Lessons are author-curated repo files, but defending against a malicious row that embeds CR/LF
    // to forge log lines costs nothing and keeps the log line monomorphic.
    const sanitizeForLog = (s: string): string => s.replace(CONTROL_CHARS_RE, '_').slice(0, 200);
    return lines
      .map((line, idx) =>
        lessonFromLine(line, (row) => {
          for (const issue of validateLessonRow(row)) {
            console.error(
              `[marvel] lesson warn at ${packDir} line ${idx + 1}: ${sanitizeForLog(issue.field)}: ${sanitizeForLog(issue.message)}`,
            );
          }
        }),
      )
      .filter((lesson): lesson is Lesson => lesson !== null);
  } catch (error) {
    console.error(
      `Failed to load lessons from ${packDir}:`,
      error instanceof Error ? error.message : error,
    );
    return [];
  }
}

/**
 * Load all packs and merge their guardrails
 */
export async function loadAllPacks(): Promise<{
  packs: LoadedPack[];
  mergedGuardrails: Guardrails;
}> {
  const packsDir = getPacksDir();

  try {
    const packNames = await fs.readdir(packsDir);
    const packs: LoadedPack[] = [];
    const mergedGuardrails: Guardrails = {
      forbiddenPaths: [],
      sensitivePaths: [],
      boundaries: [],
    };

    for (const packName of packNames) {
      // Skip schema file and hidden files
      if (packName.startsWith('_') || packName.startsWith('.')) {
        continue;
      }

      const packDir = path.join(packsDir, packName);
      const stat = await fs.stat(packDir);

      if (!stat.isDirectory()) {
        continue;
      }

      const pack = await loadPack(packName);
      if (pack) {
        packs.push(pack);

        // Merge guardrails
        if (pack.guardrails.sensitivePaths) {
          mergedGuardrails.sensitivePaths!.push(...pack.guardrails.sensitivePaths);
        }
        if (pack.guardrails.forbiddenPaths) {
          mergedGuardrails.forbiddenPaths!.push(...pack.guardrails.forbiddenPaths);
        }
        if (pack.guardrails.boundaries) {
          mergedGuardrails.boundaries!.push(...pack.guardrails.boundaries);
        }
      }
    }

    return { packs, mergedGuardrails };
  } catch (error) {
    console.error('Failed to load packs:', error instanceof Error ? error.message : error);
    return { packs: [], mergedGuardrails: {} };
  }
}

/**
 * Determine which packs are relevant for a given file path
 */
export function determineRelevantPacks(filePath: string, packs: LoadedPack[]): LoadedPack[] {
  const relevant: LoadedPack[] = [];

  for (const pack of packs) {
    // Check if file matches any of the pack's code_paths
    const codePaths = pack.metadata.references?.code_paths || [];
    for (const codePath of codePaths) {
      if (filePath.includes(codePath)) {
        relevant.push(pack);
        break;
      }
    }

    // Check if file matches any sensitive paths
    for (const pattern of pack.guardrails.sensitivePaths || []) {
      if (pattern.test(filePath)) {
        if (!relevant.includes(pack)) {
          relevant.push(pack);
        }
        break;
      }
    }
  }

  return relevant;
}

/**
 * Format lessons as context string for Claude
 */
export function formatLessonsAsContext(lessons: Lesson[], maxLessons: number = 5): string {
  if (lessons.length === 0) {
    return '';
  }

  // Sort by timestamp (most recent first) and take top N
  const sorted = [...lessons]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, maxLessons);

  const lines = sorted.map((lesson) => `- **${lesson.title}**: ${lesson.actionable}`);

  return `## Relevant Lessons\n\n${lines.join('\n')}`;
}

/**
 * Format pack context for a file path
 */
export async function getContextForPath(filePath: string): Promise<string | null> {
  const { packs } = await loadAllPacks();
  const relevant = determineRelevantPacks(filePath, packs);

  if (relevant.length === 0) {
    return null;
  }

  const parts: string[] = [];

  // List relevant packs
  const packNames = relevant.map((p) => p.name).join(', ');
  parts.push(`**Active Packs**: ${packNames}`);

  // Collect all lessons from relevant packs
  const allLessons = relevant.flatMap((p) => p.lessons);
  const lessonsContext = formatLessonsAsContext(allLessons);

  if (lessonsContext) {
    parts.push(lessonsContext);
  }

  return parts.join('\n\n');
}

/**
 * Clear the pack cache (useful for testing or when packs are updated)
 */
export function clearPackCache(): void {
  packCache.clear();
}

/**
 * Validate that all referenced pack files exist
 */
export async function validatePacks(): Promise<{
  valid: boolean;
  errors: string[];
  warnings: string[];
}> {
  const packsDir = getPacksDir();
  const errors: string[] = [];
  const warnings: string[] = [];
  const presentPacks = new Set<string>();
  const dependencyEdges: Array<{ from: string; to: string }> = [];

  try {
    const packNames = await fs.readdir(packsDir);

    for (const packName of packNames) {
      if (packName.startsWith('_') || packName.startsWith('.')) {
        continue;
      }

      const packDir = path.join(packsDir, packName);
      const stat = await fs.stat(packDir);

      if (!stat.isDirectory()) {
        continue;
      }

      // Check required files
      const packJsonPath = path.join(packDir, 'pack.json');
      if (!(await exists(packJsonPath))) {
        errors.push(`Pack '${packName}' missing pack.json`);
        continue;
      }
      presentPacks.add(packName);

      // Load and validate pack.json
      try {
        const packJson = await fs.readFile(packJsonPath, 'utf-8');
        const metadata = JSON.parse(packJson) as PackMetadata;

        // Check required fields
        if (!metadata.name) {
          errors.push(`Pack '${packName}' pack.json missing 'name' field`);
        }
        if (!metadata.version) {
          errors.push(`Pack '${packName}' pack.json missing 'version' field`);
        }
        if (!metadata.owner) {
          errors.push(`Pack '${packName}' pack.json missing 'owner' field`);
        }

        // Check if name matches directory
        if (metadata.name && metadata.name !== packName) {
          warnings.push(`Pack '${packName}' name '${metadata.name}' doesn't match directory`);
        }

        for (const dep of metadata.depends_on || []) {
          dependencyEdges.push({ from: packName, to: dep });
        }

        // Check README.md exists
        const readmePath = path.join(packDir, 'README.md');
        if (!(await exists(readmePath))) {
          warnings.push(`Pack '${packName}' missing README.md`);
        }

        // Check guardrails.md exists
        const guardrailsPath = path.join(packDir, 'guardrails.md');
        if (!(await exists(guardrailsPath))) {
          warnings.push(`Pack '${packName}' missing guardrails.md`);
        }
      } catch (parseError) {
        errors.push(
          `Pack '${packName}' pack.json is invalid: ${parseError instanceof Error ? parseError.message : 'unknown error'}`,
        );
      }
    }

    // A depends_on edge to a pack that no longer exists is silent at runtime:
    // applyDependencyBoosts resolves edges against loaded packs, so a deleted
    // dependency just forfeits the boost forever with no error anywhere.
    for (const edge of dependencyEdges) {
      if (!presentPacks.has(edge.to)) {
        errors.push(`Pack '${edge.from}' depends_on '${edge.to}', which does not exist`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  } catch (error) {
    return {
      valid: false,
      errors: [
        `Failed to read packs directory: ${error instanceof Error ? error.message : 'unknown error'}`,
      ],
      warnings,
    };
  }
}

// ============================================================================
// Relevance Scoring System
// ============================================================================

// Both are derived from a loaded lesson alone and asked once per lesson per file: by every edit,
// and by `check lessons` for every file in the repository.
const claimPatternsByLesson = new WeakMap<Lesson, readonly string[]>();
const evidenceFamiliesByLesson = new WeakMap<Lesson, ReadonlySet<FileFamily>>();

function claimPatterns(lesson: Lesson): readonly string[] {
  let patterns = claimPatternsByLesson.get(lesson);
  if (!patterns) {
    patterns = [
      ...(lesson.applies_to?.paths ?? []),
      ...(lesson.context?.files_affected ?? []).filter(isEvidencePath),
    ];
    claimPatternsByLesson.set(lesson, patterns);
  }
  return patterns;
}

function evidenceFamilies(lesson: Lesson): ReadonlySet<FileFamily> {
  let families = evidenceFamiliesByLesson.get(lesson);
  if (!families) {
    families = new Set(
      (lesson.context?.files_affected ?? [])
        .map(fileFamily)
        .filter((family): family is FileFamily => family !== undefined),
    );
    evidenceFamiliesByLesson.set(lesson, families);
  }
  return families;
}

/**
 * Calculate relevance score for a single pack against a file path
 */
export function calculatePackRelevance(
  filePath: string,
  pack: LoadedPack,
  recentGuidance: Guidance[] = [],
): PackRelevance {
  let score = 0;
  const reasons: string[] = [];
  const ext = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);

  // A sensitive_paths entry names an individual file (or a narrow glob) the pack
  // claims outright, so it is strictly more specific than the applies_to scope
  // below and outranks it: the gates describe where the pack *generally* applies,
  // this says "this exact file is mine". Scored ahead of them so a pack cannot
  // gate away its own declaration — an extensions list that omits .json
  // would silently mute a pack on the one .json file it claims.
  const inSensitivePath = (pack.guardrails.sensitivePaths || []).some((pattern) =>
    pattern.test(filePath),
  );
  const claimedByLesson = pack.lessons.some((lesson) =>
    claimPatterns(lesson).some((pattern) => matchGlob(pattern, filePath)),
  );

  if (claimedByLesson) {
    score += RELEVANCE_WEIGHTS.FILE_PATTERN_MATCH;
    reasons.push('File path is claimed by a pack lesson');
  }

  // 1. Extension matching from pack metadata (applies_to.extensions)
  //
  // When a pack declares applies_to.extensions, treat it as a HARD GATE:
  // if the file extension doesn't match, the pack is disqualified regardless
  // of code_paths, categories, or recent guidance matches. This prevents
  // cross-language noise (e.g. a TypeScript pack injecting on .py files just
  // because the file lives under services/).
  // `inSensitivePath` suppresses the two disqualifications below — never their
  // scoring. Most packs nest their sensitive_paths inside their own applies_to
  // scope, so skipping the scope block wholesale cost those packs the +15 they
  // legitimately earn and left the most specific file scoring *lower* than a
  // generic one.
  const packExtensionsFromMetadata = pack.metadata.applies_to?.extensions || [];
  if (packExtensionsFromMetadata.length > 0) {
    const extMatched = packExtensionsFromMetadata.some(
      (extPattern) => fileName.endsWith(extPattern) || ext === extPattern,
    );
    if (!extMatched && !inSensitivePath && !claimedByLesson) {
      return {
        packName: pack.name,
        score: 0,
        reasons: ['Extension gate: file does not match pack.applies_to.extensions'],
      };
    }
    if (extMatched) {
      reasons.push('File extension passes pack.applies_to.extensions gate');
    }
  }

  const pathScope = [
    ...(pack.metadata.applies_to?.code_paths ?? []),
    ...(pack.metadata.applies_to?.paths ?? []),
    ...(pack.metadata.applies_to?.path_globs ?? []),
  ];
  if (pathScope.length > 0) {
    const pathMatched = pathScope.some((pattern) => matchGlob(pattern, filePath));
    if (!pathMatched && !inSensitivePath && !claimedByLesson) {
      return {
        packName: pack.name,
        score: 0,
        reasons: ['Path gate: file does not match pack.applies_to path scope'],
      };
    }
    if (pathMatched) {
      score += RELEVANCE_WEIGHTS.FILE_PATTERN_MATCH;
      reasons.push('File path matches pack.applies_to path scope');
    }
  }

  // 2. Sensitive path matching (higher weight)
  if (inSensitivePath) {
    score += RELEVANCE_WEIGHTS.SENSITIVE_PATH;
    reasons.push('File in sensitive path');
  }

  // 3. Code paths from references
  const codePaths = pack.metadata.references?.code_paths || [];
  for (const codePath of codePaths) {
    if (filePath.includes(codePath)) {
      score += RELEVANCE_WEIGHTS.REFERENCE_PATH_MATCH;
      reasons.push(`File in pack code path: ${codePath}`);
      break;
    }
  }

  // 4. Extension matching
  const { extensionPacks } = repoConfig().packs;
  const packExtensions = extensionPacks[ext] || [];
  // Check compound extensions like .spec.ts (only if file has 3+ segments: foo.spec.ts)
  const segments = fileName.split('.');
  const compoundExt = segments.length >= 3 ? '.' + segments.slice(-2).join('.') : '';
  const compoundPackExtensions = compoundExt ? extensionPacks[compoundExt] || [] : [];

  if (packExtensions.includes(pack.name) || compoundPackExtensions.includes(pack.name)) {
    score += RELEVANCE_WEIGHTS.EXTENSION_MATCH;
    reasons.push(`Extension ${ext} matches pack`);
  }

  // 5. Recent corrections in this pack's domain.
  //
  // Conversation signals (corrections, category keywords) AMPLIFY file
  // relevance — they never create it. A pack with zero file signal on this
  // edit stays at zero even if the conversation is squarely in its domain;
  // otherwise one 'architecture'-category correction lifts every
  // architecture-adjacent pack past packs actually matched to the file.
  if (score === 0) {
    return { packName: pack.name, score, reasons };
  }
  //
  // A correction's detector category is resolved to the pack directory it targets via
  // resolveCategoryToPack, so the strongest relevance signal actually reaches the
  // pack whose dir name differs from the detector key. We still also honor an
  // explicit pack.metadata.categories match.
  const packCategories = pack.metadata.categories || [pack.name];
  const relevantCorrections = recentGuidance.filter(
    (g) =>
      g.type === 'correction' &&
      !!g.category &&
      (packCategories.includes(g.category) || resolveCategoryToPack(g.category) === pack.name),
  );

  if (relevantCorrections.length > 0) {
    const boost = Math.min(relevantCorrections.length, 3) * RELEVANCE_WEIGHTS.RECENT_CORRECTION;
    score += boost;
    reasons.push(`${relevantCorrections.length} recent correction(s) in this domain`);
  }

  // 6. Category keyword matching from recent guidance. Keywords are resolved to
  // this pack via getCategoryKeywordsForPack (following the category aliases), so a
  // pack whose dir name differs from its detector key still matches conversation topics.
  const categoryKeywords = getCategoryKeywordsForPack(pack.name);
  const mentionsCategory = recentGuidance.some((g) =>
    categoryKeywords.some((kw) => g.content.toLowerCase().includes(kw.toLowerCase())),
  );

  if (mentionsCategory) {
    score += RELEVANCE_WEIGHTS.CATEGORY_MATCH;
    reasons.push('Recent conversation mentions pack topics');
  }

  return {
    packName: pack.name,
    score,
    reasons,
  };
}

/**
 * Calculate relevance for all packs and return sorted by score
 */
export function calculateAllRelevance(
  filePath: string,
  packs: LoadedPack[],
  recentGuidance: Guidance[] = [],
): PackRelevance[] {
  const results = packs.map((pack) => calculatePackRelevance(filePath, pack, recentGuidance));

  // Apply dependency boosts
  applyDependencyBoosts(results, packs);

  return results.sort((a, b) => b.score - a.score);
}

/**
 * Apply dependency boost - if pack A is relevant, boost its dependents
 */
function applyDependencyBoosts(results: PackRelevance[], packs: LoadedPack[]): void {
  const highlyRelevant = results.filter((r) => r.score >= 15);

  for (const relevant of highlyRelevant) {
    for (const result of results) {
      if (
        result.reasons.some(
          (reason) => reason.startsWith('Path gate:') || reason.startsWith('Extension gate:'),
        )
      ) {
        continue;
      }
      if (result.score <= 0) continue;
      const pack = packs.find((p) => p.name === result.packName);
      if (pack?.metadata.depends_on?.includes(relevant.packName)) {
        result.score += RELEVANCE_WEIGHTS.DEPENDENCY_BOOST;
        result.reasons.push(`Depends on relevant pack: ${relevant.packName}`);
      }
    }
  }
}

/**
 * Injection context for controlling mandatory pack behavior
 */
export interface InjectionContext {
  /** Whether this is a planning phase (e.g., /marvel-plan) */
  planning?: boolean;
  /**
   * Whether the run has already shown this lesson. A lesson that names the file gives its
   * place to the next one once shown, so repeated edits work through all of them.
   */
  alreadyShown?: (pack: string, lesson: Lesson) => boolean;
}

/** Whether `selectRelevantPacks` takes the pack for this file whatever it scores. */
export function isMandatoryPack(
  pack: LoadedPack,
  filePath: string,
  context?: InjectionContext,
): boolean {
  const policy = pack.metadata.inject_policy;
  if (policy === 'always') return true;
  if (policy === 'planning' && context?.planning) return true;
  return (
    pack.name === 'testing' &&
    !!pack.metadata.applies_to?.extensions?.some((extension) => filePath.endsWith(extension))
  );
}

/**
 * Select top packs for per-edit context injection.
 *
 * Packs with inject_policy 'always' are always included.
 * Packs with inject_policy 'planning' are included when context.planning is true.
 * Packs with inject_policy 'session' are EXCLUDED here — they're returned once
 *   as SessionStart `additionalContext` (see getSessionContext) so they don't
 *   re-stream on every Edit and don't fragment the prompt cache prefix.
 * Mandatory packs don't count against MAX_PACKS limit.
 */
export function selectRelevantPacks(
  filePath: string,
  packs: LoadedPack[],
  recentGuidance: Guidance[] = [],
  context?: InjectionContext,
): LoadedPack[] {
  // Filter out session-policy packs entirely — they live in SessionStart.
  const eligiblePacks = packs.filter((p) => p.metadata.inject_policy !== 'session');

  // Separate mandatory packs from relevance-scored packs
  const mandatoryPacks = eligiblePacks.filter((p) => isMandatoryPack(p, filePath, context));

  const mandatoryNames = new Set(mandatoryPacks.map((p) => p.name));

  // Score remaining packs normally
  const relevance = calculateAllRelevance(filePath, eligiblePacks, recentGuidance);

  const scoredPacks = relevance
    .filter((r) => r.score >= INJECTION_LIMITS.MIN_RELEVANCE_SCORE)
    .filter((r) => !mandatoryNames.has(r.packName))
    .slice(0, INJECTION_LIMITS.MAX_PACKS)
    .map((r) => eligiblePacks.find((p) => p.name === r.packName)!)
    .filter(Boolean);

  const selected = new Set([...mandatoryPacks, ...scoredPacks]);
  const namedPacks = packsNamingFile(
    filePath,
    eligiblePacks.filter((pack) => !selected.has(pack)),
    context?.alreadyShown,
  );
  // Ahead of the scored packs: the lesson budget is shared out in this order, and a lesson
  // that names the file is the one with nowhere else to be said.
  return [...mandatoryPacks, ...namedPacks, ...scoredPacks];
}

const literalLength = (pattern: string): number => pattern.replace(/[*?]/g, '').length;

/** How narrowly the lesson's `applies_to.paths` names the file: 0 when no pattern matches it. */
function pathSpecificity(lesson: Lesson, filePath: string): number {
  const matching = (lesson.applies_to?.paths ?? []).filter((pattern) =>
    matchGlob(pattern, filePath),
  );
  return Math.max(0, ...matching.map(literalLength));
}

/**
 * Packs that lost the relevance cut but hold a lesson whose `applies_to.paths` names the file,
 * each cut down to those lessons. Scoring ranks whole packs, so a lesson scoped to a handful of
 * files in a broad pack never won a slot on the files it governs. At most
 * `INJECTION_LIMITS.MAX_PATH_NAMED_LESSONS` lessons get through, the most narrowly scoped first
 * among those `alreadyShown` does not rule out.
 */
export function packsNamingFile(
  filePath: string,
  packs: LoadedPack[],
  alreadyShown: InjectionContext['alreadyShown'] = () => false,
): LoadedPack[] {
  const named = packs
    .flatMap((pack) =>
      injectableLessons(pack, filePath).map((lesson) => ({
        pack,
        lesson,
        specificity: pathSpecificity(lesson, filePath),
      })),
    )
    .filter(({ pack, lesson, specificity }) => specificity > 0 && !alreadyShown(pack.name, lesson))
    .sort((a, b) => b.specificity - a.specificity)
    .slice(0, INJECTION_LIMITS.MAX_PATH_NAMED_LESSONS);
  return [...new Set(named.map(({ pack }) => pack))].map((pack) => ({
    ...pack,
    lessons: named.filter((entry) => entry.pack === pack).map(({ lesson }) => lesson),
  }));
}

// Words that carry no domain signal — dropped before token-overlap scoring.
const TOKEN_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'to',
  'for',
  'in',
  'on',
  'with',
  'and',
  'or',
  'of',
  'this',
  'that',
  'use',
  'using',
  'via',
  'not',
  'never',
  'always',
]);

/**
 * Tokenize a string into a lowercase word set for token-overlap scoring.
 * Splits on any non-alphanumeric run, drops stopwords and < 3-char fragments.
 * Deterministic and allocation-light — safe on the hook hot path.
 */
export function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length >= 3 && !TOKEN_STOPWORDS.has(raw)) out.add(raw);
  }
  return out;
}

/**
 * The packs each subagent starts with, keyed by `agent_type`, the only signal
 * SubagentStart carries. Scoring the type name against pack names sent agents
 * to the wrong domain on any shared word, and ties were cut alphabetically. A
 * type with no entry gets no pack lessons from this map. `subagent-injection.ts`
 * decides what it starts with instead: the session context when it can edit
 * files (`general-purpose`, the builders), and only the note on searching
 * lessons otherwise (`Explore`). Order matters: the lesson budget is shared
 * out pack by pack in this order, and each pack is sure of its first lesson
 * only while the entry lists at most MAX_LESSONS packs. Within a pack, lessons rank by the agent's
 * description; an agent with no pack mostly about its domain has no entry.
 */
export function agentTypePacks(): ReadonlyMap<string, readonly string[]> {
  return new Map(Object.entries(repoConfig().packs.agentPacks));
}

export function selectPacksForAgentType(agentType: string, packs: LoadedPack[]): LoadedPack[] {
  return (agentTypePacks().get(agentType) ?? []).flatMap((name) =>
    packs.filter((p) => p.name === name),
  );
}

/**
 * Sort lessons by relevance: recent corrections first, then confidence, then recurrence
 */
export function sortLessonsByRelevance(
  lessons: Lesson[],
  recentGuidance: Guidance[] = [],
  packName: string,
  utilityLookup?: (packName: string, title: string) => number,
  filePath?: string,
  salienceLookup?: (packName: string, title: string) => number,
  editContent?: string,
): Lesson[] {
  const recentCorrectionContent = recentGuidance
    .filter(
      (g) =>
        g.type === 'correction' &&
        !!g.category &&
        // Resolved to its pack so within-pack correction re-ranking fires for the
        // aliased packs too — mirrors step 5 of calculatePackRelevance.
        // resolveCategoryToPack is identity for non-aliased keys, so this also
        // covers the plain g.category === packName.
        resolveCategoryToPack(g.category) === packName,
    )
    .map((g) => g.content.toLowerCase());

  // Extract significant words from lesson titles (ignore common words)
  const commonWords = new Set([
    'the',
    'a',
    'an',
    'is',
    'are',
    'to',
    'for',
    'in',
    'on',
    'with',
    'and',
    'or',
    'of',
  ]);
  const getKeywords = (text: string): string[] =>
    text
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2 && !commonWords.has(w));

  // Drop fully-expired lessons up front so callers never see them.
  const now = Date.now();
  const live = lessons.filter((l) => decayMultiplier(l, now) > 0);

  // Precompute the per-lesson utility down-weight once (a sort comparator
  // runs O(n log n) times, the lookup once per lesson). No lookup (flag off) →
  // identity, so ranking is byte-for-byte unchanged.
  const downWeight = new Map<string, number>();
  if (utilityLookup) {
    for (const l of live) downWeight.set(l.title, utilityLookup(packName, l.title));
  }
  const dw = (title: string): number => downWeight.get(title) ?? 1;

  // Per-lesson salience up-weight (≥1) from the heeded signal,
  // precomputed once like the down-weight. Absent lookup → identity, so ranking
  // is byte-for-byte unchanged when the ledger has no mature data.
  const salience = new Map<string, number>();
  if (salienceLookup) {
    for (const l of live) salience.set(l.title, salienceLookup(packName, l.title));
  }
  const sal = (title: string): number => salience.get(title) ?? 1;

  // Precompute per-lesson file relevance — a lesson whose
  // context.files_affected matches the edited path is surfaced first within the
  // pack (just after a recent-correction match). Uses data already in the
  // corpus; a no-op when filePath is absent or the lesson has no files_affected.
  const fileRelevant = new Map<Lesson, boolean>();
  if (filePath) {
    for (const l of live) {
      const files = l.context?.files_affected ?? [];
      fileRelevant.set(l, files.some((f) => matchGlob(f, filePath)));
    }
  }
  const isFileRelevant = (l: Lesson): boolean => fileRelevant.get(l) ?? false;

  // Whether the lesson names something the edit itself is about. Tokenized once
  // for the edit and once per lesson; absent editContent → nobody is relevant,
  // and the tier below collapses to a no-op.
  const contentRelevant = new Map<Lesson, boolean>();
  if (editContent) {
    const editKeywords = contentKeywords(editContent);
    for (const l of live) {
      contentRelevant.set(l, isContentRelevant(editKeywords, `${l.title} ${l.actionable}`));
    }
  }
  const isContentMatch = (l: Lesson): boolean => contentRelevant.get(l) ?? false;

  return live.sort((a, b) => {
    // Lessons matching recent corrections come first
    // Check if correction text contains keywords from lesson title/description
    const aKeywords = getKeywords(a.title + ' ' + a.description);
    const bKeywords = getKeywords(b.title + ' ' + b.description);

    const aMatches = recentCorrectionContent.some((c) => aKeywords.some((kw) => c.includes(kw)));
    const bMatches = recentCorrectionContent.some((c) => bKeywords.some((kw) => c.includes(kw)));

    if (aMatches && !bMatches) return -1;
    if (bMatches && !aMatches) return 1;

    // Then lessons the edit is *about*. This outranks file relevance because it
    // is the more specific claim: files_affected says the lesson was learned
    // here, shared vocabulary says it applies to what is being typed right now.
    const aContent = isContentMatch(a);
    const bContent = isContentMatch(b);
    if (aContent !== bContent) return aContent ? -1 : 1;

    // Then lessons whose files_affected matches the edited file — the
    // pack-relevant lesson for THIS file outranks an unrelated same-pack note.
    const aFile = isFileRelevant(a);
    const bFile = isFileRelevant(b);
    if (aFile && !bFile) return -1;
    if (bFile && !aFile) return 1;

    // A `one-off` (locally-specific) lesson ranks below a transferable one in
    // the same tier — so it only injects when it's directly file-relevant (handled
    // just above) or when budget remains after the broadly-useful rules. Absent
    // scope = transferable, so existing lessons are unaffected.
    const aOneOff = a.scope === 'one-off';
    const bOneOff = b.scope === 'one-off';
    if (aOneOff !== bOneOff) return aOneOff ? 1 : -1;

    // Confidence × decay × utility down-weight × salience up-weight. A
    // high-confidence stale lesson loses to a fresh one once decay compounds;
    // salience then lifts a proven-heeded lesson above an
    // equal-confidence un-heeded peer in the same tier.
    const aConf =
      (a.context?.confidence_after || 0.5) * decayMultiplier(a, now) * dw(a.title) * sal(a.title);
    const bConf =
      (b.context?.confidence_after || 0.5) * decayMultiplier(b, now) * dw(b.title) * sal(b.title);
    if (bConf !== aConf) return bConf - aConf;

    // Then by timestamp (most recent). Parsed defensively for the same reason
    // `decayInfo` guards its own anchor parse: `timestamp` is validated only
    // warn-only at load, so an unparseable one reaches here, and `NaN - NaN`
    // would return `NaN` — coerced to `+0`, read as "equal", which is the silent
    // inconsistent ordering the confidence and half-life guards exist to prevent.
    // An unparseable timestamp sorts oldest, deterministically.
    return parsedTime(b.timestamp) - parsedTime(a.timestamp);
  });
}

/**
 * Format context for Claude with relevance-aware lesson selection.
 * Backwards-compatible wrapper around {@link buildEnhancedContext}: returns
 * the formatted block as a string and discards the dedup metadata.
 */
export async function getEnhancedContextForPath(
  filePath: string,
  recentGuidance: Guidance[] = [],
): Promise<string | null> {
  const result = await buildEnhancedContext(filePath, recentGuidance);
  return result?.block ?? null;
}

export interface BuildContextOptions {
  /**
   * Pack-name -> lesson key (sha1 of timestamp+title+actionable) -> the
   * injection ordinal at which the model last saw it. Seen lessons are kept
   * out of the full-form block; once `currentSeq` has advanced past
   * REINJECTION_LIMITS.REMINDER_COOLDOWN they return as title-only reminders.
   * The caller persists newly-shown keys via
   * {@link BuildContextResult.shownByPack}.
   *
   * Packs with `inject_policy: 'always'` opt out of dedup — they're
   * declared mandatory-on-every-edit by definition.
   */
  seenIndex?: Map<string, Map<string, number>>;
  /**
   * The ordinal this injection will be recorded under (i.e. the run's
   * current `injectionSeq` + 1). Cooldowns are measured against it. Absent
   * = treat every seen lesson as still on cooldown.
   */
  currentSeq?: number;
  /**
   * When a pack's relevant lessons are 100% in the seenIndex, emit a
   * one-line summary ("(N prior lessons applied)") instead of dropping
   * the pack section entirely. Default: true. Set false to skip silently.
   */
  emitSeenSummary?: boolean;
  /**
   * Hot-path perf: the already-selected relevant packs. When provided,
   * `buildEnhancedContext` reuses them instead of recomputing
   * `selectRelevantPacks` (which re-scores every pack). The pre-tool-use hook
   * selects once and threads the result here; absent = compute as before.
   */
  preselectedPacks?: LoadedPack[];
  /**
   * Overrides the `## MARVEL Context for ...` header. Used by fileless
   * callers (e.g. the subagent hook, which labels by agent_type) where
   * `basename(filePath)` would be meaningless. Absent = derive from filePath.
   */
  headerLabel?: string;
  /**
   * Skip the per-lesson `applies_to.extensions` gate. Fileless callers have
   * no extension to match, so the gate would silently drop every
   * extension-scoped lesson; set true to keep them. Absent = gate as before.
   */
  skipExtensionGate?: boolean;
  /**
   * Include `scope: 'universal'` lessons in this block. They are normally
   * excluded because the session prefix already states them once. Set true for
   * a channel that never receives that prefix — the read-only subagent path —
   * or the lessons that apply everywhere are the ones it never sees.
   */
  includeUniversal?: boolean;
  /**
   * Exempt each pack's first lesson from the char ceiling, not only the
   * block's first. Set it when every preselected pack must contribute: without
   * it, long lessons in an early pack spend MAX_CHARS and a later pack gets
   * nothing. The count limit still applies, so at most MAX_LESSONS packs each
   * keep a slot.
   */
  firstLessonPerPack?: boolean;
  /**
   * The text the block is about: the pending edit (Edit's old_string +
   * new_string, Write's content) or a starting subagent's description. Used
   * only to rank — a lesson whose vocabulary this text shares leads its pack.
   * Never filters: text that doesn't happen to name the right identifier must
   * not silence a lesson that still applies.
   */
  editContent?: string;
}

export interface BuildContextResult {
  /** Formatted markdown block, or null when no packs are relevant. */
  block: string;
  /**
   * Lesson keys shown for each pack in this build. The caller persists
   * these to runDir/seen-lessons.json so the next call sees them as
   * already-injected.
   */
  shownByPack: Record<string, string[]>;
  /**
   * Per-pack count of lessons that were filtered out because they were
   * already seen. Useful for telemetry and the seen-summary line.
   */
  suppressedByPack: Record<string, number>;
  /**
   * Lesson keys re-surfaced as title-only reminders. Persisted alongside
   * {@link shownByPack} so a reminder restarts the lesson's cooldown — a
   * reminder that didn't count would replay every injection.
   */
  remindedByPack: Record<string, string[]>;
}

/**
 * Applicability contract: `applies_to.extensions` gates by file extension,
 * while an explicit empty extension list applies everywhere.
 *
 * Takes a `Lesson` as `normalizeLesson` produced it, where the list fields are
 * `string[] | undefined` in fact and not merely in declaration.
 *
 * Deliberately not re-guarded here. An `Array.isArray` on this function would
 * not remove the throw a malformed row causes, only move it: the row would pass
 * this gate and go on to fail
 * `sortLessonsByRelevance`'s unguarded read of the same field one call later,
 * on the injector's hot path. The field has four readers that disagree about
 * shape (`.some` here, `.some` there, `.filter` in `toHit`, `.startsWith` on the
 * elements in `fileFamily`), so the only place the invariant can hold once is
 * where the value is built.
 */
export function lessonAppliesToFile(lesson: Lesson, filePath: string): boolean {
  const paths = lesson.applies_to?.paths;
  if (paths && paths.length > 0 && !paths.some((pattern) => matchGlob(pattern, filePath))) {
    return false;
  }

  const exts = lesson.applies_to?.extensions;
  if (exts) {
    if (exts.length === 0) return true;
    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    return exts.some((e) => fileName.endsWith(e) || ext === e);
  }
  // A lesson scoped by path alone has already stated where it belongs; the
  // inferred file-family gate below would only second-guess it.
  if (paths && paths.length > 0) return true;

  // Unrecognized entries are dropped rather than disarming the gate. Directory
  // paths and bare symbol names ('usePolling', 'OrderDialog') are common in
  // hand-written evidence, and treating one of them as "unknown, so applies
  // everywhere" would leave lessons with perfectly good sibling evidence firing
  // on every file in the repo. Only a lesson whose evidence is *entirely*
  // unrecognized still falls through as transferable.
  const uniqueEvidenceFamilies = evidenceFamilies(lesson);
  if (uniqueEvidenceFamilies.size === 0) {
    return true;
  }

  // The gate is the union of the families the lesson was actually observed in.
  // Treating multi-family evidence as "recurs everywhere, so apply everywhere"
  // would make the rule non-monotonic: one .ts evidence file gates to
  // typescript, but adding a .tsx file would gate to nothing at all. Evidence
  // should only ever narrow. A lesson that genuinely applies beyond where it was
  // seen says so with applies_to or scope: 'universal'.
  const targetFamily = fileFamily(filePath);
  // An unrecognized target (Dockerfile, .env) tells us nothing, so don't judge it.
  if (!targetFamily) return true;
  const targetExt = path.extname(filePath).toLowerCase();
  return [...uniqueEvidenceFamilies].some((family) =>
    familyReaches(family, targetFamily, targetExt),
  );
}

/**
 * Whether a lesson observed in `evidence` still applies to a `target` file.
 * Same family, and nothing else: no cross-family widening. Widening .ts to
 * .tsx would carry backend service lessons onto every component edit, where
 * they are mostly noise. A genuinely
 * language-level lesson declares applies_to.extensions ['.ts', '.tsx'] instead
 * of relying on inference from its evidence files.
 */
function familyReaches(evidence: FileFamily, target: FileFamily, _targetExt: string): boolean {
  return evidence === target;
}

/**
 * The lessons of an already-selected pack that a block for `filePath` may
 * show, before ranking, dedup and the top-N cut.
 *
 * Lessons whose applies_to excludes the file are dropped (additive —
 * unconstrained lessons pass). Universal lessons ride the session prefix
 * (getSessionContext) and are excluded regardless of skipExtensionGate — that
 * flag relaxes file matching, and a universal lesson matches every file by
 * definition, so honoring it would put them back in exactly the slots they were
 * promoted out of. Only a channel that gets no session prefix at all asks for
 * them back, explicitly, via includeUniversal.
 */
export function injectableLessons(
  pack: LoadedPack,
  filePath: string,
  opts: Pick<BuildContextOptions, 'includeUniversal' | 'skipExtensionGate'> = {},
): Lesson[] {
  const lessons = opts.includeUniversal
    ? pack.lessons
    : pack.lessons.filter((l) => l.scope !== 'universal');
  return opts.skipExtensionGate
    ? lessons
    : lessons.filter((l) => lessonAppliesToFile(l, filePath));
}

/**
 * Format context with relevance-aware lesson selection AND optional
 * per-run dedup. Returns the formatted block plus the keys of lessons
 * actually shown (for caller persistence) and counts of lessons
 * suppressed because they had already been shown earlier in the run.
 */
export async function buildEnhancedContext(
  filePath: string,
  recentGuidance: Guidance[] = [],
  opts: BuildContextOptions = {},
): Promise<BuildContextResult | null> {
  // Reuse the caller's already-selected packs rather than re-scoring every
  // pack (selectRelevantPacks → calculateAllRelevance). Falls back to computing
  // when not supplied, so non-hot-path callers are unchanged.
  const relevantPacks =
    opts.preselectedPacks ??
    selectRelevantPacks(filePath, (await loadAllPacks()).packs, recentGuidance);

  if (relevantPacks.length === 0) {
    return null;
  }

  // A flag-gated utility down-weight lookup (undefined unless
  // MARVEL_UTILITY_DEMOTION is on — then identity until the ledger has data).
  const marvelRoot = findMarvelRoot();
  const utilityLookup = marvelRoot ? getUtilityDownWeightLookup(marvelRoot) : undefined;
  // Salience up-weight from the heeded signal (undefined when
  // the ledger has no mature data, so ranking is unchanged until data accrues).
  const salienceLookup = marvelRoot ? getUtilitySalienceLookup(marvelRoot) : undefined;

  const seenIndex = opts.seenIndex;
  const emitSeenSummary = opts.emitSeenSummary !== false;
  // -Infinity keeps every seen lesson on cooldown when the caller has no
  // ordinal to offer (fileless/eval callers), which is the old behaviour.
  const currentSeq = opts.currentSeq ?? -Infinity;
  const reminderQueue: { pack: string; lesson: Lesson; seenAt: number }[] = [];

  const lines: string[] = [];

  // Header
  const headerTarget = opts.headerLabel ?? `\`${path.basename(filePath)}\``;
  lines.push(`## MARVEL Context for ${headerTarget}`);
  lines.push('');

  // Recent corrections (if any)
  const recentCorrections = recentGuidance.filter((g) => g.type === 'correction').slice(0, 3);

  if (recentCorrections.length > 0) {
    lines.push('### Recent Corrections');
    lines.push('');
    for (const correction of recentCorrections) {
      const timeAgo = formatTimeAgo(correction.timestamp);
      // Correction text is captured verbatim from the conversation, so it can
      // carry whatever the user pasted in. Same one-line-and-inert treatment as
      // lesson text — `truncate` bounds the length but not the structure.
      const said = sanitizeLessonText(truncate(correction.content, 100), 100);
      lines.push(`- **${timeAgo}**: "${said}"`);
    }
    lines.push('');
  }

  // Pack lessons
  const shownByPack: Record<string, string[]> = {};
  const suppressedByPack: Record<string, number> = {};
  let totalLessons = 0;
  let lessonChars = 0;
  // Every pack is scanned even once the lesson budget is spent. The reminder
  // section has its own separate budget, and breaking out here would mean a pack
  // sorting behind two busy ones could never surface a due reminder — the exact
  // "MARVEL goes quiet for the rest of the session" failure reminders exist to
  // prevent. Rendering still stops on its own: an exhausted count drives `budget` to
  // 0, and an exhausted char ceiling trips the per-lesson cost check below.
  for (const [packIndex, pack] of relevantPacks.entries()) {
    // Ranks the survivors with the edited path so the file-relevant lesson leads.
    const applicableLessons = injectableLessons(pack, filePath, opts);
    const sortedLessons = sortLessonsByRelevance(
      applicableLessons,
      recentGuidance,
      pack.name,
      utilityLookup,
      filePath,
      salienceLookup,
      opts.editContent,
    );
    const policy = (pack.metadata as { inject_policy?: string }).inject_policy;
    // 'always' packs opt out of dedup — they declare mandatory-per-edit
    // injection by name. Everything else is dedup-eligible.
    const dedupEligible = policy !== 'always';
    const seenForPack =
      dedupEligible && seenIndex
        ? (seenIndex.get(pack.name) ?? new Map<string, number>())
        : new Map<string, number>();

    // Partition into unseen vs already-seen, preserving relevance order.
    // An already-seen lesson whose cooldown has elapsed is queued as a
    // title-only reminder rather than dropped: a run can be long, and
    // muting a lesson permanently after one sighting would leave MARVEL
    // silent for the rest of it.
    const unseenSorted: Lesson[] = [];
    let suppressed = 0;
    for (const l of sortedLessons) {
      const seenAt = seenForPack.get(lessonKeyFor(l));
      if (seenAt === undefined) {
        unseenSorted.push(l);
        continue;
      }
      suppressed += 1;
      if (currentSeq - seenAt >= REINJECTION_LIMITS.REMINDER_COOLDOWN) {
        reminderQueue.push({ pack: pack.name, lesson: l, seenAt });
      }
    }

    const remainingPacks = relevantPacks.length - packIndex;
    const fairShare = Math.ceil((PER_EDIT_LIMITS.MAX_LESSONS - totalLessons) / remainingPacks);
    const budget = Math.min(
      INJECTION_LIMITS.MAX_LESSONS_PER_PACK,
      PER_EDIT_LIMITS.MAX_LESSONS - totalLessons,
      fairShare,
    );
    const selectedLessons = unseenSorted.slice(0, budget);

    if (selectedLessons.length === 0) {
      // All eligible lessons for this pack are already seen this run.
      // Emit a one-line pointer so the model knows the pack is still in
      // play without re-streaming the whole block.
      if (suppressed > 0 && emitSeenSummary) {
        lines.push(`### ${pack.name}`);
        lines.push('');
        const noun = suppressed === 1 ? 'lesson' : 'lessons';
        lines.push(
          `- _(${suppressed} prior ${noun} from this pack already injected this run — still apply.)_`,
        );
        lines.push('');
      }
      if (suppressed > 0) suppressedByPack[pack.name] = suppressed;
      continue;
    }

    const now = Date.now();
    // Suppress staleness annotations for hard-injection policies
    // (`always`, `session`). The user has explicitly opted into injection
    // regardless of age, so annotating those lessons reads as nagging.
    // `policy` is already in scope from the dedup-eligibility block above.
    const annotateStale = policy !== 'always' && policy !== 'session';
    const shownKeys: string[] = [];
    const lessonLines: string[] = [];
    for (const lesson of selectedLessons) {
      const dec = decayInfo(lesson, now);
      const stale = dec.multiplier < 0.5 && dec.reason !== 'no-anchor';
      const ageNote =
        annotateStale && stale
          ? ` _(stale: ~${Math.round(dec.ageDays)}d, ~${Math.round((1 - dec.multiplier) * 100)}% decayed)_`
          : '';
      const head = `- **${lesson.title}**${ageNote}`;
      const body = `  ${lesson.actionable}`;
      // The char ceiling binds before the count does. Always emit the first
      // lesson of the block (of each pack, under firstLessonPerPack) whatever
      // it costs — a single oversized lesson must not put MARVEL back to
      // silent — then stop at the budget.
      const cost = head.length + body.length + 2;
      const alreadyLed = opts.firstLessonPerPack
        ? shownKeys.length > 0
        : totalLessons + shownKeys.length > 0;
      if (alreadyLed && lessonChars + cost > PER_EDIT_LIMITS.MAX_CHARS) {
        break;
      }
      lessonLines.push(head, body);
      lessonChars += cost;
      shownKeys.push(lessonKeyFor(lesson));
    }

    // Header is pushed only once something survived the ceiling, so a pack
    // trimmed to nothing leaves no dangling heading behind.
    if (lessonLines.length === 0) {
      if (suppressed > 0) suppressedByPack[pack.name] = suppressed;
      continue;
    }
    lines.push(`### ${pack.name}`);
    lines.push('');
    lines.push(...lessonLines);
    if (suppressed > 0 && emitSeenSummary) {
      const noun = suppressed === 1 ? 'earlier lesson' : 'earlier lessons';
      lines.push(
        `- _(+${suppressed} ${noun} from this pack already injected this run — still apply.)_`,
      );
    }
    lines.push('');

    if (shownKeys.length > 0) {
      shownByPack[pack.name] = shownKeys;
    }
    if (suppressed > 0) suppressedByPack[pack.name] = suppressed;
    // Count what was rendered, not what was selected: the char ceiling can stop
    // a pack mid-list, and charging the untrimmed count would spend later packs'
    // fair-share slots on lessons nobody ever saw.
    totalLessons += shownKeys.length;
  }

  // If the entire injection collapsed to suppression-only summaries (no
  // truly new lessons), fall through and still return the block — the
  // pointer lines are useful even without new content. But surface that
  // via shownByPack being empty so the caller can decide to skip the
  // injection footer if it wants.

  // Reminders: lessons already shown this run whose cooldown has elapsed,
  // re-surfaced in title-only form. Longest-overdue first, so repeated
  // quiet stretches rotate through the eligible set instead of replaying
  // the same three titles.
  const remindedByPack: Record<string, string[]> = {};
  const dueReminders = [...reminderQueue].sort((a, b) => a.seenAt - b.seenAt);
  const reminderLines: string[] = [];
  let reminderChars = 0;
  for (const { pack, lesson } of dueReminders) {
    if (reminderLines.length >= REINJECTION_LIMITS.MAX_REMINDERS) break;
    const line = `- **${lesson.title}** _(${pack})_`;
    if (reminderChars + line.length + 1 > REINJECTION_LIMITS.MAX_CHARS) break;
    reminderLines.push(line);
    reminderChars += line.length + 1;
    (remindedByPack[pack] ??= []).push(lessonKeyFor(lesson));
  }
  if (reminderLines.length > 0) {
    lines.push('### Still applies');
    lines.push('');
    lines.push(...reminderLines);
    lines.push('');
  }

  return { block: lines.join('\n'), shownByPack, suppressedByPack, remindedByPack };
}

/**
 * The pull half of the hybrid, stated once per session.
 *
 * Per-edit injection fires only on Edit/Write with a file_path, and the
 * prompt-submit path only when the corpus matches the prompt, so exploring,
 * reviewing a diff, and choosing between designs usually happen with zero
 * lessons in view — and a lesson suppressed as already-shown cannot be
 * recovered at all once it leaves the context window. Naming the trigger
 * moments is the whole job: search only fires when the model knows it should
 * look. State those triggers as limits, never as "nothing else is injected" —
 * `user-prompt-submit.spec.ts` pins a PLANNING prompt receiving lessons.
 *
 * Deliberately five lines. This rides every session, so it is held to the same
 * budget scrutiny as a lesson that won a slot: the fifth was bought by the
 * `inconclusive` carve-out, without which an unreachable corpus reads as a
 * definitive "no rule exists".
 *
 * Exported because a subagent never sees the SessionStart prefix this normally
 * rides in — `subagent-injection.ts` prepends the same string, single-sourced.
 *
 * Its claims are positional: it must sit above the lesson block in every caller,
 * because it describes that block ("below") and scopes those push triggers to
 * what happens after it. A subagent block is selected by `agent_type` with no
 * file involved, so a flat "injection is file-triggered" would read as a denial
 * of the lessons printed underneath it.
 */
export const RECALL_AFFORDANCE = [
  '### Recall',
  '',
  'The lessons below, if any, are all you were given up front. After that a block is pushed only for a',
  'file you are about to edit, or a prompt the corpus matches — exploring and reviewing usually get none.',
  'Search `marvel_search_lessons` before you decide, and again to recover a lesson that has scrolled out',
  'of context. No match means no rule was recorded, not that the topic is unconstrained. A result marked',
  '`inconclusive` never reached the corpus — read its `note`, re-query, and conclude nothing from it.',
].join('\n');

/**
 * Format session-scoped pack lessons for SessionStart's `additionalContext`
 * (the field the model reads; `systemMessage` is shown to the user only).
 *
 * Returns a single block: the Recall affordance, then every lesson from packs
 * with `inject_policy: 'session'`, then the constitution — a list of the lessons
 * marked `scope: 'universal'`, drawn from every pack regardless of policy, each
 * by the moment it applies and the id that fetches its rule. Designed to
 * be embedded once in the session prefix so the same lessons don't re-inject
 * (and re-cache) on every Edit.
 *
 * Never empty: the Recall block describes the search tool, not the packs, so it
 * is stated even when a checkout has neither session-policy nor universal
 * lessons. That thin-corpus case is precisely where pull matters most.
 */
export async function getSessionContext(
  maxChars: number = SESSION_CONTEXT_LIMITS.MAX_CHARS,
): Promise<string> {
  const { packs } = await loadAllPacks();
  const selection = selectSessionLessons(packs, maxChars);
  // A rule that silently doesn't render reads exactly like a rule that was
  // never written, so the limit has to announce what it left out.
  if (selection.omitted.length > 0) {
    console.error(
      `[marvel] session context over ${maxChars} chars — ${selection.omitted.length} universal lesson(s) not listed: ${selection.omitted.map(({ lesson }) => lesson.title).join('; ')}`,
    );
  }
  return renderSessionContext(selection);
}

export interface PackLesson {
  pack: string;
  lesson: Lesson;
}

/** What the session context states and lists, and what its size limit left out. */
export interface SessionLessons {
  /** Session-policy packs with the lessons each one states in full. */
  packs: { pack: string; lessons: Lesson[] }[];
  /** Universal lessons listed by the moment they apply, in the order listed. */
  universal: PackLesson[];
  /** Universal lessons whose line did not fit. */
  omitted: PackLesson[];
}

export const SITUATION_TRIGGERS_HEADING = '### Situation triggers';

/**
 * Heads the list of universal lessons' situation triggers. The list carries no
 * lesson body: an agent about to break one of these rules does not know it is
 * at a decision point, so it would not search, and a line it recognises is
 * what sends it to the body.
 */
export const UNIVERSAL_INDEX_INSTRUCTION =
  'Each line is the situation trigger of a rule that holds whatever file is open: it names a moment, not the rule. When a line matches what you are about to do, read the rule before you act: call `marvel_search_lessons` with `id` set to the code that ends the line.';

/** Stated in place of the situation triggers that did not fit. */
export const OMITTED_RULES_WARNING =
  '_Some situation triggers were omitted here to fit the size limit. Their rules still apply: search `marvel_search_lessons` to read them._';

const UNGROUPED_HEADING = 'Other';

/** The heading a universal lesson's situation trigger is listed under. */
export function universalIndexHeading(lesson: Lesson): string {
  return lesson.domain ? LESSON_DOMAINS[lesson.domain] : UNGROUPED_HEADING;
}

/**
 * One line of the list. A lesson that reached here without a situation trigger
 * got past the lesson lint; its title stands in so it is listed, not lost.
 */
export function universalIndexLine({ pack, lesson }: PackLesson): string {
  return `- ${lesson.applies_when ?? lesson.title} \`${lessonId(pack, lesson.title)}\``;
}

function sessionPackLessons(packs: LoadedPack[]): SessionLessons['packs'] {
  const sections: SessionLessons['packs'] = [];
  let totalLessons = 0;
  for (const pack of packs.filter((p) => p.metadata.inject_policy === 'session')) {
    if (totalLessons >= INJECTION_LIMITS.MAX_TOTAL_LESSONS) break;

    // Sort by confidence × decay; same ordering rules as per-edit injection,
    // minus the recent-correction boost (no file context here).
    const lessons = sortLessonsByRelevance(pack.lessons, [], pack.name).slice(
      0,
      Math.min(
        INJECTION_LIMITS.MAX_LESSONS_PER_PACK,
        INJECTION_LIMITS.MAX_TOTAL_LESSONS - totalLessons,
      ),
    );
    if (lessons.length === 0) continue;

    sections.push({ pack: pack.name, lessons });
    totalLessons += lessons.length;
  }
  return sections;
}

const sessionEntry = (lesson: Lesson): string => `- **${lesson.title}**\n  ${lesson.actionable}`;

/**
 * Choose what the session context states and lists within `maxChars`.
 *
 * Every universal lesson is listed when the list fits, which it does with room
 * to spare: a line is bounded by `LESSON_FIELD_LIMITS.APPLIES_WHEN`. The limit
 * is a guard for a caller with little room left, and it takes lines off the end
 * of the list. Fit is measured on the rendered text, so the two cannot disagree.
 */
export function selectSessionLessons(
  packs: LoadedPack[],
  maxChars: number = SESSION_CONTEXT_LIMITS.MAX_CHARS,
): SessionLessons {
  const sections = sessionPackLessons(packs);
  // A universal lesson its own session pack already states is not listed as well.
  const inPackSection = new Set(sections.flatMap((section) => section.lessons));
  const headings: string[] = [...Object.values(LESSON_DOMAINS), UNGROUPED_HEADING];
  const headingOrder = ({ lesson }: PackLesson): number =>
    headings.indexOf(universalIndexHeading(lesson));
  const listed = selectUniversalLessons(packs)
    .filter(({ lesson }) => !inPackSection.has(lesson))
    // Stable, so pack then title still orders the lines under one heading.
    .sort((a, b) => headingOrder(a) - headingOrder(b));

  let kept = listed.length;
  const select = (): SessionLessons => ({
    packs: sections,
    universal: listed.slice(0, kept),
    omitted: listed.slice(kept),
  });
  while (kept > 0 && renderSessionContext(select()).length > maxChars) kept -= 1;
  return select();
}

export function renderSessionContext(selection: SessionLessons): string {
  // First, not last. Unconditional because the affordance describes the search
  // tool rather than the packs, so gating it on whether a pack happens to carry
  // session-policy or universal lessons is a category error.
  //
  // Position is load-bearing, not cosmetic: `buildCompactReinjection` embeds this
  // whole block and trims from the TAIL, so an affordance written last would be
  // the first thing dropped — in the one context where the agent has just lost
  // everything and most needs to be told it can search for it.
  const lines: string[] = ['## MARVEL Session Discipline', '', RECALL_AFFORDANCE, ''];

  for (const section of selection.packs) {
    lines.push(`### ${section.pack}`, '', ...section.lessons.map(sessionEntry), '');
  }

  // Drawn from every pack, not just the session-policy ones: `universal` is a
  // property of the lesson, and the packs holding these lessons are ordinary
  // relevance-policy packs whose per-edit slots we just freed.
  if (selection.universal.length > 0 || selection.omitted.length > 0) {
    lines.push(SITUATION_TRIGGERS_HEADING, '', UNIVERSAL_INDEX_INSTRUCTION, '');
    // Above the list for the same reason the affordance leads the block.
    if (selection.omitted.length > 0) lines.push(OMITTED_RULES_WARNING, '');
    let heading: string | undefined;
    for (const entry of selection.universal) {
      const next = universalIndexHeading(entry.lesson);
      if (next !== heading) {
        if (heading !== undefined) lines.push('');
        lines.push(`**${next}**`);
        heading = next;
      }
      lines.push(universalIndexLine(entry));
    }
    if (selection.universal.length > 0) lines.push('');
  }

  return lines.join('\n');
}

/**
 * Collect the lessons marked `scope: 'universal'` across every pack.
 *
 * Ordered deterministically (pack name, then title) rather than by decay or
 * utility: the constitution is emitted once per session and re-emitted after
 * compaction, and a stable order means those two renderings match instead of
 * reading as two different rule sets.
 */
export function selectUniversalLessons(packs: LoadedPack[]): PackLesson[] {
  return packs
    .flatMap((pack) =>
      pack.lessons
        .filter((l) => l.scope === 'universal')
        .map((lesson) => ({ pack: pack.name, lesson })),
    )
    .sort((a, b) => a.pack.localeCompare(b.pack) || a.lesson.title.localeCompare(b.lesson.title));
}

/**
 * Compute version hash for a pack directory (async)
 */
export async function computePackHash(packDir: string): Promise<string> {
  const hash = createHash('sha256');
  const files = ['pack.json', 'lessons.jsonl', 'guardrails.md', 'README.md'];

  for (const file of files) {
    const filePath = path.join(packDir, file);
    try {
      const content = await fs.readFile(filePath);
      hash.update(content);
    } catch {
      // File doesn't exist, skip
    }
  }

  return hash.digest('hex').slice(0, 8);
}

// formatTimeAgo and truncate are imported from '../types/implicit-marvel'
