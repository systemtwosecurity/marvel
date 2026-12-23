/**
 * Promotion candidate filtering.
 *
 * The filter is the gate between "everything the user typed" and "content
 * written into marvel/packs/*.jsonl", which are tracked files injected as hard
 * constraints. It must not admit `direction`, which is the classifier's
 * catch-all bucket: hooks/user-prompt-submit.ts rewrites the shared
 * classifier's "clarification" fallback to "direction", so every prompt
 * matching no pattern lands there.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findDomainCandidates } from './promote';
import type { Guidance } from '../types/implicit-marvel';

const ctx = { hookType: 'test' } as never;

function row(over: Partial<Guidance> & Pick<Guidance, 'content'>): Guidance {
  return {
    id: `G-${over.content.slice(0, 8)}`,
    timestamp: '2026-07-26T00:00:00Z',
    runId: 'r1',
    type: 'correction',
    confidence: 0.8,
    context: {},
    reflectionStatus: 'pending',
    category: 'testing',
    ...over,
  };
}

describe('findDomainCandidates — corpus filter', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-promote-'));
    await fs.mkdir(path.join(root, 'runs', 'branch--20260726-000000-a'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const write = async (rows: Guidance[]) =>
    fs.writeFile(
      path.join(root, 'runs', 'branch--20260726-000000-a', 'guidance.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );

  const contentsOf = async (rows: Guidance[]) => {
    await write(rows);
    const { candidates } = await findDomainCandidates(root, ctx, { skipGeneralization: true });
    return candidates.map((c) => c.guidance.content);
  };

  it('admits a correction that is still pending', async () => {
    // Control for every exclusion below: this row differs from them only in the
    // field under test, so the assertions are about the filter, not the fixture.
    expect(await contentsOf([row({ content: 'sort imports by path, not by length' })])).toEqual([
      'sort imports by path, not by length',
    ]);
  });

  it('excludes direction rows — the classifier catch-all', async () => {
    expect(
      await contentsOf([
        row({ content: 'good morning', type: 'direction' }),
        row({ content: 'list the files in this folder', type: 'direction' }),
      ]),
    ).toEqual([]);
  });

  it('excludes a correction already marked rejected', async () => {
    expect(
      await contentsOf([row({ content: 'rejected already', reflectionStatus: 'rejected' })]),
    ).toEqual([]);
  });

  it('excludes legacy rows written before reflectionStatus existed', async () => {
    // The reason the filter is `=== "pending"` and not `!== "rejected"`:
    // undefined !== "rejected" is true, so the looser form would admit the
    // entire pre-existing archive.
    const legacy = row({ content: 'legacy row' });
    delete (legacy as { reflectionStatus?: unknown }).reflectionStatus;

    expect(await contentsOf([legacy])).toEqual([]);
  });

  it('counts every row as guidance even when none are promotable', async () => {
    // totalGuidance is the denominator the reflect UI reports; filtering must
    // not silently shrink it, or "0 candidates" becomes indistinguishable from
    // "0 guidance captured".
    await write([
      row({ content: 'a direction', type: 'direction' }),
      row({ content: 'a rejected correction', reflectionStatus: 'rejected' }),
    ]);

    const { candidates, totalGuidance } = await findDomainCandidates(root, ctx, {
      skipGeneralization: true,
    });

    expect(candidates).toEqual([]);
    expect(totalGuidance).toBe(2);
  });
});
