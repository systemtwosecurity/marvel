/**
 * The events MARVEL sends off the machine. Adding an event means adding its properties type to
 * MarvelEventMap and its check to PROPERTY_CHECKS; callers of validateEvent do not change.
 */

import { SCRUB_KINDS, type ScrubKind } from '../lib/redact';
import {
  DISPOSITION_REASONS,
  DISPOSITIONS,
  FINDING_SEVERITIES,
  type Disposition,
  type DispositionReason,
  type FindingSeverity,
} from '../lib/retro-dispositions';

export const SCHEMA_VERSION = 1;
export const DETAIL_MAX_LENGTH = 500;
/** The same size as the scrubber's trace limit (`truncateForTrace`), counted in characters. */
export const CORRECTION_TEXT_MAX_LENGTH = 10_240;
export const ANONYMOUS_DISTINCT_ID = 'unknown-developer';
export const UNKNOWN_COMMIT = 'unknown';

export const GATES = ['push', 'ci'] as const;
export const RESOLUTIONS = ['refused', 'skipped', 'reported'] as const;
export const AGENTS = ['bugfix-agent', 'claude-code', 'codex', 'none'] as const;

export type Gate = (typeof GATES)[number];
export type Resolution = (typeof RESOLUTIONS)[number];
export type Agent = (typeof AGENTS)[number];

export interface StopProperties {
  rule: string;
  gate: Gate;
  resolution: Resolution;
  detail?: string;
  scrub_replacements?: number;
  author?: string;
  /** False when no GitHub login was found and the sender is identified by an email hash only. */
  author_known: boolean;
  agent: Agent;
  repo_commit: string;
  schema_version: typeof SCHEMA_VERSION;
  /** PostHog's own property: stops it deriving a location from the sender's IP address. */
  $geoip_disable: true;
}

/** How a lesson came to be injected: by the file edited, or by one of the code-matched triggers. */
export const INJECTION_TRIGGERS = ['path', 'command', 'content', 'failure'] as const;
export type InjectionTrigger = (typeof INJECTION_TRIGGERS)[number];

/** One lesson put in front of an agent. Carries ids only: no title, command or file text. */
export interface LessonInjectedProperties {
  lesson_id: string;
  pack: string;
  trigger: InjectionTrigger;
  author?: string;
  author_known: boolean;
  agent: Agent;
  repo_commit: string;
  schema_version: typeof SCHEMA_VERSION;
  $geoip_disable: true;
}

/** The fields every event carries: who sent it, from which commit, under which schema. */
export interface EventEnvelope {
  author?: string;
  author_known: boolean;
  agent: Agent;
  repo_commit: string;
  schema_version: typeof SCHEMA_VERSION;
  $geoip_disable: true;
}

/** One prompt that redirected the agent, with its text after the secrets scrubber. */
export interface CorrectionProperties extends EventEnvelope {
  text: string;
  /** Present when the text was longer than CORRECTION_TEXT_MAX_LENGTH and was cut. */
  text_truncated?: true;
  /** The pack the prompt's words point at. */
  category?: string;
  /** The skill the agent's last answer before the prompt ran under. */
  skill?: string;
  /** The delivery stage that skill is, from `tools/agent-skills/stages.json`. */
  stage?: string;
  /** The model that gave that answer. */
  model?: string;
}

export const SCRUB_SOURCES = ['correction', 'search'] as const;
export type ScrubSource = (typeof SCRUB_SOURCES)[number];

/** The scrubber replaced something in text that was sent. Carries counts only, never text. */
export interface ScrubProperties extends EventEnvelope {
  source: ScrubSource;
  replacements: number;
  kinds: Partial<Record<ScrubKind, number>>;
}

export const PACK_CHANGE_SOURCES = ['reflect', 'teach'] as const;
export const PACK_CHANGE_TARGETS = ['pack', 'skill'] as const;
export type PackChangeSource = (typeof PACK_CHANGE_SOURCES)[number];
export type PackChangeTarget = (typeof PACK_CHANGE_TARGETS)[number];

/** `marvel-reflect` or `marvel-teach` changed a pack or a skill. */
export interface PackChangedProperties extends EventEnvelope {
  source: PackChangeSource;
  target_kind: PackChangeTarget;
  target: string;
  /** The id of the stop rule the change answers, as `marvel_stop` sends it. */
  rule?: string;
}

/** The first human reply to one inline review finding, and the disposition read from it. */
export interface ReviewDispositionProperties extends EventEnvelope {
  /** `owner/name`. */
  repo: string;
  pr: number;
  finding_comment_id: number;
  reply_comment_id: number;
  /** The login that posted the finding, e.g. `claude[bot]`. */
  bot: string;
  severity: FindingSeverity;
  disposition: Disposition;
  reason?: DispositionReason;
  replier: string;
  /** False when the disposition was read from the reply's opening words. */
  from_marker: boolean;
}

export const SEARCH_MODES = ['query', 'id', 'surface'] as const;
export const INCONCLUSIVE_REASONS = [
  'corpus_unavailable',
  'unknown_id',
  'no_terms',
  'unknown_pack',
  'empty_pack',
] as const;
/** The tool's own input cap on `query`; the scrubbed text is cut to it again before sending. */
export const SEARCH_QUERY_MAX_LENGTH = 500;
/** `SEARCH_LIMITS.MAX`: a search never returns more lessons than this. */
export const SEARCH_HITS_MAX = 25;
export type SearchMode = (typeof SEARCH_MODES)[number];
export type InconclusiveReason = (typeof INCONCLUSIVE_REASONS)[number];

/** One `marvel_search_lessons` call, after it answered. Lesson ids only: no titles or rule text. */
export interface LessonSearchedProperties extends EventEnvelope {
  /** The MCP server process that answered, so searches join its start and stop. */
  server_id: string;
  mode: SearchMode;
  /** The query after the secrets scrubber. Absent for a lookup by id or a surface-only search. */
  query?: string;
  path_given: boolean;
  pack_given: boolean;
  matched: number;
  returned: number;
  dropped: number;
  lesson_ids: string[];
  inconclusive_reason?: InconclusiveReason;
  duration_ms: number;
}

export const BUILD_REASONS = ['missing', 'stale'] as const;
/** Why `marvel-mcp.sh` exited before starting the server, as it records it in the git directory. */
export const LAUNCH_FAILURES = [
  'node_missing',
  'dependencies_missing',
  'build_failed',
  'build_timed_out',
] as const;
export type BuildReason = (typeof BUILD_REASONS)[number];
export type LaunchFailure = (typeof LAUNCH_FAILURES)[number];

/** The lesson-search MCP server answered its client's handshake. */
export interface McpStartedProperties extends EventEnvelope {
  server_id: string;
  /** The launcher built the bundle before starting it. */
  built: boolean;
  build_reason?: BuildReason;
  build_seconds?: number;
  /** From process start to a connected transport. */
  ready_ms: number;
  /** The last launch before this one failed, and this start is the first since. */
  prior_launch_failure?: LaunchFailure;
  /** Unix seconds. */
  prior_launch_failed_at?: number;
}

export const MCP_STOP_REASONS = ['stdin_closed', 'sigint', 'sigterm', 'fatal'] as const;
export type McpStopReason = (typeof MCP_STOP_REASONS)[number];

/** The lesson-search MCP server is exiting. A start with no stop was killed or crashed. */
export interface McpStoppedProperties extends EventEnvelope {
  server_id: string;
  reason: McpStopReason;
  uptime_s: number;
  calls: number;
}

export interface MarvelEventMap {
  marvel_stop: StopProperties;
  marvel_lesson_injected: LessonInjectedProperties;
  marvel_correction: CorrectionProperties;
  marvel_scrub: ScrubProperties;
  marvel_pack_changed: PackChangedProperties;
  marvel_review_disposition: ReviewDispositionProperties;
  marvel_lesson_searched: LessonSearchedProperties;
  marvel_mcp_started: McpStartedProperties;
  marvel_mcp_stopped: McpStoppedProperties;
}

export type MarvelEventName = keyof MarvelEventMap;

export type MarvelEvent = {
  [Name in MarvelEventName]: { event: Name; properties: MarvelEventMap[Name] };
}[MarvelEventName];

export type ValidationResult = { ok: true; event: MarvelEvent } | { ok: false; errors: string[] };

const RULE_ID = /^[a-z0-9][a-z0-9:+._/-]{0,119}$/i;
const STAGE = /^[a-z0-9][a-z0-9:._/-]{0,63}$/i;
/** A GitHub App acts under its slug and `[bot]`. */
const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})(?:\[bot\])?$/i;
const COMMIT = /^[0-9a-f]{7,40}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9:._[\]/-]{0,63}$/i;

export function isGithubLogin(value: string): boolean {
  return GITHUB_LOGIN.test(value);
}

/** Whether a login belongs to a GitHub App, such as `renovate[bot]`, rather than a person. */
export function isBotLogin(value: string): boolean {
  return /\[bot\]$/i.test(value);
}

export function isStage(value: string): boolean {
  return STAGE.test(value);
}

/** A plugin's skill is named `plugin:skill`. */
const SKILL_NAME = /^[a-z0-9][a-z0-9:_-]{0,63}$/i;

export function isSkillName(value: string): boolean {
  return SKILL_NAME.test(value);
}

export function isModelId(value: string): boolean {
  return MODEL_ID.test(value);
}

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

const LESSON_ID = /^[0-9a-f]{8}$/;
const PACK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The checks every event shares: who sent it, from which commit, under which schema. */
function checkEnvelope(properties: Record<string, unknown>, keys: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const { author, agent } = properties;
  const commit = properties.repo_commit;
  if (author !== undefined && (typeof author !== 'string' || !isGithubLogin(author))) {
    errors.push('author must be a GitHub login');
  }
  if (properties.author_known !== (author !== undefined)) {
    errors.push('author_known must be true with an author and false without one');
  }
  if (!isOneOf(AGENTS, agent)) errors.push(`agent must be one of ${AGENTS.join(', ')}`);
  if (typeof commit !== 'string' || !(COMMIT.test(commit) || commit === UNKNOWN_COMMIT)) {
    errors.push('repo_commit must be a commit SHA');
  }
  if (properties.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  }
  if (properties.$geoip_disable !== true) errors.push('$geoip_disable must be true');
  for (const key of Object.keys(properties)) {
    if (!keys.has(key)) errors.push(`unknown property: ${key}`);
  }
  return errors;
}

const LESSON_INJECTED_KEYS = new Set<string>([
  'lesson_id',
  'pack',
  'trigger',
  'author',
  'author_known',
  'agent',
  'repo_commit',
  'schema_version',
  '$geoip_disable',
] satisfies (keyof LessonInjectedProperties)[]);

function checkLessonInjected(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { lesson_id: lessonId, pack, trigger } = properties;
  if (typeof lessonId !== 'string' || !LESSON_ID.test(lessonId)) {
    errors.push('lesson_id must be a lesson id');
  }
  if (typeof pack !== 'string' || !PACK_NAME.test(pack)) errors.push('pack must be a pack name');
  if (!isOneOf(INJECTION_TRIGGERS, trigger)) {
    errors.push(`trigger must be one of ${INJECTION_TRIGGERS.join(', ')}`);
  }
  return [...errors, ...checkEnvelope(properties, LESSON_INJECTED_KEYS)];
}

const STOP_KEYS = new Set<string>([
  'rule',
  'gate',
  'resolution',
  'detail',
  'scrub_replacements',
  'author',
  'author_known',
  'agent',
  'repo_commit',
  'schema_version',
  '$geoip_disable',
] satisfies (keyof StopProperties)[]);

function checkStop(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { rule, gate, resolution, detail } = properties;
  const replacements = properties.scrub_replacements;

  if (typeof rule !== 'string' || !RULE_ID.test(rule)) errors.push('rule must be a machine id');
  if (!isOneOf(GATES, gate)) errors.push(`gate must be one of ${GATES.join(', ')}`);
  if (!isOneOf(RESOLUTIONS, resolution)) {
    errors.push(`resolution must be one of ${RESOLUTIONS.join(', ')}`);
  }
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > DETAIL_MAX_LENGTH)) {
    errors.push(`detail must be text of at most ${DETAIL_MAX_LENGTH} characters`);
  }
  if (
    replacements !== undefined &&
    (typeof replacements !== 'number' || !Number.isInteger(replacements) || replacements < 1)
  ) {
    errors.push('scrub_replacements must be a positive whole number');
  }
  return [...errors, ...checkEnvelope(properties, STOP_KEYS)];
}

const ENVELOPE_KEYS = [
  'author',
  'author_known',
  'agent',
  'repo_commit',
  'schema_version',
  '$geoip_disable',
] satisfies (keyof EventEnvelope)[];

const CORRECTION_KEYS = new Set<string>([
  'text',
  'text_truncated',
  'category',
  'skill',
  'stage',
  'model',
  ...ENVELOPE_KEYS,
] satisfies (keyof CorrectionProperties)[]);

function checkCorrection(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { text, category, skill, stage, model } = properties;
  if (typeof text !== 'string' || text === '' || text.length > CORRECTION_TEXT_MAX_LENGTH) {
    errors.push(`text must be text of at most ${CORRECTION_TEXT_MAX_LENGTH} characters`);
  }
  if (properties.text_truncated !== undefined && properties.text_truncated !== true) {
    errors.push('text_truncated must be true when present');
  }
  if (category !== undefined && (typeof category !== 'string' || !PACK_NAME.test(category))) {
    errors.push('category must be a pack name');
  }
  if (skill !== undefined && (typeof skill !== 'string' || !isSkillName(skill))) {
    errors.push('skill must be a skill name');
  }
  if (stage !== undefined && (typeof stage !== 'string' || !isStage(stage))) {
    errors.push('stage must be a short id');
  }
  if (model !== undefined && (typeof model !== 'string' || !MODEL_ID.test(model))) {
    errors.push('model must be a model id');
  }
  return [...errors, ...checkEnvelope(properties, CORRECTION_KEYS)];
}

function isPositiveWholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

const SCRUB_KEYS = new Set<string>([
  'source',
  'replacements',
  'kinds',
  ...ENVELOPE_KEYS,
] satisfies (keyof ScrubProperties)[]);

function checkScrub(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { source, replacements, kinds } = properties;
  if (!isOneOf(SCRUB_SOURCES, source)) {
    errors.push(`source must be one of ${SCRUB_SOURCES.join(', ')}`);
  }
  if (!isPositiveWholeNumber(replacements)) {
    errors.push('replacements must be a positive whole number');
  }
  const counts = isRecord(kinds) ? Object.entries(kinds) : [];
  const kindsAreCounts =
    counts.length > 0 &&
    counts.every(([kind, count]) => isOneOf(SCRUB_KINDS, kind) && isPositiveWholeNumber(count));
  if (!kindsAreCounts) {
    errors.push('kinds must map scrubber kinds to positive whole numbers');
  } else if (
    isPositiveWholeNumber(replacements) &&
    counts.reduce((sum, [, count]) => sum + (count as number), 0) !== replacements
  ) {
    errors.push('kinds must add up to replacements');
  }
  return [...errors, ...checkEnvelope(properties, SCRUB_KEYS)];
}

const PACK_CHANGED_KEYS = new Set<string>([
  'source',
  'target_kind',
  'target',
  'rule',
  ...ENVELOPE_KEYS,
] satisfies (keyof PackChangedProperties)[]);

function checkPackChanged(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { source, target, rule } = properties;
  if (rule !== undefined && (typeof rule !== 'string' || !RULE_ID.test(rule))) {
    errors.push('rule must be a machine id');
  }
  if (!isOneOf(PACK_CHANGE_SOURCES, source)) {
    errors.push(`source must be one of ${PACK_CHANGE_SOURCES.join(', ')}`);
  }
  if (!isOneOf(PACK_CHANGE_TARGETS, properties.target_kind)) {
    errors.push(`target_kind must be one of ${PACK_CHANGE_TARGETS.join(', ')}`);
  }
  if (typeof target !== 'string' || !PACK_NAME.test(target)) {
    errors.push('target must be a pack or skill name');
  }
  return [...errors, ...checkEnvelope(properties, PACK_CHANGED_KEYS)];
}

const REVIEW_DISPOSITION_KEYS = new Set<string>([
  'repo',
  'pr',
  'finding_comment_id',
  'reply_comment_id',
  'bot',
  'severity',
  'disposition',
  'reason',
  'replier',
  'from_marker',
  ...ENVELOPE_KEYS,
] satisfies (keyof ReviewDispositionProperties)[]);

const REPO_NAME = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9._-]{1,100}$/i;

export function isRepoName(value: string): boolean {
  return REPO_NAME.test(value);
}

function checkReviewDisposition(properties: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const { repo, bot, severity, disposition, reason, replier } = properties;
  if (typeof repo !== 'string' || !isRepoName(repo)) errors.push('repo must be owner/name');
  for (const key of ['pr', 'finding_comment_id', 'reply_comment_id'] as const) {
    if (!isPositiveWholeNumber(properties[key])) errors.push(`${key} must be a positive whole number`);
  }
  if (typeof bot !== 'string' || !isGithubLogin(bot)) errors.push('bot must be a GitHub login');
  if (!isOneOf(FINDING_SEVERITIES, severity)) {
    errors.push(`severity must be one of ${FINDING_SEVERITIES.join(', ')}`);
  }
  if (!isOneOf(DISPOSITIONS, disposition)) {
    errors.push(`disposition must be one of ${DISPOSITIONS.join(', ')}`);
  }
  if (reason !== undefined && !isOneOf(DISPOSITION_REASONS, reason)) {
    errors.push(`reason must be one of ${DISPOSITION_REASONS.join(', ')}`);
  }
  if (typeof replier !== 'string' || !isGithubLogin(replier) || isBotLogin(replier)) {
    errors.push("replier must be a person's GitHub login");
  }
  if (typeof properties.from_marker !== 'boolean') errors.push('from_marker must be true or false');
  return [...errors, ...checkEnvelope(properties, REVIEW_DISPOSITION_KEYS)];
}

const SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function checkServerId(value: unknown): string[] {
  return typeof value === 'string' && SERVER_ID.test(value) ? [] : ['server_id must be a UUID'];
}

function checkCounts(properties: Record<string, unknown>, keys: readonly string[]): string[] {
  return keys
    .filter((key) => !isCount(properties[key]))
    .map((key) => `${key} must be a whole number of at least 0`);
}

function checkFlags(properties: Record<string, unknown>, keys: readonly string[]): string[] {
  return keys
    .filter((key) => typeof properties[key] !== 'boolean')
    .map((key) => `${key} must be true or false`);
}

const LESSON_SEARCHED_KEYS = new Set<string>([
  'server_id',
  'mode',
  'query',
  'path_given',
  'pack_given',
  'matched',
  'returned',
  'dropped',
  'lesson_ids',
  'inconclusive_reason',
  'duration_ms',
  ...ENVELOPE_KEYS,
] satisfies (keyof LessonSearchedProperties)[]);

function checkLessonSearched(properties: Record<string, unknown>): string[] {
  const errors = checkServerId(properties.server_id);
  const { mode, query } = properties;
  const lessonIds = properties.lesson_ids;
  const reason = properties.inconclusive_reason;
  if (!isOneOf(SEARCH_MODES, mode)) errors.push(`mode must be one of ${SEARCH_MODES.join(', ')}`);
  if (
    query !== undefined &&
    (typeof query !== 'string' || query === '' || query.length > SEARCH_QUERY_MAX_LENGTH)
  ) {
    errors.push(`query must be text of at most ${SEARCH_QUERY_MAX_LENGTH} characters`);
  }
  errors.push(...checkFlags(properties, ['path_given', 'pack_given']));
  errors.push(...checkCounts(properties, ['matched', 'returned', 'dropped', 'duration_ms']));
  const idsAreLessonIds =
    Array.isArray(lessonIds) &&
    lessonIds.length <= SEARCH_HITS_MAX &&
    lessonIds.every((id) => typeof id === 'string' && LESSON_ID.test(id));
  if (!idsAreLessonIds) errors.push('lesson_ids must be a list of lesson ids');
  if (reason !== undefined && !isOneOf(INCONCLUSIVE_REASONS, reason)) {
    errors.push(`inconclusive_reason must be one of ${INCONCLUSIVE_REASONS.join(', ')}`);
  }
  return [...errors, ...checkEnvelope(properties, LESSON_SEARCHED_KEYS)];
}

const MCP_STARTED_KEYS = new Set<string>([
  'server_id',
  'built',
  'build_reason',
  'build_seconds',
  'ready_ms',
  'prior_launch_failure',
  'prior_launch_failed_at',
  ...ENVELOPE_KEYS,
] satisfies (keyof McpStartedProperties)[]);

function checkMcpStarted(properties: Record<string, unknown>): string[] {
  const errors = checkServerId(properties.server_id);
  const { built } = properties;
  const buildReason = properties.build_reason;
  const buildSeconds = properties.build_seconds;
  const failure = properties.prior_launch_failure;
  const failedAt = properties.prior_launch_failed_at;
  errors.push(...checkFlags(properties, ['built']));
  if (typeof built === 'boolean') {
    const buildFieldsPresent = buildReason !== undefined && buildSeconds !== undefined;
    const buildFieldsAbsent = buildReason === undefined && buildSeconds === undefined;
    if (built ? !buildFieldsPresent : !buildFieldsAbsent) {
      errors.push('build_reason and build_seconds must be present exactly when built is true');
    } else if (built) {
      if (!isOneOf(BUILD_REASONS, buildReason))
        errors.push(`build_reason must be one of ${BUILD_REASONS.join(', ')}`);
      errors.push(...checkCounts(properties, ['build_seconds']));
    }
  }
  errors.push(...checkCounts(properties, ['ready_ms']));
  if ((failure === undefined) !== (failedAt === undefined)) {
    errors.push('prior_launch_failure and prior_launch_failed_at must be present together');
  } else if (failure !== undefined) {
    if (!isOneOf(LAUNCH_FAILURES, failure)) {
      errors.push(`prior_launch_failure must be one of ${LAUNCH_FAILURES.join(', ')}`);
    }
    if (!isPositiveWholeNumber(failedAt))
      errors.push('prior_launch_failed_at must be a positive whole number');
  }
  return [...errors, ...checkEnvelope(properties, MCP_STARTED_KEYS)];
}

const MCP_STOPPED_KEYS = new Set<string>([
  'server_id',
  'reason',
  'uptime_s',
  'calls',
  ...ENVELOPE_KEYS,
] satisfies (keyof McpStoppedProperties)[]);

function checkMcpStopped(properties: Record<string, unknown>): string[] {
  const errors = checkServerId(properties.server_id);
  if (!isOneOf(MCP_STOP_REASONS, properties.reason)) {
    errors.push(`reason must be one of ${MCP_STOP_REASONS.join(', ')}`);
  }
  errors.push(...checkCounts(properties, ['uptime_s', 'calls']));
  return [...errors, ...checkEnvelope(properties, MCP_STOPPED_KEYS)];
}

const PROPERTY_CHECKS: {
  [Name in MarvelEventName]: (properties: Record<string, unknown>) => string[];
} = {
  marvel_stop: checkStop,
  marvel_lesson_injected: checkLessonInjected,
  marvel_correction: checkCorrection,
  marvel_scrub: checkScrub,
  marvel_pack_changed: checkPackChanged,
  marvel_review_disposition: checkReviewDisposition,
  marvel_lesson_searched: checkLessonSearched,
  marvel_mcp_started: checkMcpStarted,
  marvel_mcp_stopped: checkMcpStopped,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateEvent(candidate: unknown): ValidationResult {
  if (!isRecord(candidate)) return { ok: false, errors: ['event must be an object'] };
  const { event, properties } = candidate;
  if (typeof event !== 'string' || !Object.hasOwn(PROPERTY_CHECKS, event)) {
    return { ok: false, errors: [`unknown event: ${String(event)}`] };
  }
  if (!isRecord(properties)) return { ok: false, errors: ['properties must be an object'] };
  const errors = PROPERTY_CHECKS[event as MarvelEventName](properties);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, event: candidate as MarvelEvent };
}
