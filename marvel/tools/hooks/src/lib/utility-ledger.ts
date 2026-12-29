/**
 * Lesson utility ledger.
 *
 * Aggregates per-lesson utility signals from recent runs into
 * `marvel/runs/_aggregate/lesson-utility.jsonl`. The signal we have today
 * is good enough to spot lessons that are pulling their weight vs.
 * lessons that surface but never seem to help:
 *
 *   inject_count        — how many times this lesson was injected
 *   correction_count    — injections followed within a short window by a
 *                         correction in the same category; counted once per
 *                         injection, so it can never exceed inject_count
 *   correction_rate     — correction_count / inject_count, always in [0,1]
 *   confidence_at_promote — Lesson.context.confidence_after when stored
 *   age_days            — days since last_validated_at (or timestamp)
 *
 * The SessionEnd handler (`hooks/session-end.ts`) calls `writeUtilityLedger`
 * when a session ends; the aggregator scans up to N most-recent runs
 * (default 50). Output is one line per lesson, lessons sorted by
 * (correction_rate desc, inject_count desc) so the top of the file is the
 * highest-noise lessons. `/marvel-status --utility` reads this file.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Guidance, RunState } from '../types/implicit-marvel';
import { resolveCategoryToPack } from '../types/implicit-marvel';
import type { LegacyLesson, Lesson } from '../guardrails/lesson';
import { normalizeLesson } from '../guardrails/lesson';
import { decayInfo } from './decay';
import { readRunOutcome, type RunOutcomeLabel } from './verification-outcome';
import { readInjections } from './injection-log';

export interface LessonUtilityRow {
  pack: string;
  title: string;
  inject_count: number;
  correction_count: number;
  correction_rate: number;
  /** Distinct runs that injected this lesson and produced a graded outcome. */
  outcome_runs: number;
  /** Fraction of `outcome_runs` whose outcome label was fail/mixed. */
  bad_run_rate: number;
  confidence_at_promote?: number;
  age_days: number;
  decay_multiplier: number;
  last_seen: string;
}

interface RunSummary {
  runId: string;
  runDir: string;
  injections: { pack: string; title: string; timestamp: string }[];
  corrections: { category?: string; timestamp: string }[];
  /** Outcome label for this run (outcome.json), if one was written. */
  outcomeLabel?: RunOutcomeLabel;
  endedAt?: string;
}

const CORRECTION_WINDOW_MS = 30 * 60 * 1000;

function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

function readJson<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function summarizeRun(runDir: string): RunSummary | null {
  const runStatePath = path.join(runDir, 'run.json');
  const runState = readJson<RunState>(runStatePath);
  if (!runState) return null;

  // Read injections primarily from the DURABLE log (injections.jsonl) — recentActivity is a small
  // ring buffer that every tool call evicts from, so injection events rarely survive to here. MERGE the two sources (dedup by pack::title::timestamp)
  // rather than either/or: appendInjection is fail-open, so a failed durable write leaves that
  // injection only in recentActivity — the union recovers it (and legacy runs predating the durable
  // log still work). Double-counting is impossible because both record the same (pack,title,ts).
  const injections: { pack: string; title: string; timestamp: string }[] = [];
  const seen = new Set<string>();
  const addInjection = (pack: string, title: string, timestamp: string): void => {
    const key = `${pack}::${title}::${timestamp}`;
    if (seen.has(key)) return;
    seen.add(key);
    injections.push({ pack, title, timestamp });
  };
  for (const rec of readInjections(runDir)) {
    for (const { pack, title } of rec.lessons) addInjection(pack, title, rec.timestamp);
  }
  for (const evt of runState.recentActivity ?? []) {
    if (evt.type !== 'injection') continue;
    const lessons = evt.details?.lessons ?? [];
    for (const { pack, title } of lessons) addInjection(pack, title, evt.timestamp);
  }

  const guidance = readJsonl<Guidance>(path.join(runDir, 'guidance.jsonl'));
  const corrections = guidance
    .filter((g) => g.type === 'correction')
    .map((g) => ({ category: g.category, timestamp: g.timestamp }));

  return {
    runId: runState.runId,
    runDir,
    injections,
    corrections,
    outcomeLabel: readRunOutcome(runDir)?.label,
    endedAt: runState.endedAt,
  };
}

/**
 * The `limit` most recently touched run directories, newest first.
 *
 * Every reader of the run corpus must agree on which runs are "recent" and which directories
 * are runs at all (`_aggregate` and `.cache` are not), so the walk lives here once.
 */
export function listRecentRunDirs(marvelRoot: string, limit: number): string[] {
  const runsDir = path.join(marvelRoot, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const candidates: { name: string; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue; // skip _aggregate, .cache
    if (entry.name.startsWith('_')) continue;
    try {
      const stat = fs.statSync(path.join(runsDir, entry.name, 'run.json'));
      candidates.push({ name: entry.name, mtime: stat.mtimeMs });
    } catch {
      /* dirs without run.json */
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates.slice(0, limit).map((c) => path.join(runsDir, c.name));
}

function gatherRecentRuns(marvelRoot: string, limit: number): RunSummary[] {
  return listRecentRunDirs(marvelRoot, limit)
    .map((dir) => summarizeRun(dir))
    .filter((s): s is RunSummary => s !== null);
}

interface PerLessonAccum {
  pack: string;
  title: string;
  inject_count: number;
  correction_count: number;
  last_seen: number;
  category?: string;
  /** Distinct runs that injected this lesson and carried an outcome label. */
  outcomeRunIds: Set<string>;
  /** Subset of outcomeRunIds whose label was fail/mixed. */
  badRunIds: Set<string>;
}

function correlate(
  summaries: RunSummary[],
  packCategories: Map<string, string[]>,
): Map<string, PerLessonAccum> {
  const out = new Map<string, PerLessonAccum>();
  for (const run of summaries) {
    for (const inj of run.injections) {
      const key = `${inj.pack}::${inj.title}`;
      const slot =
        out.get(key) ??
        ({
          pack: inj.pack,
          title: inj.title,
          inject_count: 0,
          correction_count: 0,
          last_seen: 0,
          outcomeRunIds: new Set<string>(),
          badRunIds: new Set<string>(),
        });
      slot.inject_count++;
      const ts = Date.parse(inj.timestamp);
      if (Number.isFinite(ts) && ts > slot.last_seen) slot.last_seen = ts;

      // Per-run outcome accounting — Sets dedup multiple injections
      // of the same lesson within one run, so this is a per-RUN rate.
      if (run.outcomeLabel) {
        slot.outcomeRunIds.add(run.runId);
        if (run.outcomeLabel === 'fail' || run.outcomeLabel === 'mixed') {
          slot.badRunIds.add(run.runId);
        }
      }
      out.set(key, slot);

      // Count injections that were FOLLOWED by an attributable correction —
      // at most one per injection, hence the break. Counting every matching
      // correction would let correction_count exceed inject_count (5 injections
      // each trailed by 2 corrections give a "rate" of 2.0), and that number
      // goes verbatim into lesson-utility.jsonl and retirement-queue.jsonl for
      // humans to read. Only when the correction's category overlaps the
      // pack's declared categories: without that filter every cross-pack
      // injection would get blamed for unrelated corrections that happened
      // to fire in the same time window.
      const injTs = Date.parse(inj.timestamp);
      if (!Number.isFinite(injTs)) continue;
      const cats = packCategories.get(inj.pack) ?? [];
      for (const corr of run.corrections) {
        const corrTs = Date.parse(corr.timestamp);
        if (!Number.isFinite(corrTs)) continue;
        if (corrTs <= injTs || corrTs - injTs > CORRECTION_WINDOW_MS) continue;
        // No category on the correction → conservatively count it (legacy
        // guidance.jsonl rows may lack the field). Otherwise the correction
        // counts when its category is in the pack's declared categories OR when
        // its detector category resolves to the injecting pack — without the resolve,
        // correction_count would stay 0 for every aliased pack.
        if (
          corr.category &&
          cats.length > 0 &&
          !cats.includes(corr.category) &&
          resolveCategoryToPack(corr.category) !== inj.pack
        ) {
          continue;
        }
        slot.correction_count++;
        break;
      }
    }
  }
  return out;
}

interface PackLessonsIndex {
  byTitle: Map<string, { pack: string; lesson: Lesson }>;
}

function indexPackLessons(marvelRoot: string): PackLessonsIndex {
  const idx: PackLessonsIndex = { byTitle: new Map() };
  const packsDir = path.join(marvelRoot, 'packs');
  if (!fs.existsSync(packsDir)) return idx;
  for (const pack of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!pack.isDirectory()) continue;
    if (pack.name.startsWith('_') || pack.name.startsWith('.')) continue;
    const lessonsPath = path.join(packsDir, pack.name, 'lessons.jsonl');
    if (!fs.existsSync(lessonsPath)) continue;
    for (const line of fs.readFileSync(lessonsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        // Through normalizeLesson, not a raw parse: the other half of this key
        // (the injection log) is written from loaded lessons, so a raw title
        // here would derive the two halves differently and a sanitized lesson
        // could never be looked up again — it would silently drop out of
        // demotion and retirement, which is the one thing a noisy lesson most
        // needs. One canonical form, established at one seam.
        const lesson = normalizeLesson(JSON.parse(line) as LegacyLesson);
        if (lesson.title) {
          idx.byTitle.set(`${pack.name}::${lesson.title}`, { pack: pack.name, lesson });
        }
      } catch {
        /* skip */
      }
    }
  }
  return idx;
}

/**
 * Read each pack's declared categories from pack.json. Used to filter
 * which corrections count against which pack's lessons.
 */
function indexPackCategories(marvelRoot: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const packsDir = path.join(marvelRoot, 'packs');
  if (!fs.existsSync(packsDir)) return out;
  for (const pack of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!pack.isDirectory()) continue;
    if (pack.name.startsWith('_') || pack.name.startsWith('.')) continue;
    const metaPath = path.join(packsDir, pack.name, 'pack.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        categories?: string[];
      };
      out.set(pack.name, meta.categories ?? []);
    } catch {
      /* skip */
    }
  }
  return out;
}

export interface UpdateOptions {
  marvelRoot: string;
  /** Max number of recent runs to scan (default 50). */
  recentRunLimit?: number;
  now?: number;
}

export function buildUtilityRows(opts: UpdateOptions): LessonUtilityRow[] {
  const limit = opts.recentRunLimit ?? 50;
  const now = opts.now ?? Date.now();
  const runs = gatherRecentRuns(opts.marvelRoot, limit);
  const packCategories = indexPackCategories(opts.marvelRoot);
  const accum = correlate(runs, packCategories);
  const index = indexPackLessons(opts.marvelRoot);

  const rows: LessonUtilityRow[] = [];
  for (const [key, slot] of accum) {
    const lessonInfo = index.byTitle.get(key);
    // A row for a lesson that no longer exists can never be looked up at
    // injection time, but it would still count toward the maturity threshold that
    // enables re-ranking, so a rewritten corpus could look mature with few live
    // lessons behind it. The ledger tracks the corpus, so rows retire with their lesson.
    if (!lessonInfo) continue;
    const lesson = lessonInfo.lesson;
    const decay = decayInfo(lesson, now);
    const outcomeRuns = slot.outcomeRunIds.size;
    rows.push({
      pack: slot.pack,
      title: slot.title,
      inject_count: slot.inject_count,
      correction_count: slot.correction_count,
      correction_rate: slot.inject_count === 0 ? 0 : slot.correction_count / slot.inject_count,
      outcome_runs: outcomeRuns,
      bad_run_rate: outcomeRuns === 0 ? 0 : slot.badRunIds.size / outcomeRuns,
      confidence_at_promote: lesson.context?.confidence_after,
      age_days: decay.ageDays,
      decay_multiplier: decay.multiplier,
      last_seen: new Date(slot.last_seen).toISOString(),
    });
  }
  rows.sort((a, b) => {
    if (b.correction_rate !== a.correction_rate) return b.correction_rate - a.correction_rate;
    return b.inject_count - a.inject_count;
  });
  return rows;
}

// --- utility-driven lesson demotion (flag-gated, demote-not-delete) ----------

/** Tunables for utility down-weighting. Off by default — opt in with the flag. */
export interface DemotionConfig {
  /** Gate for the injection-time down-weight. Retirement queue is unaffected. */
  enabled: boolean;
  /** Minimum injections before a lesson's rate is trusted (anti-noise floor). */
  minInjects: number;
  /** Max fraction of score removed at noise=1. */
  penalty: number;
  /** Multiplier floor — never demote below this (demote, never delete). */
  floor: number;
  /** Retirement-queue thresholds (human review, independent of `enabled`). */
  retireMinInjects: number;
  retireNoise: number;
}

const DEMOTION_DEFAULTS: Omit<DemotionConfig, 'enabled'> = {
  minInjects: 5,
  penalty: 0.6,
  floor: 0.3,
  retireMinInjects: 8,
  retireNoise: 0.6,
};

function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** The ledger counts as mature once it holds at least this many trustworthy-rate rows. */
export const AUTO_ENABLE_MIN_MATURE_ROWS = 5;

/** Ledger maturity signal (computed by `getUtilityDownWeightLookup`). */
export interface DemotionMaturity {
  /** Ledger rows whose `inject_count >= minInjects` — i.e. lessons with a trustworthy noise rate. */
  matureRows: number;
}

/**
 * The down-weight enables ONLY on explicit `MARVEL_UTILITY_DEMOTION=1/true`, never on ledger
 * maturity: `correction_rate` attributes by 30-minute co-occurrence, not content, so it can demote
 * the very lessons those corrections agree with. The ledger keeps recording either way, and the
 * retirement queue (human review) is unaffected by `enabled`.
 */
export function getDemotionConfig(_maturity?: DemotionMaturity): DemotionConfig {
  const raw = process.env.MARVEL_UTILITY_DEMOTION;
  const explicitOn = raw === '1' || raw === 'true';
  return {
    enabled: explicitOn,
    minInjects: envNum('MARVEL_UTILITY_DEMOTION_MIN_INJECTS', DEMOTION_DEFAULTS.minInjects),
    penalty: envNum('MARVEL_UTILITY_DEMOTION_PENALTY', DEMOTION_DEFAULTS.penalty),
    floor: envNum('MARVEL_UTILITY_DEMOTION_FLOOR', DEMOTION_DEFAULTS.floor),
    retireMinInjects: envNum(
      'MARVEL_UTILITY_RETIRE_MIN_INJECTS',
      DEMOTION_DEFAULTS.retireMinInjects,
    ),
    retireNoise: envNum('MARVEL_UTILITY_RETIRE_NOISE', DEMOTION_DEFAULTS.retireNoise),
  };
}

/**
 * Per-lesson noise signal in [0,1]: the rate at which injecting this lesson is
 * followed by a correction attributable to it (30-minute window, filtered to
 * the pack's declared categories).
 *
 * `bad_run_rate` is deliberately NOT part of this. It is a run-level label
 * charged to every lesson injected anywhere in the run, so a lesson is punished
 * for a correction about something else entirely, and one with no corrections
 * of its own could be demoted on this term alone. It is
 * also double-counting: `gradeOutcome` already labels a run `mixed` on any
 * correction, so the run term is an uncalibrated copy of the correction signal
 * sprayed across unrelated lessons. The field stays on the row for
 * observability; it just doesn't move ranking.
 *
 * The clamp is for rows read back off disk, not for rows this build writes:
 * `correlate` counts each injection at most once, so a freshly-computed
 * `correction_rate` is already in range. A ledger on disk may come from another
 * version and carry rates above 1, and it is read at injection time.
 */
export function noiseScore(row: LessonUtilityRow): number {
  return Math.max(0, Math.min(1, row.correction_rate));
}

/**
 * Injection-time down-weight multiplier in [floor, 1]. Returns 1 (no change)
 * until a lesson has >= minInjects samples, so a single bad run can't bury a
 * lesson. Demote-not-delete: floored so the lesson still ranks, just lower.
 */
export function utilityDownWeight(
  row: LessonUtilityRow,
  config: DemotionConfig = getDemotionConfig(),
): number {
  if (row.inject_count < config.minInjects) return 1;
  const factor = 1 - config.penalty * noiseScore(row);
  return Math.max(config.floor, Math.min(1, factor));
}

export interface RetirementCandidate {
  pack: string;
  title: string;
  inject_count: number;
  correction_rate: number;
  bad_run_rate: number;
  noise: number;
  flagged_at: string;
}

/**
 * Lessons noisy enough to warrant HUMAN review (never auto-deleted). Written to
 * runs/_aggregate/retirement-queue.jsonl and surfaced in /marvel-status.
 */
export function buildRetirementQueue(
  rows: LessonUtilityRow[],
  flaggedAt: string,
  config: DemotionConfig = getDemotionConfig(),
): RetirementCandidate[] {
  const out: RetirementCandidate[] = [];
  for (const r of rows) {
    if (r.inject_count < config.retireMinInjects) continue;
    const noise = noiseScore(r);
    if (noise < config.retireNoise) continue;
    out.push({
      pack: r.pack,
      title: r.title,
      inject_count: r.inject_count,
      correction_rate: r.correction_rate,
      bad_run_rate: r.bad_run_rate,
      noise,
      flagged_at: flaggedAt,
    });
  }
  out.sort((a, b) => b.noise - a.noise);
  return out;
}

/**
 * Write the utility ledger atomically. Called from the SessionEnd handler.
 * Best-effort: never throws.
 */
export function writeUtilityLedger(opts: UpdateOptions): { path: string; rows: number } | null {
  try {
    const rows = buildUtilityRows(opts);
    const aggDir = path.join(opts.marvelRoot, 'runs', '_aggregate');
    fs.mkdirSync(aggDir, { recursive: true });
    const ledgerPath = path.join(aggDir, 'lesson-utility.jsonl');
    const tmp = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.renameSync(tmp, ledgerPath);

    // Refresh the human-reviewable retirement queue (demote-not-delete). Always
    // computed (independent of the demotion flag) — it's a diagnostic list, not
    // an action. Best-effort.
    try {
      const queue = buildRetirementQueue(rows, new Date(opts.now ?? Date.now()).toISOString());
      const qPath = path.join(aggDir, 'retirement-queue.jsonl');
      const qTmp = `${qPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(
        qTmp,
        queue.map((c) => JSON.stringify(c)).join('\n') + (queue.length ? '\n' : ''),
      );
      fs.renameSync(qTmp, qPath);
    } catch {
      /* best-effort — queue is diagnostic only */
    }

    return { path: ledgerPath, rows: rows.length };
  } catch {
    return null;
  }
}

/** Read the current retirement queue (human-review list). */
export function readRetirementQueue(marvelRoot: string): RetirementCandidate[] {
  return readJsonl<RetirementCandidate>(
    path.join(marvelRoot, 'runs', '_aggregate', 'retirement-queue.jsonl'),
  );
}

// --- injection-time lookup (cached; only touched when the flag is on) --------

let utilityIndexCache: { mtimeMs: number; index: Map<string, LessonUtilityRow> } | null = null;

/**
 * Load the utility ledger into a `${pack}::${title}` → row map, cached by file
 * mtime so the injection hot path doesn't re-read/parse on every edit.
 */
export function loadUtilityIndex(marvelRoot: string): Map<string, LessonUtilityRow> {
  const ledgerPath = path.join(marvelRoot, 'runs', '_aggregate', 'lesson-utility.jsonl');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(ledgerPath).mtimeMs;
  } catch {
    return new Map();
  }
  if (utilityIndexCache && utilityIndexCache.mtimeMs === mtimeMs) {
    return utilityIndexCache.index;
  }
  const index = new Map<string, LessonUtilityRow>();
  for (const row of readJsonl<LessonUtilityRow>(ledgerPath)) {
    if (row?.pack && row?.title) index.set(`${row.pack}::${row.title}`, row);
  }
  utilityIndexCache = { mtimeMs, index };
  return index;
}

/** Reset the in-process index cache (tests). */
export function clearUtilityIndexCache(): void {
  utilityIndexCache = null;
}

/**
 * Build a `(packName, title) → down-weight` lookup for injection ranking, or
 * `undefined` when the demotion flag is off (no fs cost, identity behavior).
 * The down-weights are precomputed per row so the sort comparator stays cheap.
 */
export function getUtilityDownWeightLookup(
  marvelRoot: string,
): ((packName: string, title: string) => number) | undefined {
  const index = loadUtilityIndex(marvelRoot);
  if (index.size === 0) return undefined;
  // Only rows whose inject_count clears the minInjects floor have a trustworthy noise rate.
  const minInjects = envNum('MARVEL_UTILITY_DEMOTION_MIN_INJECTS', DEMOTION_DEFAULTS.minInjects);
  let matureRows = 0;
  for (const row of index.values()) if (row.inject_count >= minInjects) matureRows++;
  const config = getDemotionConfig({ matureRows });
  if (!config.enabled) return undefined;
  return (packName, title) => {
    const row = index.get(`${packName}::${title}`);
    return row ? utilityDownWeight(row, config) : 1;
  };
}

// --- salience up-weight -----------------------------------------------------

/**
 * Salience tuning. A lesson that has been injected enough times (`minInjects`)
 * and is rarely corrected is "load-bearing" — Generative Agents rank on
 * importance, not just relevance + recency. We up-weight by HEEDED rate (1 −
 * correction_rate), scaled by volume, NOT by raw injection count: a
 * frequently-injected-but-often-corrected lesson must not be entrenched (the
 * self-reinforcing-error risk the memory-poisoning literature warns of).
 */
export const SALIENCE_DEFAULTS = {
  /** Minimum injections before the heeded rate is trustworthy. Mirrors demotion. */
  minInjects: DEMOTION_DEFAULTS.minInjects,
  /** Injections at which volume scaling saturates. */
  refInjects: 20,
  /** Maximum multiplicative boost (salience ∈ [1, 1 + maxBoost]). */
  maxBoost: 0.5,
  /**
   * Above this `noiseScore`, give NO boost. Salience and demotion act on the
   * same conf tier, so they must read the same signal or they net-reverse each
   * other — a lesson lifted by one and pushed down by the other lands wherever
   * the constants happen to cancel. Both call `noiseScore`; keep it that way.
   */
  maxNoise: 0.2,
};

/**
 * Per-lesson salience multiplier (≥ 1). Identity for lessons below the injection
 * floor or whose `noiseScore` exceeds `maxNoise`; up to `1 + maxBoost` for a
 * high-volume, low-noise ("pristine") lesson. Keyed on the SAME noise the
 * demotion down-weight uses so the two never net-reverse each other.
 */
export function utilitySalience(
  row: LessonUtilityRow,
  opts: typeof SALIENCE_DEFAULTS = SALIENCE_DEFAULTS,
): number {
  if (row.inject_count < opts.minInjects) return 1;
  const noise = noiseScore(row);
  if (noise > opts.maxNoise) return 1; // noisy → no lift; let demotion act
  const clean = 1 - noise; // 1 = pristine
  const volume = Math.min(row.inject_count / opts.refInjects, 1);
  return 1 + opts.maxBoost * clean * volume;
}

/**
 * Build a `(packName, title) → salience up-weight` lookup for injection ranking,
 * or `undefined` when there's no trustworthy data (no mature rows). Unlike the
 * down-weight this is NOT gated by the demotion kill-switch — re-ordering by
 * proven usefulness never suppresses a lesson, so it's safe whenever data
 * exists. Explicit `MARVEL_UTILITY_SALIENCE=0` disables it.
 */
export function getUtilitySalienceLookup(
  marvelRoot: string,
): ((packName: string, title: string) => number) | undefined {
  const flag = process.env.MARVEL_UTILITY_SALIENCE;
  if (flag === '0' || flag === 'false') return undefined;

  const index = loadUtilityIndex(marvelRoot);
  if (index.size === 0) return undefined;

  let matureRows = 0;
  for (const row of index.values()) {
    if (row.inject_count >= SALIENCE_DEFAULTS.minInjects) matureRows++;
  }
  // Only re-rank once the ledger is mature
  // enough to trust, not on the first injected lesson.
  if (matureRows < AUTO_ENABLE_MIN_MATURE_ROWS) return undefined;

  return (packName, title) => {
    const row = index.get(`${packName}::${title}`);
    return row ? utilitySalience(row) : 1;
  };
}

/**
 * Render the top-N rows as a Markdown table for /marvel-status --utility.
 */
export function renderTopUtility(rows: LessonUtilityRow[], n: number = 10): string {
  if (rows.length === 0) return '_No utility data yet — runs accumulate over time._';
  const lines: string[] = [];
  lines.push(`Top ${Math.min(n, rows.length)} highest-correction-rate lessons:`);
  lines.push('');
  lines.push('| Pack | Title | Inj | Corr | Rate | Decay |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const r of rows.slice(0, n)) {
    lines.push(
      `| ${r.pack} | ${r.title.slice(0, 50)} | ${r.inject_count} | ${r.correction_count} | ${(r.correction_rate * 100).toFixed(0)}% | ${(r.decay_multiplier * 100).toFixed(0)}% |`,
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Pack-level influence view (read-only, descriptive)
//
// Rolls the same recent-run corpus the utility ledger reads up to PACK grain:
// for each pack, how many distinct recent runs injected it, what fraction of
// the graded ones were bad, and how often a pack-attributable correction fired.
// Descriptive only — sorted by volume, never used to demote/promote/gate (the
// per-lesson down-weight does that). The rates are correlation, not causation: relevance-scored
// packs fire on the harder sessions, so the denominator is always shown.
// ---------------------------------------------------------------------------

export interface PackInfluenceRow {
  pack: string;
  /** Distinct recent runs that injected ≥1 lesson from this pack. */
  inject_runs: number;
  /** Distinct injecting runs that carried an outcome label. */
  outcome_runs: number;
  /** Subset of outcome_runs whose label was fail/mixed. */
  bad_runs: number;
  /** bad_runs / outcome_runs (0 when outcome_runs === 0). */
  bad_run_rate: number;
  /** Distinct injecting runs in which a pack-attributable correction fired. */
  correction_runs: number;
  /** correction_runs / inject_runs (0 when inject_runs === 0). */
  correction_run_rate: number;
  /** Most recent injection timestamp (ISO), or "" if none parseable. */
  last_seen: string;
}

interface PackInfluenceAccum {
  pack: string;
  injectRunIds: Set<string>;
  outcomeRunIds: Set<string>;
  badRunIds: Set<string>;
  correctionRunIds: Set<string>;
  lastSeen: number;
}

/**
 * Aggregate the recent-run corpus at distinct-run, pack grain. Reuses the same
 * `gatherRecentRuns` window (default 50) and category-attributed correction
 * logic as the per-lesson ledger, so the two views agree. NOT a roll-up of
 * `LessonUtilityRow` — summing per-lesson inject counts would multi-count a run
 * that fired several lessons from one pack; this counts each run once per pack.
 */
export function buildPackInfluenceRows(opts: UpdateOptions): PackInfluenceRow[] {
  const limit = opts.recentRunLimit ?? 50;
  const runs = gatherRecentRuns(opts.marvelRoot, limit);
  const packCategories = indexPackCategories(opts.marvelRoot);
  const acc = new Map<string, PackInfluenceAccum>();

  for (const run of runs) {
    // Distinct packs in this run + every injection timestamp per pack (the
    // latter feeds the correction-after-injection window check below). A pack
    // with only unparseable timestamps still registers as injected (empty
    // array) so it counts toward inject_runs.
    const injTimesByPack = new Map<string, number[]>();
    for (const inj of run.injections) {
      if (!injTimesByPack.has(inj.pack)) injTimesByPack.set(inj.pack, []);
      const ts = Date.parse(inj.timestamp);
      if (Number.isFinite(ts)) injTimesByPack.get(inj.pack)!.push(ts);
    }

    for (const [pack, injTimes] of injTimesByPack) {
      const slot =
        acc.get(pack) ??
        ({
          pack,
          injectRunIds: new Set<string>(),
          outcomeRunIds: new Set<string>(),
          badRunIds: new Set<string>(),
          correctionRunIds: new Set<string>(),
          lastSeen: 0,
        });

      slot.injectRunIds.add(run.runId);
      for (const ts of injTimes) if (ts > slot.lastSeen) slot.lastSeen = ts;

      if (run.outcomeLabel) {
        slot.outcomeRunIds.add(run.runId);
        if (run.outcomeLabel === 'fail' || run.outcomeLabel === 'mixed') {
          slot.badRunIds.add(run.runId);
        }
      }

      // A run counts as a "correction run" for this pack when ≥1 correction
      // fired in-window after one of the pack's injections AND its category is
      // attributable to the pack (same filter as the per-lesson `correlate`).
      const cats = packCategories.get(pack) ?? [];
      const attributable = run.corrections.some((corr) => {
        const corrTs = Date.parse(corr.timestamp);
        if (!Number.isFinite(corrTs)) return false;
        const inWindow = injTimes.some(
          (injTs) => corrTs > injTs && corrTs - injTs <= CORRECTION_WINDOW_MS,
        );
        if (!inWindow) return false;
        if (
          corr.category &&
          cats.length > 0 &&
          !cats.includes(corr.category) &&
          resolveCategoryToPack(corr.category) !== pack
        ) {
          return false;
        }
        return true;
      });
      if (attributable) slot.correctionRunIds.add(run.runId);

      acc.set(pack, slot);
    }
  }

  const rows: PackInfluenceRow[] = [];
  for (const slot of acc.values()) {
    const inject_runs = slot.injectRunIds.size;
    const outcome_runs = slot.outcomeRunIds.size;
    const bad_runs = slot.badRunIds.size;
    const correction_runs = slot.correctionRunIds.size;
    rows.push({
      pack: slot.pack,
      inject_runs,
      outcome_runs,
      bad_runs,
      bad_run_rate: outcome_runs > 0 ? bad_runs / outcome_runs : 0,
      correction_runs,
      correction_run_rate: inject_runs > 0 ? correction_runs / inject_runs : 0,
      last_seen: slot.lastSeen > 0 ? new Date(slot.lastSeen).toISOString() : '',
    });
  }
  // Sorted by volume (where the injection budget goes), NOT by bad-run rate —
  // the rates are descriptive, not a ranking signal. Tiebreak on pack name.
  rows.sort((a, b) => b.inject_runs - a.inject_runs || a.pack.localeCompare(b.pack));
  return rows;
}

/**
 * Render the pack-influence table. Sorted by volume; every rate prints
 * its denominator so a low-N rate can't masquerade as a trend.
 */
export function renderPackInfluence(rows: PackInfluenceRow[], n: number = 10): string {
  if (rows.length === 0) return '_No pack-influence data yet — runs accumulate over time._';
  const lines: string[] = [];
  lines.push(
    `Pack influence — top ${Math.min(n, rows.length)} by volume. Correlation, not causation: relevance-scored packs fire on the harder sessions, so a rate flags where to look, not what to blame.`,
  );
  lines.push('');
  lines.push('| Pack | Inj runs | Graded | Bad-run rate | Correction rate | Last seen |');
  lines.push('| --- | ---: | ---: | --- | --- | --- |');
  for (const r of rows.slice(0, n)) {
    const bad =
      r.outcome_runs > 0
        ? `${(r.bad_run_rate * 100).toFixed(0)}% (${r.bad_runs}/${r.outcome_runs})`
        : '— (0)';
    const corr = `${(r.correction_run_rate * 100).toFixed(0)}% (${r.correction_runs}/${r.inject_runs})`;
    const seen = r.last_seen ? r.last_seen.slice(0, 10) : '—';
    lines.push(`| ${r.pack} | ${r.inject_runs} | ${r.outcome_runs} | ${bad} | ${corr} | ${seen} |`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Heeded-rate counterfactual (read-only)
//
// Connects "a lesson exists" to "outcomes improved". For each pack P, compare
// the rate of P-attributable corrections in runs that INJECTED P against runs that did not. A
// negative delta means: when P's lessons are shown, fewer corrections in P's own categories fire —
// the lessons are being heeded. Still correlational (the populations differ), and it sharpens as
// the loop accumulates data.
// ---------------------------------------------------------------------------

export interface HeededRow {
  pack: string;
  /** Recent runs that injected this pack. */
  injectedRuns: number;
  /** Fraction of injectedRuns with a P-attributable correction. */
  injectedCorrectionRate: number;
  /** Recent runs that did NOT inject this pack (the baseline population). */
  baselineRuns: number;
  /** Fraction of baselineRuns with a P-attributable correction. */
  baselineCorrectionRate: number;
  /** injectedCorrectionRate − baselineCorrectionRate. Negative ⇒ injecting P coincides with fewer P-corrections. */
  delta: number;
}

/** A run has a "P-attributable correction" when a correction's category maps to pack P. */
function runHasPackCorrection(run: RunSummary, pack: string, cats: string[]): boolean {
  return run.corrections.some((corr) => {
    if (!corr.category) return false;
    return cats.includes(corr.category) || resolveCategoryToPack(corr.category) === pack;
  });
}

/**
 * Build the per-pack heeded-rate rows. Only packs with at least `minInjected` injecting runs
 * are returned (rates over a handful of runs are noise). Sorted by the most-improved (most negative
 * delta) first.
 */
export function buildHeededRows(opts: UpdateOptions & { minInjected?: number }): HeededRow[] {
  const runs = gatherRecentRuns(opts.marvelRoot, opts.recentRunLimit ?? 50);
  const packCategories = indexPackCategories(opts.marvelRoot);
  const minInjected = opts.minInjected ?? 3;

  const rows: HeededRow[] = [];
  for (const [pack, cats] of packCategories) {
    const injected = runs.filter((r) => r.injections.some((i) => i.pack === pack));
    if (injected.length < minInjected) continue;
    const baseline = runs.filter((r) => !r.injections.some((i) => i.pack === pack));

    const injRate =
      injected.filter((r) => runHasPackCorrection(r, pack, cats)).length / injected.length;
    const baseRate =
      baseline.length > 0
        ? baseline.filter((r) => runHasPackCorrection(r, pack, cats)).length / baseline.length
        : 0;

    rows.push({
      pack,
      injectedRuns: injected.length,
      injectedCorrectionRate: injRate,
      baselineRuns: baseline.length,
      baselineCorrectionRate: baseRate,
      delta: injRate - baseRate,
    });
  }
  rows.sort((a, b) => a.delta - b.delta);
  return rows;
}

/** Render the heeded-rate table. */
export function renderHeeded(rows: HeededRow[]): string {
  if (rows.length === 0) return '_No heeded-rate data yet — packs need >=3 injecting runs._';
  const lines: string[] = [];
  lines.push(
    'Heeded rate — P-attributable correction rate when a pack is injected vs not. Negative delta ⇒ fewer corrections when shown (lessons heeded). Correlational: the injected/baseline populations differ.',
  );
  lines.push('');
  lines.push('| Pack | Injected (corr%) | Baseline (corr%) | Delta |');
  lines.push('| --- | --- | --- | ---: |');
  for (const r of rows) {
    const inj = `${(r.injectedCorrectionRate * 100).toFixed(0)}% (${r.injectedRuns})`;
    const base = `${(r.baselineCorrectionRate * 100).toFixed(0)}% (${r.baselineRuns})`;
    const delta = `${r.delta >= 0 ? '+' : ''}${(r.delta * 100).toFixed(0)}%`;
    lines.push(`| ${r.pack} | ${inj} | ${base} | ${delta} |`);
  }
  return lines.join('\n');
}
