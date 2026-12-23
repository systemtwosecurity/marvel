import { PACK_CHANGE_SOURCES } from '../events/contract';
import type { PackChangeEvent, StopEvent, WeekEvents, Window } from './group';

const ROW_LIMIT = 10_000;
/** One row past the limit, so a read that was cut short is told apart from one that fit. */
const QUERY_LIMIT = ROW_LIMIT + 1;

export type HttpFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface QuerySource {
  queryHost: string;
  projectId: number;
}

export interface PostHogReader {
  readWeek: (window: Window) => Promise<WeekEvents>;
}

const COLUMNS = [
  'event',
  'timestamp',
  'distinct_id',
  'rule',
  'gate',
  'agent',
  'resolution',
  'detail',
  'repo_commit',
  'source',
  'target_kind',
  'target',
] as const;

type Column = (typeof COLUMNS)[number];
type Row = Record<Column, unknown>;

function clickhouseTime(iso: string): string {
  return iso.slice(0, 19).replace('T', ' ');
}

function weekQuery(window: Window): string {
  return [
    'SELECT event, timestamp, distinct_id, properties.rule AS rule, properties.gate AS gate,',
    '  properties.agent AS agent, properties.resolution AS resolution,',
    '  properties.detail AS detail, properties.repo_commit AS repo_commit, properties.source AS source,',
    '  properties.target_kind AS target_kind, properties.target AS target',
    'FROM events',
    "WHERE event IN ('marvel_stop', 'marvel_pack_changed')",
    `  AND timestamp >= toDateTime('${clickhouseTime(window.from)}', 'UTC')`,
    `  AND timestamp < toDateTime('${clickhouseTime(window.to)}', 'UTC')`,
    'ORDER BY timestamp',
    `LIMIT ${QUERY_LIMIT}`,
  ].join('\n');
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function toStop(row: Row): StopEvent | undefined {
  const { timestamp, distinct_id: person, rule, gate, agent } = row;
  if (!isText(timestamp) || Number.isNaN(Date.parse(timestamp))) return undefined;
  if (!isText(person) || !isText(rule) || !isText(gate) || !isText(agent)) return undefined;
  return {
    timestamp,
    person,
    rule,
    gate,
    agent,
    resolution: isText(row.resolution) ? row.resolution : 'unknown',
    ...(isText(row.detail) ? { detail: row.detail } : {}),
    ...(isText(row.repo_commit) ? { commit: row.repo_commit } : {}),
  };
}

function toPackChange(row: Row): PackChangeEvent | undefined {
  const { timestamp, distinct_id: person, source, target } = row;
  if (!isText(timestamp) || Number.isNaN(Date.parse(timestamp))) return undefined;
  if (!isText(person) || !isText(target)) return undefined;
  if (!(PACK_CHANGE_SOURCES as readonly unknown[]).includes(source)) return undefined;
  return {
    timestamp,
    person,
    source: source as string,
    targetKind: isText(row.target_kind) ? row.target_kind : 'pack',
    target,
    ...(isText(row.rule) ? { rule: row.rule } : {}),
  };
}

function rowsOf(text: string): Row[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('PostHog answered with a body that is not JSON');
  }
  const { columns, results, hasMore } = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(results)) throw new Error('PostHog answered with no results array');
  if (!Array.isArray(columns)) throw new Error('PostHog answered with no columns array');
  const missing = COLUMNS.filter((column) => !columns.includes(column));
  if (missing.length > 0) throw new Error(`PostHog answered missing column(s): ${missing.join(', ')}`);
  if (hasMore === true || results.length > ROW_LIMIT) {
    throw new Error(`PostHog has more rows than one read returns (${ROW_LIMIT}); none were grouped`);
  }
  return results.map((values: unknown) => {
    if (!Array.isArray(values)) throw new Error('PostHog answered with a result row that is not a list');
    return Object.fromEntries(COLUMNS.map((column) => [column, values[columns.indexOf(column)]])) as Row;
  });
}

/** Read-only: one HogQL query. Any failure throws, so a failed read is never an empty week. */
export function createPostHogReader(
  options: QuerySource & { apiKey: string; fetch: HttpFetch },
): PostHogReader {
  return {
    async readWeek(window) {
      const response = await options.fetch(
        `${options.queryHost.replace(/\/+$/, '')}/api/projects/${options.projectId}/query/`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: { kind: 'HogQLQuery', query: weekQuery(window) } }),
        },
      );
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`PostHog answered ${response.status}: ${text.slice(0, 300)}`);
      }
      const events: WeekEvents = { stops: [], packChanges: [], skipped: 0 };
      for (const row of rowsOf(text)) {
        const parsed = row.event === 'marvel_stop' ? toStop(row) : toPackChange(row);
        if (parsed === undefined) events.skipped += 1;
        else if (row.event === 'marvel_stop') events.stops.push(parsed as StopEvent);
        else events.packChanges.push(parsed as PackChangeEvent);
      }
      return events;
    },
  };
}
