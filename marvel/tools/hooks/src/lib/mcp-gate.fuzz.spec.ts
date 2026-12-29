/**
 * Property / fuzz corpus for the MCP mutation gate.
 *
 * As deny verbs, `merge`/`move`/`split` would collide with nouns and hard-block real READ tools
 * (`get_merge_request`, `list_merge_requests`). The invariant a property test pins:
 *
 *   A read-verb tool (get/list/search/read/…) is NEVER hard-denied, regardless of noun collisions.
 *
 * And the converse smoke: canonical mutation verbs ARE denied, so the gate still does its job.
 */

import { evaluateMcpToolFast } from './mcp-gate';
import type { LogContext } from './logger';

const ctx: LogContext = { hookType: 'test' };

const SERVERS = [
  'mcp__gitlab__',
  'mcp__github__',
  'mcp__linear__',
  'mcp__notion__',
  'mcp__sentry__',
  'mcp__posthog__',
];

const READ_VERBS = ['get', 'list', 'search', 'read', 'fetch', 'find', 'view', 'show', 'retrieve'];

// Nouns that collide with NON-canonical mutation words — the exact class above (`merge`/`move`/
// `split` as deny verbs would block these reads). Nouns containing the canonical
// mutation tokens (create/update/delete/save) are deliberately excluded: the gate denies those
// conservatively even in noun position (e.g. `get_create_template`), which is an accepted, rare,
// approvable false-positive — not that class.
const COLLISION_NOUNS = [
  'merge_request',
  'merge_requests',
  'move_history',
  'split_test',
  'deleted_items',
  'issue',
  'project',
  'pull_request',
];

describe('mcp-gate — read-verb tools are never hard-denied (noun-collision safe)', () => {
  const reads: string[] = [];
  for (const server of SERVERS)
    for (const verb of READ_VERBS)
      for (const noun of COLLISION_NOUNS) {
        reads.push(`${server}${verb}_${noun}`);
        reads.push(`${server}${verb}-${noun.replace(/_/g, '-')}`); // hyphen form (PostHog/Notion style)
      }

  it(`denies none of ${reads.length} read-verb tool names`, () => {
    const denied = reads.filter((t) => evaluateMcpToolFast(t, ctx)?.decision === 'deny');
    expect(denied).toEqual([]);
  });
});

describe('mcp-gate — canonical mutation verbs still deny (gate still works)', () => {
  it.each([
    'mcp__linear__create_issue',
    'mcp__linear__delete_issue',
    'mcp__linear__update_issue',
    'mcp__linear__save_issue',
    'mcp__notion__notion-create-pages',
    'mcp__posthog__dashboard-delete',
  ])('denies the mutation tool %s', (tool) => {
    expect(evaluateMcpToolFast(tool, ctx)?.decision).toBe('deny');
  });
});
