/**
 * Tests for the reconcile-on-write engine. Exercises the
 * deterministic pre-filter, the fail-safe-to-ADD logic, and the verdict parser
 * with a FAKE classifier — no live LLM.
 */

import {
  selectSimilarLessons,
  reconcileCandidate,
  parseReconcileVerdict,
  type ReconcileCandidate,
  type ReconcileClassifier,
  type ReconcileVerdict,
} from './reconcile';
import type { Lesson } from '../guardrails/lesson';
import { buildHookContext } from './logger';
import { widenTo } from './mock-boundary.testing';

const ctx = buildHookContext('promote', { hook_event_name: 'Stop' });

function lesson(title: string, actionable: string): Lesson {
  return widenTo<Lesson>()({
    timestamp: '2026-06-30T00:00:00.000Z',
    run_id: 'r',
    category: 'p',
    title,
    description: actionable,
    actionable,
  });
}

function candidate(title: string, actionable: string): ReconcileCandidate {
  return { pack: 'p', title, actionable };
}

describe('selectSimilarLessons', () => {
  const existing = [
    lesson('Axios timeout on the client', 'Always set the axios timeout on the http client request config'),
    lesson('Axios base url', 'Set the axios base url on the client'),
    lesson('Redis db index', 'Use redis db index three for the session cache'),
    lesson('Playwright waits', 'Never use a hard-coded sleep in a playwright spec'),
  ];

  it('ranks higher-overlap lessons first (descending)', () => {
    // Two lessons share tokens with the candidate at DIFFERENT overlap counts,
    // so the comparator is actually exercised: the axios-timeout lesson (axios,
    // timeout, set, http, client, request, config) outscores the base-url one
    // (axios, set, client).
    const got = selectSimilarLessons(
      candidate('Axios timeout config', 'Set the axios timeout on the http client request'),
      existing,
    );
    expect(got.map((l) => l.title)).toEqual(['Axios timeout on the client', 'Axios base url']);
  });

  it('excludes zero-overlap lessons', () => {
    const got = selectSimilarLessons(candidate('GraphQL schema stitching', 'Stitch the federated graphql schema'), existing);
    expect(got).toEqual([]);
  });

  it('caps at k', () => {
    const many = Array.from({ length: 10 }, (_, i) => lesson(`axios timeout ${i}`, 'set the axios timeout'));
    expect(selectSimilarLessons(candidate('axios timeout new', 'axios timeout'), many, 3).length).toBe(3);
  });
});

describe('reconcileCandidate (fail-safe to ADD)', () => {
  const existing = [lesson('Axios timeout', 'Always set the axios timeout on the client')];
  const verdictClassifier =
    (v: ReconcileVerdict | null): ReconcileClassifier =>
    () =>
      v;

  it('ADDs when nothing is similar (no classifier call needed)', () => {
    let called = false;
    const classify: ReconcileClassifier = () => {
      called = true;
      return { op: 'NOOP', reasoning: 'x' };
    };
    const v = reconcileCandidate(candidate('Totally unrelated', 'redis cache ttl'), existing, classify, ctx);
    expect(v.op).toBe('ADD');
    expect(called).toBe(false);
  });

  it('ADDs when the classifier returns null', () => {
    const v = reconcileCandidate(candidate('Axios timeout v2', 'set the axios timeout'), existing, verdictClassifier(null), ctx);
    expect(v.op).toBe('ADD');
  });

  it('ADDs when the classifier throws', () => {
    const classify: ReconcileClassifier = () => {
      throw new Error('boom');
    };
    const v = reconcileCandidate(candidate('Axios timeout v2', 'set the axios timeout'), existing, classify, ctx);
    expect(v.op).toBe('ADD');
  });

  it('ADDs when a non-ADD op targets a lesson that was not offered', () => {
    const v = reconcileCandidate(
      candidate('Axios timeout v2', 'set the axios timeout'),
      existing,
      verdictClassifier({ op: 'UPDATE', target: 'Some other lesson', reasoning: 'x' }),
      ctx,
    );
    expect(v.op).toBe('ADD');
  });

  it('passes through a valid UPDATE targeting an offered lesson', () => {
    const v = reconcileCandidate(
      candidate('Axios timeout v2', 'set the axios timeout'),
      existing,
      verdictClassifier({ op: 'UPDATE', target: 'Axios timeout', reasoning: 'refines it' }),
      ctx,
    );
    expect(v.op).toBe('UPDATE');
    expect(v.target).toBe('Axios timeout');
  });
});

describe('parseReconcileVerdict', () => {
  const similar = [lesson('Axios timeout', 'set the axios timeout')];

  it('parses a claude --output-format json wrapper', () => {
    const stdout = JSON.stringify({ result: '{"op":"NOOP","target":"Axios timeout","reasoning":"dup"}' });
    expect(parseReconcileVerdict(stdout, similar)).toEqual({ op: 'NOOP', target: 'Axios timeout', reasoning: 'dup' });
  });

  it('strips markdown fences', () => {
    const stdout = '```json\n{"op":"ADD","reasoning":"new"}\n```';
    expect(parseReconcileVerdict(stdout, similar)?.op).toBe('ADD');
  });

  it('returns null on an invalid op', () => {
    expect(parseReconcileVerdict('{"op":"MERGE","reasoning":"?"}', similar)).toBeNull();
  });

  it('drops a target that matches no offered lesson (engine then fails safe)', () => {
    const v = parseReconcileVerdict('{"op":"DELETE","target":"ghost","reasoning":"x"}', similar);
    expect(v?.op).toBe('DELETE');
    expect(v?.target).toBeUndefined();
  });

  it('returns null on non-JSON', () => {
    expect(parseReconcileVerdict('not json at all', similar)).toBeNull();
  });
});
