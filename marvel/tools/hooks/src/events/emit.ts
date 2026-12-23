import { createHash } from 'crypto';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { PostHog, type PostHogOptions } from 'posthog-node';
import { redactSensitive, scrubSecrets, scrubSecretsByKind } from '../lib/redact';
import {
  ANONYMOUS_DISTINCT_ID,
  CORRECTION_TEXT_MAX_LENGTH,
  DETAIL_MAX_LENGTH,
  SCHEMA_VERSION,
  isModelId,
  isSkillName,
  isStage,
  validateEvent,
  type CorrectionProperties,
  type EventEnvelope,
  type Gate,
  type InjectionTrigger,
  type LessonInjectedProperties,
  type MarvelEvent,
  type Resolution,
  type StopProperties,
} from './contract';
import {
  readGit,
  resolveAgent,
  resolveCommit,
  resolveIdentity,
  resolveLogPath,
  runCommand,
  type CommandRunner,
  type GitReader,
} from './context';
import { repoConfig, type TelemetryConfig } from '../repo/config';

/** A lesson injection's events arrive within milliseconds of each other: this gathers them into one request. */
const FLUSH_INTERVAL_MS = 1000;
/** The longest a process waits at exit for its queue to reach PostHog. */
export const SETTLE_TIMEOUT_MS = 3000;
const LOG_MAX_BYTES = 256 * 1024;
const LOG_REASON_MAX_LENGTH = 200;

/** The one external boundary: posthog-node's HTTP request. Tests inject a fake; production uses `fetch`. */
export type TelemetryTransport = NonNullable<PostHogOptions['fetch']>;

export interface EmitDeps {
  transport?: TelemetryTransport;
  /** Where events go. Defaults to `telemetry` in `marvel/repo.json`; null sends nothing. */
  project?: TelemetryConfig | null;
  env?: NodeJS.ProcessEnv;
  git?: GitReader;
  /** Runs `gh` for the login lookup. Under a test runner nothing runs unless this is injected. */
  run?: CommandRunner;
  /** null writes no log. */
  logPath?: string | null;
  now?: () => Date;
}

export interface StopInput {
  rule: string;
  gate: Gate;
  resolution: Resolution;
  detail?: string;
  commit?: string;
}

export function buildStopEvent(
  input: StopInput,
  env: NodeJS.ProcessEnv,
  git: GitReader,
  run?: CommandRunner,
): { event: { event: 'marvel_stop'; properties: StopProperties }; distinctId: string } {
  const identity = resolveIdentity(env, git, run);
  const properties: StopProperties = {
    rule: input.rule,
    gate: input.gate,
    resolution: input.resolution,
    author_known: identity.author !== undefined,
    agent: resolveAgent(env),
    repo_commit: resolveCommit(input.commit, git),
    schema_version: SCHEMA_VERSION,
    $geoip_disable: true,
  };
  if (input.detail !== undefined && input.detail !== '') {
    const scrubbed = scrubSecrets(input.detail);
    properties.detail = scrubbed.text.slice(0, DETAIL_MAX_LENGTH);
    if (scrubbed.replacements > 0) properties.scrub_replacements = scrubbed.replacements;
  }
  if (identity.author) properties.author = identity.author;
  return { event: { event: 'marvel_stop', properties }, distinctId: identity.distinctId };
}

// The real environment counts as well as the given one: a test that passes its own `env` is still
// a test, and must reach the network only through what it injects.
function underTestRunner(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.JEST_WORKER_ID || process.env.JEST_WORKER_ID);
}

/** Whether the person turned sending off with `MARVEL_TELEMETRY=0` or `off`. */
function telemetryTurnedOff(env: NodeJS.ProcessEnv): boolean {
  const setting = (env.MARVEL_TELEMETRY ?? '').toLowerCase();
  return setting === '0' || setting === 'off';
}

const projectOf = (deps: EmitDeps): TelemetryConfig | null =>
  deps.project === undefined ? repoConfig().telemetry : deps.project;

/** Whether nothing may be sent: the person turned sending off, or the repository names no project to send to. */
export function telemetryOff(env: NodeJS.ProcessEnv, deps: EmitDeps = {}): boolean {
  return telemetryTurnedOff(env) || projectOf(deps) === null;
}

function isSilenced(env: NodeJS.ProcessEnv, deps: EmitDeps): boolean {
  return telemetryOff(env, deps) || (underTestRunner(env) && !deps.transport);
}

function writeLog(logPath: string | null, now: Date, label: string, outcome: string): void {
  if (!logPath) return;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
    if (size > LOG_MAX_BYTES) writeFileSync(logPath, '');
    appendFileSync(logPath, `${now.toISOString()} ${label} ${outcome}\n`);
  } catch {
    // The log is best effort: an unwritable git directory must not change the caller's outcome.
  }
}

/** The local log's name for an event. Built from ids and counts only, never from sent text. */
function eventLabel({ event, properties }: MarvelEvent): string {
  switch (event) {
    case 'marvel_stop':
      return `${event} rule=${properties.rule}`;
    case 'marvel_lesson_injected':
      return `${event} lesson=${properties.lesson_id} trigger=${properties.trigger}`;
    case 'marvel_correction':
      return `${event} category=${properties.category ?? 'none'}`;
    case 'marvel_scrub':
      return `${event} source=${properties.source} replacements=${properties.replacements}`;
    case 'marvel_pack_changed':
      return (
        `${event} source=${properties.source} ${properties.target_kind}=${properties.target}` +
        (properties.rule ? ` rule=${properties.rule}` : '')
      );
    case 'marvel_review_disposition':
      return `${event} reply=${properties.reply_comment_id} disposition=${properties.disposition}`;
    case 'marvel_lesson_searched':
      return `${event} mode=${properties.mode} returned=${properties.returned}`;
    case 'marvel_mcp_started':
      return `${event} built=${properties.built}`;
    case 'marvel_mcp_stopped':
      return `${event} reason=${properties.reason} calls=${properties.calls}`;
  }
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSensitive(message).replace(/\s+/g, ' ').slice(0, LOG_REASON_MAX_LENGTH);
}

interface Client {
  transport: TelemetryTransport | undefined;
  project: TelemetryConfig;
  posthog: PostHog;
  logPath: string | null;
  clock: () => Date;
}

/**
 * One client per transport (the real one in production, the fake a test injects) and project: a daemon outlives an edit
 * of the settings, and what it queued before goes where it was recorded for.
 */
const clients: Client[] = [];

function clientFor(
  deps: EmitDeps,
  project: TelemetryConfig,
  env: NodeJS.ProcessEnv,
  logPath: string | null,
): PostHog {
  const existing = clients.find(
    (client) =>
      client.transport === deps.transport && client.project.key === project.key && client.project.host === project.host,
  );
  if (existing) return existing.posthog;
  const clock = deps.now ?? (() => new Date());
  const client = new PostHog(project.key, {
    host: env.MARVEL_TELEMETRY_ENDPOINT || project.host,
    fetch: deps.transport,
    flushInterval: FLUSH_INTERVAL_MS,
    disableGeoip: true,
  });
  client.on('flush', (messages: MarvelEvent[]) => {
    for (const message of messages) writeLog(logPath, clock(), eventLabel(message), 'sent');
  });
  client.on('error', (error: unknown) => writeLog(logPath, clock(), 'batch', `failed ${describe(error)}`));
  clients.push({ transport: deps.transport, project, posthog: client, logPath, clock });
  return client;
}

/**
 * Validates an event and queues it for PostHog. Never throws. Returns whether the event was queued; whether it was
 * delivered goes to the local log only, so a caller behaves the same either way.
 */
export function emitEvent(
  candidate: unknown,
  deps: EmitDeps = {},
  distinctId: string = ANONYMOUS_DISTINCT_ID,
  identity: { uuid?: string; timestamp?: Date } = {},
): boolean {
  const env = deps.env ?? process.env;
  const project = projectOf(deps);
  if (project === null || isSilenced(env, deps)) return false;

  const now = (deps.now ?? (() => new Date()))();
  let logPath: string | null = null;
  try {
    logPath = deps.logPath === undefined ? resolveLogPath(deps.git ?? readGit) : deps.logPath;
    const validation = validateEvent(candidate);
    if (!validation.ok) {
      writeLog(logPath, now, 'event', `dropped invalid: ${describe(validation.errors.join('; '))}`);
      return false;
    }
    const { event, properties } = validation.event;
    clientFor(deps, project, env, logPath).capture({
      distinctId,
      event,
      properties,
      timestamp: identity.timestamp ?? now,
      ...(identity.uuid ? { uuid: identity.uuid } : {}),
    });
    return true;
  } catch (error) {
    writeLog(logPath, now, 'event', `failed ${describe(error)}`);
    return false;
  }
}

/** Builds a stop from values that are not yet checked: the contract check in emitEvent decides. */
export function emitStop(
  input: Partial<Record<keyof StopInput, string>>,
  deps: EmitDeps = {},
): void {
  const env = deps.env ?? process.env;
  if (isSilenced(env, deps)) return;
  let candidate: unknown;
  let distinctId: string | undefined;
  try {
    const run = deps.run ?? (underTestRunner(env) ? undefined : runCommand);
    const built = buildStopEvent(input as StopInput, env, deps.git ?? readGit, run);
    candidate = built.event;
    distinctId = built.distinctId;
  } catch (error) {
    candidate = { event: 'marvel_stop', properties: { build_error: describe(error) } };
  }
  emitEvent(candidate, deps, distinctId);
}

export interface LessonInjection {
  lessonId: string;
  pack: string;
  trigger: InjectionTrigger;
}

/** Queues one `marvel_lesson_injected` event per lesson. */
export function emitLessonInjections(
  injections: LessonInjection[],
  deps: EmitDeps = {},
): void {
  const env = deps.env ?? process.env;
  if (injections.length === 0 || isSilenced(env, deps)) return;
  try {
    const { envelope, distinctId } = resolveEnvelope(env, deps);
    for (const { lessonId, pack, trigger } of injections) {
      const properties: LessonInjectedProperties = { lesson_id: lessonId, pack, trigger, ...envelope };
      emitEvent({ event: 'marvel_lesson_injected', properties }, deps, distinctId);
    }
  } catch {
    // Identity lookup failed: an injection is never held up or changed by its own record.
  }
}

function resolveEnvelope(
  env: NodeJS.ProcessEnv,
  deps: EmitDeps,
): { envelope: EventEnvelope; distinctId: string } {
  const git = deps.git ?? readGit;
  const run = deps.run ?? (underTestRunner(env) ? undefined : runCommand);
  const identity = resolveIdentity(env, git, run);
  return {
    distinctId: identity.distinctId,
    envelope: {
      author_known: identity.author !== undefined,
      agent: resolveAgent(env),
      repo_commit: resolveCommit(undefined, git),
      schema_version: SCHEMA_VERSION,
      $geoip_disable: true,
      ...(identity.author ? { author: identity.author } : {}),
    },
  };
}

export interface Sender {
  envelope: EventEnvelope;
  distinctId: string;
}

/**
 * Who a long-lived process sends as, resolved once: the identity lookup can shell out to `gh`, so a process that
 * sends many events must not repeat it per event. undefined when sending is off or the lookup failed.
 */
export function resolveSender(deps: EmitDeps = {}): Sender | undefined {
  const env = deps.env ?? process.env;
  if (isSilenced(env, deps)) return undefined;
  try {
    return resolveEnvelope(env, deps);
  } catch {
    return undefined;
  }
}

export interface CorrectionInput {
  /** The prompt as typed. It is scrubbed and cut to length here, before anything is sent. */
  text: string;
  category?: string;
  skill?: string;
  stage?: string;
  model?: string;
}

/**
 * Sends one `marvel_correction` with the scrubbed text, and one `marvel_scrub` with the counts
 * when the scrubber replaced anything.
 */
export function emitCorrection(input: CorrectionInput, deps: EmitDeps = {}): void {
  const env = deps.env ?? process.env;
  if (isSilenced(env, deps)) return;
  try {
    const { envelope, distinctId } = resolveEnvelope(env, deps);
    // Scrubbed before it is cut, so a secret that straddles the limit leaves no fragment.
    const scrubbed = scrubSecretsByKind(input.text);
    const properties: CorrectionProperties = {
      text: scrubbed.text.slice(0, CORRECTION_TEXT_MAX_LENGTH),
      ...envelope,
    };
    if (scrubbed.text.length > CORRECTION_TEXT_MAX_LENGTH) properties.text_truncated = true;
    if (input.category) properties.category = input.category;
    // Each is left out rather than sent when malformed: the contract check would drop the whole correction.
    if (input.skill && isSkillName(input.skill)) properties.skill = input.skill;
    if (input.stage && isStage(input.stage)) properties.stage = input.stage;
    if (input.model && isModelId(input.model)) properties.model = input.model;

    emitEvent({ event: 'marvel_correction', properties }, deps, distinctId);
    if (scrubbed.replacements > 0) {
      const scrub = {
        source: 'correction',
        replacements: scrubbed.replacements,
        kinds: scrubbed.kinds,
        ...envelope,
      };
      emitEvent({ event: 'marvel_scrub', properties: scrub }, deps, distinctId);
    }
  } catch {
    // Identity lookup failed: a prompt is never held up or changed by its own record.
  }
}

export interface PackChangeInput {
  source: string;
  kind: string;
  name: string;
  /** The stop rule the change answers, when it answers one. */
  rule: string;
}

/** Builds a pack change from values that are not yet checked: the contract check decides. */
export function emitPackChange(
  input: Partial<PackChangeInput>,
  deps: EmitDeps = {},
): void {
  const env = deps.env ?? process.env;
  if (isSilenced(env, deps)) return;
  let candidate: unknown;
  let distinctId: string | undefined;
  try {
    const resolved = resolveEnvelope(env, deps);
    distinctId = resolved.distinctId;
    candidate = {
      event: 'marvel_pack_changed',
      properties: {
        source: input.source,
        target_kind: input.kind,
        target: input.name,
        ...(input.rule === undefined ? {} : { rule: input.rule }),
        ...resolved.envelope,
      },
    };
  } catch (error) {
    candidate = { event: 'marvel_pack_changed', properties: { build_error: describe(error) } };
  }
  emitEvent(candidate, deps, distinctId);
}

export interface ReviewDispositionInput {
  repo: string;
  pr: number;
  findingCommentId: number;
  replyCommentId: number;
  bot: string;
  severity: string;
  disposition: string;
  reason?: string;
  replier: string;
  fromMarker: boolean;
  /** When the reply was written. */
  repliedAt: string;
}

/**
 * PostHog accepts only a UUID as an event's uuid, so the reply id is hashed into one: the same reply, the same uuid.
 * GitHub names a repository without regard to case, so the name is lower-cased first.
 */
export function reviewDispositionUuid(repo: string, replyCommentId: number): string {
  const hex = createHash('sha256')
    .update(`marvel_review_disposition:${repo.toLowerCase()}:${replyCommentId}`)
    .digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Queues one `marvel_review_disposition` per reply. PostHog drops a re-sent copy only when the uuid, the
 * distinct id and the timestamp all match, so each event takes the reply's own uuid, its replier and its
 * time rather than the sender's identity and the current time.
 */
export function emitReviewDispositions(inputs: ReviewDispositionInput[], deps: EmitDeps = {}): number {
  const env = deps.env ?? process.env;
  if (inputs.length === 0 || isSilenced(env, deps)) return 0;
  let queued = 0;
  try {
    const { envelope } = resolveEnvelope(env, deps);
    for (const input of inputs) {
      const properties = {
        repo: input.repo,
        pr: input.pr,
        finding_comment_id: input.findingCommentId,
        reply_comment_id: input.replyCommentId,
        bot: input.bot,
        severity: input.severity,
        disposition: input.disposition,
        ...(input.reason ? { reason: input.reason } : {}),
        replier: input.replier,
        from_marker: input.fromMarker,
        ...envelope,
      };
      const sent = emitEvent({ event: 'marvel_review_disposition', properties }, deps, input.replier, {
        uuid: reviewDispositionUuid(input.repo, input.replyCommentId),
        timestamp: new Date(input.repliedAt),
      });
      if (sent) queued += 1;
    }
  } catch {
    // Identity lookup failed: the report is printed whether or not its events are sent.
  }
  return queued;
}

const pendingRecords = new Set<Promise<void>>();

/** Starts a send after the hook that asked for it has answered, and keeps it until it settles. */
function recordAfterReply(send: () => void): void {
  const record = new Promise<void>((resolve) => setImmediate(resolve))
    .then(send)
    .finally(() => pendingRecords.delete(record));
  pendingRecords.add(record);
}

/**
 * Records injections without holding up the hook that made them: the send starts after the hook
 * has answered. The daemon and the CLI wait for `settleTelemetry` before they exit.
 */
export function recordLessonInjections(injections: LessonInjection[], deps: EmitDeps = {}): void {
  if (injections.length === 0 || isSilenced(deps.env ?? process.env, deps)) return;
  recordAfterReply(() => emitLessonInjections(injections, deps));
}

/**
 * Records a correction the same way: building it, the scrub, the identity lookup and the send all run later. A build
 * that throws loses the record, never the prompt.
 */
export function recordCorrection(build: () => CorrectionInput, deps: EmitDeps = {}): void {
  if (isSilenced(deps.env ?? process.env, deps)) return;
  recordAfterReply(() => {
    try {
      emitCorrection(build(), deps);
    } catch {
      // Nothing to recover: the prompt was already answered.
    }
  });
}

/**
 * Waits for the sends hooks asked for after answering, then for every queued event to reach PostHog, for at most
 * `SETTLE_TIMEOUT_MS`. It flushes rather than shuts the clients down: a daemon whose shutdown a new session interrupts
 * keeps sending. Resolves false when a batch failed or the wait ran out, so events may not have arrived.
 */
export async function settleTelemetry(): Promise<boolean> {
  await Promise.allSettled(pendingRecords);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), SETTLE_TIMEOUT_MS);
  });
  const unsettled = new Set(clients);
  const flushes = [...unsettled].map((client) =>
    client.posthog.flush().finally(() => unsettled.delete(client)),
  );
  const flushed = Promise.allSettled(flushes).then((results) =>
    results.every((result) => result.status === 'fulfilled'),
  );
  try {
    const settled = await Promise.race([flushed, timedOut]);
    if (settled !== 'timed out') return settled;
    for (const { logPath, clock } of unsettled) {
      writeLog(logPath, clock(), 'settle', `timed out after ${SETTLE_TIMEOUT_MS} ms with events still queued`);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}
