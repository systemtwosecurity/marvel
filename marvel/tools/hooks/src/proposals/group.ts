/**
 * Groups a week of `marvel_stop` events by rule and gate. A group is proposed only when more than one
 * person hit it; the bug-fix agent and GitHub Apps are not people. A group a reflect or teach pack change already
 * answered is listed as handled instead.
 */

import { isBotLogin, type Agent } from '../events/contract';

const BUGFIX_AGENT: Agent = 'bugfix-agent';
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

export interface StopEvent {
  timestamp: string;
  /** PostHog's distinct id: a GitHub login, an email hash, or the anonymous id. */
  person: string;
  rule: string;
  gate: string;
  agent: string;
  resolution: string;
  detail?: string;
  commit?: string;
}

export interface PackChangeEvent {
  timestamp: string;
  person: string;
  source: string;
  targetKind: string;
  target: string;
  /** The stop rule the change answers; absent from a change that answers none. */
  rule?: string;
}

export interface WeekEvents {
  stops: StopEvent[];
  packChanges: PackChangeEvent[];
  /** Rows PostHog returned that lack a field the grouping needs. */
  skipped: number;
}

export interface Window {
  from: string;
  to: string;
}

export type GroupedStop = Omit<StopEvent, 'rule' | 'gate'>;

export interface StopGroup {
  rule: string;
  gate: string;
  stopCount: number;
  people: string[];
  bugfixAgentStops: number;
  firstSeen: string;
  lastSeen: string;
  stops: GroupedStop[];
  /**
   * The group's stops as a markdown table, ready for the pull request body: the most recent `STOPS_TABLE_ROWS`, then
   * one line counting the rest. A pull request body holds at most 65,536 characters.
   */
  stopsTable: string;
}

/** Enough rows to show what the stops look like; the full list stays in `stops`. */
export const STOPS_TABLE_ROWS = 20;

export interface HandledBy {
  source: string;
  targetKind: string;
  target: string;
  timestamp: string;
  person: string;
}

export interface HandledGroup extends StopGroup {
  handledBy: HandledBy[];
}

export interface ProposalResult {
  window: Window;
  stopsRead: number;
  packChangesRead: number;
  proposals: StopGroup[];
  handled: HandledGroup[];
  notQualifying: StopGroup[];
  skippedEvents: number;
}

const isFromPerson = (stop: StopEvent): boolean => stop.agent !== BUGFIX_AGENT && !isBotLogin(stop.person);

function stopsTable(ordered: StopEvent[]): string {
  const shown = ordered.slice(-STOPS_TABLE_ROWS);
  const left = ordered.slice(0, ordered.length - shown.length);
  const lines = [
    '| Time | Person | Resolution | Commit | Detail |',
    '| ---- | ------ | ---------- | ------ | ------ |',
    ...shown.map(
      (stop) =>
        `| ${inert(stop.timestamp)} | ${inert(stop.person)} | ${inert(stop.resolution)} | ` +
        `${inert(stop.commit ?? '')} | ${stop.detail ? code(stop.detail) : ''} |`,
    ),
  ];
  if (left.length > 0) {
    const people = new Set(left.filter(isFromPerson).map((stop) => stop.person)).size;
    lines.push(
      '',
      `and ${left.length} more ${left.length === 1 ? 'stop' : 'stops'}, from ${people} ${people === 1 ? 'person' : 'people'}, before these`,
    );
  }
  return lines.join('\n');
}

function toGroup(stops: StopEvent[]): StopGroup {
  const ordered = [...stops].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const people = new Set(ordered.filter(isFromPerson).map((s) => s.person));
  return {
    stopsTable: stopsTable(ordered),
    rule: ordered[0].rule,
    gate: ordered[0].gate,
    stopCount: ordered.length,
    people: [...people].sort(),
    bugfixAgentStops: ordered.filter((s) => s.agent === BUGFIX_AGENT).length,
    firstSeen: ordered[0].timestamp,
    lastSeen: ordered[ordered.length - 1].timestamp,
    stops: ordered.map(({ rule: _rule, gate: _gate, ...stop }) => stop),
  };
}

/** A change counts when it names the group's rule and came at or after the group's first stop. */
function handlersOf(group: StopGroup, packChanges: PackChangeEvent[]): HandledBy[] {
  const firstStop = Date.parse(group.firstSeen);
  return packChanges
    .filter((change) => change.rule === group.rule && Date.parse(change.timestamp) >= firstStop)
    .map(({ source, targetKind, target, timestamp, person }) => ({ source, targetKind, target, timestamp, person }));
}

function byReach(a: StopGroup, b: StopGroup): number {
  return (
    b.people.length - a.people.length ||
    b.stopCount - a.stopCount ||
    `${a.rule} ${a.gate}`.localeCompare(`${b.rule} ${b.gate}`)
  );
}

export function buildProposals(events: WeekEvents, window: Window): ProposalResult {
  const byKey = new Map<string, StopEvent[]>();
  for (const stop of events.stops) {
    const key = JSON.stringify([stop.rule, stop.gate]);
    byKey.set(key, [...(byKey.get(key) ?? []), stop]);
  }
  const groups = [...byKey.values()].map(toGroup).sort(byReach);

  const proposals: StopGroup[] = [];
  const handled: HandledGroup[] = [];
  const notQualifying: StopGroup[] = [];
  for (const group of groups) {
    if (group.people.length <= 1) {
      notQualifying.push(group);
      continue;
    }
    const handledBy = handlersOf(group, events.packChanges);
    if (handledBy.length > 0) handled.push({ ...group, handledBy });
    else proposals.push(group);
  }
  return {
    window,
    stopsRead: events.stops.length,
    packChangesRead: events.packChanges.length,
    proposals,
    handled,
    notQualifying,
    skippedEvents: events.skipped,
  };
}

const VALUE_MAX_LENGTH = 200;
const MARKUP_CHARACTERS = /[[\]()!<>]/g;

function isControlCharacter(char: string): boolean {
  const point = char.codePointAt(0) ?? 0;
  return point < 0x20 || (point >= 0x7f && point <= 0x9f) || point === 0x2028 || point === 0x2029;
}

/**
 * Event text reaches a pull request body, and anyone holding the public ingest key can send events,
 * so it must not start a line, break a table cell or code span, link, embed, mention or reference.
 */
function inert(text: string): string {
  return Array.from(text.slice(0, VALUE_MAX_LENGTH), (char) => (isControlCharacter(char) ? ' ' : char))
    .join('')
    .replaceAll('|', '/')
    .replaceAll('`', "'")
    .replace(MARKUP_CHARACTERS, '')
    .replace(/[@#]/g, (mark) => `${mark}${ZERO_WIDTH_SPACE}`);
}

function code(text: string): string {
  return `\`${inert(text)}\``;
}

function groupTable(groups: StopGroup[]): string[] {
  return [
    '| Rule | Gate | Stops | People |',
    '| --- | --- | --- | --- |',
    ...groups.map((g) => `| ${code(g.rule)} | ${inert(g.gate)} | ${g.stopCount} | ${g.people.length} |`),
  ];
}

export function renderSummary(result: ProposalResult): string {
  const lines = [
    '## MARVEL weekly stop proposals',
    '',
    `Window: ${result.window.from} to ${result.window.to}. Read ${result.stopsRead} stops and ` +
      `${result.packChangesRead} pack changes from PostHog. A group qualifies ` +
      'when more than one person hit the same rule at the same gate; the bug-fix agent and bots are not counted. ' +
      'People are counted by the distinct ids the events were sent with, which nothing verifies.',
    '',
  ];
  if (result.proposals.length === 0) {
    lines.push('**No qualifying group this week: nothing to propose, so no pull request opens.**', '');
  } else {
    lines.push(`### Groups to propose (${result.proposals.length})`, '', ...groupTable(result.proposals), '');
  }
  if (result.handled.length > 0) {
    lines.push(`### Already handled through marvel-reflect or marvel-teach (${result.handled.length})`, '');
    for (const group of result.handled) {
      const by = group.handledBy
        .map((h) => `${inert(h.source)} changed ${inert(h.targetKind)} ${code(h.target)} on ${inert(h.timestamp)}`)
        .join('; ');
      lines.push(`- ${code(group.rule)} (${inert(group.gate)}): ${by}`);
    }
    lines.push('');
  }
  if (result.notQualifying.length > 0) {
    lines.push(
      `### Hit by one person only (${result.notQualifying.length})`,
      '',
      ...groupTable(result.notQualifying),
      '',
    );
  }
  if (result.skippedEvents > 0) {
    lines.push(`${result.skippedEvents} events were left out: each lacked a field the grouping needs.`, '');
  }
  return lines.join('\n');
}
