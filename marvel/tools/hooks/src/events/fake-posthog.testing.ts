import { gunzipSync } from 'zlib';
import type { TelemetryConfig } from '../repo/config';
import type { TelemetryTransport } from './emit';

export interface DeliveredEvent {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

export interface FakePostHog {
  transport: TelemetryTransport;
  /** Pass it beside `transport`, so a spec sends whatever `marvel/repo.json` says. */
  project: TelemetryConfig;
  /** Every event PostHog accepted, in order, without the properties posthog-node adds itself. */
  delivered: DeliveredEvent[];
  /** The uuid of each delivered event, in the same order. */
  uuids: string[];
  /** How many requests reached it. */
  requests: () => number;
}

/** Stands in for PostHog's ingest endpoint: answers `status` and records what it accepted. */
export function fakePostHog(status = 200): FakePostHog {
  const delivered: DeliveredEvent[] = [];
  const uuids: string[] = [];
  let requests = 0;
  const transport: TelemetryTransport = async (_url, options) => {
    requests += 1;
    if (status < 300) {
      for (const { event, distinct_id, timestamp, properties, uuid } of await batchOf(options.body)) {
        delivered.push({
          event,
          distinct_id,
          timestamp,
          properties: withoutLibraryProperties(properties),
        });
        uuids.push(uuid);
      }
    }
    return { status, text: () => Promise.resolve(''), json: () => Promise.resolve({}) };
  };
  const project = { key: 'phc_fake', host: 'https://posthog.invalid' };
  return { transport, project, delivered, uuids, requests: () => requests };
}

async function batchOf(body: unknown): Promise<(DeliveredEvent & { uuid: string })[]> {
  const bytes =
    body instanceof Blob
      ? Buffer.from(await body.arrayBuffer())
      : Buffer.from(body as string | Uint8Array);
  const text =
    bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes).toString('utf8')
      : bytes.toString('utf8');
  return (JSON.parse(text) as { batch: (DeliveredEvent & { uuid: string })[] }).batch;
}

const LIBRARY_PROPERTIES = /^\$(lib|lib_version|is_server)$/;

function withoutLibraryProperties(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(properties).filter(([key]) => !LIBRARY_PROPERTIES.test(key)));
}
