import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { redactSensitive } from './redact';

const EVENTS_FILE = 'hook-health.jsonl';
const MARKERS_DIR = '.hook-health';
const PENDING_DIR = 'pending';
const MAX_MESSAGE_LENGTH = 300;
const DEFAULT_TAIL_BYTES = 64 * 1024;
const MIN_PENDING_ENTRY_BYTES = 256;

export interface HookFailureInput {
  runDir?: string | null;
  hookType: string;
  phase: string;
  error: unknown;
}

interface HookFailureEvent {
  timestamp: string;
  hookType: string;
  phase: string;
  message: string;
  fingerprint: string;
}

export interface HookHealthSummary {
  uniqueFailures: number;
  occurrences: number;
  latest?: Pick<HookFailureEvent, 'phase' | 'message' | 'timestamp'>;
  diagnosticPath?: string;
}

export interface HookFailureRecord {
  notifyModel?: string;
  event?: HookFailureEvent;
}

function failureWarning(phase: string): string {
  return `MARVEL hook warning: ${phase} failed open. Run /marvel-status for diagnostics.`;
}

function reportHealthPersistenceFailure(): void {
  process.stderr.write('[marvel-hook-health] Failed to persist or deduplicate hook diagnostics\n');
}

function normalizedText(raw: string): string {
  const redacted = redactSensitive(
    raw.replace(
      /\bauthorization\s*[:=]\s*[^\r\n,;]+/gi,
      'authorization=[REDACTED]',
    ),
  ).replace(
    /\b(token|secret|password|authorization|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi,
    '$1=[REDACTED]',
  );
  return redacted.replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_LENGTH);
}

function normalizedMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return normalizedText(raw);
}

function fingerprint(hookType: string, phase: string, message: string): string {
  return crypto.createHash('sha256').update(`${hookType}\n${phase}\n${message}`).digest('hex');
}

function readTail(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, 'r');
  let size: number;
  let buffer: Buffer;
  let bytesRead: number;
  try {
    size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    buffer = Buffer.alloc(length);
    bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  const text = buffer.subarray(0, bytesRead).toString('utf8');
  return size > buffer.length ? text.slice(text.indexOf('\n') + 1) : text;
}

function parseEvent(serialized: string): HookFailureEvent | null {
  try {
    const event = JSON.parse(serialized) as Partial<HookFailureEvent>;
    if (
      typeof event.timestamp !== 'string' ||
      typeof event.hookType !== 'string' ||
      typeof event.phase !== 'string' ||
      typeof event.message !== 'string' ||
      typeof event.fingerprint !== 'string'
    ) {
      return null;
    }
    return event as HookFailureEvent;
  } catch {
    return null;
  }
}

function readPendingEvents(runDir: string, maxBytes: number): HookFailureEvent[] {
  let directory: fs.Dir;
  try {
    directory = fs.opendirSync(path.join(runDir, MARKERS_DIR, PENDING_DIR));
  } catch {
    return [];
  }

  const events: HookFailureEvent[] = [];
  let remainingBytes = maxBytes;
  try {
    while (remainingBytes > 0) {
      const entry = directory.readSync();
      if (!entry) break;
      if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name)) {
        remainingBytes -= MIN_PENDING_ENTRY_BYTES;
        continue;
      }
      const pendingPath = path.join(directory.path, entry.name);
      try {
        const serialized = readTail(pendingPath, remainingBytes);
        remainingBytes -= Math.max(Buffer.byteLength(serialized), MIN_PENDING_ENTRY_BYTES);
        const event = parseEvent(serialized);
        if (event?.fingerprint === entry.name) events.push(event);
      } catch {
        remainingBytes -= MIN_PENDING_ENTRY_BYTES;
        continue;
      }
    }
  } finally {
    directory.closeSync();
  }
  return events;
}

export function recordHookFailure(input: HookFailureInput): HookFailureRecord {
  if (!input.runDir) return {};

  const phase = normalizedText(input.phase);
  let event: HookFailureEvent;
  try {
    const message = normalizedMessage(input.error);
    event = {
      timestamp: new Date().toISOString(),
      hookType: input.hookType,
      phase,
      message,
      fingerprint: fingerprint(input.hookType, phase, message),
    };
    const eventPath = path.join(input.runDir, EVENTS_FILE);
    const markerDir = path.join(input.runDir, MARKERS_DIR);
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    const markerPath = path.join(markerDir, event.fingerprint);
    if (fs.existsSync(markerPath)) return { event };

    const serialized = `${JSON.stringify(event)}\n`;
    const pendingDir = path.join(markerDir, PENDING_DIR);
    fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    const pendingPath = path.join(pendingDir, event.fingerprint);
    const temporaryPath = path.join(
      pendingDir,
      `.${event.fingerprint}.${process.pid}-${crypto.randomUUID()}`,
    );
    let claimed = false;
    try {
      fs.writeFileSync(temporaryPath, serialized, { flag: 'wx', mode: 0o600 });
      try {
        fs.linkSync(temporaryPath, pendingPath);
        claimed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      fs.unlinkSync(temporaryPath);
    } catch {
      reportHealthPersistenceFailure();
      return { event, notifyModel: failureWarning(event.phase) };
    }
    if (!claimed) return { event };
    if (fs.existsSync(markerPath)) {
      try {
        fs.unlinkSync(pendingPath);
        return { event };
      } catch {
        reportHealthPersistenceFailure();
        return { event, notifyModel: failureWarning(event.phase) };
      }
    }

    try {
      fs.appendFileSync(eventPath, serialized, { mode: 0o600 });
    } catch {
      reportHealthPersistenceFailure();
      return { event, notifyModel: failureWarning(event.phase) };
    }

    try {
      fs.linkSync(pendingPath, markerPath);
      fs.unlinkSync(pendingPath);
    } catch {
      reportHealthPersistenceFailure();
      return { event, notifyModel: failureWarning(event.phase) };
    }
    return {
      event,
      notifyModel: failureWarning(event.phase),
    };
  } catch {
    reportHealthPersistenceFailure();
    return { notifyModel: failureWarning(phase) };
  }
}

export function readHookHealth(runDir: string, maxBytes = DEFAULT_TAIL_BYTES): HookHealthSummary {
  const eventPath = path.join(runDir, EVENTS_FILE);
  let loggedEvents: HookFailureEvent[] = [];
  try {
    loggedEvents = readTail(eventPath, maxBytes)
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => parseEvent(line) ?? []);
  } catch {
    loggedEvents = [];
  }

  const loggedFingerprints = new Set(loggedEvents.map((event) => event.fingerprint));
  const recoveredEvents = readPendingEvents(runDir, maxBytes).filter(
    (event) => !loggedFingerprints.has(event.fingerprint),
  );
  const events = [...loggedEvents, ...recoveredEvents].sort((left, right) =>
    left.timestamp.localeCompare(right.timestamp),
  );
  const latest = events.at(-1);
  return {
    uniqueFailures: new Set(events.map((event) => event.fingerprint)).size,
    occurrences: events.length,
    latest: latest && { phase: latest.phase, message: latest.message, timestamp: latest.timestamp },
    diagnosticPath: eventPath,
  };
}
